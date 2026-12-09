import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {hash,ownerScope} from '../src/routing.mjs';
import {createSongClient} from '../src/song-client.mjs';
import {DEFAULT_SONG_MAX_BYTES,LEGACY_DEFAULT_SONG_MAX_BYTES,enablePlatformSinging,protectSongRollback,resolveSongMaxBytes} from '../src/runtime-upgrade.mjs';
import {createServer} from 'node:http';

const parameters={title:'小鱼的歌',lyrics:'[Verse]\n小鱼游过清晨的光',style:'gentle female vocal, acoustic pop'};
const id='whalenest-song-'+hash('song');
const route={channel:'clawchat',account:'agent',sender:'owner',conversation:'dm',kind:'private'};
const mp3Header=Buffer.from([0x49,0x44,0x33,0x03,0x00,0x00,0x00,0x00,0x00,0x00,0xff,0xfb,0x90,0x00]);
const audio=Buffer.concat([mp3Header,Buffer.from(' fixture mp3 audio')]);
const rawMp3=Buffer.from([0xff,0xfb,0x90,0x00,0x00,0x01,0x02,0x03,0x04,0x05,0x06,0x07,0x08,0x09]);
function mp3StreamResponse(totalBytes,chunkSize=1024*1024){
 const fill=Buffer.alloc(chunkSize,0x55);let sent=0;
 return new Response(new ReadableStream({
  pull(controller){
   if(sent>=totalBytes){controller.close();return;}
   const remaining=totalBytes-sent;
   if(sent===0){
    const first=Buffer.alloc(Math.min(chunkSize,remaining),0x55);
    mp3Header.copy(first,0,0,Math.min(mp3Header.length,first.length));
    sent+=first.length;controller.enqueue(first);
   }else{
    const piece=remaining>=chunkSize?fill:fill.subarray(0,remaining);
    sent+=piece.length;controller.enqueue(piece);
   }
  }
 }),{headers:{'content-type':'audio/mpeg'}});
}
async function fixture(t,behavior={}){
 const root=await mkdtemp(join(tmpdir(),'whalenest-song-client-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const provider=join(root,'provider.json');await writeFile(provider,JSON.stringify({models:{providers:{clawling:{baseUrl:'https://api.fixture.invalid/v1',apiKey:'private-fixture-key'}}}}));
 const options={instanceId:'songs',dataDir:root,singing:{enabled:true,providerConfigPath:provider,...behavior.settings}},requests=[];
 const fetchImpl=async(url,args)=>{
  requests.push({url,args});assert.equal(args.redirect,'error');assert.equal(args.headers.Authorization,'Bearer private-fixture-key');
  if(args.method==='POST'){if(behavior.reject)throw Error('connection lost after submit');return Response.json(behavior.noId?{}:{id:'song-job-1'});}
  if(url.endsWith('/audio.mp3'))return typeof behavior.audio==='function'?behavior.audio(url,args):new Response(behavior.audio??audio);
  return Response.json({status:behavior.status??'succeeded',stage:'saving',...(behavior.job??{})});
 };
 return {options,requests,client:createSongClient(options,{fetchImpl,...behavior.deps}),fetchImpl};
}
test('MusicHub uses the paired origin root, one durable POST, and authenticated MP3 retrieval across restart',async t=>{
 const f=await fixture(t,{job:{mp3_url:'https://api.fixture.invalid/api/jobs/song-job-1/audio.mp3',mp3_status:'ready',duration_seconds:12.5}});
 await f.client.create(parameters,{requestId:id,route,sessionId:'session'});
 const request=f.requests[0];assert.equal(request.url,'https://api.fixture.invalid/api/jobs');
 const body=JSON.parse(request.args.body);assert.equal(body.voice_preset,'none');assert.equal(body.lyrics,parameters.lyrics);assert.equal(body.cot,'full');assert.equal(body.max_tokens,9000);assert.equal(body.voice,undefined);
 const restarted=createSongClient(f.options,{fetchImpl:f.fetchImpl});await restarted.create(parameters,{requestId:id,route,sessionId:'session'});
 assert.equal(f.requests.filter(r=>r.args.method==='POST').length,1);
 await restarted.poll(id);const saved=await restarted.download(id);assert.equal(saved.state,'saved');
 assert.equal(saved.artifact.mime,'audio/mpeg');assert.ok(saved.artifact.path.endsWith('.mp3'));
 assert.equal(saved.artifact.size,audio.length);assert.equal(saved.artifact.sha256,createHash('sha256').update(audio).digest('hex'));
 assert.equal(saved.durationMs,12500);assert.deepEqual(await readFile(saved.artifact.path),audio);
 assert.equal(restarted.list().length,1);assert.equal(restarted.list()[0].route.conversation,'dm');
 await restarted.download(id);assert.equal(f.requests.filter(r=>r.url.endsWith('/audio.mp3')).length,1);
 await assert.rejects(restarted.create({...parameters,title:'另一首'},{requestId:id,route,sessionId:'session'}),/同一主人回合/);
});
test('lost create responses and missing task IDs never cause a second paid submission',async t=>{
 for(const behavior of [{reject:true},{noId:true}]){
  const f=await fixture(t,behavior),first=await f.client.create(parameters,{requestId:id,route,sessionId:'session'});assert.equal(first.state,'uncertain');
  await createSongClient(f.options,{fetchImpl:f.fetchImpl}).create(parameters,{requestId:id,route,sessionId:'session'});
  assert.equal(f.requests.length,1);await assert.rejects(f.client.poll(id),/没有可查询/);
 }
});
test('concurrent duplicate creation shares one POST, and platform voice IDs are checked before any request',async t=>{
 const f=await fixture(t);await Promise.all([f.client.create(parameters,{requestId:id,route,sessionId:'session'}),f.client.create(parameters,{requestId:id,route,sessionId:'session'})]);
 assert.equal(f.requests.length,1);await assert.rejects(f.client.create({...parameters,voicePreset:'longanfengyue'},{requestId:'whalenest-song-'+hash('other'),route}),/none\/hope/);assert.equal(f.requests.length,1);
});
test('failed jobs, oversized results and invalid audio retain their original task without resubmission',async t=>{
 const failed=await fixture(t,{status:'failed'});await failed.client.create(parameters,{requestId:id,route});assert.equal((await failed.client.poll(id)).state,'failed');await assert.rejects(failed.client.download(id),/尚未确认/);
 const smallLimit=await fixture(t,{settings:{maxBytes:8}});await smallLimit.client.create(parameters,{requestId:id,route});await smallLimit.client.poll(id);
 await assert.rejects(smallLimit.client.download(id),/单首音频超过 8 字节保存上限，已保留原平台任务，不重新生成/);
 assert.equal(smallLimit.client.inspect(id).state,'ready');
 assert.equal((await readdir(join(smallLimit.options.dataDir,'media/outgoing/songs'))).some(n=>n.endsWith('.part')),false);
 assert.equal(smallLimit.requests.filter(r=>r.args.method==='POST').length,1);
 const invalid=await fixture(t,{audio:Buffer.from('not music')});await invalid.client.create(parameters,{requestId:id,route});await invalid.client.poll(id);
 await assert.rejects(invalid.client.download(id),/MP3/);assert.equal(invalid.client.inspect(id).state,'ready');
 assert.equal((await readdir(join(invalid.options.dataDir,'media/outgoing/songs'))).some(n=>n.endsWith('.part')),false);
 assert.equal(invalid.requests.filter(r=>r.args.method==='POST').length,1);
});
test('changing provider origins cannot send the current key to an old job host',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});await writeFile(f.options.singing.providerConfigPath,JSON.stringify({models:{providers:{clawling:{baseUrl:'https://new.fixture.invalid/v1',apiKey:'new-key'}}}}));
 await assert.rejects(f.client.poll(id),/地址已变更/);assert.equal(f.requests.length,1);
});
test('platform enablement upgrades legacy 32 MiB to 50 MiB, preserves custom settings, and rollback disables only the unsupported writer',()=>{
 assert.equal(DEFAULT_SONG_MAX_BYTES,50*1024*1024);
 assert.equal(LEGACY_DEFAULT_SONG_MAX_BYTES,32*1024*1024);
 assert.equal(resolveSongMaxBytes(undefined),DEFAULT_SONG_MAX_BYTES);
 assert.equal(resolveSongMaxBytes({}),DEFAULT_SONG_MAX_BYTES);
 assert.equal(resolveSongMaxBytes({maxBytes:null}),DEFAULT_SONG_MAX_BYTES);
 assert.equal(resolveSongMaxBytes({maxBytes:33554432}),DEFAULT_SONG_MAX_BYTES);
 assert.equal(resolveSongMaxBytes({maxBytes:40*1024*1024}),40*1024*1024);
 assert.equal(resolveSongMaxBytes({maxBytes:1234}),1234);
 for(const bad of [0,-1,1.5,NaN,'50']){assert.throws(()=>resolveSongMaxBytes({maxBytes:bad}));}
 assert.equal(enablePlatformSinging({providerConfigPath:'/new/provider'}).maxBytes,DEFAULT_SONG_MAX_BYTES);
 assert.equal(enablePlatformSinging({providerConfigPath:'/old/provider',maxBytes:33554432}).maxBytes,DEFAULT_SONG_MAX_BYTES);
 const singing=enablePlatformSinging({providerConfigPath:'/existing/provider',maxBytes:1234});assert.equal(singing.maxBytes,1234);assert.equal(singing.enabled,true);
 assert.throws(()=>enablePlatformSinging({provider:'external'}));const native={modules:{song:{enabled:true}},song:{enabled:false}},instance={singing};
 assert.equal(protectSongRollback(native,instance,'0.3.0-whalenest.m3.22').disableSinging,false);
 assert.equal(protectSongRollback(native,instance,'0.3.0-whalenest.m3.21').disableSinging,true);assert.equal(native.modules.song.enabled,false);assert.equal(instance.singing.enabled,false);assert.equal(instance.singing.providerConfigPath,'/existing/provider');
});
test('a slow MP3 body outlives the metadata deadline and recovers the same job without another POST',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-song-slow-body-'));t.after(()=>rm(root,{recursive:true,force:true}));let posts=0;
 const server=createServer((req,res)=>{
  if(req.method==='POST'){posts++;res.setHeader('content-type','application/json');res.end(JSON.stringify({id:'slow-job'}));}
  else if(req.url.endsWith('/audio.mp3')){res.writeHead(200,{'content-type':'audio/mpeg'});res.write(mp3Header);setTimeout(()=>res.end(' slow mp3 body'),300);}
  else{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'succeeded'}));}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const provider=join(root,'provider.json');await writeFile(provider,JSON.stringify({models:{providers:{clawling:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'fixture'}}}}));
 const client=createSongClient({instanceId:'slow',dataDir:root,singing:{enabled:true,providerConfigPath:provider}},{requestTimeoutMs:100,downloadTimeoutMs:1000});
 await client.create(parameters,{requestId:id,route});await client.poll(id);const saved=await client.download(id);assert.equal(saved.state,'saved');assert.equal(posts,1);
 assert.equal(saved.artifact.mime,'audio/mpeg');assert.deepEqual(await readFile(saved.artifact.path),Buffer.concat([mp3Header,Buffer.from(' slow mp3 body')]));
});
test('mp3_url validation rejects foreign, query, hash, and mismatched paths; legacy WAV audio_url resolves to MP3 and rejects WAV bytes disguised as MP3',async t=>{
 const wav=await readFile(new URL('./fixtures/media/audio.wav',import.meta.url));
 for(const badUrl of [
  'https://foreign.invalid/api/jobs/song-job-1/audio.mp3',
  'https://api.fixture.invalid/api/jobs/song-job-1/audio.mp3?token=leak',
  'https://api.fixture.invalid/api/jobs/song-job-1/audio.mp3#frag',
  'https://api.fixture.invalid/api/jobs/other-job/audio.mp3',
  'https://user:pass@api.fixture.invalid/api/jobs/song-job-1/audio.mp3',
 ]){
  const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
  const seen=[];
  const client=createSongClient(f.options,{fetchImpl:async url=>{
   seen.push(url);assert.ok(url.startsWith('https://api.fixture.invalid/'));
   return url.endsWith('/audio.mp3')?new Response(rawMp3):Response.json({status:'succeeded',mp3_url:badUrl,audio_url:'/api/jobs/song-job-1/audio.wav'});
  }});
  await client.poll(id);const saved=await client.download(id);
  assert.equal(saved.artifact.mime,'audio/mpeg');assert.ok(saved.artifact.path.endsWith('.mp3'));
  assert.ok(seen.includes('https://api.fixture.invalid/api/jobs/song-job-1/audio.mp3'));
  assert.equal(seen.some(u=>u.includes('audio.wav')||u.includes('foreign.invalid')||u.includes('?')),false);
 }
 // Legacy response with only audio_url pointing to WAV must fetch /audio.mp3 and reject WAV bytes returned from /audio.mp3.
 const disguised=await fixture(t);await disguised.client.create(parameters,{requestId:id,route});
 const seen=[];
 const client=createSongClient(disguised.options,{fetchImpl:async url=>{
  seen.push(url);
  if(url.endsWith('/audio.mp3'))return new Response(wav);
  return Response.json({status:'succeeded',audio_url:'/api/jobs/song-job-1/audio.wav',duration_seconds:1.25});
 }});
 await client.poll(id);
 await assert.rejects(client.download(id),error=>{
  assert.equal(error.message,'平台 MP3 接口返回的不是有效的 MP3 音频（检测到 audio/wav），已保留原平台任务');
  return true;
 });
 assert.equal(client.inspect(id).state,'ready');
 assert.equal(seen.some(u=>u.endsWith('/audio.wav')),false);
 assert.equal((await readdir(join(disguised.options.dataDir,'media/outgoing/songs'))).some(n=>n.endsWith('.part')||n.endsWith('.mp3')),false);
});
test('mp3_status pending/converting waits boundedly until ready, and failed rejects immediately without WAV fallback',async t=>{
 const statuses=['pending','converting','ready'],delays=[];
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 const urls=[];
 const client=createSongClient(f.options,{
  sleep:async(ms,signal)=>{signal?.throwIfAborted();delays.push(ms);},
  fetchImpl:async url=>{
   urls.push(url);
   if(url.endsWith('/audio.mp3'))return new Response(audio);
   const next=statuses.shift()??'ready';
   return Response.json({status:'succeeded',mp3_status:next,...(next==='ready'?{mp3_url:'/api/jobs/song-job-1/audio.mp3',duration_seconds:2.5}:{})});
  }
 });
 await client.poll(id);
 const saved=await client.download(id);
 assert.equal(saved.state,'saved');assert.equal(saved.artifact.mime,'audio/mpeg');assert.equal(saved.durationMs,2500);
 assert.deepEqual(delays,[3000,3000]);
 assert.equal(f.requests.filter(r=>r.args.method==='POST').length,1);
 assert.equal(urls.some(u=>u.includes('.wav')||u.includes('.flac')),false);

 const failed=await fixture(t);await failed.client.create(parameters,{requestId:id,route});
 const failedUrls=[];
 const failClient=createSongClient(failed.options,{
  sleep:async()=>{throw Error('must not wait on mp3_status=failed');},
  fetchImpl:async url=>{
   failedUrls.push(url);
   return Response.json({status:'succeeded',mp3_status:'failed',audio_url:'/api/jobs/song-job-1/audio.wav'});
  }
 });
 await failClient.poll(id);
 await assert.rejects(failClient.download(id),/MP3.*失败/);
 assert.equal(failClient.inspect(id).state,'ready');
 assert.equal(failedUrls.some(u=>u.includes('/audio.')),false,'mp3_status=failed must not request WAV, FLAC, or MP3');
});
test('HTTP 503 respects Retry-After with clamping, re-queries job details, and honors AbortSignal and wait budget',async t=>{
 // 1) 503 with Retry-After: 3 -> waits 3000ms, re-queries job details, retries download and succeeds
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 const delays=[],events=[];let downloads=0;
 const client=createSongClient(f.options,{
  sleep:async(ms,signal)=>{signal?.throwIfAborted();delays.push(ms);},
  fetchImpl:async url=>{
   events.push(url);
   if(url.endsWith('/audio.mp3')){
    downloads++;
    if(downloads===1)return new Response('busy',{status:503,headers:{'retry-after':'3'}});
    if(downloads===2)return new Response('busy',{status:503,headers:{'retry-after':'0'}});
    if(downloads===3)return new Response('busy',{status:503,headers:{'retry-after':'120'}});
    return new Response(audio);
   }
   return Response.json({status:'succeeded',mp3_status:'ready',mp3_url:'/api/jobs/song-job-1/audio.mp3'});
  }
 });
 await client.poll(id);
 const saved=await client.download(id);
 assert.equal(saved.state,'saved');assert.equal(downloads,4);
 assert.deepEqual(delays,[3000,1000,15000]);
 assert.equal(events.filter(u=>u.endsWith('/api/jobs/song-job-1')).length,4,'Must re-query job details after each 503');

 // 2) AbortSignal during 503 wait cancels immediately and preserves ready state
 const aborted=await fixture(t);await aborted.client.create(parameters,{requestId:id,route});
 const controller=new AbortController();
 const abortClient=createSongClient(aborted.options,{
  sleep:async(_ms,signal)=>new Promise((_,reject)=>{
   signal.addEventListener('abort',()=>reject(signal.reason??Error('aborted')),{once:true});
   queueMicrotask(()=>controller.abort(Error('cancelled during wait')));
  }),
  fetchImpl:async url=>url.endsWith('/audio.mp3')?new Response('busy',{status:503,headers:{'retry-after':'5'}}):Response.json({status:'succeeded'})
 });
 await abortClient.poll(id);
 await assert.rejects(abortClient.download(id,{signal:controller.signal}),/cancelled during wait/);
 assert.equal(abortClient.inspect(id).state,'ready');

 // 3) Exhausting maxMp3WaitMs throws timeout error, cleans up temp files, preserves ready state
 const timedOut=await fixture(t);await timedOut.client.create(parameters,{requestId:id,route});
 const timeoutDelays=[];
 const timeoutClient=createSongClient(timedOut.options,{
  retryDelayMs:3000,maxMp3WaitMs:7000,
  sleep:async(ms,signal)=>{signal?.throwIfAborted();timeoutDelays.push(ms);},
  fetchImpl:async url=>url.endsWith('/audio.mp3')?new Response('busy',{status:503,headers:{'retry-after':'3'}}):Response.json({status:'succeeded'})
 });
 await timeoutClient.poll(id);
 await assert.rejects(timeoutClient.download(id),/超时/);
 assert.deepEqual(timeoutDelays,[3000,3000,1000]);
 assert.equal(timeoutClient.inspect(id).state,'ready');
 assert.equal((await readdir(join(timedOut.options.dataDir,'media/outgoing/songs'))).some(n=>n.endsWith('.part')),false);
});
test('HTTP 404 verifies job details: waits if converting, fails clearly if mp3_status=failed, and preserves ready state otherwise',async t=>{
 // Case A: 404 -> job detail shows converting -> waits and recovers
 const a=await fixture(t);await a.client.create(parameters,{requestId:id,route});
 let aAudioCalls=0,aJobCalls=0;const aDelays=[];
 const clientA=createSongClient(a.options,{
  sleep:async(ms,signal)=>{signal?.throwIfAborted();aDelays.push(ms);},
  fetchImpl:async url=>{
   if(url.endsWith('/audio.mp3')){
    aAudioCalls++;
    return aAudioCalls===1?new Response('not ready',{status:404}):new Response(audio);
   }
   aJobCalls++;
   if(aJobCalls===1)return Response.json({status:'succeeded'});
   if(aJobCalls===2)return Response.json({status:'succeeded',mp3_status:'converting'});
   return Response.json({status:'succeeded',mp3_status:'ready',mp3_url:'/api/jobs/song-job-1/audio.mp3'});
  }
 });
 await clientA.poll(id);
 const savedA=await clientA.download(id);
 assert.equal(savedA.state,'saved');assert.equal(aAudioCalls,2);assert.deepEqual(aDelays,[3000]);

 // Case B: 404 -> job detail shows mp3_status=failed -> explicit MP3 encoding error, ready preserved
 const b=await fixture(t);await b.client.create(parameters,{requestId:id,route});
 let bJobCalls=0;
 const clientB=createSongClient(b.options,{
  fetchImpl:async url=>{
   if(url.endsWith('/audio.mp3'))return new Response('missing',{status:404});
   bJobCalls++;
   return Response.json({status:'succeeded',...(bJobCalls>=2?{mp3_status:'failed'}:{})});
  }
 });
 await clientB.poll(id);
 await assert.rejects(clientB.download(id),/MP3.*失败/);
 assert.equal(clientB.inspect(id).state,'ready');

 // Case C: 404 -> job detail shows succeeded + mp3_status=ready -> explicit 404 verification error, NOT failed/lost
 const c=await fixture(t);await c.client.create(parameters,{requestId:id,route});
 const clientC=createSongClient(c.options,{
  fetchImpl:async url=>{
   if(url.endsWith('/audio.mp3'))return new Response('missing',{status:404});
   return Response.json({status:'succeeded',mp3_status:'ready'});
  }
 });
 await clientC.poll(id);
 await assert.rejects(clientC.download(id),/404.*mp3_status/);
 assert.equal(clientC.inspect(id).state,'ready');
});
test('legacy ready record with cached WAV downloadPath migrates to MP3 on recovery without reposting, and historical saved WAV/FLAC stay intact',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 const record=f.client.inspect(id);
 record.state='ready';
 record.downloadPath='/api/jobs/song-job-1/audio.wav';
 record.error='歌曲超过本实例保存上限，已保留原平台任务，不重新生成';
 f.client.save(record);
 let mp3Gets=0,jobGets=0;
 const recovered=createSongClient(f.options,{fetchImpl:async(url,args)=>{
  assert.equal(args.method,'GET');assert.ok(url.startsWith('https://api.fixture.invalid/'));
  assert.equal(url.endsWith('/audio.wav'),false,'Recovery must not re-download cached WAV path');
  if(url.endsWith('/audio.mp3')){mp3Gets++;return new Response(audio);}
  jobGets++;return Response.json({status:'succeeded',mp3_url:'/api/jobs/song-job-1/audio.mp3',mp3_status:'ready',duration_seconds:1.25});
 }});
 const saved=await recovered.download(id);
 assert.equal(saved.state,'saved');assert.equal(saved.artifact.mime,'audio/mpeg');assert.ok(saved.artifact.path.endsWith('.mp3'));
 assert.equal(saved.durationMs,1250);assert.equal(saved.error,undefined);
 assert.equal(saved.lastError,'歌曲超过本实例保存上限，已保留原平台任务，不重新生成');
 assert.equal(mp3Gets,1);assert.equal(jobGets,1);assert.equal(f.requests.filter(r=>r.args.method==='POST').length,1);
 // Repeat download reuses saved MP3 with zero additional network requests
 await recovered.download(id);assert.equal(mp3Gets,1);assert.equal(jobGets,1);

 // Historical already-saved WAV and FLAC remain untouched by download()
 const songsDir=join(f.options.dataDir,'media/outgoing/songs');await mkdir(songsDir,{recursive:true});
 for(const [ext,mime,bytes] of [['wav','audio/wav',await readFile(new URL('./fixtures/media/audio.wav',import.meta.url))],['flac','audio/flac',Buffer.from('fLaC legacy saved song')]]){
  const histId='whalenest-song-'+hash('hist-'+ext),histPath=join(songsDir,histId+'.'+ext);
  await writeFile(histPath,bytes);
  recovered.save({schema:1,scope:ownerScope(f.options),requestId:histId,jobId:'hist-'+ext,origin:'https://api.fixture.invalid',state:'saved',
   parameters,route,artifact:{path:histPath,size:bytes.length,mime,sha256:createHash('sha256').update(bytes).digest('hex')}});
  const result=await recovered.download(histId);
  assert.equal(result.artifact.mime,mime);assert.equal(result.artifact.path,histPath);assert.equal(mp3Gets,1);
 }
});
test('50 MiB song limit accepts 33 MiB (including legacy 32 MiB config) and exact 50 MiB, rejects 50 MiB + 1 and custom limits accurately',async t=>{
 // 1) 33 MiB succeeds even with legacy 32 MiB config (33554432)
 const legacy33=await fixture(t,{settings:{maxBytes:LEGACY_DEFAULT_SONG_MAX_BYTES},audio:()=>mp3StreamResponse(33*1024*1024)});
 await legacy33.client.create(parameters,{requestId:id,route});await legacy33.client.poll(id);
 const saved33=await legacy33.client.download(id);
 assert.equal(saved33.state,'saved');assert.equal(saved33.artifact.size,33*1024*1024);assert.equal(saved33.artifact.mime,'audio/mpeg');
 await rm(saved33.artifact.path,{force:true});

 // 2) Exact 50 MiB (52428800) passes
 const exact50=await fixture(t,{audio:()=>mp3StreamResponse(DEFAULT_SONG_MAX_BYTES)});
 await exact50.client.create(parameters,{requestId:id,route});await exact50.client.poll(id);
 const saved50=await exact50.client.download(id);
 assert.equal(saved50.state,'saved');assert.equal(saved50.artifact.size,DEFAULT_SONG_MAX_BYTES);
 await rm(saved50.artifact.path,{force:true});

 // 3) 50 MiB + 1 (52428801) rejected with exact wording and cleans up .part
 const over50=await fixture(t,{audio:()=>mp3StreamResponse(DEFAULT_SONG_MAX_BYTES+1)});
 await over50.client.create(parameters,{requestId:id,route});await over50.client.poll(id);
 await assert.rejects(over50.client.download(id),/单首音频超过 50 MiB 保存上限，已保留原平台任务，不重新生成/);
 assert.equal(over50.client.inspect(id).state,'ready');
 assert.equal((await readdir(join(over50.options.dataDir,'media/outgoing/songs'))).some(n=>n.endsWith('.part')),false);

 // 4) Custom 40 MiB limit exceeded shows actual 40 MiB limit
 const over40=await fixture(t,{settings:{maxBytes:40*1024*1024},audio:()=>mp3StreamResponse(40*1024*1024+1)});
 await over40.client.create(parameters,{requestId:id,route});await over40.client.poll(id);
 await assert.rejects(over40.client.download(id),/单首音频超过 40 MiB 保存上限，已保留原平台任务，不重新生成/);
 assert.equal(over40.client.inspect(id).state,'ready');
 assert.equal((await readdir(join(over40.options.dataDir,'media/outgoing/songs'))).some(n=>n.endsWith('.part')),false);
});

