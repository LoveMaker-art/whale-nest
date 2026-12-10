import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createCompanionPolicy,budgetedStream} from '../src/companion-policy.mjs';
import {resolveDeliveryTarget,hash,routeKey,senderKey,ownerScope} from '../src/routing.mjs';
import {createSpeakUpAdapter} from '../src/speakup-adapter.mjs';
import {activePendingInvite,canInviteCall,claimCallInvite,peekCallInvite,registerCallInvite} from '../src/proactive-call.mjs';
import {createLifeEvents} from '../src/life-events.mjs';

async function fixture(t,limit=5){
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-speakup-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-11-16T01:00:00Z'),connected=true;
 const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const options={instanceId:'test',dataDir,owners:[cc,qq],clawchat:{route:cc},qq:{enabled:true},activities:{automatic:false,contactEnabled:false,maxDailyBackgroundModelCalls:limit}};
 const now=()=>at,available=r=>r.channel!=='qq'||connected;
 const policy=createCompanionPolicy(options,cc,{now,available});
 return {options,cc,qq,now,policy,available,setTime:v=>at=Date.parse(v),disconnect:()=>connected=false,reconnect:()=>connected=true};
}
test('one target selector keeps manual origin and explicit tasks, verifies identity and never falls back',async t=>{
 const f=await fixture(t);
 assert.equal(resolveDeliveryTarget(f.options,{origin:f.cc,preferred:'qq'}).route.channel,'clawchat');
 assert.equal(resolveDeliveryTarget(f.options,{automatic:true,preferred:'qq'}).route.channel,'qq');
 assert.equal(resolveDeliveryTarget(f.options,{automatic:true,preferred:'qq',explicit:f.cc}).basis,'explicit');
 assert.equal(resolveDeliveryTarget(f.options,{origin:{...f.qq,conversation:'another'}}).reason,'unverified-owner-route');
 f.policy.configure({proactivePlatform:'qq'});assert.equal(f.policy.status().settings.contactEnabled,false);
 f.disconnect();assert.equal(f.policy.target().reason,'channel-unavailable');assert.equal(f.policy.status().settings.proactivePlatform,'qq');
 assert.equal(resolveDeliveryTarget(f.options,{automatic:true,preferred:'qq',available:f.available}).route.channel,'qq');
 assert.ok(f.policy.qqOnboarding());assert.equal(f.policy.qqOnboarding(),null);
 const restored=createCompanionPolicy(f.options,f.cc,{now:f.now,available:f.available});assert.equal(restored.qqOnboarding(),null);
});
test('the original module registers one tick and fires its original greeting without activity material',async t=>{
 const f=await fixture(t);let every=0,dispatches=0,speakup;
 const adapter=createSpeakUpAdapter({},f.options,{policy:f.policy,now:f.now,random:()=>0,
  getConfig:()=>({enabled:false,ownerQQ:'10000001',ownerName:'主人',speakUp:{minIntervalMinutes:1,maxIntervalMinutes:2}}),
  getNative:()=>({}),dispatch:job=>{dispatches++;assert.match(job.prompt,/这次的由头可以是/);assert.ok(!job.prompt.includes('companion_experiences'));f.policy.accept(job.id,'cc','input');return true;}});
 t.after(()=>adapter.dispose());
 const definition=adapter.wrapModule();speakup=definition.setup({config:()=>({}),core:{mutes:{muted:()=>false}},log:{info(){}},use:()=>null,every:()=>every++,route(){}});
 assert.equal(every,1);await speakup.tick();assert.equal(dispatches,0);
 f.policy.configure({contactEnabled:true});f.setTime('2026-11-16T03:01:00Z');f.policy.saveContact({nextAt:f.now()-1});
 await speakup.tick();assert.equal(dispatches,1);assert.equal(f.policy.status().settings.automatic,false);
 assert.equal(f.policy.status().usage.automaticMessages,0,'Original tick does not increment a second counter');
 await speakup.tick();assert.equal(dispatches,1,'An admitted task prevents duplicate candidates');
 f.policy.finish(['input'],{text:'[沉默]',completed:true});assert.equal(f.policy.pendingContacts().length,0);assert.equal(f.policy.status().usage.automaticMessages,0);
});
test('both owner routes refresh one timer; replay, self tests and scheduled input do not',async t=>{
 const f=await fixture(t);f.policy.configure({contactEnabled:true});f.setTime('2026-11-16T03:01:00Z');assert.equal(f.policy.contactReason(),null);
 f.policy.input('真实QQ消息',{id:'q1',route:f.qq});assert.equal(f.policy.contactReason(),'owner-recently-active');
 const at=f.policy.status().lastOwnerAt;f.setTime('2026-11-16T04:00:00Z');
 f.policy.input('真实QQ消息',{id:'q1',route:f.qq});f.policy.input('运维自测',{id:'q2',route:f.qq});f.policy.input('任务',{source:'schedule'});
 assert.equal(f.policy.status().lastOwnerAt,at);f.policy.input('真实ClawChat消息',{id:'c1',route:f.cc});assert.equal(f.policy.status().lastOwnerAt,f.now());
 assert.throws(()=>f.policy.input('群聊',{id:'g1',route:{...f.qq,kind:'group'}}),/Verified/);
});
test('native QQ task identity shares the model budget with maintenance and is not inherited by later foreground input',async t=>{
 const f=await fixture(t,2);f.policy.configure({contactEnabled:true,idleMinutes:0});const job=f.policy.queueContact('问候');f.policy.accept(job.id,'qq-session','input');
 let calls=0;const stream=async function*(){calls++;yield {type:'finish'};};
 const request={sessionId:'qq-session',messages:[{role:'user',source:{kind:'aurabot',taskId:job.id}}]};
 await Array.fromAsync(budgetedStream(f.policy,request,stream));
 await Array.fromAsync(budgetedStream(f.policy,{},stream,{kind:'memory',runId:'m1',allowed:()=>true}));
 await assert.rejects(Array.fromAsync(budgetedStream(f.policy,request,stream)),/blocked/);assert.equal(calls,2);
 await Array.fromAsync(budgetedStream(f.policy,{...request,messages:[...request.messages,{role:'user',source:{kind:'aurabot'}}]},stream));assert.equal(calls,3);
 assert.throws(()=>f.policy.requestJob({...request,sessionId:'wrong'}),/identity/);
});
test('preference changes cancel only unstarted automatic delivery; partial QQ receipts stay frozen',async t=>{
 const f=await fixture(t);f.policy.configure({contactEnabled:true,idleMinutes:0,cooldownMinutes:0});
 const first=f.policy.queueContact('第一条');f.policy.accept(first.id,'s','i');f.policy.finish(['i'],{text:'问候',completed:true});
 f.policy.configure({proactivePlatform:'qq'});assert.equal(f.policy.getJob(first.id).state,'cancelled');assert.equal(f.policy.getJob(first.id).reply,'问候');
 const second=f.policy.queueContact('第二条');f.policy.accept(second.id,'q','qi');f.policy.finish(['qi'],{text:'问候',completed:true});
 assert.equal(f.policy.delivery(second.id,{begin:true}),null);f.policy.nativeReceipt(second.id,{attempt:true});f.policy.nativeReceipt(second.id,{messageId:'ack-1'});
 f.policy.configure({proactivePlatform:'clawchat'});assert.equal(f.policy.getJob(second.id).route.channel,'qq');
 assert.equal(f.policy.delivery(second.id,{continuing:true}),null);f.policy.nativeReceipt(second.id,{attempt:true});f.policy.nativeReceipt(second.id,{error:true});f.policy.nativeReceipt(second.id,{done:true});
 assert.equal(f.policy.getJob(second.id).state,'uncertain');assert.equal(f.policy.status().usage.automaticMessages,1);
 const restarted=createCompanionPolicy(f.options,f.cc,{now:f.now,available:f.available});assert.equal(restarted.delivery(second.id),'held');assert.equal(restarted.status().usage.automaticMessages,1);
 assert.throws(()=>restarted.reserve(second.id),/not active/,'A restored uncertain request cannot start another model stream');
});

