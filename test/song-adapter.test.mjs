import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createSongAdapter} from '../src/song-adapter.mjs';
import {createSongStudio} from '../src/song-studio.mjs';
import {createSongClient} from '../src/song-client.mjs';
import {createMediaSender} from '../src/media-delivery.mjs';
import {ownerScope,hash} from '../src/routing.mjs';
import {LEGACY_DEFAULT_SONG_MAX_BYTES} from '../src/runtime-upgrade.mjs';
import {OneBotError} from '../vendor/aurabot/src/onebot/client.js';

const cc={channel:'clawchat',account:'agent',sender:'owner',conversation:'dm',kind:'private'};
const qq={channel:'qq',account:'bot',sender:'1',conversation:'1',kind:'private'};
const args={title:'小鱼晚安',lyrics:'[Verse]\n小鱼在月光里游动',style:'soft female vocal, gentle pop'};
const mp3Header=Buffer.from([0x49,0x44,0x33,0x03,0x00,0x00,0x00,0x00,0x00,0x00,0xff,0xfb,0x90,0x00]);
const mp3Audio=Buffer.concat([mp3Header,Buffer.from(' fixture mp3 audio')]);
function actor(id,text,{channel='clawchat',source,previous=[]}={}){
 const sessionId=channel==='qq'?'qq-session':'cc-session',callId='call-'+id;
 const origin=source??(channel==='qq'?{kind:'aurabot',humanText:text,speaker:{role:'owner',chat:'private'}}:{kind:'user',connectInputId:id});
 const events=[...previous,{type:'user/message',data:{message:{id:'user-'+id,source:origin,content:[{type:'text',text}]}}},{type:'assistant/message',data:{message:{id:'assistant-'+id,content:[{type:'tool-call',id:callId}]}}}];
 return {callId,agent:{id:sessionId,session:{seq:events.length-1,eventAt:i=>events[i]}}};
}
async function fixture(t,{uncertain=false}={}){
 const root=await mkdtemp(join(tmpdir(),'whalenest-song-adapter-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const provider=join(root,'provider.json');await writeFile(provider,JSON.stringify({models:{providers:{clawling:{baseUrl:'https://song.fixture.invalid/v1',apiKey:'key'}}}}));
 const options={instanceId:'songs',dataDir:root,cwd:root,owners:[cc,qq],qq:{enabled:true},clawchat:{route:cc},singing:{enabled:true,providerConfigPath:provider}},cfg={ownerQQ:'1',enabled:true,dryRun:false};
 const counts={posts:0,downloads:0,sends:0,notes:0,qqSends:0};let factory;
 const client=createSongClient(options,{fetchImpl:async(url,o)=>{if(o.method==='POST'){counts.posts++;return Response.json({id:'job-1'});}if(url.endsWith('/audio.mp3')){counts.downloads++;return new Response(mp3Audio);}return Response.json({status:'succeeded',mp3_url:'/api/jobs/job-1/audio.mp3',mp3_status:'ready',duration_seconds:3.5});}});
 const native={onebot:{state:'connected'},hub:{turnSendersAllOwner:()=>true,sendSegments:async(_chat,segments)=>{assert.ok(segments[0].data.file.startsWith('base64://'),'Remote QQ gateways must receive bytes, not a local server path');counts.qqSends++;return {message_id:'qq-ack'};}}};
 const sent=[];
 const deps={getConfig:()=>cfg,getNative:()=>native,getRoute:id=>id==='qq-session'?qq:cc,client,
  senderFor:(route,sid)=>({send:async input=>{assert.equal(client.list()[0].state,'saved');assert.ok((await readFile(input.filePath)).length);counts.sends++;sent.push({route,sid,input});return uncertain?{state:'uncertain',requestId:'media-held'}:{state:'confirmed',requestId:'media-'+input.requestId,messageId:'cc-ack',kind:'audio'};},check:async()=>({state:'uncertain',requestId:'media-held'})})};
 const adapter=createSongAdapter(options,deps);t.after(()=>adapter.close());
 const api={tool(fn){factory=fn;},lazy:name=>name==='mood'?{nudge(){}}:{addEvent:()=>counts.notes++},emit(){},rule(){},onDispose(){},log:{warn(){}}};adapter.module().setup(api);
 const tool=()=>factory({chat:{kind:'private',userId:'1'},level:'full',sessionId:'cc-session'});
 return {root,options,deps,api,adapter,client,counts,sent,tool};
}
test('one song is submitted per real user turn, saved before original-route delivery, and shared across platforms/restart',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','请给我唱一首晚安的歌'));assert.equal(first.state,'queued');
 await f.adapter.advance(first.operationId);assert.equal(f.counts.posts,1);assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,1);assert.equal(f.sent[0].route.channel,'clawchat');assert.equal(f.sent[0].input.allowFileFallback,undefined);assert.equal(f.sent[0].input.duration,3500);assert.ok(f.sent[0].input.filePath.endsWith('.mp3'));
 const repeat=await f.tool().execute(args,actor('song','请给我唱一首晚安的歌'));assert.equal(repeat.operationId,first.operationId);await f.adapter.advance(first.operationId);assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,1);
 await f.adapter.close();const restarted=createSongAdapter(f.options,f.deps);t.after(()=>restarted.close());restarted.module().setup(f.api);
 const listed=await restarted.managementTool(qq,'qq-session').execute({action:'list'},actor('list','查看歌曲',{channel:'qq'}));assert.equal(listed.items.length,1);assert.equal(listed.items[0].operationId,first.operationId);
 await restarted.managementTool(qq,'qq-session').execute({action:'send',operationId:first.operationId},actor('qq-send','请把这首歌发给我',{channel:'qq'}));assert.equal(f.counts.qqSends,1);
 await restarted.managementTool(qq,'qq-session').execute({action:'send',operationId:first.operationId},actor('qq-send','请把这首歌发给我',{channel:'qq'}));assert.equal(f.counts.qqSends,1);assert.equal(f.counts.posts,1);
 const record=f.client.inspect(first.operationId);record.error='old download timeout';f.client.save(record);
 const status=await restarted.managementTool(cc,'cc-session').execute({action:'status',operationId:first.operationId},actor('status','查询歌曲状态'));assert.equal(status.message,undefined,'An old download error must not hide a confirmed song');
});
test('scheduled tasks and unlinked owners cannot generate songs',async t=>{
 const f=await fixture(t);
 for(const [i,text,source]of [['schedule','请唱一首歌',{kind:'schedule'}],['qq-task','请唱一首歌',{kind:'aurabot',taskId:'automatic',speaker:{role:'owner',chat:'private'}}]])
  assert.equal((await f.tool().execute(args,actor(i,text,{source}))).ok,false,i);
 assert.equal((await f.adapter.managementTool({...cc,sender:'stranger'},'cc-session').execute({action:'list'},actor('stranger','查看歌曲'))).ok,false);
 assert.equal(f.counts.posts,0);
});
test('parallel different requests are serialized before any paid call',async t=>{
 const f=await fixture(t),results=await Promise.all([f.tool().execute(args,actor('one','请唱一首歌')),f.tool().execute(args,actor('two','请唱一首歌'))]);
 assert.equal(results.filter(r=>r.ok).length,1);assert.equal(f.counts.posts,1);
});
test('manual recovery saves without auto-sending, then an explicit resend uses the existing song',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','请写一首晚安歌'));
 const recovered=await f.adapter.managementTool(cc,'cc-session').execute({action:'recover',operationId:first.operationId},actor('recover','恢复已有歌曲'));assert.equal(recovered.saved,true);assert.equal(f.counts.sends,0);
 await f.adapter.tick();assert.equal(f.counts.sends,0);
 await f.adapter.managementTool(cc,'cc-session').execute({action:'send',operationId:first.operationId},actor('send','请发送已有歌曲'));assert.equal(f.counts.posts,1);assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,1);
 await f.adapter.managementTool(cc,'cc-session').execute({action:'send',operationId:first.operationId},actor('send','请发送已有歌曲'));assert.equal(f.counts.sends,1);
});
test('unknown delivery is checked rather than resent; self-tests never add fictional shared memories',async t=>{
 const f=await fixture(t,{uncertain:true}),first=await f.tool().execute(args,actor('song','运维自测，请唱一首晚安歌'));await f.adapter.advance(first.operationId);
 assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,0);await f.adapter.managementTool(cc,'cc-session').execute({action:'send',operationId:first.operationId},actor('retry','请发送已有歌曲'));
 assert.equal(f.counts.sends,1);assert.equal(f.counts.posts,1);
});
test('confirmed ClawChat audio can share the original private song page and QQ remains audio-only',async t=>{
 const f=await fixture(t),notices=new Map();await f.adapter.close();
 f.options.singing.playback={enabled:true};
 await writeFile(join(f.root,'song-liveware.json'),JSON.stringify({binding:cc.account,owner:cc.sender,url:'https://app-test.apps.clawling.io/'}));
 const adapter=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.set(n.id,n)});t.after(()=>adapter.close());adapter.module().setup(f.api);
 const song=await adapter.create(args,{sessionId:'cc-session'},actor('song','请唱一首歌'));
 await adapter.advance(song.operationId);await adapter.advance(song.operationId);
 assert.equal(f.counts.sends,1);assert.equal(notices.size,1);
 assert.match([...notices.values()][0].replyNotice.appendix,new RegExp('/song/'+song.operationId+'$'));
 await adapter.managementTool(cc,'cc-session').execute({action:'open',operationId:song.operationId},actor('open','我想看谱'));
 await adapter.managementTool(cc,'cc-session').execute({action:'open',operationId:song.operationId},actor('open','我想看谱'));
 assert.equal(f.counts.sends,1);assert.equal(notices.size,2);
 await adapter.managementTool(qq,'qq-session').execute({action:'send',operationId:song.operationId},actor('send','请重发这首歌',{channel:'qq'}));
 assert.equal(f.counts.qqSends,1);assert.equal(notices.size,2);assert.equal(f.counts.posts,1);
});
test('an interrupted submission is retained as uncertain on restart without a new create',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','请唱一首歌'));const record=f.client.inspect(first.operationId);delete record.jobId;record.state='submitting';f.client.save(record);
 await f.adapter.close();const restarted=createSongAdapter(f.options,f.deps);t.after(()=>restarted.close());restarted.module().setup(f.api);await restarted.tick();
 assert.equal(f.client.inspect(first.operationId).state,'uncertain');assert.equal(f.counts.posts,1);assert.equal(f.counts.sends,0);
});
test('QQ falls back to a file only after the original gateway classifier proves the voice was rejected',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','请唱一首歌'));await f.adapter.advance(first.operationId);const n=f.deps.getNative();let files=0;
 n.hub.sendSegments=async()=>{throw new OneBotError('send_private_msg',{status:'failed',retcode:100,message:'upload rejected'});};
 n.onebot.call=async(action,params,settings)=>{assert.equal(action,'upload_private_file');assert.equal(settings.retries,0);assert.ok(params.file.startsWith('base64://'));files++;return {};};
 const result=await f.adapter.managementTool(qq,'qq-session').execute({action:'send',operationId:first.operationId},actor('qq-file','请发送已有歌曲',{channel:'qq'}));
 assert.equal(result.state,'confirmed');assert.equal(result.kind,'file');assert.equal(result.messageId,undefined);assert.equal(result.acknowledgement,'qq-file-upload');assert.equal(files,1);
});
test('async failures queue one stable original-route notice and hold repeated downloads',async t=>{
 const f=await fixture(t),notices=new Map();await f.adapter.close();
 const restarted=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.set(n.id,n)});t.after(()=>restarted.close());restarted.module().setup(f.api);
 const first=await restarted.create(args,{sessionId:'cc-session'},actor('song','请唱一首歌'));const poll=f.client.poll;f.client.poll=async()=>{throw Error('temporary service failure');};
 await restarted.advance(first.operationId);assert.equal(notices.size,1);assert.equal([...notices.values()][0].route.conversation,'dm');assert.equal(f.client.inspect(first.operationId).pollingHeld,true);
 await restarted.tick();assert.equal(notices.size,1);f.client.poll=poll;
 await restarted.managementTool(cc,'cc-session').execute({action:'recover',operationId:first.operationId},actor('recover','恢复已有歌曲'));assert.equal(f.client.inspect(first.operationId).state,'saved');assert.equal(f.counts.posts,1);assert.equal(f.counts.sends,0);
});

