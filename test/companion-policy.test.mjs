import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {callStateFile} from '../src/call-state.mjs';
import {writeState} from '../src/state.mjs';
import {createCompanionPolicy,budgetedStream,localClock} from '../src/companion-policy.mjs';
import {onboardingCallHintText,onboardingPrologueHintText} from '../src/companion.mjs';
import {withCompanionDefaults} from '../src/companion-defaults.mjs';
import {createMemoryAdapter} from '../src/memory-adapter.mjs';
import {createMemoryPressure} from '../src/memory-pressure.mjs';

async function fixture(t,limit=2){const dataDir=await mkdtemp(join(tmpdir(),'whalenest-policy-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));let at=Date.parse('2026-11-14T01:00:00Z');
 const route={channel:'clawchat',account:'agent',sender:'alice',conversation:'dm',kind:'private'},options={instanceId:'test',dataDir,owners:[route],clawchat:{route},activities:{automatic:true,maxDailyBackgroundModelCalls:limit}};
 const now=()=>at,policy=createCompanionPolicy(options,route,{now});return {options,route,now,policy,setTime:v=>{at=Date.parse(v);}};}
test('instance memory pressure defers background work even when QQ is not configured',async t=>{
 const f=await fixture(t);let pressure=true,calls=0;
 const policy=createCompanionPolicy(f.options,f.route,{now:f.now,memoryPressure:()=>pressure});
 policy.configure({idleMinutes:0,interests:['视频']});
 assert.equal(policy.backgroundPressure(),true);
 assert.equal((await policy.tick({dispatch:()=>{calls++;return true;}})).reason,'memory-pressure');
 assert.equal(calls,0);
 await Array.fromAsync(budgetedStream(policy,{messages:[{role:'user',source:{kind:'user'}}]},async function*(){calls++;yield {type:'finish'};}));
 assert.equal(calls,1,'Normal foreground chat stays available');
 pressure=false;assert.equal(policy.backgroundPressure(),false);
});
test('zero background limit stops dispatch while normal foreground streaming remains available',async t=>{
 const f=await fixture(t,0);f.policy.configure({idleMinutes:0,interests:['鲸鱼']});let calls=0;
 assert.equal((await f.policy.tick({dispatch:()=>{calls++;}})).reason,'background-model-disabled');assert.equal(calls,0);
 await Array.fromAsync(budgetedStream(f.policy,{messages:[{role:'user',source:{kind:'user'}}]},async function*(){calls++;yield {type:'finish'};}));
 assert.equal(calls,1);assert.equal(f.policy.status().usage.modelRequests,0);
 assert.throws(()=>f.policy.configure({dailyModelRequestLimit:50}),/Unsupported/);
});
test('each model stream reserves budget before dispatch and uncertain requests remain charged after restart',async t=>{
 const f=await fixture(t);f.policy.configure({idleMinutes:0,interests:['鲸鱼']});
 const first=await f.policy.tick({dispatch:job=>{f.policy.accept(job.id,'native','input');return true;}});
 const request={sessionId:'native',messages:[{role:'user',source:{kind:'schedule',taskId:first.jobId}}]};let calls=0;
 await Array.fromAsync(budgetedStream(f.policy,request,async function*(){calls++;yield {type:'usage',usage:{inputTokens:10,outputTokens:2}};yield {type:'finish'};}));
 await assert.rejects(Array.fromAsync(budgetedStream(f.policy,request,async function*(){calls++;throw Error('lost response');})),/lost response/);
 await assert.rejects(Array.fromAsync(budgetedStream(f.policy,request,async function*(){calls++;yield {type:'finish'};})),/blocked/);assert.equal(calls,2);
 const recovered=createCompanionPolicy(f.options,f.route,{now:f.now});assert.equal(recovered.status().usage.modelRequests,2);assert.equal(recovered.status().usage.inputTokens,10);
 assert.equal(recovered.getJob(first.jobId).state,'uncertain');assert.equal((await recovered.tick({dispatch:()=>{calls++;}})).reason,'daily-model-limit');assert.equal(calls,2);
});
test('original contact, browsing and diary share quiet hours, idle, cooldown and the same daily message limit',async t=>{
 const f=await fixture(t,10);f.policy.configure({contactEnabled:true,interests:['鲸鱼']});const dispatch=job=>{f.policy.accept(job.id,'native',job.id+'-input');return true;};
 assert.equal((await f.policy.tick({dispatch})).state,'idle');
 f.setTime('2026-11-14T04:00:00Z');const one=await f.policy.tick({dispatch});f.policy.finish([one.jobId+'-input'],{text:'实际资料',completed:true});
 assert.equal(f.policy.delivery(one.jobId,{begin:true}),null);assert.equal(f.policy.delivery(one.jobId),'held');f.policy.delivery(one.jobId,{confirmed:true});
 assert.equal((await f.policy.tick({dispatch,hasDiarySources:()=>true})).state,'idle');
 f.setTime('2026-11-14T08:01:00Z');assert.equal((await f.policy.tick({dispatch,hasDiarySources:()=>true})).state,'idle','Old ordinary share does not create another strategy');
 const contact=f.policy.queueContact('原主动问候'),two=await f.policy.dispatchJob(contact.id,dispatch);f.policy.finish([two.jobId+'-input'],{text:'问候',completed:true});f.policy.delivery(two.jobId,{begin:true});f.policy.delivery(two.jobId,{confirmed:true});
 assert.equal(f.policy.status().usage.automaticMessages,2);
 f.setTime('2026-11-14T13:45:00Z');const diary=await f.policy.tick({dispatch,hasDiarySources:()=>true});assert.equal(f.policy.getJob(diary.jobId).kind,'diary');f.policy.finish([diary.jobId+'-input'],{text:'日记已保存',completed:true});
 assert.equal(f.policy.delivery(diary.jobId),'daily-message-limit');
 f.policy.configure({paused:true});assert.equal(f.policy.getJob(diary.jobId).state,'cancelled');f.policy.configure({paused:false});assert.equal(f.policy.delivery(diary.jobId),'suppressed');
});
test('midnight resets the correct local bucket, not prior uncertain usage or a paused policy',async t=>{
 const f=await fixture(t,1);f.policy.configure({idleMinutes:0,interests:['鲸鱼']});const job=await f.policy.tick({dispatch:j=>{f.policy.accept(j.id,'s','i');return true;}});f.policy.reserve(job.jobId);
 f.policy.configure({paused:true});f.setTime('2026-11-14T15:59:00Z');assert.equal(f.policy.status().usage.modelRequests,1);
 f.setTime('2026-11-14T16:01:00Z');assert.equal(localClock(f.now()).date,'2026-11-15');assert.equal(f.policy.status().usage.modelRequests,0);assert.equal((await f.policy.tick()).reason,'paused');
});
test('deterministic inbox notices share message limits while model budget stays zero',async t=>{
 const f=await fixture(t,0);f.policy.configure({automatic:false,idleMinutes:0,cooldownMinutes:0});const first='whalenest-bili-notice-'+'a'.repeat(64),second='whalenest-bili-notice-'+'b'.repeat(64),third='whalenest-bili-notice-'+'c'.repeat(64);
 assert.equal(f.policy.noticeDelivery(first,{begin:true}),null);assert.equal(f.policy.noticeDelivery(first),'held');f.policy.noticeDelivery(first,{confirmed:true});assert.equal(f.policy.noticeDelivery(second,{begin:true}),null);assert.equal(f.policy.noticeDelivery(third),'daily-message-limit');assert.equal(f.policy.status().usage.modelRequests,0);assert.equal(f.policy.status().usage.automaticMessages,2);
 f.policy.configure({paused:true});assert.equal(f.policy.noticeDelivery(third),'paused');const reload=createCompanionPolicy(f.options,f.route,{now:f.now});assert.equal(reload.noticeDelivery(second),'held');assert.equal(reload.status().usage.automaticMessages,2);
});

test('memory direct streams share the same quota without enabling autonomous activities',async t=>{
 const f=await fixture(t,2);f.policy.configure({automatic:false});
 const request={messages:[{role:'user',source:{kind:'plugin',plugin:'aurabot'}}]};
 const context={kind:'memory',runId:'memory-test',allowed:()=>true};let calls=0;
 const stream=async function*(){calls++;yield {type:'finish'};};
 await Array.fromAsync(budgetedStream(f.policy,request,stream,context));
 assert.equal(f.policy.status().settings.automatic,false);assert.equal(f.policy.status().usage.modelRequests,1);
 f.policy.configure({paused:true});
 await assert.rejects(Array.fromAsync(budgetedStream(f.policy,request,stream,context)),/blocked/);assert.equal(calls,1);
 f.policy.configure({paused:false});
 await Array.fromAsync(budgetedStream(f.policy,request,stream,context));
 await assert.rejects(Array.fromAsync(budgetedStream(f.policy,request,stream,context)),/blocked/);
 assert.equal(calls,2);
 const restarted=createCompanionPolicy(f.options,f.route,{now:f.now});
 assert.equal(restarted.status().usage.modelRequests,2);
});

test('gateway pressure defers optional jobs while foreground and committed delivery continue',async t=>{
 const {options,route,now,setTime}=await fixture(t,4);
 options.qq={gateway:{type:'snowluma',loginQrFile:join(options.dataDir,'login','qr.json')}};
 const f=createCompanionPolicy(options,route,{now});
 const file=join(options.dataDir,'managed-status.json');
 f.configure({idleMinutes:0,cooldownMinutes:0,interests:['鲸鱼']});
 const job=await f.tick({dispatch:j=>{f.accept(j.id,'native','accepted');return true;}});
 f.finish(['accepted'],{text:'已完成的记录',completed:true});
 await writeFile(file,JSON.stringify({ready:true,deferBackground:true,at:now()}));
 assert.equal(f.maintenanceReason(),'memory-pressure');
 assert.equal((await f.tick()).reason,'memory-pressure');
 assert.equal(f.delivery(job.jobId,{begin:true}),null);
 f.delivery(job.jobId,{confirmed:true});
 let calls=0;
 await Array.fromAsync(budgetedStream(f,{messages:[{role:'user',source:{kind:'user'}}]},async function*(){calls++;yield {type:'finish'};}));
 assert.equal(calls,1);
 setTime('2026-11-14T01:01:00Z');
 assert.equal(f.backgroundPressure(),false,'Stale data cannot defer background work permanently');
});

test('active call and staleness suppress contact jobs cleanly and callInviteEnabled toggles independently',async t=>{
 const f=await fixture(t,10);
 f.policy.configure({contactEnabled:true,callInviteEnabled:false,idleMinutes:0,cooldownMinutes:0});
 assert.equal(f.policy.status().settings.contactEnabled,true);
 assert.equal(f.policy.status().settings.callInviteEnabled,false);
 f.policy.configure({callInviteEnabled:true});
 assert.equal(f.policy.status().settings.callInviteEnabled,true);

 // Active call blocks new contact admission cleanly.
 writeState(callStateFile(f.options),{active:true,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:f.now()});
 assert.equal(f.policy.contactReason(),'active-call');
 writeState(callStateFile(f.options),{active:false,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:f.now()});
 assert.equal(f.policy.contactReason(),null);

 // Contact queued before call starts is suppressed on delivery if a call begins.
 const job1=f.policy.queueContact('要不要通个电话');
 await f.policy.dispatchJob(job1.id,j=>{f.policy.accept(j.id,'native','in-1');return true;});
 f.policy.finish(['in-1'],{text:'方便聊聊吗',completed:true});
 writeState(callStateFile(f.options),{active:true,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:f.now()});
 assert.equal(f.policy.delivery(job1.id,{begin:true}),'suppressed');
 assert.equal(f.policy.getJob(job1.id).state,'suppressed');
 writeState(callStateFile(f.options),{active:false,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:f.now()});

 // Contact queued > 15m ago (stale across quiet hours or delay) is suppressed instead of sent late.
 const job2=f.policy.queueContact('晚安前聊聊');
 await f.policy.dispatchJob(job2.id,j=>{f.policy.accept(j.id,'native','in-2');return true;});
 f.policy.finish(['in-2'],{text:'睡前聊聊呀',completed:true});
 f.setTime('2026-11-14T01:20:00Z');
 assert.equal(f.policy.delivery(job2.id,{begin:true}),'suppressed');
 assert.equal(f.policy.getJob(job2.id).state,'suppressed');
});

test('fresh companion starts contact, discovery, diary and memory with the shared budget',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-defaults-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-11-26T01:00:00Z');
 const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'defaults',dataDir,owners:[route],clawchat:{route}};
 const policy=createCompanionPolicy(options,route,{now:()=>at});
 const s=policy.status();assert.equal(s.settings.automatic,true);assert.equal(s.settings.contactEnabled,true);
 assert.equal(s.dailyModelRequestLimit,20);assert.ok(s.perTaskLimits);assert.equal(s.perTaskLimits.call_summary,3);assert.ok(s.settings.interests.length>0);
 assert.equal(policy.contactReason(),'owner-recently-active');
 at+=3*60*60*1000;
 const browse=await policy.tick({dispatch:job=>{policy.accept(job.id,'native','input');return true;}});
 assert.equal(policy.getJob(browse.jobId).kind,'browse');
 assert.equal(policy.getJob(browse.jobId).interest,'音乐');
 policy.finish(['input'],{text:'已记录真实浏览资料',completed:true});
 policy.delivery(browse.jobId,{begin:true});policy.delivery(browse.jobId,{confirmed:true});
 at=Date.parse('2026-11-26T13:45:00Z');
 const diary=await policy.tick({hasDiarySources:()=>true,dispatch:job=>{policy.accept(job.id,'native','diary-input');return true;}});
 assert.equal(policy.getJob(diary.jobId).kind,'diary');
 const memory=createMemoryAdapter({},options,policy);t.after(()=>memory.close());
 assert.equal(memory.status().automatic,true);
 const prepared=withCompanionDefaults(options);
 assert.equal(prepared.expressions.enabled,true);assert.equal(prepared.expressions.stickerChance,0.5);
 assert.deepEqual(prepared.memory.consolidateTimes,['21:00']);
});