test('contact clock obeys Beijing hours, and stopping contact does not stop the shared memory allowance',async t=>{
 const f=await fixture(t);f.policy.configure({contactEnabled:true,idleMinutes:0});
 f.setTime('2026-11-16T00:59:00Z');assert.equal(f.policy.contactReason(),'quiet-hours');
 f.setTime('2026-11-16T01:00:00Z');assert.equal(f.policy.contactReason(),null);
 f.setTime('2026-11-16T14:59:00Z');assert.equal(f.policy.contactReason(),null);
 f.setTime('2026-11-16T15:00:00Z');assert.equal(f.policy.contactReason(),'quiet-hours');
 f.setTime('2026-11-16T13:00:00Z');f.policy.configure({contactEnabled:false});
 assert.equal(f.policy.contactReason(),'contact-disabled');assert.equal(f.policy.maintenanceReason(),null);
});

test('a new owner message between QQ segments stops the remaining segment and records a partial delivery',async t=>{
 const f=await fixture(t);f.policy.configure({contactEnabled:true,proactivePlatform:'qq'});f.setTime('2026-11-16T03:01:00Z');
 const job=f.policy.queueContact('问候');f.policy.accept(job.id,'native','input');
 const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},f.options,{policy:f.policy,now:f.now,getConfig:()=>({ownerQQ:'10000001'}),getNative:()=>({})});
 t.after(()=>adapter.dispose());
 await adapter.background.completeTurn({jobId:job.id,session:{id:'native'},text:'第一段|||第二段',completed:true,send:async()=>{
  assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),null);adapter.background.sent(job.id,{message_id:'first'});
  f.policy.input('我回来了',{id:'new',route:f.cc});
  assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),'owner-recently-active');
 }});
 const result=f.policy.getJob(job.id);assert.equal(result.state,'suppressed');assert.equal(result.deliveryOutcome,'partial');assert.deepEqual(result.nativeReceipts,['first']);
 assert.equal(f.policy.status().usage.automaticMessages,1);
});
test('legacy policy scope migrates once, preserving budgets, old jobs and retirement of the share writer',async t=>{
 const f=await fixture(t);const file=join(f.options.dataDir,'companion-policy.json');
 const old=JSON.parse(await readFile(file,'utf8'));old.schema=1;old.scope=hash([f.options.instanceId,routeKey(f.cc),senderKey(f.cc)]);
 old.days['2026-11-16']={modelRequests:2,automaticMessages:1,inputTokens:30,outputTokens:4};
 old.jobs.old={id:'old',kind:'share',state:'awaiting-delivery',reply:'旧结果'};
 old.jobs.unknown={id:'unknown',kind:'share',state:'uncertain',deliveryHeld:true};await writeFile(file,JSON.stringify(old));
 const migrated=createCompanionPolicy(f.options,f.cc,{now:f.now});assert.equal(migrated.status().usage.modelRequests,2);assert.equal(migrated.getJob('old').state,'cancelled');assert.equal(migrated.getJob('unknown').state,'uncertain');
 const again=createCompanionPolicy(f.options,f.qq,{now:f.now});assert.equal(again.status().usage.automaticMessages,1);assert.equal(JSON.parse(await readFile(file,'utf8')).scope,ownerScope(f.options));
});