test('independent readers cache one score without racing temporary files or rewriting the song receipt',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 const record=f.client.inspect(id);record.state='saved';record.delivery={state:'confirmed',messageId:'original-ack'};f.client.save(record);
 const before=await readFile(join(f.options.dataDir,'media/song-requests',id+'.json'),'utf8');
 const score='X:1\nT:\nM:4/4\nL:1/16\nQ:1/4=96\nV: Vocal clef=treble name="Vocal Melody" snm="Vocal"\nV: Ins clef=treble name="Ins Melody" snm="Inst."\nK:C\n% verse\nV: Vocal\nC4E4G4c4|\nV: Ins\nZ|\n';
 let reads=0;
 const fetchImpl=async(url,request)=>{assert.equal(request.method,'GET');assert.ok(url.endsWith('/score.abc'));reads++;return new Response(score);};
 const one=createSongClient(f.options,{fetchImpl}),two=createSongClient(f.options,{fetchImpl});
 assert.deepEqual(await Promise.all([one.score(id),two.score(id)]),[score,score]);
 assert.equal(await readFile(join(f.options.dataDir,'media/song-requests',id+'.json'),'utf8'),before);
 assert.equal(one.scoreDetails(id).notes,4);assert.equal(reads,1);
});

test('legacy accepted parameters remain recoverable without applying new draft rules or creating a second job',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 const old=f.client.inspect(id);
 old.parameters={...old.parameters,style:'旧版中文曲风',lyrics:Array(16).fill('旧版已经受理的歌词').join('\n')};
 old.composition={abc:'X:1\nK:C\nCDEF|',melodyMode:'whole'};
 old.fingerprint=hash([old.parameters,old.composition]);f.client.save(old);
 const before=await readFile(join(f.options.dataDir,'media/song-requests',id+'.json'),'utf8');
 const reopened=createSongClient(f.options,{fetchImpl:f.fetchImpl});
 const same=await reopened.create(old.parameters,{requestId:id,route,material:old.composition});
 assert.equal(same.jobId,old.jobId);assert.equal(f.requests.length,1);
 assert.equal(await readFile(join(f.options.dataDir,'media/song-requests',id+'.json'),'utf8'),before);
});