test('model-selected singing accepts a confirmation after lyrics without sentence keyword gates',async t=>{
 for(const text of ['唱吧','好呀']){
  const f=await fixture(t);
  const result=await f.tool().execute(args,actor('confirmation',text));
  assert.equal(result.state,'queued');assert.equal(f.counts.posts,1);
 }
});

test('concurrent QQ sends in one turn retain one confirmed receipt',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','唱吧'));await f.adapter.advance(first.operationId);
 const tool=f.adapter.managementTool(qq,'qq-session'),input={action:'send',operationId:first.operationId};
 const results=await Promise.all([tool.execute(input,actor('same','好呀',{channel:'qq'})),tool.execute(input,actor('same','好呀',{channel:'qq'}))]);
 assert.equal(f.counts.qqSends,1);assert.ok(results.every(r=>r.state==='confirmed'));assert.equal(f.client.inspect(first.operationId).delivery.messageId,'qq-ack');
});

test('tick and status/list reconcile saved uncertain ClawChat receipts without resending',async t=>{
 for(const action of ['tick','status','list']){
  const f=await fixture(t,{uncertain:true}),notices=[];await f.adapter.close();
  f.options.singing.playback={enabled:true};await writeFile(join(f.root,'song-liveware.json'),JSON.stringify({binding:cc.account,owner:cc.sender,url:'https://app-test.apps.clawling.io/'}));
  const adapter=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.push(n)});t.after(()=>adapter.close());adapter.module().setup(f.api);
  const first=await adapter.create(args,{sessionId:'cc-session'},actor('song','唱吧'));await adapter.advance(first.operationId);
  const held=f.client.inspect(first.operationId);held.pollingHeld=true;held.delivery.operationRequestId='song-resend:previous';f.client.save(held);
  f.deps.senderFor=()=>({check:async()=>({state:'confirmed',messageId:'late-ack'})});
  // The injected transport changes its remote receipt after the initial send.
  await adapter.close();const resumed=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.push(n)});t.after(()=>resumed.close());resumed.module().setup(f.api);
  if(action==='tick')await resumed.tick();else await Promise.all([1,2].map(()=>resumed.managementTool(cc,'cc-session').execute({action,operationId:first.operationId},actor('query','状态'))));
  assert.equal(f.client.inspect(first.operationId).delivery.state,'confirmed');assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,1);
  assert.equal(notices.filter(n=>n.replyNotice.kind==='song:playback').length,1);
 }
});