test('native adapter flushes before sending, holds unknown acknowledgements and never retries after restart',async t=>{
 const f=await fixture(t);f.policy.configure({contactEnabled:true,proactivePlatform:'qq',idleMinutes:0});
 const job=f.policy.queueContact('问候');f.policy.accept(job.id,'native','input');let flushed=false,attempts=0;
 const adapter=createSpeakUpAdapter({sessions:{flush:async()=>{flushed=true;return true;}}},f.options,{policy:f.policy,now:f.now,
  getConfig:()=>({ownerQQ:'10000001'}),getNative:()=>({hub:{deliver(){throw Error('Unknown outcome must not resume');}}})});
 t.after(()=>adapter.dispose());
 await adapter.background.completeTurn({jobId:job.id,session:{id:'native'},text:'你好',completed:true,send:async()=>{
  assert.ok(flushed);assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),null);attempts++;
  adapter.background.sent(job.id,{});
 }});
 assert.equal(f.policy.getJob(job.id).state,'uncertain');assert.equal(f.policy.status().usage.automaticMessages,1);
 await adapter.resume();assert.equal(attempts,1);
 const restored=createCompanionPolicy(f.options,f.cc,{now:f.now});assert.equal(restored.delivery(job.id),'held');
});

test('contact novelty suppression finishes before QQ dispatch and does not consume a message slot or fabricate a receipt',async t=>{
 const f=await fixture(t);f.policy.configure({contactEnabled:true,proactivePlatform:'qq',idleMinutes:0});
 const job=f.policy.queueContact('测试重复分享');f.policy.accept(job.id,'native','input');let sends=0;
 const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},f.options,{policy:f.policy,now:f.now,
  getConfig:()=>({ownerQQ:'10000001'}),getNative:()=>({}),contactText:()=> '[沉默]'});
 t.after(()=>adapter.dispose());
 await adapter.background.completeTurn({jobId:job.id,session:{id:'native'},text:'重复的视频',completed:true,send:async()=>{sends++;}});
 assert.equal(sends,0);assert.equal(f.policy.getJob(job.id).state,'suppressed');
 assert.equal(f.policy.status().usage.automaticMessages,0);assert.deepEqual(f.policy.getJob(job.id).nativeReceipts,undefined);
});

test('US-002: silent icebreak fires once past morning jitter without callInvite and falls back to ClawChat when QQ is offline',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-speakup-icebreak-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-12-07T17:00:00Z'),connected=true; // 2026-12-08 01:00+08
 const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const options={instanceId:'ice-speakup',dataDir,owners:[cc,qq],clawchat:{firstBinding:true,route:cc},qq:{enabled:true}};
 const now=()=>at,available=r=>r.channel!=='qq'||connected;
 const policy=createCompanionPolicy(options,cc,{now,available});
 policy.configure({proactivePlatform:'qq'});
 connected=false; // QQ offline -> silent icebreak must fall back to ClawChat!

 const dispatched=[];
 const adapter=createSpeakUpAdapter({},options,{policy,now,random:()=>0.99,
  getConfig:()=>({enabled:false,ownerQQ:'10000001',ownerName:'主人',speakUp:{minIntervalMinutes:60,maxIntervalMinutes:180}}),
  getNative:()=>({}),dispatch:job=>{dispatched.push(job);policy.accept(job.id,'cc','ice-in-1');return true;}});
 t.after(()=>adapter.dispose());
 const definition=adapter.wrapModule();
 const speakup=definition.setup({config:()=>({}),core:{mutes:{muted:()=>false}},log:{info(){}},use:()=>null,every(){},route(){}});

 // 03:00+08 -> quiet-hours, 0 dispatches
 at=Date.parse('2026-12-07T19:00:00Z');
 await speakup.tick();assert.equal(dispatched.length,0);

 // 09:00+08 sharp -> morning-jitter, 0 dispatches
 at=Date.parse('2026-12-08T01:00:00Z');
 await speakup.tick();assert.equal(dispatched.length,0);

 // Past morning-jitter -> fires 1 gentle silent icebreak immediately without waiting for random nextAt, falling back to ClawChat
 const offsets=policy.status().todayOffsets;
 at=Date.parse('2026-12-08T01:00:00Z')+offsets.contact*60_000;
 await speakup.tick();
 assert.equal(dispatched.length,1);
 assert.equal(dispatched[0].onboarding,'silent-icebreak');
 assert.equal(dispatched[0].route.channel,'clawchat','Offline QQ must fall back to ClawChat for silent icebreak');
 assert.doesNotMatch(dispatched[0].prompt,/\[约电话|可选约电话/);
 // Duplicate tick while active -> blocked
 await speakup.tick();assert.equal(dispatched.length,1);
 // Confirm delivery
 policy.finish(['ice-in-1'],{text:'主人忙的话先忙你的，有空随时来找我唠嗑呀。',completed:true});
 assert.equal(policy.delivery(dispatched[0].id,{begin:true}),null);
 assert.equal(policy.delivery(dispatched[0].id,{confirmed:true}),null);
 assert.equal(policy.status().onboarding.silentIcebreak,'sent');
 // 24h later -> stays completely silent
 at+=24*60*60*1000;
 await speakup.tick();assert.equal(dispatched.length,1);
});

