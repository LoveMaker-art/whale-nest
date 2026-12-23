import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AsyncResource} from 'node:async_hooks';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {createQQNative,enableQQNativeModules,qqSocialModule,QQ_NATIVE_MODULES} from '../src/qq-native.mjs';
import {createCompanionPolicy,budgetedStream} from '../src/companion-policy.mjs';
import {protectQQSocialRollback} from '../src/runtime-upgrade.mjs';
import {callStateFile} from '../src/call-state.mjs';
import {writeState} from '../src/state.mjs';
import {hash} from '../src/routing.mjs';

async function fixture(t,{limit=5,comments=3,friends=false,failLike=false,failModel=false,failComment=false,afterDraft,clock=()=>Date.parse('2030-01-01T04:00:00Z')}={}){
 const root=await mkdtemp(join(tmpdir(),'whalenest-qq-social-'));t.after(()=>rm(root,{recursive:true,force:true}));const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const route={channel:'clawchat',account:'agent',sender:'owner',conversation:'dm',kind:'private'},options={instanceId:'qq-auto',dataDir,owners:[route],clawchat:{route},qq:{enabled:true,nativeModules:true},activities:{automatic:false,maxDailyBackgroundModelCalls:limit}};
 const policy=createCompanionPolicy(options,route,{now:clock});let cfg=normalize({enabled:true,dryRun:false,ownerQQ:'10000001',botQQ:'20000002',qzoneSocial:{enabled:true,replyOwn:!friends,commentFriends:friends,friendChance:1,ownerChance:1,maxPerDay:8,intervalMin:1}}),models=0;
 const calls=[],outside=new AsyncResource('social-model-worker');let backend,qq;
 const onebot={state:'connected',async call(action,params,settings){calls.push({action,params,settings});if(action==='get_qzone_msg_list')return {msglist:[{tid:'own',comment_num:comments,time:Date.now()/1000,content:'公开资料'}]};
  if(action==='get_qzone_feeds')return {feeds:[0,1].map(i=>({appid:311,uin:10000001,nickname:'主人',key:'feed'+i,time:Date.now()/1000,html:'公开动态'}))};
  if(action==='get_qzone_msg_detail')return {content:'公开动态',comments:friends?[]:Array.from({length:comments},(_,i)=>({comment_id:'c'+i,uin:10000001,name:'主人',content:'公开评论'+i,time:i+1}))};
  if(action==='like_qzone'&&failLike)throw Error('lost like ACK');
  if(action==='comment_qzone'&&failComment)throw Error('lost comment ACK');return null;}};
 const hub={selfId:'20000002',logChat(){},async runSystemTurn(name,title,prompt,settings){assert.equal(settings.noTools,true);const inputId='input-'+models;settings.backgroundTask?.admit('social-session',inputId);
  assert.equal(qq.modelContext({sessionId:'foreground',messages:[{id:'owner',role:'user',source:{kind:'user'}}]}),null,'A nearby foreground request cannot inherit an automatic reservation');
  const request={sessionId:'social-session',messages:[{id:inputId,role:'user',source:{kind:'aurabot',taskId:settings.backgroundTask?.id}}]};
  await outside.runInAsyncScope(()=>Array.fromAsync(budgetedStream(policy,request,async function*(){models++;if(failModel)throw Error('lost model result');yield {type:'usage',usage:{inputTokens:3,outputTokens:2}};yield {type:'finish'};},qq.modelContext(request))));
  await afterDraft?.(policy);return '公开评论回复';}};
 const native={onebot,getConfig:()=>cfg,setConfig:v=>{cfg=normalize(v);},modules:{use:id=>id==='qzone-social'?backend:{}}};
 function boot(){qq=createQQNative(options,()=>native,{policy,now:clock});backend=qq.module().setup({config:()=>cfg,core:{onebot,hub},lazy:()=>({addEvent(){}}),every(){},route(){},log:{debug(){},info(){},warn(){}}});return qq;}
 boot();return {root,dataDir,options,route,policy,native,calls,boot,qq,models:()=>models,set:patch=>{cfg=normalize({...cfg,...patch});},state:()=>readFile(join(dataDir,'aurabot/qzone-social.json'),'utf8').then(JSON.parse)};
}
test('QQ auto and memory share one safety ceiling and respect per-task caps across days',async t=>{
 let now=Date.parse('2030-01-01T04:00:00Z');const f=await fixture(t,{clock:()=>now,limit:2});
 await Array.fromAsync(budgetedStream(f.policy,{messages:[]},async function*(){yield {type:'finish'};},{kind:'memory',runId:'memory-0',allowed:()=>true}));
 const first=await f.qq.tick();assert.equal(first.state,'completed');assert.equal(first.replies,1);assert.equal(f.models(),1);assert.equal(f.policy.status().usage.modelRequests,2);assert.equal(f.policy.status().settings.automatic,false,'QQ switch does not enable Bili/diary');
 let state=await f.state();assert.equal(state.count,1);assert.deepEqual(state.replied.own,['c0']);
 assert.equal((await f.qq.tick()).reason,'daily-model-limit');assert.equal(f.models(),1);assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,1);
 now+=86400000;const later=await f.boot().tick();assert.equal(later.replies,2);state=await f.state();assert.equal(state.replied.own.length,3);assert.equal(f.policy.status().usage.modelRequests,2);assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,3);
});
test('QQ auto gates disabled, unavailable, paused, quiet hours and zero quota before reading or generating',async t=>{
 const f=await fixture(t);f.set({qzoneSocial:{enabled:false}});assert.equal((await f.qq.tick()).reason,'social-disabled');
 f.set({qzoneSocial:{enabled:true}});f.native.onebot.state='disconnected';assert.equal((await f.qq.tick()).reason,'qq-unavailable');f.native.onebot.state='connected';
 f.policy.configure({paused:true});assert.equal((await f.qq.tick()).reason,'paused');f.policy.configure({paused:false,awakeFrom:13,awakeTo:14});assert.equal((await f.qq.tick()).reason,'quiet-hours');assert.equal(f.calls.length,0);assert.equal(f.models(),0);
 const zero=await fixture(t,{limit:0});assert.equal((await zero.qq.tick()).reason,'background-model-disabled');assert.equal(zero.calls.length,0);
});
test('pausing after a successful draft prevents posting while retaining its actual model usage',async t=>{
 let paused=false;const f=await fixture(t,{comments:1,afterDraft:p=>{if(!paused){paused=true;p.configure({paused:true});}}});
 assert.equal((await f.qq.tick()).state,'blocked');assert.equal(f.models(),1);assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,0);assert.equal(f.policy.status().usage.modelRequests,1);
 f.policy.configure({paused:false});assert.equal((await f.qq.tick()).replies,1);assert.equal(f.models(),2);assert.equal(f.policy.status().usage.modelRequests,2);
});
test('unknown automatic model or comment results are held across restart without another call',async t=>{
 for(const options of [{failModel:true},{failComment:true}]){const f=await fixture(t,{comments:1,...options});assert.equal((await f.qq.tick()).state,'held');const models=f.models(),calls=f.calls.length;
  assert.equal((await f.boot().tick()).state,'held');assert.equal(f.qq.status().automaticBlockedReason,'previous-run-unconfirmed');assert.equal(f.models(),models);assert.equal(f.calls.length,calls);assert.equal(f.policy.status().usage.modelRequests,1);
  if(options.failComment)assert.equal(f.calls.find(c=>c.action==='comment_qzone').settings.retries,0);
 }
});
test('a normal automatic run respects the original interval and does not run again immediately',async t=>{
 const f=await fixture(t,{comments:1,clock:Date.now});f.policy.configure({awakeFrom:0,awakeTo:24});assert.equal((await f.qq.tick()).replies,1);assert.equal((await f.qq.tick()).reason,'interval');assert.equal(f.models(),1);
});
test('older writers cannot restart automatic QQ social work after rollback, while settings and records remain intact',()=>{
 const cfg={enabled:true,qzoneSocial:{enabled:true,maxPerDay:8},modules:{'qzone-social':{enabled:true}},persona:{current:'dafeiyu-original'}};
 assert.equal(protectQQSocialRollback(cfg,'0.3.0-whalenest.m3.21').disableAutomaticSocial,false);assert.equal(cfg.qzoneSocial.enabled,true);
 assert.equal(protectQQSocialRollback(cfg,'0.3.0-whalenest.m3.20').disableAutomaticSocial,true);assert.equal(cfg.qzoneSocial.enabled,false);assert.equal(cfg.enabled,true);assert.equal(cfg.modules['qzone-social'].enabled,true);assert.equal(cfg.qzoneSocial.maxPerDay,8);
});
test('friend browsing completes the final budgeted comment, leaves other feeds pending and holds an unknown like',async t=>{
 const f=await fixture(t,{limit:1,friends:true});const r=await f.qq.tick();assert.equal(r.state,'completed');assert.equal(r.comments,1);assert.equal(f.models(),1);assert.equal(f.policy.status().usage.modelRequests,1);
 assert.equal(f.calls.filter(c=>c.action==='like_qzone').length,1);assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,1);assert.deepEqual((await f.state()).seen,['feed0']);
 const g=await fixture(t,{limit:1,friends:true,failLike:true});assert.equal((await g.qq.tick()).state,'held');assert.equal(g.models(),0);assert.equal(g.policy.status().usage.modelRequests,0);assert.equal((await g.boot().tick()).state,'held');assert.equal(g.calls.filter(c=>c.action==='like_qzone').length,1);
});

