import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {callStateFile} from '../src/call-state.mjs';
import {writeState} from '../src/state.mjs';
import {createCompanionPolicy,budgetedStream,localClock} from '../src/companion-policy.mjs';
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