test('a delayed poll preserves tags and confirmed delivery written from another snapshot',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 let release,entered;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 const polling=createSongClient(f.options,{fetchImpl:async()=>{entered();await gate;return Response.json({status:'running'});}});
 const pending=polling.poll(id);await started;
 const latest=f.client.inspect(id);latest.tags=['主人确认'];latest.delivery={state:'confirmed',messageId:'ack'};f.client.save(latest);
 release();await pending;
 assert.deepEqual(f.client.inspect(id).tags,['主人确认']);assert.equal(f.client.inspect(id).delivery.messageId,'ack');
});

test('download completion preserves independently confirmed exports and tags',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});await f.client.poll(id);
 let release,entered;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 const downloading=createSongClient(f.options,{fetchImpl:async url=>{
  if(url.endsWith('/audio.mp3')){entered();await gate;return new Response(audio);}
  return Response.json({status:'succeeded'});
 }});
 const pending=downloading.download(id);await started;
 const latest=f.client.inspect(id);latest.tags=['保留'];latest.exports={lyrics:{state:'confirmed',messageId:'export-ack'}};f.client.save(latest);
 release();const saved=await pending;assert.equal(saved.state,'saved');assert.deepEqual(saved.tags,['保留']);assert.equal(saved.exports.lyrics.messageId,'export-ack');
});