function actor(id,text,{callId=id,kind='aurabot',role='owner',chat='private'}={}){
 const events=[{type:'user/message',data:{message:{id,source:{kind,humanText:text,speaker:{role,chat}},content:[{type:'text',text}]}}},
  {type:'assistant/message',data:{message:{id:'assistant-'+callId,content:[{type:'tool-call',id:callId}]}}}];
 return {callId,agent:{id:'qq-session',session:{seq:1,eventAt:n=>events[n]}}};
}
test('QQ activation loads original modules without connecting an account or silently starting space interaction',()=>{
 const original=normalize({enabled:false,ownerQQ:'10000001',botQQ:'20000002',modules:Object.fromEntries(QQ_NATIVE_MODULES.map(id=>[id,{enabled:false,useBuiltin:false}]))});
 assert.equal(original.qzoneSocial.enabled,true);
 const next=enableQQNativeModules(original);assert.equal(next.enabled,false);assert.equal(next.ownerQQ,original.ownerQQ);assert.equal(next.botQQ,original.botQQ);
 assert.equal(next.qzoneSocial.enabled,false);assert.ok(QQ_NATIVE_MODULES.every(id=>next.modules[id].enabled&&next.modules[id].useBuiltin));assert.equal(original.qzoneSocial.enabled,true);
 assert.deepEqual(enableQQNativeModules(next),next,'Restart retains the disabled automatic switch');assert.deepEqual(next.profilePerms,original.profilePerms);assert.deepEqual(next.allow,original.allow);
});
test('manual QQ entry calls the original space implementation once per owner turn and preserves unknown results',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-qq-native-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));let runs=0,fail=false;
 const social={state:()=>({count:runs,lastRun:1,history:[]}),run:async args=>{assert.deepEqual(args,{force:true});runs++;if(fail)throw Error('lost result');return {ok:true,replies:1,comments:0};}};
 const native={onebot:{state:'connected'},getConfig:()=>({enabled:true,qzoneSocial:{enabled:false}}),modules:{use:id=>id==='qzone-social'?social:{}}};
 const tool=()=>createQQNative({dataDir,instanceId:'test',qq:{nativeModules:true}},()=>native).socialTool();
 const first=await tool().execute({action:'run'},actor('one','请在QQ空间回复评论'));assert.ok(first.ok);assert.equal(runs,1);
 assert.deepEqual(await tool().execute({action:'run'},actor('one','请在QQ空间回复评论',{callId:'another-call'})),first);assert.equal(runs,1,'Restart and another call ID do not repeat the same social run');
 assert.equal((await tool().execute({action:'status'},actor('status','查看空间互动记录'))).count,1);
 fail=true;assert.equal((await tool().execute({action:'run'},actor('unknown','请在QQ空间回复评论'))).state,'uncertain');assert.equal(runs,2);
 assert.equal((await tool().execute({action:'run'},actor('unknown','请在QQ空间回复评论',{callId:'retry'}))).state,'uncertain');assert.equal(runs,2);
 for(const opts of [{kind:'user'},{kind:'schedule'},{role:'friend'},{chat:'group'}])assert.equal((await tool().execute({action:'run'},actor('denied-'+JSON.stringify(opts),'请在QQ空间回复评论',opts))).ok,false);
 fail=false;const natural=await tool().execute({action:'run'},actor('natural-like','去帮我点个赞'));assert.equal(natural.ok,true);assert.equal(runs,3);
 native.onebot.state='disconnected';assert.equal((await tool().execute({action:'run'},actor('offline','去帮我点个赞'))).ok,false);assert.equal(runs,3);
});
test('original space comments and likes use zero transport retries while reads retain the original settings',async()=>{
 const calls=[],settings={timeoutMs:20};let core;
 const def={id:'qzone-social',setup(api){core=api.core;return 'original-instance';}};
 const drafts=[];
 assert.equal(qqSocialModule(def).setup({core:{hub:{runSystemTurn:(...args)=>drafts.push(args)},onebot:{call:(...args)=>calls.push(args)},other:42}}),'original-instance');assert.equal(core.other,42);
 for(const action of ['comment_qzone','like_qzone','get_qzone_feeds'])await core.onebot.call(action,{},settings);
 assert.equal(calls[0][2].retries,0);assert.equal(calls[1][2].retries,0);assert.equal(calls[2][2],settings);assert.equal(settings.retries,undefined);
 await core.hub.runSystemTurn('qzone-social','QQ','写评论',{timeoutMs:30});assert.equal(drafts[0][3].noTools,true);assert.equal(drafts[0][3].timeoutMs,30);
});