test('saved opt-outs, empty topics, limits and pending results survive a restart',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-defaults-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'defaults',dataDir,owners:[route],clawchat:{route}};
 const now=()=>Date.parse('2026-11-26T03:00:00Z');
 const p=createCompanionPolicy(options,route,{now});
 p.configure({idleMinutes:0,interests:['海洋']});
 const started=await p.tick({dispatch:job=>{p.accept(job.id,'native','input');return true;}});
 p.reserve(started.jobId);
 p.configure({automatic:false,contactEnabled:false,paused:true,interests:[]});
 const restored=createCompanionPolicy(options,route,{now});
 assert.equal(restored.status().settings.automatic,false);assert.equal(restored.status().settings.contactEnabled,false);
 assert.equal(restored.status().settings.paused,true);assert.deepEqual(restored.status().settings.interests,[]);
 assert.equal(restored.status().usage.modelRequests,1);assert.equal(restored.getJob(started.jobId).state,'uncertain');
 assert.equal((await restored.tick()).reason,'paused');
 const explicit=withCompanionDefaults({...options,activities:{automatic:false,maxDailyBackgroundModelCalls:0},memory:{automatic:false},expressions:{enabled:false,stickerChance:0.1}});
 assert.equal(explicit.activities.automatic,false);assert.equal(explicit.activities.maxDailyBackgroundModelCalls,0);
 assert.equal(explicit.memory.automatic,false);assert.equal(explicit.expressions.enabled,false);
 assert.equal(explicit.expressions.stickerChance,0.1);
 assert.equal(explicit.qq,undefined,'Feature defaults cannot authenticate an account');
});