test('object truncated flags evaluate false when all branches are false and stale pending recovery refreshes immediately',async t=>{
 const f=await fixture(t);await f.client.create(parameters,{requestId:id,route});
 const record=f.client.inspect(id);
 record.state='ready';record.mp3Status='pending';record.downloadPath='/api/jobs/song-job-1/audio.mp3';
 record.pollingHeld=true;record.error='等待平台 MP3 转码超时，已保留原平台任务，请稍后重试或恢复';
 f.client.save(record);
 const delays=[];
 const recovered=createSongClient(f.options,{
  sleep:async ms=>{delays.push(ms);},
  fetchImpl:async url=>url.endsWith('/audio.mp3')
   ? new Response(audio)
   : Response.json({status:'succeeded',mp3_status:'ready',mp3_url:'/api/jobs/song-job-1/audio.mp3',truncated:{abc:false,semantic:false},duration_seconds:2})
 });
 const saved=await recovered.download(id);
 assert.equal(saved.state,'saved');assert.equal(saved.truncated,false);assert.deepEqual(delays,[]);

 const t2=await fixture(t);await t2.client.create(parameters,{requestId:id,route});
 const c2=createSongClient(t2.options,{fetchImpl:async()=>Response.json({status:'succeeded',truncated:{abc:false,semantic:true}})});
 const polled=await c2.poll(id);
 assert.equal(polled.truncated,true);
});