test('qq_social preflight checks per-task quota before like_qzone, settles held across natural day, and supports explicit owner reset',async t=>{
 // 1. Per-task qq_social quota (2/day) blocks BEFORE calling like_qzone when global limit (20) still has headroom
 let clock=Date.parse('2030-01-01T04:00:00Z');
 const f=await fixture(t,{limit:20,friends:true,clock:()=>clock});
 // Use up 2 qq_social model requests via reserveSocial (default per-task cap = 2)
 for(let i=0;i<2;i++){
  const rid=f.policy.reserveSocial({kind:'qq-social',runId:'pre-'+i,allowed:()=>true});
  f.policy.settle(rid,{complete:true});
 }
 assert.equal(f.policy.maintenanceReason('qq_social'),'daily-qq-social-limit');
 const blocked=await f.qq.tick();
 assert.equal(blocked.state,'blocked');
 assert.equal(blocked.reason,'daily-qq-social-limit');
 assert.equal(f.calls.filter(c=>c.action==='like_qzone').length,0,'Must not call like_qzone before qq_social quota preflight');
 assert.notEqual(f.qq.status().lastAutomaticRun?.state,'held');

 // 2. A held/running record from yesterday settles safely on the next natural day without replaying old writes
 const g=await fixture(t,{limit:20,friends:true,failLike:true,clock:()=>clock});
 assert.equal((await g.qq.tick()).state,'held');
 assert.equal(g.calls.filter(c=>c.action==='like_qzone').length,1);
 assert.equal((await g.boot().tick()).state,'held','Same day remains held');
 clock+=86400000;
 assert.equal(g.boot().status().automaticBlockedReason,null,'Next natural day clears previous-day held block');
 const afterRollover=await g.boot().tick();
 // Still failLike=true on new run, so only 1 new like_qzone attempt for new day (never replaying yesterday's pendingAction separately)
 assert.equal(afterRollover.state,'held');
 assert.equal(g.calls.filter(c=>c.action==='like_qzone').length,2);

 // 3. Same-day explicit owner reset clears held without replaying any write
 const resetRes=await g.qq.socialTool().execute({action:'reset'},actor('reset-1','重置空间自动互动阻塞'));
 assert.equal(resetRes.ok,true);
 assert.equal(resetRes.reset,true);
 assert.equal(g.qq.status().automaticBlockedReason,null);
 assert.equal(g.calls.filter(c=>c.action==='like_qzone').length,2,'Reset must never replay writes');
});