test('an archived running project finishes on disk without automatic delivery',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','唱吧'));
 const studio=createSongStudio(f.root,()=>f.client.list());
 assert.ok(await studio.mutate('/api/delete',new URLSearchParams({op:'project',project:first.operationId}),'owner',true));
 await f.adapter.advance(first.operationId);
 const saved=f.client.inspect(first.operationId);assert.equal(saved.state,'saved');assert.ok(await readFile(saved.artifact.path));
 assert.equal(f.counts.sends,0);assert.equal(f.counts.notes,0);
 const result=await f.adapter.managementTool(cc,'cc-session').execute({action:'list'},actor('list','查看'));
 assert.deepEqual(result.items,[]);
});

test('interrupted ClawChat sends recover business placeholders through checkRequest after restart',async t=>{
 for(const action of ['tick','status','list'])for(const resend of [false,true]){
  const f=await fixture(t),notices=[],business=[],mediaId='whalenest-media-'+'a'.repeat(64);let sends=0,checks=0,requestChecks=0;
  await f.adapter.close();f.options.singing.playback={enabled:true};
  await writeFile(join(f.root,'song-liveware.json'),JSON.stringify({binding:cc.account,owner:cc.sender,url:'https://app-test.apps.clawling.io/'}));
  const deps={...f.deps,queueNotice:n=>notices.push(n),senderFor:()=>({
   send:async input=>{sends++;business.push(input.requestId);throw Error('interrupted after media intent');},
   check:async id=>{checks++;assert.match(id,/^whalenest-media-[a-f0-9]{64}$/);return {state:'confirmed',requestId:id,messageId:'ack'};},
   checkRequest:async id=>{requestChecks++;assert.equal(id,business[0]);return {state:'confirmed',requestId:mediaId,messageId:'ack'};},
  })};
  let adapter=createSongAdapter(f.options,deps);adapter.module().setup(f.api);
  const first=await adapter.create(args,{sessionId:'cc-session'},actor('song','唱吧'));
  await adapter.advance(first.operationId,{deliver:!resend});
  if(resend)await adapter.managementTool(cc,'cc-session').execute({action:'send',operationId:first.operationId},actor('resend','发来'));
  assert.equal(f.client.inspect(first.operationId).delivery.requestId,business[0]);
  await adapter.close();adapter=createSongAdapter(f.options,deps);t.after(()=>adapter.close());adapter.module().setup(f.api);
  for(let i=0;i<2;i++){
   if(action==='tick')await adapter.tick();else assert.equal((await adapter.managementTool(cc,'cc-session').execute({action,operationId:first.operationId},actor('query','状态'))).ok,true);
  }
  assert.equal(f.client.inspect(first.operationId).delivery.state,'confirmed',action+' resend='+resend);
  assert.equal(sends,1);assert.equal(checks,0);assert.equal(requestChecks,1);assert.equal(f.counts.notes,1);
  assert.equal(notices.filter(n=>n.replyNotice.kind==='song:playback').length,1);
 }
});

