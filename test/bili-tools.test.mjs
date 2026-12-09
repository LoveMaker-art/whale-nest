import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBiliFeatures} from '../src/bili-tools.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {qrPng} from '../src/qr-png.mjs';
import {createBiliRules} from '../src/bili-rules.mjs';
import {seedBiliAccount} from './bili-test-helper.mjs';
import {createBiliAccount} from '../src/bili-account.mjs';
import {createHub} from '../src/aurabot-hub.generated.mjs';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {OneBotError} from '../vendor/aurabot/src/onebot/client.js';

async function fixture(t){const dataDir=await mkdtemp(join(tmpdir(),'whalenest-bili-tools-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));const route={channel:'clawchat',account:'a',sender:'owner',conversation:'dm',kind:'private'},options={instanceId:'test',dataDir,cwd:dataDir,owners:[route],clawchat:{route},activities:{enabled:true,maxDailyBackgroundModelCalls:0}},policy=createCompanionPolicy(options,route),calls=[];
 const account={getCookie:()=>'',status:()=>({state:'logged-out'}),getDeviceId:()=> 'fixture-device',whoami:async()=>({ok:true,state:'logged-out'}),receipts:()=>[],mutate:async(input,action)=>{calls.push(input);return {ok:true,state:'confirmed',receipt:await action({uid:'123'})};},start:async id=>({id}),poll:async id=>({id})};
 const http={request:async()=>({bvid:'BV1xx411c7mD',aid:123,cid:456,title:'实际视频'}),reply:async(aid,text,opts)=>{calls.push({aid,text,...opts});return {rpid:'456'};},topic:async id=>({id,name:'真实话题'}),uploadImage:async(bytes,input)=>{calls.push({size:bytes.length,mime:input.mime});return {img_src:'https://i0.hdslb.com/image.png',img_width:1,img_height:1};},sendDynamic:async(text,opts)=>{calls.push({text,...opts});return {publicationState:'scheduled',draftId:'789'};}};
 const activities={run:async args=>args,list:()=>[]},tools=createBiliFeatures(options,route,{activities,policy,account,http,now:()=>1700000000000}).tools('session');
 const ctx={callId:'tool',agent:{session:{seq:2,eventAt:n=>n===0?{type:'user/message',data:{source:{kind:'user'}}}:n===1?{type:'assistant/message',data:{message:{id:'message',content:[{type:'tool-call',id:'tool'}]}}}:{type:'user/message',data:{source:{kind:'time-context'}}}}}};
 return {dataDir,options,route,http,ctx,calls,policy,call:(name,args={})=>tools.find(t=>t.name===name).execute(args,ctx)};
}
test('legacy direction, reply IDs and config frequency map to the new shared activity policy',async t=>{const f=await fixture(t);assert.equal((await f.call('bili_scan',{direction:'鲸鱼'})).query,'鲸鱼');assert.equal((await f.call('bili_scan',{bvid:'BV1xx411c7mD'})).link,'BV1xx411c7mD');
 assert.equal((await f.call('bili_reply',{bvid:'BV1xx411c7mD',text:'明确回复',rpid:'789',force:true})).state,'confirmed');assert.deepEqual(f.calls.at(-1),{aid:123,text:'明确回复',root:'789',parent:'789'});
 assert.equal((await f.call('bili_config',{patch:{perDay:2,gapMin:120}})).ok,true);assert.equal(f.policy.status().settings.maxBrowsePerDay,2);assert.equal(f.policy.status().settings.cooldownMinutes,120);assert.equal(f.policy.status().dailyModelRequestLimit,0);
 assert.equal((await f.call('bili_config',{patch:{autoComment:true}})).ok,false);assert.equal(f.policy.status().dailyModelRequestLimit,0);
});
test('legacy image strings, topicId and scheduleTime preserve image upload and scheduled-result semantics',async t=>{const f=await fixture(t),file=join(f.dataDir,'fixture.png');await writeFile(file,qrPng('https://www.bilibili.com/'));
 const result=await f.call('bili_send_dynamic',{text:'授权的正文',images:file,topicId:42,scheduleTime:1700000600,force:true});assert.equal(result.receipt.publicationState,'scheduled');const sent=f.calls.at(-1);assert.equal(sent.scheduleTime,1700000600);assert.equal(sent.topic.name,'真实话题');assert.equal(sent.pictures.length,1);assert.ok(f.calls.some(c=>c.mime==='image/png'));
});
test('a scheduled source cannot spoof manual owner authority using force',async t=>{const f=await fixture(t);f.ctx.agent.session.eventAt=n=>n===0?{type:'user/message',data:{source:{kind:'schedule'}}}:null;
 assert.equal((await f.call('bili_login_start')).ok,false);assert.equal((await f.call('bili_reply',{bvid:'BV1xx411c7mD',text:'不应发送',force:true})).ok,false);assert.equal(f.calls.length,0);
});
test('manual force can authorize the disabled dynamic switch but cannot bypass account quotas',async t=>{
 const f=await fixture(t),now=()=>1700000000000,rules=createBiliRules(f.options,f.route,{now});rules.configure({dynamicPerDay:1,dynamicGapMin:0});const account=seedBiliAccount(f.options,f.route,{now,mutationPolicy:rules}),features=createBiliFeatures(f.options,f.route,{rules,account,http:f.http,policy:f.policy,activities:{list:()=>[]},now});
 const tool=features.tools('quota-native-session').find(t=>t.name==='bili_send_dynamic');f.ctx.agent.session.eventAt=n=>n===0?{type:'user/message',data:{source:{kind:'user'}}}:n===1?{type:'assistant/message',data:{message:{id:'message-'+f.ctx.callId,content:[{type:'tool-call',id:f.ctx.callId}]}}}:null;
 assert.equal((await tool.execute({text:'not enabled'},f.ctx)).ok,false);assert.equal(f.calls.length,0);assert.equal((await tool.execute({text:'one',force:true},f.ctx)).state,'confirmed');f.ctx.callId='second';assert.equal((await tool.execute({text:'two',force:true},f.ctx)).state,'limited');assert.equal(f.calls.filter(c=>c.text).length,1);
});

async function rulesFixture(t){const dataDir=await mkdtemp(join(tmpdir(),'whalenest-bili-rules-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));let at=Date.parse('2026-11-15T01:00:00Z');const route={channel:'clawchat',account:'a',sender:'owner',conversation:'dm',kind:'private'},options={instanceId:'test',dataDir,owners:[route],clawchat:{route}},now=()=>at,rules=createBiliRules(options,route,{now}),deps={now,mutationPolicy:rules},account=seedBiliAccount(options,route,deps);return {options,route,rules,account,deps,now,advance:ms=>{at+=ms;}};}
test('Bili settings validate, persist and do not admit an unknown or mixed-invalid update',async t=>{const f=await rulesFixture(t);f.rules.configure({minViews:1000,minAgeDays:7,watchOn:true,inboxUids:'456,789 456',dynamicPerDay:2,dynamicGapMin:30});assert.equal(f.rules.settings().inboxUids,'456,789');
 const reload=createBiliRules(f.options,f.route,{now:f.now});assert.equal(reload.settings().minViews,1000);assert.equal(reload.settings().watchOn,true);assert.throws(()=>reload.configure({watchInterval:1}),/Invalid/);assert.throws(()=>reload.configure({minViews:3,autoComment:true}),/Unsupported/);assert.equal(reload.settings().minViews,1000);
});
test('account writes reserve before transport, enforce interval and daily limits, and survive restart',async t=>{const f=await rulesFixture(t);f.rules.configure({dynamicPerDay:2,dynamicGapMin:10});let sent=0;const send=async()=>({dynamicId:String(++sent)}),call=id=>f.account.mutate({requestId:id,kind:'dynamic',input:{text:id}},send);
 assert.equal((await call('one')).state,'confirmed');assert.equal((await call('two')).reason,'cooldown');assert.equal(sent,1);f.advance(600000);assert.equal((await call('two')).state,'confirmed');f.advance(600000);assert.equal((await call('three')).reason,'daily-limit');assert.equal(sent,2);
 const rules=createBiliRules(f.options,f.route,{now:f.now}),account=createBiliAccount(f.options,f.route,{now:f.now,mutationPolicy:rules});assert.equal((await account.mutate({requestId:'one',kind:'dynamic',input:{text:'one'}},send)).duplicate,true);assert.equal(sent,2);f.advance(86400000);assert.equal((await account.mutate({requestId:'tomorrow',kind:'dynamic',input:{text:'new day'}},send)).state,'confirmed');assert.equal(sent,3);
});
test('definite rejection frees a reservation; uncertainty stays charged and concurrent sends cannot overrun the ceiling',async t=>{const f=await rulesFixture(t);f.rules.configure({messagePerDay:1,messageGapMin:0});let sends=0;const request=id=>({requestId:id,kind:'message',input:{text:id}});
 assert.equal((await f.account.mutate(request('rejected'),async()=>{throw Object.assign(Error('refused'),{definitelyNotApplied:true});})).state,'failed');assert.equal(f.rules.status('123').usage.message.today,0);
 const outcomes=await Promise.all(['lost','second'].map(id=>f.account.mutate(request(id),async()=>{sends++;await new Promise(r=>setTimeout(r,5));throw Error('lost acknowledgement');})));assert.equal(sends,1);assert.equal(outcomes[0].state,'uncertain');assert.equal(outcomes[1].state,'limited');assert.equal(f.rules.status('123').usage.message.today,1);
});
test('reply quotas and legacy receipts are preserved by account, not reset by loading a new runtime',async t=>{const f=await rulesFixture(t);f.rules.configure({inboxPerDay:1,replyPerDay:null,replyGapMin:0});const legacy={id:'legacy',uid:'123',kind:'reply',createdAt:f.now(),state:'uncertain'};f.rules.importReceipts([legacy]);f.rules.importReceipts([legacy]);assert.equal(f.rules.status('123').usage.inbox.today,1);
 assert.equal(f.rules.reserve('next',{kind:'reply',uid:'123',input:{parent:'9'}}).reason,'daily-limit');assert.equal(f.rules.reserve('different-account',{kind:'reply',uid:'456',input:{parent:'9'}}).ok,true);assert.equal(f.rules.reserve('top-level',{kind:'reply',uid:'123',input:{}}).ok,true);
});

test('P1-2: QQ bili_login_start sends QR directly with receipt check, and hub checkSendableFile allows only controlled bili-login QR PNGs without widening arbitrary paths',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-bili-qr-qq-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const workspaceDir=join(dataDir,'workspace');await mkdir(workspaceDir,{recursive:true});
 const aurabotDir=join(dataDir,'aurabot');await mkdir(aurabotDir,{recursive:true});
 const prevAurabotDir=process.env.AURABOT_DATA_DIR;
 process.env.AURABOT_DATA_DIR=aurabotDir;
 t.after(()=>{if(prevAurabotDir===undefined)delete process.env.AURABOT_DATA_DIR;else process.env.AURABOT_DATA_DIR=prevAurabotDir;});

 const qqRoute={channel:'qq',account:'20000002',sender:'10000001',conversation:'10000001',kind:'private'};
 const options={instanceId:'qr-test',dataDir,cwd:workspaceDir,owners:[qqRoute],qq:{enabled:true},activities:{enabled:true,maxDailyBackgroundModelCalls:0}};
 const fetchImpl=async(input)=>{
  assert.ok(String(input).includes('/generate'));
  return Response.json({code:0,data:{url:'https://passport.bilibili.com/login?key=QR_TEST',qrcode_key:'QR_TEST'}});
 };
 const account=createBiliAccount(options,qqRoute,{fetchImpl});
 const policy=createCompanionPolicy(options,qqRoute);
 const features=createBiliFeatures(options,qqRoute,{activities:{list:()=>[]},policy,account});
 const sent=[];
 let mode='ok';
 const tools=features.tools('qq-session',{
  getRoute:()=>qqRoute,
  deliverLoginQr:async(imagePath)=>{
   sent.push(imagePath);
   if(mode==='definite')throw new OneBotError('send_private_msg',{status:'failed',retcode:100,message:'offline'});
   return {state:'confirmed',messageId:'qq-qr-1'};
  },
 });
 const loginTool=tools.find(tool=>tool.name==='bili_login_start');
 const mkCtx=id=>({callId:id,agent:{session:{seq:1,eventAt:n=>n===0?{type:'user/message',data:{source:{kind:'aurabot',speaker:{role:'owner',chat:'private'}}}}:{type:'assistant/message',data:{message:{id:'msg-'+id,content:[{type:'tool-call',id}]}}}}}});

 // 1. Confirmed direct delivery on QQ
 const first=await loginTool.execute({},mkCtx('qr-1'));
 assert.equal(first.ok,true);
 assert.equal(first.qrDelivery,'confirmed');
 assert.equal(first.messageId,'qq-qr-1');
 assert.equal(sent.length,1);
 // Repeat call for same turn/challenge does not resend QR
 const repeat=await loginTool.execute({},mkCtx('qr-1'));
 assert.equal(repeat.qrDelivery,'confirmed');
 assert.equal(sent.length,1);

 // 2. Definite failure is reported cleanly
 mode='definite';
 const failed=await loginTool.execute({},mkCtx('qr-2'));
 assert.equal(failed.qrDelivery,'failed');
 assert.match(failed.error,/offline/);

 // 3. Hub checkSendableFile allows ONLY controlled bili-login QR PNGs, never arbitrary files or symlinks
 const cfg=normalize({enabled:true,dryRun:false,botQQ:'20000002',ownerQQ:'10000001',workspaceDir,files:{enabled:true,dirs:[]}});
 const hub=createHub({getConfig:()=>cfg,onebot:{call:async()=>({})},dsh:{},log:{info(){},warn(){},debug(){},error(){}}});
 t.after(()=>hub.dispose());
 assert.doesNotThrow(()=>hub.checkSendableFile(cfg,first.imagePath),'Controlled bili-login QR PNG must be allowed');
 const secretFile=join(dataDir,'bili','account.json');
 assert.throws(()=>hub.checkSendableFile(cfg,secretFile),/不在允许发送的目录/,'Arbitrary files under dataDir must remain blocked');
 const fakeOutside=join(dataDir,'media','outgoing','bili-login','not-a-qr.txt');
 await writeFile(fakeOutside,'nope');
 assert.throws(()=>hub.checkSendableFile(cfg,fakeOutside),/不在允许发送的目录/,'Non-QR filenames in bili-login must remain blocked');
 const linkPath=join(dataDir,'media','outgoing','bili-login','whalenest-bili-login-'+'f'.repeat(64)+'.png');
 await symlink(secretFile,linkPath);
 assert.throws(()=>hub.checkSendableFile(cfg,linkPath),/不在允许发送的目录/,'Symlinks inside bili-login must remain blocked');
});