test('memory admission distinguishes file cache, resident pressure and sustained recovery',()=>{
 let at=0,current=960,inactive=400,reads=0;
 const pressure=createMemoryPressure({now:()=>at,interval:5,read:path=>{
  reads++;return path.endsWith('memory.max')?'1024':path.endsWith('memory.current')?String(current):'inactive_file '+inactive;
 }});
 assert.equal(pressure(),false,'Reclaimable cache alone is not resident pressure');
 const first=reads;pressure();assert.equal(reads,first,'Multiple callers reuse the same short observation');
 at+=5;current=990;assert.equal(pressure(),true,'Hard limit proximity still defers work');
 current=700;inactive=100;
 for(let n=0;n<3;n++){at+=5;assert.equal(pressure(),n<2,'Recovery requires three clear samples');}
 at+=5;current=900;inactive=0;assert.equal(pressure(),true);
});

test('unlimited or unavailable cgroups leave platform-independent foreground behavior intact',()=>{
 assert.equal(createMemoryPressure({read:path=>path.endsWith('memory.max')?'max':'0'})(),false);
 assert.equal(createMemoryPressure({read:()=>{throw Error('not supported');}})(),false);
});
test('daily jitter prevents mechanical 09:00 and 21:00 clock-punching while staying deterministic across restarts',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-jitter-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-11-25T13:00:00Z');
 const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'jitter-test',dataDir,owners:[route],clawchat:{route}};
 const make=()=>createCompanionPolicy(options,route,{now:()=>at});
 const policy=make();
 at=Date.parse('2026-11-26T01:00:00Z');
 const offsets=policy.status().todayOffsets;
 assert.ok(offsets.contact>=15&&offsets.contact<=90);
 assert.ok(offsets.browse>=30&&offsets.browse<=180);
 assert.ok(offsets.diary>=5&&offsets.diary<=40);
 assert.equal(policy.contactReason(),'morning-jitter','Must not fire contact on the dot at 09:00');
 assert.equal((await policy.tick({dispatch:()=>{throw Error('should not browse at 09:00 sharp');}})).state,'idle');
 assert.deepEqual(make().status().todayOffsets,offsets);
 at=Date.parse('2026-11-26T01:00:00Z')+(offsets.contact-1)*60_000;
 assert.equal(policy.contactReason(),'morning-jitter');
 at=Date.parse('2026-11-26T01:00:00Z')+offsets.contact*60_000;
 assert.equal(policy.contactReason(),null);
 at=Date.parse('2026-11-26T01:00:00Z')+(offsets.browse-1)*60_000;
 assert.equal((await policy.tick({dispatch:()=>true})).state,'idle');
 at=Date.parse('2026-11-26T01:00:00Z')+offsets.browse*60_000;
 const b=await policy.tick({dispatch:job=>{policy.accept(job.id,'s','in-b');return true;}});
 assert.equal(policy.getJob(b.jobId).kind,'browse');
 policy.finish(['in-b'],{text:'看完了',completed:true});policy.delivery(b.jobId,{begin:true});policy.delivery(b.jobId,{confirmed:true});
 at=Date.parse('2026-11-26T13:00:00Z');
 assert.equal((await policy.tick({hasDiarySources:()=>true,dispatch:()=>true})).state,'idle');
 at=Date.parse('2026-11-26T13:00:00Z')+offsets.diary*60_000;
 const d=await policy.tick({hasDiarySources:()=>true,dispatch:job=>{policy.accept(job.id,'s','in-d');return true;}});
 assert.equal(policy.getJob(d.jobId).kind,'diary');
 const seen=new Set();
 for(let i=0;i<7;i++){at=Date.parse('2026-11-26T01:00:00Z')+i*86400_000;seen.add(policy.status().todayOffsets.contact);}
 assert.ok(seen.size>=4,'Offsets vary naturally across days');
});

test('default quiet hours 23:00-09:00, 2h diary cooldown, overnight suppression and morning delivery jitter',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-notify-opt-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-12-07T06:00:00Z'); // 14:00+08
 const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'notify-opt',dataDir,owners:[route],clawchat:{route}};
 const policy=createCompanionPolicy(options,route,{now:()=>at});
 const s=policy.status().settings;
 assert.equal(s.awakeFrom,9);assert.equal(s.awakeTo,23);

 // 1. Browse at 18:07+08, diary written at 21:37+08 (>2h after browse, <4h ordinary cooldown) -> delivers same evening!
 at=Date.parse('2026-12-07T10:07:00Z'); // 18:07+08
 const b1=await policy.tick({dispatch:j=>{policy.accept(j.id,'s','b1');return true;}});
 assert.equal(policy.getJob(b1.jobId).kind,'browse');
 policy.finish(['b1'],{text:'刷到《红豆》翻唱',completed:true});
 assert.equal(policy.delivery(b1.jobId,{begin:true}),null);
 policy.delivery(b1.jobId,{confirmed:true});

 at=Date.parse('2026-12-07T13:45:00Z'); // 21:45+08 (3h38m after browse: ordinary contact still in 4h cooldown, diary uses 2h cap)
 assert.equal(policy.contactReason(),'cooldown');
 const d1=await policy.tick({hasDiarySources:()=>true,dispatch:j=>{policy.accept(j.id,'s','d1');return true;}});
 assert.equal(policy.getJob(d1.jobId).kind,'diary');
 policy.finish(['d1'],{text:'2026-12-07 伙伴日记',completed:true});
 assert.equal(policy.delivery(d1.jobId,{begin:true}),null,'Diary uses 2h cooldown cap so evening delivery succeeds');
 policy.delivery(d1.jobId,{confirmed:true});

 // 2. Quiet hours start at 23:00+08 (22:30+08 is still awake, 23:00+08 is quiet-hours)
 at=Date.parse('2026-12-07T14:30:00Z'); // 22:30+08
 assert.notEqual(policy.status().blockedReason,'quiet-hours');
 at=Date.parse('2026-12-07T15:00:00Z'); // 23:00+08
 assert.equal(policy.status().blockedReason,'quiet-hours');

 // 3. Overnight held diary is suppressed next morning without consuming next-day quota or blocking tick()
 at=Date.parse('2026-12-08T13:45:00Z'); // 21:45+08 next day
 const d2=await policy.tick({hasDiarySources:()=>true,dispatch:j=>{policy.accept(j.id,'s','d2');return true;}});
 policy.finish(['d2'],{text:'2026-12-08 伙伴日记',completed:true});
 // Suppose owner was chatting until 22:30 so d2 was not delivered that night, then next morning 09:00+08 arrives:
 at=Date.parse('2026-12-09T01:00:00Z'); // 2026-12-09 09:00+08
 assert.equal(policy.delivery(d2.jobId,{begin:true}),'suppressed','Overnight diary must silently archive instead of firing at 09:00');
 assert.equal(policy.getJob(d2.jobId).state,'suppressed');
 assert.equal(policy.status().usage.automaticMessages,0);

 // 4. Queued noticeDelivery / delivery also respects morning-jitter at 09:00 sharp
 const noticeId='whalenest-bili-notice-'+'b'.repeat(64);
 const offsets=policy.status().todayOffsets;
 assert.equal(policy.noticeDelivery(noticeId,{begin:true}),'morning-jitter','Notice must not fire at 09:00 sharp');
 at=Date.parse('2026-12-09T01:00:00Z')+offsets.contact*60_000;
 assert.equal(policy.noticeDelivery(noticeId,{begin:true}),null,'Notice fires cleanly once morning jitter elapses');
 policy.noticeDelivery(noticeId,{confirmed:true});

 // 5. Stale browse (>3h old) is suppressed rather than delivered late
 at=Date.parse('2026-12-09T06:00:00Z'); // 14:00+08
 const b2=await policy.tick({dispatch:j=>{policy.accept(j.id,'s','b2');return true;}});
 assert.equal(policy.getJob(b2.jobId).kind,'browse');
 policy.finish(['b2'],{text:'下午刷到的视频',completed:true});
 at=Date.parse('2026-12-09T09:05:00Z'); // 17:05+08 (>3h later)
 assert.equal(policy.delivery(b2.jobId,{begin:true}),'suppressed');
 assert.equal(policy.getJob(b2.jobId).state,'suppressed');
});