test('unresolved or broken old receipts cannot starve queued running or ready songs and can confirm later',async t=>{
 for(const failure of ['pending-false','throw'])for(const stage of ['queued','running','ready']){
  const f=await fixture(t),notices=[],mediaId='whalenest-media-'+'b'.repeat(64);let confirmed=false,checks=0;
  await f.adapter.close();f.options.singing.playback={enabled:true};
  await writeFile(join(f.root,'song-liveware.json'),JSON.stringify({binding:cc.account,owner:cc.sender,url:'https://app-test.apps.clawling.io/'}));
  const sender=f.deps.senderFor;
  const adapter=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.push(n),senderFor:(...where)=>({
   ...sender(...where),send:async input=>input.requestId.includes(old.operationId)?{state:'uncertain',requestId:mediaId}:sender(...where).send(input),
   check:async id=>{assert.equal(id,mediaId);checks++;if(confirmed)return {state:'confirmed',requestId:id,messageId:'late-ack'};
    if(failure==='throw')throw Error('Unknown media receipt');return {state:'uncertain',requestId:id,pending:false};},
  })});t.after(()=>adapter.close());adapter.module().setup(f.api);
  const old=await adapter.create(args,{sessionId:'cc-session'},actor('old','唱吧'));await adapter.advance(old.operationId);
  const oldest=f.client.inspect(old.operationId);oldest.createdAt=new Date(Date.now()-60000).toISOString();oldest.pollingHeld=true;oldest.deliveryHeld=true;f.client.save(oldest);
  const next=await adapter.create(args,{sessionId:'cc-session'},actor('next','好呀'));
  const record=f.client.inspect(next.operationId);record.state=stage;f.client.save(record);
  for(let i=0;i<3;i++)await adapter.tick();
  assert.equal(f.client.inspect(next.operationId).state,'saved',failure+' '+stage);
  assert.equal(f.counts.downloads,2);assert.equal(f.counts.sends,1);assert.ok(checks>0);
  confirmed=true;for(let i=0;i<3;i++)await adapter.tick();
  assert.equal(f.client.inspect(old.operationId).delivery.state,'confirmed');assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,2);
  assert.equal(notices.filter(n=>n.replyNotice.kind==='song:playback').length,2);
 }
});