test('P1-11: projectedConfig maps cooldownMinutes so shorter cooldown takes effect, and QQ proactive contact strips [约电话:...] before sending',async t=>{
 const f=await fixture(t);
 f.policy.configure({contactEnabled:true,proactivePlatform:'qq',idleMinutes:5,cooldownMinutes:240,awakeFrom:0,awakeTo:24,maxProactivePerDay:5});
 let dispatches=0;
 const deliveredTexts=[];
 const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},f.options,{
  policy:f.policy,now:f.now,random:()=>0,
  getConfig:()=>({enabled:true,ownerQQ:'10000001',ownerName:'主人',speakUp:{minIntervalMinutes:90,maxIntervalMinutes:240}}),
  getNative:()=>({hub:{backgroundBusy:()=>false,pushToSession:async(_chat,_c,_q,opts)=>{dispatches++;f.policy.accept(opts.backgroundJob.id,'qq-s',opts.backgroundJob.inputId);}}}),
  contactText:text=>text.replace(/\s*\[约电话:[^\]]*\]\s*/g,'').trim(),
 });
 t.after(()=>adapter.dispose());
 const def=adapter.wrapModule();
 const speakup=def.setup({config:()=>({}),core:{mutes:{muted:()=>false}},log:{info(){}},use:()=>null,every(){},route(){}});

 // First tick after idle schedules nextAt using 240m cooldown (05:15Z); then owner shortens cooldown to 10m!
 f.setTime('2026-11-16T01:15:00Z');
 await speakup.tick();
 assert.equal(dispatches,0);
 assert.ok(f.policy.contactState().nextAt>=Date.parse('2026-11-16T05:15:00Z'));
 f.policy.configure({cooldownMinutes:10});
 f.setTime('2026-11-16T01:26:00Z'); // 11m later (>10m cooldown, far <90m Aurabot default & <240m previous cooldown)
 await speakup.tick();
 assert.equal(dispatches,1,'Shortened policy.cooldownMinutes=10 must override default 90m speakUp interval');
 assert.equal(f.policy.contactState().nextAt,Date.parse('2026-11-16T01:36:00Z'),'Post-fire schedule must use mapped cooldownMinutes=10');

 // Finish the QQ contact turn with an internal [约电话:...] marker -> send() must receive cleaned text WITHOUT the marker!
 const activeJob=f.policy.pendingContacts()[0];
 assert.ok(activeJob);
 await adapter.background.completeTurn({
  jobId:activeJob.id,session:{id:'qq-s'},text:'在干嘛呢？[约电话:想听听你声音]',completed:true,
  send:async cleanedText=>{
   deliveredTexts.push(cleanedText);
   assert.equal(adapter.background.beforeSend(activeJob.id,{chatId:'private:10000001'}),null);
   adapter.background.sent(activeJob.id,{message_id:'qq-clean-1'});
  },
 });
 assert.deepEqual(deliveredTexts,['在干嘛呢？']);
 assert.doesNotMatch(deliveredTexts[0],/\[约电话:/);
});