test('isQuietHours and ignoreQuietHours allow authorized reply notices during quiet hours without bypassing pause or budget',async t=>{
 const f=await fixture(t,2);
 f.setTime('2026-12-07T06:00:00Z'); // 14:00+08 awake
 assert.equal(f.policy.isQuietHours(),false);
 assert.equal(f.policy.isQuietHours(Date.parse('2026-12-07T16:00:00Z')),true); // 00:00+08 quiet
 f.setTime('2026-12-07T16:00:00Z'); // 00:00+08 quiet
 assert.equal(f.policy.isQuietHours(),true);
 assert.equal(f.policy.maintenanceReason('reply_notice'),'quiet-hours');
 assert.equal(f.policy.maintenanceReason('reply_notice',{ignoreQuietHours:true}),null);
 const id=f.policy.reserveNotice({ignoreQuietHours:true});
 assert.ok(id);
 f.policy.settle(id,{complete:true});
 assert.equal(f.policy.status().usage.byKind.reply_notice,1);
 // Pause still blocks even with ignoreQuietHours
 f.policy.configure({paused:true});
 assert.equal(f.policy.maintenanceReason('reply_notice',{ignoreQuietHours:true}),'paused');
 assert.throws(()=>f.policy.reserveNotice({ignoreQuietHours:true}),/paused/);
 f.policy.configure({paused:false,awakeFrom:0,awakeTo:24});
 assert.equal(f.policy.isQuietHours(),false);
});

test('US-002: fresh clone silent icebreak obeys quiet hours, morning jitter, 1x limit, silent lock, early reply, self-test exclusion, 48h expiry and uncertain crash recovery',async t=>{
 // 1. Bind at 01:00+08 -> 03:00 quiet-hours -> 09:00 morning-jitter -> post-jitter 1x icebreak -> 24h silent lock -> owner reply unlocks -> 72h graduates
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-icebreak-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-07T17:00:00Z'); // 2026-12-08 01:00+08
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'icebreak-1',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  assert.deepEqual(policy.status().onboarding,{eligible:true,boundAt:at,ownerTurns:0,firstVoiceDone:false,silentIcebreak:'pending',callHintDone:false,graduatedAt:null,prologueStage:'opening'});
  assert.equal(policy.silentIcebreakReason(),'silent-icebreak-too-early');
  assert.equal(policy.contactReason(),'onboarding-silent-wait');

  // 03:00+08 (+2h): blocked by quiet-hours
  at=Date.parse('2026-12-07T19:00:00Z');
  assert.equal(policy.silentIcebreakReason(),'quiet-hours');
  assert.equal((await policy.tick({dispatch:()=>{throw Error('must not dispatch in quiet hours');}})).reason,'quiet-hours');

  // 09:00+08 (+8h): blocked by morning-jitter; browse blocked by onboarding-silent-wait
  at=Date.parse('2026-12-08T01:00:00Z');
  const offsets=policy.status().todayOffsets;
  assert.equal(policy.silentIcebreakReason(),'morning-jitter');
  assert.equal((await policy.tick({dispatch:()=>{throw Error('must not browse before owner speaks');}})).reason,'onboarding-silent-wait');

  // After morning jitter: silent icebreak allowed once
  at=Date.parse('2026-12-08T01:00:00Z')+offsets.contact*60_000;
  assert.equal(policy.silentIcebreakReason(),null);
  const job=policy.queueSilentIcebreak('温和破冰提示');
  assert.equal(job.kind,'contact');assert.equal(job.onboarding,'silent-icebreak');
  await policy.dispatchJob(job.id,j=>{policy.accept(j.id,'s1','in-ice-1');return true;});
  policy.finish(['in-ice-1'],{text:'主人忙的话先忙你的，有空再来找我唠嗑呀。',completed:true});
  assert.equal(policy.delivery(job.id,{begin:true}),null);
  assert.equal(policy.delivery(job.id,{confirmed:true}),null);
  assert.equal(policy.status().usage.automaticMessages,1);
  assert.equal(policy.status().onboarding.silentIcebreak,'sent');

  // 24h later, owner still silent: regular contact & browse stay blocked (zero idle burn)
  at+=24*60*60*1000;
  assert.equal(policy.silentIcebreakReason(),'silent-icebreak-sent');
  assert.equal(policy.contactReason(),'onboarding-silent-wait');
  assert.equal((await policy.tick({dispatch:()=>{throw Error('must stay silent until owner speaks');}})).reason,'onboarding-silent-wait');

  // Self-test message must NOT increment ownerTurns or unlock silent lock
  policy.input('运维自测：检查状态',{id:'st-1',route});
  assert.equal(policy.status().onboarding.ownerTurns,0);
  assert.equal(policy.contactReason(),'onboarding-silent-wait');

  // Real owner message unlocks regular contact & browse
  policy.input('你好呀，刚忙完',{id:'real-1',route});
  assert.equal(policy.status().onboarding.ownerTurns,1);
  assert.equal(policy.contactReason(),'owner-recently-active');
  at+=3*60*60*1000;
  assert.equal(policy.contactReason(),null);
  const browse=await policy.tick({dispatch:j=>{policy.accept(j.id,'s1','in-b');return true;}});
  assert.equal(policy.getJob(browse.jobId).kind,'browse');
  policy.finish(['in-b'],{text:'刷到了好玩的',completed:true});policy.delivery(browse.jobId,{begin:true});policy.delivery(browse.jobId,{confirmed:true});

  // After 72h: automatically graduates
  at=policy.status().onboarding.boundAt+72*60*60*1000;
  assert.equal(policy.status().onboarding.graduatedAt,at);
  assert.equal(policy.shouldGuaranteeFirstVoice(),false);
  assert.equal(policy.shouldInjectCallHint(),false);
 }

 // 2. Early reply within 30m skips silent icebreak; self-test does not
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-icebreak-early-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T02:00:00Z'); // 10:00+08
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'icebreak-2',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  at+=30*60*1000;
  policy.input('运维自测',{id:'st-early',route});
  assert.equal(policy.status().onboarding.ownerTurns,0);
  assert.equal(policy.status().onboarding.silentIcebreak,'pending');
  policy.input('我回来啦',{id:'msg-early',route});
  assert.equal(policy.status().onboarding.ownerTurns,1);
  assert.equal(policy.status().onboarding.silentIcebreak,'skipped-replied');
  at+=3*60*60*1000;
  assert.equal(policy.silentIcebreakReason(),'owner-already-replied');
 }

 // 3. Exceeding 48h expires silent icebreak
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-icebreak-exp-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T02:00:00Z');
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'icebreak-3',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  at+=48*60*60*1000+60_000;
  assert.equal(policy.silentIcebreakReason(),'silent-icebreak-expired');
  assert.equal(policy.status().onboarding.silentIcebreak,'expired');
 }

 // 4. Crash while silent icebreak is running -> uncertain on restart, never resends
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-icebreak-crash-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T02:00:00Z');
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'icebreak-4',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  at+=3*60*60*1000;
  const job=policy.queueSilentIcebreak('温和破冰提示');
  policy.accept(job.id,'s-crash','in-crash');
  // Simulate crash & restart while job is still 'running'
  const restarted=createCompanionPolicy(options,route,{now:()=>at+60_000});
  assert.equal(restarted.getJob(job.id).state,'uncertain');
  assert.equal(restarted.status().onboarding.silentIcebreak,'uncertain');
  assert.equal(restarted.silentIcebreakReason(),'silent-icebreak-uncertain');
 }
});

