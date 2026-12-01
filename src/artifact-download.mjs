import assert from 'node:assert/strict';
import {mkdir,readdir,lstat,open,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {sniffMedia} from './media.mjs';

const tails=new Map();
async function waitFor(prior,signal){
 signal?.throwIfAborted();if(!signal)return prior;
 let abort;
 try{await Promise.race([prior,new Promise((_,reject)=>{
  abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted)abort();
 })]);}finally{signal.removeEventListener('abort',abort);}
}

/** One bounded download per instance process. Results remain in their original
 * durable operation; waiting or interruption never submits another generation. */
export async function downloadImageArtifact({directory,output,openResponse,signal,maxBytes=32*1024*1024}){
 const prior=tails.get(directory)??Promise.resolve();
 // The gate must exist before an already-aborted waiter leaves its queue.
 let unlock;const gate=new Promise(resolve=>unlock=resolve);
 const ordered=prior.then(()=>gate);tails.set(directory,ordered);
 ordered.then(()=>{if(tails.get(directory)===ordered)tails.delete(directory);});
 try{
  await waitFor(prior,signal);signal?.throwIfAborted();
  await mkdir(directory,{recursive:true,mode:0o700});await mkdir(output,{recursive:true,mode:0o700});
  let existingBytes=0,existingFiles=0;
  for(const name of await readdir(directory)){
   const path=join(directory,name),stat=await lstat(path),match=/^download-(\d+)-[a-f0-9-]+\.part$/.exec(name);
   assert.ok(stat.isFile()&&!stat.isSymbolicLink(),'临时下载目录包含不支持的文件');
   let alive=true;
   if(match)try{process.kill(Number(match[1]),0);}catch(error){if(error.code==='ESRCH')alive=false;}
   if(match&&!alive&&(typeof process.getuid!=='function'||stat.uid===process.getuid())){await rm(path);continue;}
   existingBytes+=stat.size;existingFiles++;
  }
  assert.ok(existingFiles<4&&existingBytes+maxBytes<=2*maxBytes,'图片临时下载空间不足，原生成结果已保留');
  const path=join(directory,'download-'+process.pid+'-'+randomUUID()+'.part');
  let handle,response,completed=false;
  try{
   response=await openResponse();assert.ok(response.ok,'作品下载失败，已保留生成结果，不重新生成');
   const declared=Number(response.headers.get('content-length'));
   assert.ok(!Number.isFinite(declared)||declared<=maxBytes,'作品超过32MiB下载限制');
   handle=await open(path,'wx',0o600);
   const hash=createHash('sha256'),prefix=[];let size=0,prefixSize=0;
   for await(const chunk of response.body){
    signal?.throwIfAborted();size+=chunk.length;assert.ok(size<=maxBytes,'作品超过32MiB下载限制');
    hash.update(chunk);
    if(prefixSize<8192){const part=Buffer.from(chunk.subarray(0,8192-prefixSize));prefix.push(part);prefixSize+=part.length;}
    await handle.writeFile(chunk);
   }
   const mime=sniffMedia(Buffer.concat(prefix));assert.ok(['image/png','image/jpeg','image/webp'].includes(mime),'服务没有返回有效PNG/JPEG/WebP图片');
   const sha256=hash.digest('hex'),target=join(output,sha256+'.'+({'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[mime]));
   await handle.close();handle=null;signal?.throwIfAborted();await rename(path,target);completed=true;
   return {path:target,mime,size,sha256};
  }finally{
   await handle?.close().catch(()=>{});await rm(path,{force:true});
   if(!completed)await response?.body?.cancel().catch(()=>{});
  }
 }finally{unlock();}
}