test('Stage 1 US-005: active realtime call blocks qq_qzone_social cleanly without failed/held state or quota use, and resumes after hangup',async t=>{
 let clock=Date.parse('2030-01-01T04:00:00Z');
 const f=await fixture(t,{limit:10,comments:1,clock:()=>clock});
 writeState(callStateFile(f.options),{active:true,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:clock});
 assert.equal(f.qq.status().automaticBlockedReason,'active-call');
 const blocked=await f.qq.tick();
 assert.deepEqual(blocked,{state:'blocked',reason:'active-call'});
 assert.equal(f.calls.length,0,'Active call must prevent Qzone API reads/writes');
 assert.equal(f.models(),0,'Active call must prevent Qzone model calls');
 assert.equal(f.qq.status().lastAutomaticRun,null,'Active call deferral must not write failed/held state');

 // Call ends -> next tick completes cleanly
 writeState(callStateFile(f.options),{active:false,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:clock+1000});
 assert.equal(f.qq.status().automaticBlockedReason,null);
 const resumed=await f.qq.tick();
 assert.equal(resumed.state,'completed');
 assert.equal(resumed.replies,1);
});

test('US-005 rework: in-flight qq_qzone_social completes current item without held/failed when activeCall starts mid-run, stops remaining items via canContinue, and resumes after hangup',async t=>{
 // 1. Reply-own with 3 comments: activeCall starts right after first draft -> item 1 completes (NOT held), items 2..3 stop via canContinue, resumes cleanly after hangup
 {
  let clock=Date.parse('2030-01-01T04:00:00Z');
  let callActivated=false;
  let f;
  f=await fixture(t,{
   limit:10,
   comments:3,
   clock:()=>clock,
   afterDraft:()=>{
    if(!callActivated){
     callActivated=true;
     writeState(callStateFile(f.options),{active:true,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:clock});
    }
   },
  });
  const first=await f.qq.tick();
  assert.equal(first.state,'completed','In-flight qq_qzone_social item must finish cleanly without falling into held/blocked');
  assert.equal(first.replies,1,'Only the in-flight item finishes; remaining items must be stopped by canContinue()');
  assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,1);
  assert.equal(f.qq.status().lastAutomaticRun?.state,'completed');
  assert.equal(f.qq.status().automaticBlockedReason,'active-call','Subsequent run must still be blocked while call is active');
  assert.deepEqual(await f.qq.tick(),{state:'blocked',reason:'active-call'});

  // After hangup & interval -> resumes remaining comments cleanly (not stuck in previous-run-unconfirmed)
  clock+=120_000;
  writeState(callStateFile(f.options),{active:false,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:clock});
  assert.equal(f.qq.status().automaticBlockedReason,null);
  const resumed=await f.qq.tick();
  assert.equal(resumed.state,'completed');
  assert.equal(resumed.replies,2,'Resumed run processes both remaining pending comments');
  assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,3);
 }

 // 2. In-flight friend browse: activeCall starts after like_qzone / before draft (reserveSocial) -> finishes current item without held, stops feed1 via canContinue
 {
  let clock=Date.parse('2030-01-02T04:00:00Z');
  const f=await fixture(t,{limit:10,friends:true,clock:()=>clock});
  const origCall=f.native.onebot.call.bind(f.native.onebot);
  let triggered=false;
  f.native.onebot.call=async(action,params,settings)=>{
   const res=await origCall(action,params,settings);
   if(action==='like_qzone'&&!triggered){
    triggered=true;
    writeState(callStateFile(f.options),{active:true,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:clock});
   }
   return res;
  };
  const first=await f.qq.tick();
  assert.equal(first.state,'completed','Active call starting between like_qzone and draft must not kill in-flight reserveSocial into held');
  assert.equal(first.comments,1);
  assert.equal(f.calls.filter(c=>c.action==='like_qzone').length,1);
  assert.equal(f.calls.filter(c=>c.action==='comment_qzone').length,1);
  assert.deepEqual((await f.state()).seen,['feed0'],'Second feed must be deferred by canContinue() during active call');
  assert.equal(f.qq.status().lastAutomaticRun?.state,'completed');
  assert.equal(f.qq.status().automaticBlockedReason,'active-call');
 }
});