test('list and status retain readable song state when one receipt check throws',async t=>{
 for(const action of ['list','status']){
  const f=await fixture(t),notices=[],mediaId='whalenest-media-'+'c'.repeat(64);let confirmed=false;
  await f.adapter.close();f.options.singing.playback={enabled:true};
  await writeFile(join(f.root,'song-liveware.json'),JSON.stringify({binding:cc.account,owner:cc.sender,url:'https://app-test.apps.clawling.io/'}));
  const sender=f.deps.senderFor;
  const adapter=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.push(n),senderFor:(...where)=>({
   ...sender(...where),send:async input=>input.requestId.includes(old.operationId)?{state:'uncertain',requestId:mediaId}:sender(...where).send(input),
   check:async id=>{assert.match(id,/^whalenest-media-[a-f0-9]{64}$/);if(!confirmed)throw Error('Unknown media receipt');return {state:'confirmed',requestId:id,messageId:'late'};},
  })});t.after(()=>adapter.close());adapter.module().setup(f.api);
  const old=await adapter.create(args,{sessionId:'cc-session'},actor('old','唱吧'));await adapter.advance(old.operationId);
  const next=await adapter.create(args,{sessionId:'cc-session'},actor('new','好呀'));await adapter.advance(next.operationId);
  const tool=adapter.managementTool(cc,'cc-session'),query={action,operationId:old.operationId};
  const result=await tool.execute(query,actor('query','状态'));assert.equal(result.ok,true);
  if(action==='list'){
   assert.equal(result.items.length,2);assert.equal(result.items.find(r=>r.operationId===next.operationId).delivery.state,'confirmed');
   assert.equal(result.items.find(r=>r.operationId===old.operationId).state,'saved');
  }else {assert.equal(result.state,'saved');assert.equal(result.delivery.state,'uncertain');}
  assert.equal(f.client.inspect(old.operationId).delivery.requestId,mediaId);assert.equal(f.counts.sends,1);
  confirmed=true;await tool.execute(query,actor('later','状态'));await tool.execute(query,actor('again','状态'));
  assert.equal(f.client.inspect(old.operationId).delivery.state,'confirmed');assert.equal(f.counts.sends,1);assert.equal(f.counts.notes,2);
  assert.equal(notices.filter(n=>n.replyNotice.kind==='song:playback').length,2);
 }
});

test('companion_songs recover migrates legacy cached WAV path to MP3 without reposting and preserves historical saved WAV/FLAC resends',async t=>{
 const f=await fixture(t),first=await f.tool().execute(args,actor('song','请写一首晚安歌'));
 const stale=f.client.inspect(first.operationId);
 stale.state='ready';stale.downloadPath='/api/jobs/job-1/audio.wav';stale.error='歌曲超过本实例保存上限，已保留原平台任务，不重新生成';stale.pollingHeld=true;
 f.client.save(stale);
 const recovered=await f.adapter.managementTool(cc,'cc-session').execute({action:'recover',operationId:first.operationId},actor('recover','恢复已有歌曲'));
 assert.equal(recovered.saved,true);assert.equal(recovered.state,'saved');
 const saved=f.client.inspect(first.operationId);
 assert.equal(saved.artifact.mime,'audio/mpeg');assert.ok(saved.artifact.path.endsWith('.mp3'));
 assert.equal(f.counts.posts,1);assert.equal(f.counts.downloads,1);assert.equal(f.counts.sends,0);
 // Repeat recover reuses the saved file without re-downloading
 await f.adapter.managementTool(cc,'cc-session').execute({action:'recover',operationId:first.operationId},actor('recover2','再次恢复'));
 assert.equal(f.counts.downloads,1);

 // Historical saved WAV and FLAC resend intact via ClawChat and QQ file fallback
 const songsDir=join(f.root,'media/outgoing/songs');await mkdir(songsDir,{recursive:true});
 const qqFiles=[];const native=f.deps.getNative();
 native.hub.sendSegments=async()=>{throw new OneBotError('send_private_msg',{status:'failed',retcode:100,message:'upload rejected'});};
 native.onebot.call=async(_action,params)=>{qqFiles.push(params.name);return {};};
 for(const [ext,mime,bytes] of [['wav','audio/wav',await readFile(new URL('./fixtures/media/audio.wav',import.meta.url))],['flac','audio/flac',Buffer.from('fLaC historical song')]]){
  const histId='whalenest-song-'+hash('historical-'+ext),histPath=join(songsDir,histId+'.'+ext);
  await writeFile(histPath,bytes);
  f.client.save({schema:1,scope:ownerScope(f.options),requestId:histId,jobId:'hist-'+ext,origin:'https://song.fixture.invalid',state:'saved',
   parameters:args,route:cc,sessionId:'cc-session',createdAt:new Date().toISOString(),
   artifact:{path:histPath,size:bytes.length,mime,sha256:createHash('sha256').update(bytes).digest('hex')}});
  const ccRes=await f.adapter.managementTool(cc,'cc-session').execute({action:'send',operationId:histId},actor('cc-'+ext,'发来'));
  assert.equal(ccRes.state,'confirmed');
  const lastSent=f.sent.at(-1);assert.equal(lastSent.input.filePath,histPath);
  assert.equal(lastSent.input.allowFileFallback,ext==='flac'?true:undefined);
  const qqRes=await f.adapter.managementTool(qq,'qq-session').execute({action:'send',operationId:histId},actor('qq-'+ext,'发来',{channel:'qq'}));
  assert.equal(qqRes.state,'confirmed');assert.equal(qqRes.kind,'file');
  assert.equal(f.client.inspect(histId).artifact.mime,mime);
 }
 assert.deepEqual(qqFiles,[args.title+'.wav',args.title+'.flac']);
});