test('US-005: existing policy or historical sessions stay 100% immune and rollback preserves old config cleanly',async t=>{
 // 1. Existing companion-policy.json without onboarding -> eligible: false, custom settings intact
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-old-policy-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const at=Date.parse('2026-12-08T04:00:00Z');
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'old-1',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  // Seed a pre-upgrade policy file (no onboarding field) with custom settings
  const seed=createCompanionPolicy({...options,clawchat:{route}},route,{now:()=>at-86400_000});
  seed.configure({awakeFrom:10,maxProactivePerDay:3,idleMinutes:60});
  const raw=JSON.parse(await (await import('node:fs/promises')).readFile(join(dataDir,'companion-policy.json'),'utf8'));
  delete raw.onboarding;
  await writeFile(join(dataDir,'companion-policy.json'),JSON.stringify(raw));

  const upgraded=createCompanionPolicy(options,route,{now:()=>at});
  assert.equal(upgraded.status().onboarding.eligible,false);
  assert.equal(upgraded.status().onboarding.silentIcebreak,'ineligible');
  assert.equal(upgraded.status().settings.awakeFrom,10);
  assert.equal(upgraded.status().settings.maxProactivePerDay,3);
  assert.equal(upgraded.status().settings.idleMinutes,60);
  assert.equal(upgraded.shouldGuaranteeFirstVoice(),false);
  assert.equal(upgraded.shouldInjectCallHint(),false);
  assert.equal(upgraded.silentIcebreakReason(),'onboarding-ineligible');
 }

 // 2. Pre-existing historical runtime.json sessions -> eligible: false
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-old-runtime-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const at=Date.parse('2026-12-08T04:00:00Z');
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'old-2',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  writeState(join(dataDir,'runtime.json'),{schema:1,instanceId:'old-2',sessions:{k1:'s1'},inputs:{},outbox:{}});
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  assert.equal(policy.status().onboarding.eligible,false);
 }

 // 3. Pre-existing aurabot/sessions.json -> eligible: false
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-old-qq-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const at=Date.parse('2026-12-08T04:00:00Z');
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'old-3',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  writeState(join(dataDir,'aurabot/sessions.json'),{'private:1':{sessionId:'old-qq-s'}});
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  assert.equal(policy.status().onboarding.eligible,false);
 }

 // 4. Rollback compatibility: legacy reader ignores top-level onboarding without error or losing settings
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-rollback-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const at=Date.parse('2026-12-08T04:00:00Z');
  const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'rb-1',dataDir,owners:[route],clawchat:{firstBinding:true,route}};
  const policy=createCompanionPolicy(options,route,{now:()=>at});
  policy.configure({awakeFrom:10,diaryHour:22});
  policy.input('第一句',{id:'m1',route});
  const saved=JSON.parse(await (await import('node:fs/promises')).readFile(join(dataDir,'companion-policy.json'),'utf8'));
  assert.equal(saved.schema,2,'Schema version must stay 2 for backward compatibility');
  assert.ok(saved.onboarding&&saved.onboarding.eligible===true);
  const legacySettingKeys=new Set(['automatic','contactEnabled','callInviteEnabled','proactivePlatform','paused','timezone','awakeFrom','awakeTo','idleMinutes','cooldownMinutes','maxProactivePerDay','maxBrowsePerDay','diaryHour','interests']);
  for(const k of Object.keys(saved.settings))assert.ok(legacySettingKeys.has(k),'No unknown key in settings: '+k);
  assert.equal(saved.settings.awakeFrom,10);assert.equal(saved.settings.diaryHour,22);
 }
});

test('US-004: 72h turn>=3 capability light hint gates cleanly, forbids private URLs on QQ, and graduates at 72h',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-us004-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-12-08T04:00:00Z');
 const cc={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const options={instanceId:'us004-1',dataDir,owners:[cc,qq],clawchat:{firstBinding:true,route:cc}};
 const policy=createCompanionPolicy(options,cc,{now:()=>at});

 // Turns 1 & 2: not injected
 policy.input('第一句',{id:'m1',route:cc});
 assert.equal(policy.shouldInjectCallHint(),false);
 policy.input('第二句',{id:'m2',route:qq});
 assert.equal(policy.shouldInjectCallHint(),false);

 // Turn 3: eligible! If interrupted (not marked done), remains eligible on next turn
 policy.input('第三句',{id:'m3',route:cc});
 assert.equal(policy.shouldInjectCallHint(),true);
 assert.equal(policy.shouldInjectCallHint(),true,'Unfinished turn must not consume callHintDone');

 // Completed turn marks consumed -> Turn 4 zero injection
 assert.equal(policy.markCallHintDone(),true);
 assert.equal(policy.status().onboarding.callHintDone,true);
 policy.input('第四句',{id:'m4',route:cc});
 assert.equal(policy.shouldInjectCallHint(),false);

 // Verify QQ vs ClawChat hint copy rules (no private URLs on QQ, verbal guide back to ClawChat)
 const ccHint=onboardingCallHintText('clawchat');
 assert.match(ccHint,/实时语音电话/);
 assert.match(ccHint,/唱歌|画画/);
 const qqHint=onboardingCallHintText('qq');
 assert.match(qqHint,/ClawChat/);
 assert.match(qqHint,/严禁输出.*8897.*8898/);
 assert.doesNotMatch(qqHint,/https?:\/\//);

 // Graduation at 72h blocks unconsumed call hint
 const dataDir2=await mkdtemp(join(tmpdir(),'whalenest-us004-72h-'));t.after(()=>rm(dataDir2,{recursive:true,force:true}));
 let at2=Date.parse('2026-12-08T04:00:00Z');
 const policy2=createCompanionPolicy({...options,dataDir:dataDir2},cc,{now:()=>at2});
 policy2.input('1',{id:'a1',route:cc});policy2.input('2',{id:'a2',route:cc});policy2.input('3',{id:'a3',route:cc});
 assert.equal(policy2.shouldInjectCallHint(),true);
 at2+=72*60*60*1000;
 assert.equal(policy2.shouldInjectCallHint(),false);
 assert.equal(policy2.status().onboarding.graduatedAt,at2);
});

test('P0-1: companion-policy startup auto-falls back proactivePlatform from qq to clawchat when QQ is disabled or unlinked',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-p01-boot-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const at=Date.parse('2026-12-08T04:00:00Z');
 const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const optionsLinked={instanceId:'p01-boot',dataDir,owners:[cc,qq],clawchat:{route:cc},qq:{enabled:true},activities:{automatic:true,contactEnabled:true}};
 const p1=createCompanionPolicy(optionsLinked,cc,{now:()=>at,available:()=>true});
 p1.configure({proactivePlatform:'qq',idleMinutes:0,awakeFrom:0,awakeTo:24});
 const queued=p1.queueContact('待发QQ搭话');
 assert.equal(p1.proactiveGeneration(),1);

 // Boot with QQ disabled (disconnected) -> auto fallback to clawchat, generation bumped, queued QQ job suppressed
 const optionsDisconnected={...optionsLinked,qq:{enabled:false}};
 const p2=createCompanionPolicy(optionsDisconnected,cc,{now:()=>at,available:r=>r.channel==='clawchat'});
 assert.equal(p2.status().settings.proactivePlatform,'clawchat');
 assert.equal(p2.proactiveGeneration(),2);
 assert.equal(p2.getJob(queued.id).state,'suppressed');
 assert.equal(p2.target().ok,true);
 assert.equal(p2.target().route.channel,'clawchat');
 assert.equal(p2.contactReason(),null);
});

