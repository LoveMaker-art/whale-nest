import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {readdirSync,existsSync} from 'node:fs';
import {open,mkdir,rename,rm,stat,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {hash,ownerScope} from './routing.mjs';
import {readState,writeState} from './state.mjs';
import {readPlatformProvider} from './platform-provider.mjs';
import {resolveSongMaxBytes} from './runtime-upgrade.mjs';
import {sniffMedia} from './media.mjs';
import {validMelody} from './song-studio.mjs';
import {graftSongScore} from './song-score.mjs';
import {analyzeSongMelody,validateSongLyrics,revisionLyricPlan} from './song-melody.mjs';

export const recoverableSongJob = record => record.jobId || (record.phase === 'plan' ? record.planJobId : null);

const MiB=1024*1024;
const mp3Endpoint=jobId=>'/api/jobs/'+encodeURIComponent(jobId)+'/audio.mp3';
const isTruncated=value=>value&&typeof value==='object'?Object.values(value).some(Boolean):Boolean(value);
function formatSongByteLimit(bytes){
 if(bytes>=MiB&&bytes%MiB===0)return (bytes/MiB)+' MiB ';
 if(bytes>=MiB)return Number((bytes/MiB).toFixed(2))+' MiB（'+bytes+' 字节）';
 return bytes+' 字节';
}
const songSizeLimitError=max=>'单首音频超过 '+formatSongByteLimit(max)+'保存上限，已保留原平台任务，不重新生成';
function defaultSleep(ms,signal){
 signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const onAbort=()=>{clearTimeout(timer);reject(signal.reason??Object.assign(Error('歌曲 MP3 下载已取消，已保留原平台任务'),{name:'AbortError'}));};
  const timer=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolve();},ms);
  timer.unref?.();
  signal?.addEventListener('abort',onAbort,{once:true});
 });
}