test('default song senderFor allows 33 MiB MP3 under default and legacy 32 MiB singing config while ordinary media stays at 16 MiB',async t=>{
 for(const maxBytes of [undefined,LEGACY_DEFAULT_SONG_MAX_BYTES]){
  const root=await mkdtemp(join(tmpdir(),'whalenest-song-50mib-send-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const connectBin=join(root,'fake-connect.mjs');
  await writeFile(connectBin,`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '__clawnest-state') {
  console.log(JSON.stringify({ userId: 'agent', ownerId: 'owner', conversationId: 'dm', connected: true }));
} else if (args[0] === 'plugin') {
  console.log(JSON.stringify({ running: null }));
} else {
  console.log(JSON.stringify({ status: 'succeeded', result: { sent: true, messageId: 'msg-33mib' } }));
}
`);
  await chmod(connectBin,0o755);
  const provider=join(root,'provider.json');
  await writeFile(provider,JSON.stringify({models:{providers:{clawling:{baseUrl:'https://song.fixture.invalid/v1',apiKey:'key'}}}}));
  const options={instanceId:'songs-50mib',dataDir:root,cwd:root,owners:[cc],clawchat:{route:cc,delivery:{connectBin,configPath:join(root,'connect.json'),mediaEnabled:true}},
   singing:{enabled:true,providerConfigPath:provider,...(maxBytes!==undefined?{maxBytes}:{})}};
  const size33MiB=33*1024*1024;
  const fill=Buffer.alloc(1024*1024,0x55);
  const client=createSongClient(options,{fetchImpl:async(url,o)=>{
   if(o.method==='POST')return Response.json({id:'job-33mib'});
   if(url.endsWith('/audio.mp3')){
    let sent=0;
    return new Response(new ReadableStream({
     pull(ctrl){
      if(sent>=size33MiB){ctrl.close();return;}
      if(sent===0){const first=Buffer.alloc(1024*1024,0x55);mp3Header.copy(first);sent+=first.length;ctrl.enqueue(first);}
      else{sent+=fill.length;ctrl.enqueue(fill);}
     }
    }),{headers:{'content-type':'audio/mpeg'}});
   }
   return Response.json({status:'succeeded',mp3_url:'/api/jobs/job-33mib/audio.mp3',mp3_status:'ready',duration_seconds:180});
  }});
  const cfg={ownerQQ:'1',enabled:true,dryRun:false};
  const adapter=createSongAdapter(options,{getConfig:()=>cfg,getNative:()=>({onebot:{state:'connected'},hub:{turnSendersAllOwner:()=>true}}),getRoute:()=>cc,client});
  t.after(()=>adapter.close());
  adapter.module().setup({tool(){},lazy:()=>({nudge(){},addEvent(){}}),emit(){},rule(){},onDispose(){},log:{warn(){}}});
  const created=await adapter.create(args,{sessionId:'cc-session'},actor('big','请唱一首长歌'));
  await adapter.advance(created.operationId);
  const saved=client.inspect(created.operationId);
  assert.equal(saved.state,'saved');
  assert.equal(saved.artifact.size,size33MiB);
  assert.equal(saved.artifact.mime,'audio/mpeg');
  assert.equal(saved.delivery?.state,'confirmed',saved.error||saved.delivery?.error);
  // Verify ordinary media sender remains capped at 16 MiB
  const regularSender=createMediaSender(options,cc,{sessionId:'regular-session'});
  await assert.rejects(regularSender.send({filePath:saved.artifact.path,requestId:'regular-over-16mib'}),/超过限制/);
 }
});

test('P0-6: temporary QQ disconnect does not set permanent deliveryHeld and delivers after reconnect; unbound QQ stops QQ delivery and falls back to ClawChat',async t=>{
 const f=await fixture(t),notices=[];await f.adapter.close();
 const native=f.deps.getNative();
 const adapter=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.push(n)});t.after(()=>adapter.close());adapter.module().setup(f.api);
 const created=await adapter.create(args,{sessionId:'qq-session'},actor('qq-offline','请唱一首晚安歌',{channel:'qq'}));
 // QQ disconnects before delivery
 native.onebot.state='disconnected';
 await adapter.advance(created.operationId);
 const waiting=f.client.inspect(created.operationId);
 assert.equal(waiting.state,'saved');
 assert.ok(!waiting.deliveryHeld,'Temporary QQ disconnect must not set permanent deliveryHeld');
 assert.equal(f.counts.qqSends,0);
 // QQ reconnects -> tick automatically delivers to QQ
 native.onebot.state='connected';
 await adapter.tick();
 const delivered=f.client.inspect(created.operationId);
 assert.equal(delivered.delivery?.state,'confirmed');
 assert.equal(delivered.delivery?.route?.channel,'qq');
 assert.equal(f.counts.qqSends,1);

 // Unbound QQ stops QQ delivery and falls back to verified ClawChat owner
 const created2=await adapter.create(args,{sessionId:'qq-session'},actor('qq-unbound','再唱一首',{channel:'qq'}));
 f.options.owners=[cc];
 f.options.qq.enabled=false;
 await adapter.advance(created2.operationId);
 const fallback=f.client.inspect(created2.operationId);
 assert.equal(fallback.state,'saved');
 assert.equal(f.counts.qqSends,1,'Unbound QQ must not receive song');
 assert.equal(fallback.delivery?.state,'confirmed');
 assert.equal(fallback.delivery?.route?.channel,'clawchat');
 assert.equal(f.counts.sends,1);
});