test('P2-8: repeated QQ private pokes refresh lastOwnerAt instead of deduplicating on message_id 0, and hub generator emits unique private poke IDs',async t=>{
 const f=await fixture(t);
 const adapter=createSpeakUpAdapter({},f.options,{
  policy:f.policy,now:f.now,
  getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
  getNative:()=>({}),
 });
 t.after(()=>adapter.dispose());
 // First poke at T1
 f.setTime('2026-11-16T02:00:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'0',text:'[戳了戳你]'});
 assert.equal(f.policy.status().lastOwnerAt,Date.parse('2026-11-16T02:00:00Z'));
 // Second poke at T2 (even if synthetic id is '0') MUST refresh lastOwnerAt
 f.setTime('2026-11-16T03:00:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'0',text:'[戳了戳你]'});
 assert.equal(f.policy.status().lastOwnerAt,Date.parse('2026-11-16T03:00:00Z'),'Second private poke must refresh lastOwnerAt');
 // Real non-zero message ID replay still deduplicates
 f.setTime('2026-11-16T04:00:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'real-msg-1',text:'你好'});
 const realAt=f.policy.status().lastOwnerAt;
 f.setTime('2026-11-16T05:00:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'real-msg-1',text:'你好'});
 assert.equal(f.policy.status().lastOwnerAt,realAt,'Real non-zero QQ message replay must still deduplicate');
 // Verify generated hub uses non-zero unique poke message_id for private pokes and passes cleaned text into deliver
 const hubSrc=await readFile(new URL('../src/aurabot-hub.generated.mjs',import.meta.url),'utf8');
 assert.match(hubSrc,/message_id:\s*group\s*\?\s*0\s*:\s*['"]poke:/);
 assert.match(hubSrc,/send:\s*\(cleaned\s*=\s*text\)\s*=>\s*deliver\(chatId,\s*cleaned/);
});

test('Stage 2 US-003: echo_pending injects one-time moving-in echo into first regular contact and consumes on confirmed delivery (both ClawChat and QQ)',async t=>{
 // 1. ClawChat regular contact in echo_pending gets echo with ownerName, consumes on confirmed, second contact has zero echo
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-speakup-echo-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T02:00:00Z'); // 10:00+08
  const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
  const options={instanceId:'echo-cc',dataDir,owners:[cc],clawchat:{firstBinding:true,route:cc}};
  const now=()=>at;
  const policy=createCompanionPolicy(options,cc,{now});
  policy.configure({awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0,maxProactivePerDay:4});
  policy.input('第一句',{id:'m1',route:cc});
  policy.input('第二句',{id:'m2',route:cc});
  policy.input('第三句',{id:'m3',route:cc});
  policy.completePrologueTurn({stage:'settling',completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'echo_pending');

  const dispatched=[];
  const adapter=createSpeakUpAdapter({},options,{
   policy,now,random:()=>0,
   getConfig:()=>({enabled:false,ownerQQ:'1',ownerName:'阿白',speakUp:{minIntervalMinutes:1,maxIntervalMinutes:2}}),
   getNative:()=>({}),
   dispatch:job=>{dispatched.push(job);policy.accept(job.id,'cc','in-'+dispatched.length);return true;},
  });
  t.after(()=>adapter.dispose());
  const speakup=adapter.wrapModule().setup({config:()=>({}),core:{mutes:{muted:()=>false}},log:{info(){}},use:()=>null,every(){},route(){}});
  at+=60_000;
  policy.saveContact({nextAt:now()-1});
  await speakup.tick();
  assert.equal(dispatched.length,1);
  assert.equal(dispatched[0].prologueEcho,true);
  assert.match(dispatched[0].prompt,/初遇搬家轻回响/);
  assert.match(dispatched[0].prompt,/阿白/);
  policy.finish(['in-1'],{text:'阿白在忙吗，刚搬进来来打个招呼',completed:true});
  assert.equal(policy.delivery(dispatched[0].id,{begin:true}),null);
  assert.equal(policy.delivery(dispatched[0].id,{confirmed:true}),null);
  assert.equal(policy.status().onboarding.prologueStage,'done');

  // Second regular contact must NOT carry prologue echo
  at+=10*60_000;
  policy.saveContact({nextAt:now()-1});
  await speakup.tick();
  assert.equal(dispatched.length,2);
  assert.equal(dispatched[1].prologueEcho,undefined);
  assert.doesNotMatch(dispatched[1].prompt,/初遇搬家轻回响/);
 }

 // 2. QQ regular contact with empty ownerName has zero hardcoded 主人 in echo and consumes on nativeReceipt done+confirmed
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-speakup-echo-qq-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T02:00:00Z');
  const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
  const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
  const options={instanceId:'echo-qq',dataDir,owners:[cc,qq],clawchat:{firstBinding:true,route:cc},qq:{enabled:true}};
  const now=()=>at;
  const policy=createCompanionPolicy(options,cc,{now,available:()=>true});
  policy.configure({proactivePlatform:'qq',awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0,maxProactivePerDay:4});
  policy.input('第一句',{id:'q1',route:qq});
  policy.input('第二句',{id:'q2',route:qq});
  policy.input('第三句',{id:'q3',route:qq});
  policy.completePrologueTurn({stage:'settling',completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'echo_pending');

  let pushedPrompt='';
  const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},options,{
   policy,now,random:()=>0,
   getConfig:()=>({enabled:true,ownerQQ:'10000001',ownerName:'',speakUp:{minIntervalMinutes:1,maxIntervalMinutes:2}}),
   getNative:()=>({hub:{backgroundBusy:()=>false,pushToSession:async(_chat,content,_q,opts)=>{pushedPrompt=content[0].text;policy.accept(opts.backgroundJob.id,'qq-s',opts.backgroundJob.inputId);}}}),
  });
  t.after(()=>adapter.dispose());
  const speakup=adapter.wrapModule().setup({config:()=>({}),core:{mutes:{muted:()=>false}},log:{info(){}},use:()=>null,every(){},route(){}});
  at+=60_000;
  policy.saveContact({nextAt:now()-1});
  await speakup.tick();
  assert.match(pushedPrompt,/初遇搬家轻回响/);
  assert.equal(pushedPrompt.includes('主人'),false,'Echo prompt must not hardcode 主人 when ownerName is empty');
  const job=policy.pendingContacts()[0];
  await adapter.background.completeTurn({
   jobId:job.id,session:{id:'qq-s'},text:'刚安顿好来冒个泡呀',completed:true,
   send:async()=>{
    assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),null);
    adapter.background.sent(job.id,{message_id:'qq-echo-1'});
   },
  });
  assert.equal(policy.status().onboarding.prologueStage,'done');
 }
});

test('Stage 1 US-001: QQ cross-channel call invite strips markers & private URLs, registers 30m pending invite ONLY after confirmed QQ delivery, skips on failure/unready, and normal contact unlocks consecutive lock',async t=>{
 // 1. Confirmed QQ call invite registers 30m pending invite strictly AFTER QQ ACK (not before, zero duplicate ClawChat DM)
 {
  const f=await fixture(t);
  f.options.realtime={enabled:true,port:0,publicOrigin:'https://app-calltest.apps.clawling.io'};
  f.policy.configure({contactEnabled:true,proactivePlatform:'qq',idleMinutes:0,cooldownMinutes:0,awakeFrom:0,awakeTo:24,maxProactivePerDay:5});
  const job=f.policy.queueContact('QQ约电话');
  f.policy.accept(job.id,'qq-s','in-call-1');
  const delivered=[];
  let pendingDuringSend='unset';
  const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},f.options,{
   policy:f.policy,now:f.now,
   getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
   getNative:()=>({}),
  });
  t.after(()=>adapter.dispose());
  await adapter.background.completeTurn({
   jobId:job.id,session:{id:'qq-s'},
   text:'主人，突然有点想听你声音啦，方便的话去 ClawChat 接我电话呀？ https://app-calltest.apps.clawling.io/ [约电话:想听听你声音]',
   completed:true,
   send:async cleaned=>{
    delivered.push(cleaned);
    assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),null);
    pendingDuringSend=activePendingInvite(f.options,{now:f.now()});
    adapter.background.sent(job.id,{message_id:'qq-call-ack-1'});
   },
  });
  assert.equal(delivered.length,1);
  assert.doesNotMatch(delivered[0],/\[约电话|8897|app-calltest\.apps\.clawling\.io/);
  assert.match(delivered[0],/去 ClawChat 接我电话/);
  assert.equal(pendingDuringSend,null,'Pending call invite must NOT be registered before QQ confirmed delivery');
  const active=activePendingInvite(f.options,{now:f.now()+1000});
  assert.ok(active,'Confirmed QQ invite must register 30m pending call invite');
  assert.equal(active.sourceChannel,'qq');
  const peeked=peekCallInvite(f.options,{now:f.now()+1000});
  assert.equal(peeked.memo,'想听听你声音');
  assert.equal(peeked.dailyCount,1);
  assert.equal(peeked.lastContactWasInvite,true);
 }

 // 2. QQ send failure -> must NOT register pending invite or consume daily call invite quota
 {
  const f=await fixture(t);
  f.options.realtime={enabled:true,port:0,publicOrigin:'https://app-calltest.apps.clawling.io'};
  f.policy.configure({contactEnabled:true,proactivePlatform:'qq',idleMinutes:0,cooldownMinutes:0,awakeFrom:0,awakeTo:24,maxProactivePerDay:5});
  const job=f.policy.queueContact('QQ约电话失败');
  f.policy.accept(job.id,'qq-s','in-call-fail');
  const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},f.options,{
   policy:f.policy,now:f.now,
   getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
   getNative:()=>({}),
  });
  t.after(()=>adapter.dispose());
  await assert.rejects(adapter.background.completeTurn({
   jobId:job.id,session:{id:'qq-s'},
   text:'方便的话去 ClawChat 接我电话呀 [约电话:聊聊]',
   completed:true,
   send:async()=>{
    assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),null);
    adapter.background.sendError(job.id);
    throw new Error('QQ offline');
   },
  }),/QQ offline/);
  assert.equal(activePendingInvite(f.options,{now:f.now()+1000}),null);
  assert.equal(peekCallInvite(f.options,{now:f.now()+1000}),null);
  assert.equal(canInviteCall(f.options,{now:f.now()+1000,route:f.qq}),true,'Failed QQ send must not consume daily call invite quota');
 }

 // 3. ClawChat realtime not ready -> degrades to plain QQ text without registering invite, and normal QQ contact resets lastContactWasInvite
 {
  const f=await fixture(t);
  f.options.realtime={enabled:false};
  f.policy.configure({contactEnabled:true,proactivePlatform:'qq',idleMinutes:0,cooldownMinutes:0,awakeFrom:0,awakeTo:24,maxProactivePerDay:5});
  // Seed a prior day invite so lastContactWasInvite=true
  registerCallInvite(f.options,{jobId:'prior-inv',memo:'旧话题',message:'之前约过',sourceChannel:'qq',now:f.now()-25*60*60*1000});
  assert.equal(peekCallInvite(f.options,{now:f.now()})?.lastContactWasInvite,true);
  const job=f.policy.queueContact('QQ普通搭话');
  f.policy.accept(job.id,'qq-s','in-normal-1');
  const delivered=[];
  const adapter=createSpeakUpAdapter({sessions:{flush:async()=>true}},f.options,{
   policy:f.policy,now:f.now,
   getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
   getNative:()=>({}),
  });
  t.after(()=>adapter.dispose());
  await adapter.background.completeTurn({
   jobId:job.id,session:{id:'qq-s'},
   text:'今天天气不错呀 [约电话:误带标记]',
   completed:true,
   send:async cleaned=>{
    delivered.push(cleaned);
    assert.equal(adapter.background.beforeSend(job.id,{chatId:'private:10000001'}),null);
    adapter.background.sent(job.id,{message_id:'qq-normal-ack-1'});
   },
  });
  assert.deepEqual(delivered,['今天天气不错呀']);
  assert.equal(activePendingInvite(f.options,{now:f.now()+1000}),null);
  assert.equal(peekCallInvite(f.options,{now:f.now()+1000})?.lastContactWasInvite,false,'Confirmed normal QQ contact must unlock consecutive-invite lock');
 }
});