test('P0-2: browse skips unavailable target, deferred browse never starves diary, platform switch cleans deferred, and cross-day deferred suppresses cleanly',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-p02-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-12-08T04:00:00Z'); // 12:00+08
 let qqOnline=true;
 const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const options={instanceId:'p02',dataDir,owners:[cc,qq],clawchat:{route:cc},qq:{enabled:true},activities:{automatic:true,contactEnabled:true,maxDailyBackgroundModelCalls:10}};
 const policy=createCompanionPolicy(options,cc,{now:()=>at,available:r=>r.channel!=='qq'||qqOnline});
 policy.configure({proactivePlatform:'qq',awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0,diaryHour:21,interests:['音乐']});

 // 1. QQ temporarily offline -> tick() must NOT create a target-less deferred browse job
 qqOnline=false;
 let dispatched=[];
 const idleRes=await policy.tick({dispatch:job=>{dispatched.push(job);return false;},hasDiarySources:()=>false});
 assert.equal(idleRes.state,'idle');
 assert.equal(dispatched.length,0);
 assert.equal(policy.pendingBrowses().length,0);

 // 2. Suppose a browse job becomes deferred while QQ is online (e.g. busy), then evening comes (within 3h so browse is still deferred) with QQ offline: diary MUST NOT be starved
 at=Date.parse('2026-12-08T12:30:00Z'); // 20:30+08
 qqOnline=true;
 const defRes=await policy.tick({dispatch:job=>{dispatched.push(job);return false;},hasDiarySources:()=>false});
 assert.equal(defRes.state,'deferred');
 assert.equal(policy.getJob(defRes.jobId).kind,'browse');
 assert.equal(policy.getJob(defRes.jobId).state,'deferred');
 qqOnline=false;
 at=Date.parse('2026-12-08T13:50:00Z'); // 21:50+08 (only 1h20m later -> browse is still deferred)
 const diaryTick=await policy.tick({dispatch:job=>{dispatched.push(job);policy.accept(job.id,'s','diary-in');return true;},hasDiarySources:()=>true});
 assert.equal(diaryTick.state,'running','Offline-capable diary must run even when a deferred browse exists today');
 assert.equal(policy.getJob(diaryTick.jobId).kind,'diary');
 assert.equal(policy.getJob(defRes.jobId).state,'deferred','Browse is still deferred before platform switch');
 policy.finish(['diary-in'],{text:'日记已保存',completed:true});
 policy.delivery(diaryTick.jobId,{confirmed:true});

 // 3. configure() switching proactivePlatform cancels live deferred browse even when it had no targetBasis
 qqOnline=true;
 policy.configure({proactivePlatform:'clawchat'});
 assert.equal(policy.getJob(defRes.jobId).state,'cancelled');
 assert.equal(policy.contactReason(),null);

 // 4. Cross-day deferred job auto-suppresses and never permanently deadlocks contactReason() with background-job-active
 const defDay1=await policy.tick({dispatch:()=>false,hasDiarySources:()=>false});
 assert.equal(defDay1.state,'deferred');
 at=Date.parse('2026-12-09T00:05:00Z'); // next calendar day 08:05+08 -> let's test at 12:00+08 (and cross-day check even <3h across midnight)
 at=Date.parse('2026-12-08T16:05:00Z'); // 2026-12-09 00:05+08 (2h15m later, <3h but new calendar day)
 assert.equal(policy.contactReason(),null,'Cross-day deferred job must not deadlock contactReason');
 assert.equal(policy.getJob(defDay1.jobId).state,'suppressed');
});

test('P0-3: uncertain jobs preserve audit state and anti-resend hold, but stop blocking new scheduling after 30m or next day',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-p03-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-12-08T04:00:00Z'); // 12:00+08
 const cc={channel:'clawchat',account:'agent',sender:'alice',kind:'private',conversation:'dm'};
 const options={instanceId:'p03',dataDir,owners:[cc],clawchat:{route:cc},activities:{automatic:true,contactEnabled:true,maxDailyBackgroundModelCalls:10}};
 let policy=createCompanionPolicy(options,cc,{now:()=>at});
 policy.configure({awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0,maxProactivePerDay:4,maxBrowsePerDay:2,diaryHour:21,interests:['海洋']});

 // Start a contact job and crash while running -> restart marks it uncertain
 const c1=policy.queueContact('第一条搭话');
 policy.accept(c1.id,'s1','in-1');
 policy=createCompanionPolicy(options,cc,{now:()=>at});
 assert.equal(policy.getJob(c1.id).state,'uncertain');
 // Within 30 minutes: still blocks new contact and tick, and cannot be delivered or reserved
 assert.equal(policy.contactReason(),'background-job-active');
 assert.equal((await policy.tick({dispatch:()=>true})).state,'waiting');
 assert.equal(policy.delivery(c1.id),'held');
 assert.throws(()=>policy.reserve(c1.id),/not active/);

 // After 30 minutes: audit state stays 'uncertain' and delivery stays 'held', but new contact/browse/diary are unblocked!
 at+=31*60*1000;
 assert.equal(policy.getJob(c1.id).state,'uncertain','Audit state must remain uncertain');
 assert.equal(policy.delivery(c1.id),'held','Uncertain job must never resend');
 assert.equal(policy.contactReason(),null,'Stale uncertain job >30m must stop blocking contact');
 const browse=await policy.tick({dispatch:job=>{policy.accept(job.id,'s2','b-1');return true;}});
 assert.equal(browse.state,'running');
 assert.equal(policy.getJob(browse.jobId).kind,'browse');

 // Crash browse too -> next calendar day (<30m elapsed across midnight) immediately unblocks next day's contact, browse, and diary
 at=Date.parse('2026-12-08T15:55:00Z'); // 23:55+08
 policy=createCompanionPolicy(options,cc,{now:()=>at});
 assert.equal(policy.getJob(browse.jobId).state,'uncertain');
 at=Date.parse('2026-12-08T16:05:00Z'); // 2026-12-09 00:05+08 (only 10m later, but new calendar day)
 assert.equal(policy.getJob(browse.jobId).state,'uncertain');
 assert.equal(policy.delivery(browse.jobId),'held');
 assert.equal(policy.contactReason(),null,'Cross-day uncertain job must not block next day contact');
 const nextDayBrowse=await policy.tick({dispatch:job=>{policy.accept(job.id,'s3','b-2');return true;}});
 assert.equal(nextDayBrowse.state,'running');
 assert.equal(policy.getJob(nextDayBrowse.jobId).date,'2026-12-09');
});