test('P1-3: QQ sing_song and companion_songs omit 8898 page URL while ClawChat retains it, and QQ guidance omits 8898 link instruction',async t=>{
 const {songGuide,songGuideForQQ}=await import('../src/song-guidance.mjs');
 assert.match(songGuide,/完整 URL 单独放一行/);
 assert.ok(!songGuideForQQ.includes('完整 URL 单独放一行'),'QQ song guide must not instruct pasting 8898 URL');
 assert.match(songGuideForQQ,/ClawChat/);

 const f=await fixture(t);await f.adapter.close();
 f.options.singing.playback={enabled:true};
 await writeFile(join(f.root,'song-liveware.json'),JSON.stringify({binding:cc.account,owner:cc.sender,url:'https://app-test.apps.clawling.io/'}));
 const rules=[];
 const adapter=createSongAdapter(f.options,f.deps);t.after(()=>adapter.close());
 adapter.module().setup({...f.api,rule:fn=>rules.push(fn)});
 assert.equal(rules.length,1);
 const qqRuleText=rules[0]('private').join('\n');
 assert.ok(!qqRuleText.includes('完整 URL 单独放一行'),'Module rule for QQ must use QQ-safe song guidance');

 const qqCreated=await adapter.create(args,{sessionId:'qq-session'},actor('qq-song','唱首歌',{channel:'qq'}));
 assert.equal(qqCreated.page,null,'QQ create must suppress private 8898 page URL');
 const qqList=await adapter.managementTool(qq,'qq-session').execute({action:'list'},actor('qq-list','列表',{channel:'qq'}));
 assert.equal(qqList.items[0].page,null,'QQ list must suppress private 8898 page URL');
 const qqStatus=await adapter.managementTool(qq,'qq-session').execute({action:'status',operationId:qqCreated.operationId},actor('qq-status','状态',{channel:'qq'}));
 assert.equal(qqStatus.page,null,'QQ status must suppress private 8898 page URL');
 const qqInspect=await adapter.managementTool(qq,'qq-session').execute({action:'inspect',operationId:qqCreated.operationId},actor('qq-inspect','详情',{channel:'qq'}));
 assert.equal(qqInspect.page,null,'QQ inspect must suppress private 8898 page URL');

 const ccStatus=await adapter.managementTool(cc,'cc-session').execute({action:'status',operationId:qqCreated.operationId},actor('cc-status','状态'));
 assert.match(ccStatus.page,/^https:\/\/app-test\.apps\.clawling\.io\/song\//,'ClawChat must retain 8898 page URL');
});

test('P1-4 & P2-14: large QQ song avoids base64 bloat, HTTP 413 falls back to upload_private_file with sanitized filename, cross-route ClawChat send is not blocked by QQ uncertain, and notice ID includes phase',async t=>{
 const f=await fixture(t),notices=[];await f.adapter.close();
 // Configure a low qqBase64MaxBytes threshold to test large-file path mode cleanly
 f.options.singing.qqBase64MaxBytes=8;
 const native=f.deps.getNative();
 const seenSegments=[],seenUploads=[];
 native.hub.sendSegments=async(_chat,segments)=>{
  seenSegments.push(segments[0].data.file);
  throw new OneBotError('send_private_msg',{message:'网关响应无法解析（HTTP 413）'},{uncertain:true});
 };
 native.onebot.call=async(action,params)=>{
  seenUploads.push({action,file:params.file,name:params.name});
  return {};
 };
 const adapter=createSongAdapter(f.options,{...f.deps,queueNotice:n=>notices.push(n)});t.after(()=>adapter.close());adapter.module().setup(f.api);
 const badTitleArgs={...args,title:'../坏/歌:名?*<>"|'};
 const created=await adapter.create(badTitleArgs,{sessionId:'qq-session'},actor('big-qq','唱一首',{channel:'qq'}));
 await adapter.advance(created.operationId);
 assert.equal(seenSegments.length,1);
 assert.ok(!seenSegments[0].startsWith('base64://'),'Large QQ song must not unconditionally encode base64');
 assert.ok(seenSegments[0].startsWith('file://'),'Large QQ song uses local safe file URL');
 assert.equal(seenUploads.length,1,'Non-JSON HTTP 413 must fall back to upload_private_file');
 assert.equal(seenUploads[0].action,'upload_private_file');
 assert.ok(!seenUploads[0].file.startsWith('base64://'),'Large fallback upload must not encode base64');
 assert.ok(!/[<>:"/\\|?*]/.test(seenUploads[0].name),'upload_private_file filename must be sanitized');
 assert.ok(seenUploads[0].name.endsWith('.mp3'));
 assert.equal(f.client.inspect(created.operationId).delivery?.state,'confirmed');

 // Cross-route isolation: QQ uncertain blocks QQ resend, does NOT block ClawChat send
 let uncertainQQCalls=0;
 native.hub.sendSegments=async()=>{uncertainQQCalls++;throw new OneBotError('send_private_msg',{message:'超时'},{uncertain:true});};
 const created2=await adapter.create(args,{sessionId:'qq-session'},actor('qq-uncertain','再来一首',{channel:'qq'}));
 await adapter.advance(created2.operationId);
 assert.equal(f.client.inspect(created2.operationId).delivery?.state,'uncertain');
 assert.equal(uncertainQQCalls,1);
 // Same QQ route still blocked
 const qqRetry=await adapter.managementTool(qq,'qq-session').execute({action:'send',operationId:created2.operationId},actor('qq-retry','重发',{channel:'qq'}));
 assert.equal(qqRetry.state,'uncertain');
 assert.equal(uncertainQQCalls,1,'QQ uncertain must still block duplicate QQ send');
 // ClawChat send is NOT blocked by QQ uncertain
 const ccSend=await adapter.managementTool(cc,'cc-session').execute({action:'send',operationId:created2.operationId},actor('cc-send','发到ClawChat'));
 assert.equal(ccSend.state,'confirmed','ClawChat send must not be deadlocked by QQ uncertain');
 assert.equal(f.counts.sends,1);
 // Going back to QQ still remembers QQ uncertain and blocks duplicate QQ send
 const qqRetryAfterCC=await adapter.managementTool(qq,'qq-session').execute({action:'send',operationId:created2.operationId},actor('qq-retry-2','再发QQ',{channel:'qq'}));
 assert.equal(qqRetryAfterCC.state,'uncertain');
 assert.equal(uncertainQQCalls,1,'QQ uncertain record must remain isolated after ClawChat send');

 // P2-14: notice() ID includes phase so two notices for same requestId+state do not collide
 const unconfirmedNotice=notices.find(n=>n.replyNotice?.kind==='song:send-unconfirmed');
 assert.ok(unconfirmedNotice);
 assert.equal(unconfirmedNotice.id,'whalenest-song-notice-'+hash([created2.operationId,'saved','send-unconfirmed']));
});

test('A2-review: currentRoute safely handles null/undefined getNative() during startup/shutdown as recoverable CHANNEL_UNAVAILABLE',async t=>{
 const f=await fixture(t);
 let nativeAvailable=true;
 const realNative=f.deps.getNative();
 const adapter=createSongAdapter(f.options,{...f.deps,getNative:()=>nativeAvailable?realNative:null});
 t.after(()=>adapter.close());
 adapter.module().setup(f.api);
 const created=await adapter.create(args,{sessionId:'qq-session'},actor('null-native-qq','唱一首',{channel:'qq'}));
 // Simulate shutdown/startup window where getNative() is null while advancing saved QQ song
 nativeAvailable=false;
 const res=await adapter.advance(created.operationId);
 assert.equal(res.state,'saved');
 assert.equal(res.deliveryHeld,undefined,'Recoverable null-native window must not lock deliveryHeld');
 assert.match(res.error,/QQ未连接/);
});

test('P2-3: song-adapter api.rule injects songGuideForQQ only for private chat and never for group or social prompts',async t=>{
 const f=await fixture(t);await f.adapter.close();
 const rules=[];
 const adapter=createSongAdapter(f.options,f.deps);t.after(()=>adapter.close());
 adapter.module().setup({...f.api,rule:fn=>rules.push(fn)});
 assert.equal(rules.length,1);
 assert.equal(rules[0]('private').length,1,'QQ private chat receives songGuideForQQ');
 assert.deepEqual(rules[0]('group'),[],'QQ group prompt must not receive songGuideForQQ');
 assert.deepEqual(rules[0]('social'),[],'QQ social prompt must not receive songGuideForQQ');
});