// Shared by clients in this process. Each request has one queued async writer;
// synchronous saves commit only fields changed since their inspected snapshot.
const requestWriters=new Map();
const snapshots=new WeakMap();
function mergeChanges(current,before,after){
 const out={...current};
 for(const key of new Set([...Object.keys(before??{}),...Object.keys(after)])){
  if(isDeepStrictEqual(before?.[key],after[key]))continue;
  if(!(key in after)){delete out[key];continue;}
  const value=after[key],old=before?.[key];
  out[key]=value&&old&&typeof value==='object'&&typeof old==='object'&&!Array.isArray(value)&&!Array.isArray(old)
   ?mergeChanges(current?.[key],old,value):structuredClone(value);
 }
 return out;
}
/** MusicHub only. Creating a song happens once; recovery never POSTs again. */
export function createSongClient(options,{fetchImpl=fetch,requestTimeoutMs=30000,downloadTimeoutMs=120000,retryDelayMs=3000,minRetryDelayMs,maxRetryDelayMs,maxMp3WaitMs=60000,sleep=defaultSleep,now=Date.now}={}){
 const settings=options.singing??{},directory=join(options.dataDir,'media/song-requests'),scope=ownerScope(options);
 const minRetryMs=minRetryDelayMs??Math.min(1000,retryDelayMs);
 const maxRetryMs=maxRetryDelayMs??Math.max(retryDelayMs,15000);
 const file=id=>{assert.match(id,/^whalenest-song-[a-f0-9]{64}$/);return join(directory,id+'.json');};
 const scoreDetails=id=>{assert.match(id,/^whalenest-song-[a-f0-9]{64}$/);return join(options.dataDir,'media/song-score-data',id+'.json');};
 function inspect(id){const r=readState(file(id),null);if(r){assert.equal(r.scope,scope,'歌曲归属不符');snapshots.set(r,structuredClone(r));}return r;}
 const save=r=>{
  const path=file(r.requestId),latest=readState(path,null);
  if(latest)assert.equal(latest.scope,scope,'歌曲归属不符');
  const merged=mergeChanges(latest,snapshots.get(r)??{},r);
  writeState(path,merged);
  for(const key of Object.keys(r))delete r[key];Object.assign(r,merged);
  snapshots.set(r,structuredClone(r));return r;
 };
 function validMp3Path(r,candidate){
  if(typeof candidate!=='string'||!candidate.trim()||candidate.includes('?')||candidate.includes('#'))return null;
  try{
   const url=new URL(candidate,r.origin);
   if(url.origin===r.origin&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname===mp3Endpoint(r.jobId))return url.pathname;
  }catch{}
  return null;
 }
 function audioPath(r,job){
  r.downloadPath=validMp3Path(r,job.mp3_url)??validMp3Path(r,job.audio_url)??mp3Endpoint(r.jobId);
  if(typeof job.mp3_status==='string'&&job.mp3_status.trim())r.mp3Status=job.mp3_status.trim().toLowerCase();
  else delete r.mp3Status;
  if(Number.isFinite(job.duration_seconds)&&job.duration_seconds>0&&job.duration_seconds<=86400)r.durationMs=Math.round(job.duration_seconds*1000);
 }
 function parseRetryAfter(header){
  let ms=retryDelayMs;
  if(typeof header==='string'&&header.trim()){
   const trimmed=header.trim();
   if(/^\d+(?:\.\d+)?$/.test(trimmed))ms=Math.round(Number(trimmed)*1000);
   else{
    const parsed=Date.parse(trimmed);
    if(Number.isFinite(parsed))ms=Math.max(0,parsed-now());
   }
  }
  return Math.min(maxRetryMs,Math.max(minRetryMs,ms));
 }
 async function call(path,{record,body,signal,download=false,allowMissing=false,allowStatuses=[]}={}){
  assert.ok(settings.enabled,'平台唱歌尚未启用');const {base,key}=await readPlatformProvider(settings),url=new URL(path,base);
  assert.equal(url.origin,new URL(base).origin,'音乐服务地址不可信');
  if(record?.origin)assert.equal(url.origin,record.origin,'服务地址已变更，请核对原歌曲任务');
  const timeout=AbortSignal.timeout(body?65000:download?downloadTimeoutMs:requestTimeoutMs);
  const response=await fetchImpl(url.href,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key,...(body?{'content-type':'application/json'}:{})},
   ...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!response.ok&&!(allowMissing&&response.status===404)&&!allowStatuses.includes(response.status)){
   await response.body?.cancel();throw Error('平台音乐接口返回HTTP '+response.status);
  }
  return {response,origin:url.origin};
 }
 async function exclusive(id,fn){
  const key=directory+':'+id,previous=requestWriters.get(key)??Promise.resolve();
  const task=previous.catch(()=>{}).then(fn);requestWriters.set(key,task);
  try{return await task;}finally{if(requestWriters.get(key)===task)requestWriters.delete(key);}
 }
 function parameters(args){
  for(const [name,max]of [['title',160],['lyrics',8000],['style',2000]])assert.ok(typeof args[name]==='string'&&args[name].trim()&&args[name].length<=max,'歌曲'+name+'为空或过长');
  const voice=args.voicePreset??'none';assert.ok(['none','hope'].includes(voice),'只支持平台现有none/hope声音选项');
  if(args.cfgScale!==undefined)assert.ok(Number.isFinite(args.cfgScale)&&args.cfgScale>=0&&args.cfgScale<=3,'歌曲演唱引导强度必须在0到3之间');
  return {title:args.title.trim(),lyrics:args.lyrics.trim(),style:args.style.trim(),voicePreset:voice,...(args.cfgScale!==undefined?{cfgScale:args.cfgScale}: {})};
 }
 async function submit(record, signal, abc){
  const p = record.parameters;
  const {response}=await call('/api/jobs',{record,signal,body:{title:p.title,lyrics:p.lyrics,style:p.style,cot:abc?'melody':'full',voice_preset:p.voicePreset,
   seed:parseInt(hash(record.requestId).slice(0,8),16)%2000000000,max_tokens:9000,...(p.cfgScale!==undefined?{cfg_scale:p.cfgScale}: {}),...(abc ? {abc} : {})}});
  const body=await response.json();assert.ok(typeof body.id==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(body.id),'平台未返回有效歌曲任务ID');
  return body.id;
 }
 async function create(args,{requestId,route,sessionId,signal,material}={}){
  const params=parameters(args),old=inspect(requestId);
  const composition = material && Object.keys(material).length ? material : undefined;
  const fingerprint = composition ? hash([params,composition]) : hash(params);
  if(old){assert.equal(old.fingerprint,fingerprint,'同一主人回合只生成一首，不能改变参数后重新付费');return old;}
  assert.ok(/[A-Za-z]{3}/.test(args.style) && !/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(args.style),'歌曲 style 请用英文描述，包含歌唱语言、曲风、演唱、乐器和节奏；歌词继续使用主人要求的语言');
  if (composition?.abc !== undefined) assert.ok(validMelody(composition.abc),'无效的 ABC 乐谱');
  const result=await exclusive(requestId,async()=>{
   const existing=inspect(requestId);
   if(existing){assert.equal(existing.fingerprint,fingerprint,'同一主人回合只生成一首，不能改变参数后重新付费');return existing;}
   if (composition?.abc && composition.melodyMode!=='graft') {
    const melody=await analyzeSongMelody(composition.abc,{python:settings.python,signal});
    validateSongLyrics(params.lyrics,composition.lyricTemplate&&!['structure','phrase'].includes(composition.scoreEdit?.mode)?revisionLyricPlan(composition.lyricTemplate):melody);
   }
   // Credential errors are resolved before writing a submitted intent.
   const {base}=await readPlatformProvider(settings);
   const r={schema:1,scope,requestId,fingerprint,parameters:params,route:structuredClone(route),sessionId,state:'submitting',createdAt:new Date().toISOString(),origin:new URL(base).origin,
    ...(composition ? {composition,projectId:composition.projectId,parentId:composition.parentId,version:composition.version} : {})};save(r);
   try{
    if (composition?.melodyMode === 'graft') {
     r.planJobId=await submit(r,signal);
     r.phase='plan';
    } else r.jobId=await submit(r,signal,composition?.abc);
    r.state='queued';return save(r);
   }catch(error){r.state='uncertain';r.error=error.message;return save(r);}
  });
  assert.equal(result.fingerprint,fingerprint,'同一主人回合只生成一首，不能改变参数后重新付费');
  return result;
 }
 async function readScore(record,jobId,signal){
  const {response}=await call('/api/jobs/'+encodeURIComponent(jobId)+'/score.abc',{record,signal,allowMissing:true});
  if(response.status===404){await response.body?.cancel();return null;}
  const chunks=[];let size=0;
  for await(const chunk of response.body){
   size+=chunk.length;
   assert.ok(size<=128*1024,'平台乐谱超过读取上限');
   chunks.push(Buffer.from(chunk));
  }
  const contents=Buffer.concat(chunks).toString('utf8');
  assert.ok(/^X:\s*\d+/m.test(contents)&&/^K:/m.test(contents),'平台未返回有效的 ABC 乐谱');
  return contents;
 }
 async function pollPlan(record,job,signal){
  if (!record.grafted && (job.has_score || job.status === 'succeeded')) {
   const score = await readScore(record,record.planJobId,signal);
   if (score) {
    try { record.grafted=await graftSongScore(score,record.composition.abc,{python:settings.python,signal}); }
    catch (error) {
     if (signal?.aborted) throw error;
     record.state='failed';record.error='原旋律无法嵌入整首曲式，可以选择按原旋律唱短歌';return save(record);
    }
    save(record);
   }
  }
  if (record.grafted) {
   if (job.status !== 'succeeded') await call('/api/jobs/'+encodeURIComponent(record.planJobId)+'/cancel',
    {record,body:{},signal:signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000)})
    .then(({response})=>response.body?.cancel()).catch(()=>{});
   signal?.throwIfAborted();
   // Persist intent before the second paid call. A lost response cannot restart either pass.
   record.phase='performance';record.state='submitting';record.melodySection=record.grafted.section;save(record);
   try { record.jobId=await submit(record,signal,record.grafted.abc);record.state='queued'; }
   catch (error) { record.state='uncertain';record.error=error.message; }
   return save(record);
  }
  if (['queued','running'].includes(job.status)) record.state=job.status;
  else { record.state='failed';record.error='平台未返回可用于扩展旋律的乐谱'; }
  return save(record);
 }
 async function poll(id,{signal}={}){return exclusive(id,async()=>{
  const r=inspect(id);const known = r && recoverableSongJob(r);assert.ok(known,'没有可查询的任务ID，不能重新生成');
  if(['saved','failed'].includes(r.state))return r;
  if (r.phase==='plan' && r.grafted) return pollPlan(r,{},signal);
  const {response}=await call('/api/jobs/'+encodeURIComponent(known),{record:r,signal}),job=await response.json();
  r.stage=String(job.stage??'').slice(0,100);r.updatedAt=new Date().toISOString();delete r.error;
  if(job.truncated!==undefined)r.truncated=isTruncated(job.truncated);
  if(job.has_score!==undefined)r.hasScore=!!job.has_score;
  if (r.phase === 'plan') return pollPlan(r,job,signal);
  if(job.status==='succeeded'){r.state='ready';audioPath(r,job);}
  else if(['failed','cancelled'].includes(job.status)){r.state='failed';r.error='平台歌曲任务'+job.status;}
  else if(['queued','running'].includes(job.status))r.state=job.status;
  else{r.state='uncertain';r.error='平台返回未知歌曲状态，保留原任务待核对';}
  return save(r);
 });}
 async function download(id,{signal}={}){return exclusive(id,async()=>{
  const r=inspect(id);assert.ok(r,'歌曲请求不存在');
  if(r.state==='saved'){assert.equal((await stat(r.artifact.path)).size,r.artifact.size,'已保存歌曲发生变化');return r;}
  assert.equal(r.state,'ready','平台尚未确认生成完成');
  const max=resolveSongMaxBytes(settings);
  const dir=join(options.dataDir,'media/outgoing/songs');await mkdir(dir,{recursive:true,mode:0o700});
  const expectedPath=mp3Endpoint(r.jobId),startedAt=now();let waitedMs=0;
  async function waitStep(delayMs,timeoutMessage){
   signal?.throwIfAborted();
   const elapsed=Math.max(waitedMs,now()-startedAt),remaining=maxMp3WaitMs-elapsed;
   if(remaining<=0)throw Error(timeoutMessage);
   const waitMs=Math.min(delayMs,remaining);
   await sleep(waitMs,signal);waitedMs+=waitMs;signal?.throwIfAborted();
  }
  async function refreshJob(){
   const {response:jobResponse}=await call('/api/jobs/'+encodeURIComponent(r.jobId),{record:r,signal});
   const job=await jobResponse.json();
   r.stage=String(job.stage??r.stage??'').slice(0,100);r.updatedAt=new Date().toISOString();
   if(job.truncated!==undefined)r.truncated=isTruncated(job.truncated);
   if(job.has_score!==undefined)r.hasScore=!!job.has_score;
   if(job.status!=='succeeded')throw Error('原歌曲任务尚未完成');
   audioPath(r,job);save(r);return job;
  }
  async function verifyOn404(){
   const {response:jobResponse}=await call('/api/jobs/'+encodeURIComponent(r.jobId),{record:r,signal,allowMissing:true});
   if(jobResponse.status===404){
    await jobResponse.body?.cancel().catch(()=>{});
    return {retry:false,message:'平台 MP3 接口返回 HTTP 404，核实任务详情也返回 HTTP 404，请核实音乐服务版本、路由及 mp3_status 状态，已保留原平台任务'};
   }
   const job=await jobResponse.json();
   r.stage=String(job.stage??r.stage??'').slice(0,100);r.updatedAt=new Date().toISOString();
   if(job.truncated!==undefined)r.truncated=isTruncated(job.truncated);
   if(job.has_score!==undefined)r.hasScore=!!job.has_score;
   if(job.status==='succeeded'){audioPath(r,job);save(r);}
   const mp3Status=typeof job.mp3_status==='string'&&job.mp3_status.trim()?job.mp3_status.trim().toLowerCase():undefined;
   if(job.status==='succeeded'&&(mp3Status==='pending'||mp3Status==='converting'))return {retry:true};
   if(mp3Status==='failed')return {retry:false,message:'平台歌曲 MP3 编码失败（mp3_status=failed），已保留原平台任务，不回退 WAV'};
   return {retry:false,message:'平台 MP3 接口返回 HTTP 404（任务状态：'+(job.status??'unknown')+'，mp3_status：'+(mp3Status??'未提供')+'），请核实音乐服务版本、路由及 mp3_status 状态，已保留原平台任务'};
  }
  const stalePending=['pending','converting'].includes(r.mp3Status)&&(Boolean(r.error||r.pollingHeld)||!r.updatedAt||now()-Date.parse(r.updatedAt)>=retryDelayMs);
  if(!r.downloadPath||r.downloadPath!==expectedPath||r.mp3Status==='failed'||stalePending)await refreshJob();
  let response;
  while(true){
   signal?.throwIfAborted();
   if(r.mp3Status==='failed')throw Error('平台歌曲 MP3 编码失败（mp3_status=failed），已保留原平台任务，不回退 WAV');
   if(r.mp3Status==='pending'||r.mp3Status==='converting'){
    await waitStep(retryDelayMs,'等待平台 MP3 转码超时，已保留原平台任务，请稍后重试或恢复');
    await refreshJob();continue;
   }
   const result=await call(r.downloadPath,{record:r,signal,download:true,allowStatuses:[404,503]});
   if(result.response.status===503){
    const delay=parseRetryAfter(result.response.headers.get('retry-after'));
    await result.response.body?.cancel().catch(()=>{});
    await waitStep(delay,'平台 MP3 暂未就绪（HTTP 503）且等待超时，已保留原平台任务，请稍后重试或恢复');
    await refreshJob();continue;
   }
   if(result.response.status===404){
    await result.response.body?.cancel().catch(()=>{});
    const checked=await verifyOn404();
    if(checked.retry){
     await waitStep(retryDelayMs,'等待平台 MP3 就绪超时，已保留原平台任务，请稍后重试或恢复');
     await refreshJob();continue;
    }
    throw Error(checked.message);
   }
   response=result.response;break;
  }
  const declared=response.headers?.get('content-length');
  if(declared!==null&&declared!==undefined&&/^\d+$/.test(declared.trim())&&Number(declared.trim())>max){
   await response.body?.cancel().catch(()=>{});
   throw Error(songSizeLimitError(max));
  }
  assert.ok(response.body,'平台未返回 MP3 音频数据，已保留原平台任务');
  const part=join(dir,id+'.part');
  await rm(part,{force:true});
  const digest=createHash('sha256');let handle=null,bytes=0,head=Buffer.alloc(0),headChecked=false,pending=[];
  async function writeChunk(b){
   if(!handle)handle=await open(part,'wx',0o600);
   let written=0;
   while(written<b.length){const result=await handle.write(b,written,b.length-written);assert.ok(result.bytesWritten>0,'歌曲写入中断');written+=result.bytesWritten;}
  }
  try{
   for await(const chunk of response.body){
    signal?.throwIfAborted();
    const b=Buffer.from(chunk);if(!b.length)continue;
    bytes+=b.length;assert.ok(bytes<=max,songSizeLimitError(max));
    if(head.length<8192)head=Buffer.concat([head,b.subarray(0,8192-head.length)]);
    digest.update(b);
    if(!headChecked){
     pending.push(b);
     if(head.length>=12){
      const detected=sniffMedia(head);
      if(detected!=='audio/mpeg')throw Error('平台 MP3 接口返回的不是有效的 MP3 音频（检测到 '+detected+'），已保留原平台任务');
      headChecked=true;
      for(const buf of pending)await writeChunk(buf);
      pending=[];
     }
    }else await writeChunk(b);
   }
   const mime=sniffMedia(head);
   assert.ok(bytes>4&&mime==='audio/mpeg','平台 MP3 接口返回的不是有效的 MP3 音频（检测到 '+mime+'），已保留原平台任务');
   for(const buf of pending)await writeChunk(buf);
   pending=[];
   await handle.sync();
  }catch(error){
   await response.body?.cancel().catch(()=>{});
   if(handle)await handle.close().catch(()=>{});
   await rm(part,{force:true});throw error;
  }
  await handle.close();const path=join(dir,id+'.mp3');await rename(part,path);
  r.artifact={path,size:bytes,mime:'audio/mpeg',sha256:digest.digest('hex')};r.state='saved';
  if(r.error){r.lastError=r.error;delete r.error;}save(r);
  if(r.hasScore)try{await score(id);}catch{ /* Audio remains usable if the optional score is unavailable. */ }
  return inspect(id);
 });}
 async function score(id){return exclusive('score:'+id,async()=>{
  const r=inspect(id);
  if(r?.state!=='saved'||!r.jobId)return null;
  const path=file(id).replace(/\.json$/,'.abc');
  try{
   const cached=await readFile(path,'utf8');
   if(!readState(scoreDetails(id),null))try{writeState(scoreDetails(id),await analyzeSongMelody(cached,{python:settings.python}));}catch{ /* Keep the original score downloadable. */ }
   return cached;
  }catch(error){if(error.code!=='ENOENT')throw error;}
  const contents = await readScore(r,r.jobId);
  if (contents === null) return null;
  const part=path+'.'+randomUUID()+'.part';
  try{await writeFile(part,contents,{mode:0o600});await rename(part,path);}
  finally{await rm(part,{force:true});}
  try{writeState(scoreDetails(id),await analyzeSongMelody(contents,{python:settings.python}));}catch{ /* Timing is optional; do not invent note positions. */ }
  return contents;
 });}
 return {enabled:settings.enabled===true,create,poll,download,score,inspect,save,withRequest:exclusive,scoreDetails:id=>readState(scoreDetails(id),null),
  list:()=>existsSync(directory)?readdirSync(directory).filter(n=>/^whalenest-song-[a-f0-9]{64}\.json$/.test(n))
   .map(n=>inspect(n.slice(0,-5))).filter(Boolean).sort((a,b)=>(b.createdAt??'').localeCompare(a.createdAt??'')):[],
 };
}