test('Stage 2 US-003: 4-act prologueStage transitions cleanly, merges 72h turn-3 hint with zero stacking, ignores self-test/realtimeVoice, and stays immune for legacy instances',async t=>{
 // 1. Full path: opening -> naming (Turn 1) -> early markOwnerNamed() -> settling -> Turn 2 silent -> Turn 3 settling -> echo_pending -> confirmed contact -> done
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-prologue-early-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T04:00:00Z');
  const cc={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'prologue-1',dataDir,owners:[cc],clawchat:{firstBinding:true,route:cc}};
  const policy=createCompanionPolicy(options,cc,{now:()=>at});
  assert.equal(policy.status().onboarding.prologueStage,'opening');
  assert.equal(policy.prologueHintStage({ownerName:''}),null);

  // Self-test and realtime voice do NOT advance ownerTurns or prologueStage (realtime voice still updates lastOwnerAt)
  policy.input('运维自测：预检',{id:'st-0',route:cc});
  assert.equal(policy.status().onboarding.ownerTurns,0);
  assert.equal(policy.status().onboarding.prologueStage,'opening');
  at+=60_000;
  policy.input('实时通话第一句',{id:'voice-0',route:cc,realtimeVoice:true});
  assert.equal(policy.status().lastOwnerAt,at);
  assert.equal(policy.status().onboarding.ownerTurns,0);
  assert.equal(policy.status().onboarding.prologueStage,'opening');

  // Turn 1: opening -> naming; naming hint active while ownerName is empty
  policy.input('你好呀',{id:'t1',route:cc});
  assert.equal(policy.status().onboarding.ownerTurns,1);
  assert.equal(policy.status().onboarding.prologueStage,'naming');
  assert.equal(policy.prologueHintStage({ownerName:''}),'naming');
  assert.equal(policy.shouldInjectCallHint(),false);

  // User sets ownerName during Turn 1 -> immediately transitions naming -> settling
  assert.equal(policy.markOwnerNamed(),true);
  assert.equal(policy.status().onboarding.prologueStage,'settling');
  policy.completePrologueTurn({stage:'naming',completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'settling');

  // Turn 2: already named -> NO naming hint and NOT yet Turn 3 settling hint
  policy.input('今天挺忙的',{id:'t2',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:'阿白'}),null);
  assert.equal(policy.shouldInjectCallHint(),false);
  policy.completePrologueTurn({stage:null,completed:true});

  // Turn 3: settling hint active (single hint, replaces old turn-3 hint with zero stacking)
  policy.input('平时能干嘛',{id:'t3',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:'阿白'}),'settling');
  assert.equal(policy.shouldInjectCallHint(),true);
  // Interrupted turn does NOT consume settling
  policy.completePrologueTurn({stage:'settling',completed:false});
  assert.equal(policy.status().onboarding.callHintDone,false);
  assert.equal(policy.status().onboarding.prologueStage,'settling');
  // Completed Turn 3 marks callHintDone=true and moves to echo_pending
  policy.completePrologueTurn({stage:'settling',completed:true});
  assert.equal(policy.status().onboarding.callHintDone,true);
  assert.equal(policy.status().onboarding.prologueStage,'echo_pending');
  assert.equal(policy.shouldInjectPrologueEcho(),true);

  // Turn 4: zero foreground hint
  policy.input('晚安',{id:'t4',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:'阿白'}),null);

  // Suppressed/silent regular contact does NOT consume echo_pending; confirmed regular contact DOES transition echo_pending -> done
  at+=3*60*60*1000;
  const silentJob=policy.queueContact('第一次尝试',{prologueEcho:true});
  policy.accept(silentJob.id,'s1','in-silent');
  policy.finish(['in-silent'],{text:'[沉默]',completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'echo_pending');
  assert.equal(policy.shouldInjectPrologueEcho(),true);

  const realJob=policy.queueContact('搬家首日主动找你',{prologueEcho:true});
  policy.accept(realJob.id,'s1','in-echo');
  policy.finish(['in-echo'],{text:'阿白在忙吗？刚安顿好来打个招呼',completed:true});
  assert.equal(policy.delivery(realJob.id,{begin:true}),null);
  assert.equal(policy.status().onboarding.prologueStage,'echo_pending','Unconfirmed delivery must not consume echo_pending');
  assert.equal(policy.delivery(realJob.id,{confirmed:true}),null);
  assert.equal(policy.status().onboarding.prologueStage,'done');
  assert.equal(policy.shouldInjectPrologueEcho(),false);
 }

 // 2. Unnamed through Turn 2 auto-advances naming -> settling on Turn 2 completion; un-triggered settling auto-advances on Turn 4 completion
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-prologue-auto-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  let at=Date.parse('2026-12-08T04:00:00Z');
  const cc={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'prologue-2',dataDir,owners:[cc],clawchat:{firstBinding:true,route:cc}};
  const policy=createCompanionPolicy(options,cc,{now:()=>at});
  policy.input('帮我查个资料',{id:'a1',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:''}),'naming');
  policy.completePrologueTurn({stage:'naming',completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'naming','Turn 1 without name stays naming for Turn 2');

  policy.input('再查一个',{id:'a2',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:''}),'naming');
  policy.completePrologueTurn({stage:'naming',completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'settling','Turn 2 completion without name auto-advances to settling');

  policy.input('第三句',{id:'a3',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:''}),'settling');
  policy.completePrologueTurn({stage:null,completed:true}); // simulate not injected
  assert.equal(policy.status().onboarding.prologueStage,'settling');

  policy.input('第四句',{id:'a4',route:cc});
  assert.equal(policy.prologueHintStage({ownerName:''}),'settling');
  policy.completePrologueTurn({stage:null,completed:true});
  assert.equal(policy.status().onboarding.prologueStage,'echo_pending','Turn 4 completion auto-advances settling to echo_pending');

  // 72h graduation forces echo_pending -> done
  at+=72*60*60*1000;
  assert.equal(policy.shouldInjectPrologueEcho(),false);
  assert.equal(policy.status().onboarding.prologueStage,'done');
 }

 // 3. Smooth derivation from legacy onboarding states without prologueStage & copy constraints
 {
  const dataDir=await mkdtemp(join(tmpdir(),'whalenest-prologue-legacy-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const at=Date.parse('2026-12-08T04:00:00Z');
  const cc={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
  const options={instanceId:'prologue-legacy',dataDir,owners:[cc],clawchat:{firstBinding:true,route:cc}};
  const seed=createCompanionPolicy(options,cc,{now:()=>at});
  const file=join(dataDir,'companion-policy.json');
  const readRaw=async()=>JSON.parse(await (await import('node:fs/promises')).readFile(file,'utf8'));

  // Legacy eligible mid-onboarding with callHintDone=true -> derives echo_pending
  const raw1=await readRaw();
  delete raw1.onboarding.prologueStage;
  raw1.onboarding.ownerTurns=3;raw1.onboarding.callHintDone=true;
  await writeFile(file,JSON.stringify(raw1));
  assert.equal(createCompanionPolicy(options,cc,{now:()=>at}).status().onboarding.prologueStage,'echo_pending');

  // Legacy eligible with ownerTurns=2, callHintDone=false -> derives naming
  const raw2=await readRaw();
  delete raw2.onboarding.prologueStage;
  raw2.onboarding.ownerTurns=2;raw2.onboarding.callHintDone=false;
  await writeFile(file,JSON.stringify(raw2));
  assert.equal(createCompanionPolicy(options,cc,{now:()=>at}).status().onboarding.prologueStage,'naming');

  // Legacy ineligible instance -> always done
  const raw3=await readRaw();
  delete raw3.onboarding.prologueStage;
  raw3.onboarding.eligible=false;
  await writeFile(file,JSON.stringify(raw3));
  assert.equal(createCompanionPolicy(options,cc,{now:()=>at}).status().onboarding.prologueStage,'done');

  // Verify naming & settling prompt copy
  const namingCopy=onboardingPrologueHintText('naming','clawchat');
  assert.match(namingCopy,/鲸鱼娘/);
  assert.match(namingCopy,/companion_addressing/);
  assert.match(namingCopy,/不打断查户口/);
  const settlingCc=onboardingPrologueHintText('settling','clawchat');
  assert.match(settlingCc,/生活节奏/);
  assert.equal(settlingCc.includes('主人'),false);
  const settlingQq=onboardingPrologueHintText('settling','qq');
  assert.match(settlingQq,/ClawChat/);
  assert.match(settlingQq,/8897.*8898/);
  assert.doesNotMatch(settlingQq,/https?:\/\//);
  assert.equal(settlingQq.includes('主人'),false);
 }
});

test('Stage 1 US-005: active realtime call defers browse, diary, bili-inbox, memory and qq_social without failed state or quota burn, and recovers same-day diary after hangup',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-us005-call-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let at=Date.parse('2026-12-10T06:00:00Z'); // 14:00+08
 const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'us005-active-call',dataDir,owners:[route],clawchat:{route},activities:{automatic:true,contactEnabled:true,maxDailyBackgroundModelCalls:20}};
 const policy=createCompanionPolicy(options,route,{now:()=>at});
 policy.configure({awakeFrom:9,awakeTo:23,idleMinutes:0,cooldownMinutes:0,diaryHour:21,interests:['音乐']});

 const setCall=active=>writeState(callStateFile(options),{active,pid:process.pid,owner:route.sender,chat:route.conversation,at});

 // 1. Active call during afternoon browse window -> browse, bili-inbox, memory, qq_social all return 'active-call' without burning quota or failing
 setCall(true);
 let dispatches=0;
 const browseBlocked=await policy.tick({dispatch:()=>{dispatches++;return true;},hasDiarySources:()=>false});
 assert.deepEqual(browseBlocked,{state:'blocked',reason:'active-call'});
 assert.equal(dispatches,0);
 assert.equal(policy.status().blockedReason,'active-call');
 assert.equal(policy.maintenanceReason('memory'),'active-call');
 assert.equal(policy.maintenanceReason('qq_social'),'active-call');
 assert.equal(policy.maintenanceReason('reply_notice'),'active-call');
 const memory=createMemoryAdapter({},options,policy);t.after(()=>memory.close());
 assert.equal(memory.status().blockedReason,'active-call');
 assert.deepEqual(await memory.consolidate(),{ok:false,state:'blocked',reason:'active-call'});
 const noticeId='whalenest-bili-notice-'+'d'.repeat(64);
 assert.equal(policy.noticeDelivery(noticeId,{begin:true}),'active-call');
 assert.equal(policy.status().usage.modelRequests,0);
 assert.equal(policy.status().usage.automaticMessages,0);

 // 2. Evening 21:00+08..21:45+08 during active call -> diary is deferred (NOT created/failed, zero quota used)
 at=Date.parse('2026-12-10T13:45:00Z'); // 21:45+08 (past 21:00 + max 40m diary offset)
 const diaryBlocked=await policy.tick({dispatch:()=>{dispatches++;return true;},hasDiarySources:()=>true});
 assert.deepEqual(diaryBlocked,{state:'blocked',reason:'active-call'});
 assert.equal(dispatches,0);
 assert.equal(policy.status().jobs.length,0,'Deferred diary must not create a failed job');

 // 3. Call hangs up at 21:50+08 (still inside awake window < 23:00) -> next tick writes and delivers today's diary cleanly, and bili-inbox resumes
 setCall(false);
 at=Date.parse('2026-12-10T13:50:00Z'); // 21:50+08
 assert.equal(policy.maintenanceReason('memory'),null);
 assert.equal(policy.maintenanceReason('qq_social'),null);
 const diaryRun=await policy.tick({
  dispatch:job=>{dispatches++;policy.accept(job.id,'s-diary','in-diary-1');return true;},
  hasDiarySources:()=>true,
 });
 assert.equal(diaryRun.state,'running');
 assert.equal(policy.getJob(diaryRun.jobId).kind,'diary');

 // If a call starts while diary is already running -> tick() returns active-call WITHOUT killing/cancelling the in-flight job
 setCall(true);
 assert.deepEqual(await policy.tick({dispatch:()=>{dispatches++;return true;},hasDiarySources:()=>true}),{state:'blocked',reason:'active-call'});
 assert.equal(policy.getJob(diaryRun.jobId).state,'running','Active call must not kill an already in-flight running job');
 assert.notEqual(policy.getJob(diaryRun.jobId).cancelRequested,true);

 // In-flight diary reserve() and budgetedStream MUST NOT throw 'active-call' or fail the job
 const diaryStreamReq={sessionId:'s-diary',messages:[{role:'user',source:{kind:'schedule',taskId:diaryRun.jobId}}]};
 let diaryStreamCalls=0;
 await assert.doesNotReject(Array.fromAsync(budgetedStream(policy,diaryStreamReq,async function*(){
  diaryStreamCalls++;
  yield {type:'usage',usage:{inputTokens:12,outputTokens:6}};
  yield {type:'finish'};
 })));
 assert.equal(diaryStreamCalls,1,'In-flight diary budgetedStream must complete during active call');
 assert.equal(policy.getJob(diaryRun.jobId).state,'running');

 // In-flight memory reserveMaintenance() MUST NOT throw 'active-call', while new admission checks still block
 const memContext={kind:'memory',runId:'mem-inflight-1',allowed:()=>true};
 let memStreamCalls=0;
 await assert.doesNotReject(Array.fromAsync(budgetedStream(policy,{messages:[]},async function*(){
  memStreamCalls++;
  yield {type:'finish'};
 },memContext)));
 assert.equal(memStreamCalls,1,'In-flight memory consolidation stream must not be killed by active call');
 assert.equal(policy.maintenanceReason('memory'),'active-call','New memory admission still returns active-call');
 assert.equal(policy.contactReason(),'active-call','New contact admission still returns active-call');
 assert.throws(()=>policy.accept(diaryRun.jobId,'s-diary','in-diary-1'),/already accepted/);

 policy.finish(['in-diary-1'],{text:'2026-12-10 伙伴日记',completed:true});
 assert.equal(policy.getJob(diaryRun.jobId).state,'awaiting-delivery','In-flight diary must settle to awaiting-delivery, never failed');

 // Delivery while call is still active -> deferred ('active-call', NOT suppressed/failed), then succeeds after hangup
 assert.equal(policy.delivery(diaryRun.jobId,{begin:true}),'active-call');
 assert.equal(policy.getJob(diaryRun.jobId).state,'awaiting-delivery');
 setCall(false);
 assert.equal(policy.delivery(diaryRun.jobId,{begin:true}),null);
 assert.equal(policy.delivery(diaryRun.jobId,{confirmed:true}),null);
 assert.equal(policy.getJob(diaryRun.jobId).state,'confirmed');
 assert.equal(policy.noticeDelivery(noticeId,{begin:true}),null);
 assert.equal(policy.noticeDelivery(noticeId,{confirmed:true}),null);

 // 4. Same guarantee for an in-flight browse job: new accept() blocks during active call, but already-running browse reserve() succeeds and delivery waits for hangup
 at=Date.parse('2026-12-11T05:00:00Z'); // Next day 13:00+08
 const browseRun=await policy.tick({
  dispatch:job=>{dispatches++;policy.accept(job.id,'s-browse','in-browse-1');return true;},
  hasDiarySources:()=>false,
 });
 assert.equal(browseRun.state,'running');
 assert.equal(policy.getJob(browseRun.jobId).kind,'browse');
 setCall(true);
 const browseStreamReq={sessionId:'s-browse',messages:[{role:'user',source:{kind:'schedule',taskId:browseRun.jobId}}]};
 let browseStreamCalls=0;
 await assert.doesNotReject(Array.fromAsync(budgetedStream(policy,browseStreamReq,async function*(){
  browseStreamCalls++;
  yield {type:'finish'};
 })));
 assert.equal(browseStreamCalls,1,'In-flight browse budgetedStream must complete during active call');
 policy.finish(['in-browse-1'],{text:'2026-12-11 B站探索分享',completed:true});
 assert.equal(policy.getJob(browseRun.jobId).state,'awaiting-delivery');
 assert.equal(policy.delivery(browseRun.jobId,{begin:true}),'active-call');
 setCall(false);
 assert.equal(policy.delivery(browseRun.jobId,{begin:true}),null);
 assert.equal(policy.delivery(browseRun.jobId,{confirmed:true}),null);
 assert.equal(policy.getJob(browseRun.jobId).state,'confirmed');

 // 5. Queued job (NOT yet accepted) MUST still be blocked by accept() when activeCall=true
 at=Date.parse('2026-12-12T05:00:00Z');
 let queuedJobId=null;
 const deferredTick=await policy.tick({
  dispatch:job=>{queuedJobId=job.id;return false;},
  hasDiarySources:()=>false,
 });
 assert.equal(deferredTick.state,'deferred');
 setCall(true);
 assert.throws(()=>policy.accept(queuedJobId,'s-q','in-q-1'),/active-call/,'New job admission via accept() must remain blocked during active call');
});