test('Stage 1 US-002: verified QQ owner private text supersedes pending call invite silently with zero penalty, while group/non-owner/self-test do not',async t=>{
 const f=await fixture(t);
 f.options.realtime={enabled:true,port:0,publicOrigin:'https://app-calltest.apps.clawling.io'};
 const lifeEvents=createLifeEvents(f.options,{now:f.now});
 const adapter=createSpeakUpAdapter({},f.options,{
  policy:f.policy,now:f.now,lifeEvents,
  getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
  getNative:()=>({}),
 });
 t.after(()=>adapter.dispose());

 const inv=registerCallInvite(f.options,{jobId:'inv-us002',memo:'聊聊晚饭',message:'来通电话呀',sourceChannel:'clawchat',now:f.now()});
 assert.equal(activePendingInvite(f.options,{now:f.now()+1000})?.id,inv.id);

 // QQ group message from owner must NOT cancel pending invite
 f.setTime('2026-11-16T01:01:00Z');
 adapter.background.ownerInput({kind:'group',chatId:'group:888888',userId:'10000001',id:'g-1',text:'我在开会'});
 assert.equal(activePendingInvite(f.options,{now:f.now()})?.id,inv.id);

 // QQ private message from non-owner must NOT cancel pending invite
 f.setTime('2026-11-16T01:02:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:99999999',userId:'99999999',id:'stranger-1',text:'你好'});
 assert.equal(activePendingInvite(f.options,{now:f.now()})?.id,inv.id);

 // QQ private self-test message from owner must NOT cancel pending invite
 f.setTime('2026-11-16T01:03:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'st-qq-1',text:'运维自测：检查通道'});
 assert.equal(activePendingInvite(f.options,{now:f.now()})?.id,inv.id);

 // Verified QQ owner private normal text immediately supersedes pending invite silently (zero consecutiveMissed, zero penalty)
 f.setTime('2026-11-16T01:04:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'qq-real-1',text:'在开会呢，晚点打给你'});
 assert.equal(activePendingInvite(f.options,{now:f.now()+1000}),null);
 assert.equal(claimCallInvite(f.options,'vs_'+'f'.repeat(32),{now:f.now()+1000}),null);
 const peeked=peekCallInvite(f.options,{now:f.now()+1000});
 assert.equal(peeked?.status,'superseded_by_text');
 assert.equal(peeked?.supersededByChannel,'qq');
 assert.equal(peeked?.consecutiveMissed,0);
 assert.equal(peeked?.cooldownUntil,0);
 assert.equal(lifeEvents.hasDailyInvitePenalty(f.now()),false,'Superseding by text must never apply mood penalty');

 // Replaying an already-seen QQ message ID must NOT supersede a newer invite
 const inv2=registerCallInvite(f.options,{jobId:'inv-us002-next',memo:'第二天聊',message:'明天聊聊',sourceChannel:'qq',now:f.now()+24*60*60*1000});
 f.setTime('2026-11-17T01:05:00Z');
 adapter.background.ownerInput({kind:'private',chatId:'private:10000001',userId:'10000001',id:'qq-real-1',text:'在开会呢，晚点打给你'});
 assert.equal(activePendingInvite(f.options,{now:f.now()})?.id,inv2.id,'Replayed QQ message ID must not cancel a newer invite');
});

test('Stage 2 US-003: QQ onboarding guide is read-only before inference, consumes only after completed reply, and skips when QQ already chosen or legacy QQ session exists',async t=>{
 // 1. Read-only ownerGuide before inference; failed/empty turn does NOT consume; completed turn consumes once
 {
  const f=await fixture(t);
  let sessionListener;
  const fakeCtx={on(ev,fn){if(ev==='session/event')sessionListener=fn;return()=>{};}};
  const adapter=createSpeakUpAdapter(fakeCtx,f.options,{
   policy:f.policy,now:f.now,
   getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
   getNative:()=>({hub:{chatOfSession:id=>id==='qq-owner-sess'?'private:10000001':null}}),
  });
  t.after(()=>adapter.dispose());

  // Self-test returns empty without touching qqOnboarding
  assert.equal(adapter.background.ownerGuide({text:'运维自测：ping'}),'');
  assert.equal(f.policy.status().qqOnboarding,null);

  // First call returns upgraded dual-channel division guide WITHOUT prematurely writing 'offered'
  const g1=adapter.background.ownerGuide({text:'你好呀'});
  assert.match(g1,/一次性的接入提示/);
  assert.match(g1,/实时语音电话|网页精修/);
  assert.match(g1,/ClawChat/);
  assert.equal(f.policy.status().qqOnboarding,null,'ownerGuide must be read-only before model completion');

  // Calling ownerGuide again (e.g. after a failed inference) STILL returns the guide
  const makeTurnSession=(events)=>({id:'qq-owner-sess',seq:events.length-1,eventAt:i=>events[i]});
  const failedEvents=[
   {type:'turn/start',data:{turn:1}},
   {type:'user/message',data:{message:{source:{kind:'aurabot',speaker:{role:'owner',chat:'private'}},content:[{type:'text',text:'你好呀'},{type:'text',text:g1}]}}},
   {type:'turn/end',data:{turn:1,reason:{kind:'error'}}},
  ];
  sessionListener(makeTurnSession(failedEvents),failedEvents.at(-1));
  assert.equal(f.policy.status().qqOnboarding,null,'Failed turn must not consume QQ onboarding');
  assert.ok(adapter.background.ownerGuide({text:'重来一次'}).includes('一次性的接入提示'));

  // Completed turn with empty reply text must NOT consume
  const emptyEvents=[
   {type:'turn/start',data:{turn:2}},
   {type:'user/message',data:{message:{source:{kind:'aurabot',speaker:{role:'owner',chat:'private'}},content:[{type:'text',text:'重来一次'},{type:'text',text:g1}]}}},
   {type:'assistant/message',data:{turn:2,message:{content:[{type:'text',text:'   '}]}}},
   {type:'turn/end',data:{turn:2,reason:{kind:'completed'}}},
  ];
  sessionListener(makeTurnSession(emptyEvents),emptyEvents.at(-1));
  assert.equal(f.policy.status().qqOnboarding,null,'Empty reply must not consume QQ onboarding');

  // Completed turn with real reply text consumes QQ onboarding and subsequent turns get empty string
  const okEvents=[
   {type:'turn/start',data:{turn:3}},
   {type:'user/message',data:{message:{source:{kind:'aurabot',speaker:{role:'owner',chat:'private'}},content:[{type:'text',text:'你好呀'},{type:'text',text:g1}]}}},
   {type:'assistant/message',data:{turn:3,message:{content:[{type:'text',text:'QQ这边连好啦，以后日常在这边聊，想打电话再回ClawChat呀！'}]}}},
   {type:'turn/end',data:{turn:3,reason:{kind:'completed'}}},
  ];
  sessionListener(makeTurnSession(okEvents),okEvents.at(-1));
  assert.equal(f.policy.status().qqOnboarding?.state,'offered');
  assert.equal(adapter.background.ownerGuide({text:'下一句'}),'');
 }

 // 2. Owner already chose proactivePlatform='qq' in ClawChat -> skips onboarding
 {
  const f=await fixture(t);
  f.policy.configure({proactivePlatform:'qq'});
  const adapter=createSpeakUpAdapter({},f.options,{
   policy:f.policy,now:f.now,
   getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
   getNative:()=>({}),
  });
  t.after(()=>adapter.dispose());
  assert.equal(adapter.background.ownerGuide({text:'第一次在QQ发消息'}),'');
  assert.equal(f.policy.status().qqOnboarding?.state,'skipped');
 }

 // 3. Legacy instance with existing aurabot/sessions.json private QQ history -> skips on boot
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-legacy-qq-onboard-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  await mkdir(join(dataDir,'aurabot'),{recursive:true});
  await writeFile(join(dataDir,'aurabot','sessions.json'),JSON.stringify({chats:{'private:10000001':{sessionId:'legacy-qq-sess'}}}));
  const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
  const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
  const options={instanceId:'legacy-qq',dataDir,owners:[cc,qq],clawchat:{route:cc},qq:{enabled:true}};
  const policy=createCompanionPolicy(options,cc,{now:()=>Date.parse('2026-12-08T04:00:00Z'),available:()=>true});
  assert.equal(policy.status().qqOnboarding?.state,'skipped');
  assert.equal(policy.status().qqOnboarding?.reason,'legacy-qq-history');
  const adapter=createSpeakUpAdapter({},options,{
   policy,now:()=>Date.parse('2026-12-08T04:00:00Z'),
   getConfig:()=>({enabled:true,botQQ:'20000002',ownerQQ:'10000001'}),
   getNative:()=>({}),
  });
  t.after(()=>adapter.dispose());
  assert.equal(adapter.background.ownerGuide({text:'老用户回来聊天'}),'');
 }
});