test('qq_qzone_social action=run ignores trailing synthetic user/message events when computing operationId',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-qq-social-synth-'));
 t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let runs=0;
 const social={state:()=>({count:runs,lastRun:1,history:[]}),run:async()=>{runs++;return {ok:true,replies:1,comments:0};}};
 const native={onebot:{state:'connected'},getConfig:()=>({enabled:true,qzoneSocial:{enabled:false}}),modules:{use:id=>id==='qzone-social'?social:{}}};
 const tool=()=>createQQNative({dataDir,instanceId:'test',qq:{nativeModules:true}},()=>native).socialTool();
 const synthActor=(realId,callId,synthSuffix)=>{
  const events=[
   {type:'user/message',data:{message:{id:realId,source:{kind:'aurabot',humanText:'去逛空间',speaker:{role:'owner',chat:'private'}},content:[{type:'text',text:'去逛空间'}]}}},
   {type:'user/message',data:{message:{id:'rc-'+synthSuffix,source:{kind:'runtime-context'},content:[{type:'text',text:'<runtime_context/>'}]}}},
   {type:'user/message',data:{message:{id:'tc-'+synthSuffix,source:{kind:'time-context'},content:[{type:'text',text:'<time_context/>'}]}}},
   {type:'assistant/message',data:{message:{id:'assistant-'+callId,content:[{type:'tool-call',id:callId}]}}},
  ];
  return {callId,agent:{id:'qq-session',session:{seq:events.length-1,eventAt:n=>events[n]}}};
 };
 const expectedFirstId='whalenest-qq-social-'+hash(['test','qq-session','real-msg-1']);
 const first=await tool().execute({action:'run'},synthActor('real-msg-1','call-1','a'));
 assert.equal(first.ok,true);
 assert.equal(first.operationId,expectedFirstId);
 assert.equal(runs,1);

 // Same real message ID with different trailing synthetic context IDs -> must dedupe cleanly
 const retry=await tool().execute({action:'run'},synthActor('real-msg-1','call-2','b'));
 assert.deepEqual(retry,first);
 assert.equal(runs,1,'Trailing synthetic context ID changes must not defeat idempotency');

 // Different real message ID with identical trailing synthetic context IDs -> must run once more
 const expectedSecondId='whalenest-qq-social-'+hash(['test','qq-session','real-msg-2']);
 const second=await tool().execute({action:'run'},synthActor('real-msg-2','call-3','b'));
 assert.equal(second.ok,true);
 assert.equal(second.operationId,expectedSecondId);
 assert.equal(runs,2,'Distinct real user messages must not collide on shared synthetic context IDs');
});
