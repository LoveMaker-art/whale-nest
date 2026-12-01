import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {downloadImageArtifact} from '../src/artifact-download.mjs';

async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'whalenest-download-'));t.after(()=>rm(root,{recursive:true,force:true}));
 return {directory:join(root,'spool'),output:join(root,'out'),png:await readFile(new URL('./fixtures/media/image.png',import.meta.url))};
}
test('an aborted queued download cannot release the slot held by an active response',async t=>{
 const f=await fixture(t);let release,opened=0;
 const gate=new Promise(resolve=>release=resolve);t.after(()=>release());
 const first=downloadImageArtifact({...f,openResponse:async()=>{
  opened++;return new Response(new ReadableStream({async start(out){out.enqueue(f.png.subarray(0,32));await gate;out.enqueue(f.png.subarray(32));out.close();}}));
 }});
 for(let n=0;n<100&&!opened;n++)await delay(5);
 const controller=new AbortController();
 const cancelled=downloadImageArtifact({...f,signal:controller.signal,openResponse:()=>assert.fail('Cancelled waiter must not fetch')});
 controller.abort();await assert.rejects(cancelled);
 const third=downloadImageArtifact({...f,openResponse:async()=>{opened++;return new Response(f.png);}});
 await delay(30);assert.equal(opened,1,'A cancelled waiter must not admit its successor early');
 release();await first;const result=await third;assert.equal(opened,2);assert.deepEqual(await readFile(result.path),f.png);
 assert.deepEqual(await readdir(f.directory),[]);
});

test('partial failures clean only the download, and a subsequent GET can recover the same artifact',async t=>{
 const f=await fixture(t);
 await assert.rejects(downloadImageArtifact({...f,openResponse:async()=>new Response(new ReadableStream({start(out){out.enqueue(f.png.subarray(0,32));out.error(Error('lost download'));}}))}),/lost download/);
 assert.deepEqual(await readdir(f.directory),[]);
 const recovered=await downloadImageArtifact({...f,openResponse:async()=>new Response(f.png)});
 assert.deepEqual(await readFile(recovered.path),f.png);
});

test('bounded temporary capacity preserves unknown files and refuses another fetch',async t=>{
 const f=await fixture(t),maxBytes=f.png.length*2;
 await mkdir(f.directory,{recursive:true});const reserved=join(f.directory,'unknown.part');await writeFile(reserved,Buffer.alloc(maxBytes*2));
 await assert.rejects(downloadImageArtifact({...f,maxBytes,openResponse:()=>assert.fail('Capacity is checked before network work')}),/空间不足/);
 assert.equal((await readFile(reserved)).length,maxBytes*2);
 await rm(reserved);
 const result=await downloadImageArtifact({...f,maxBytes,openResponse:async()=>new Response(f.png)});
 assert.deepEqual(await readFile(result.path),f.png);
});
