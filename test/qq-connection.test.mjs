import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,existsSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir,hostname} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {createQQGateway} from '../src/qq-gateway.mjs';
import {createQQConnection} from '../src/qq-connection.mjs';
import {qqManagementMessage,qqManagementFallback} from '../src/qq-management-message.mjs';
import {qqManagementPrompt,qqChannelGuidancePrompt} from '../src/companion.mjs';
import {applyQQTransition,finishQQTransition,recoverQQTransition,qqManagementFile} from '../src/qq-transition.mjs';
import {reloadQQConnection} from '../src/qq-reload.mjs';
import {writeState,readState} from '../src/state.mjs';
import {hash,senderKey} from '../src/routing.mjs';
import {createMemoryStorage} from '../vendor/aurabot/src/features/memory-store.js';
import {startMockOneBot} from '../vendor/aurabot/test/helpers/mock-onebot.js';
import {setTimeout as delay} from 'node:timers/promises';

const digest=value=>createHash('sha256').update(value).digest('hex');
async function loginServer(t,type='llbot') {
  const state={online:false,scanned:false,botQQ:'20000002',calls:[],fail:false};
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    state.calls.push({path:req.url,headers:req.headers,method:req.method,body:raw?JSON.parse(raw):null});
    let data;
    switch(req.url) {
      case '/api/auth/login': data={Credential:'private-session-secret'};break;
      case '/api/login-info':data={selfInfo:{online:state.online,uin:state.botQQ}};break;
      case '/api/QQLogin/CheckLoginStatus':data={isLogin:state.online,qrLoginAccepted:state.scanned,loginPhase:state.phase};break;
      case '/api/QQLogin/GetQQLoginInfo':data={online:state.online,uin:state.botQQ};break;
      case '/api/logout':state.online=false;data={};break;
      default:data={qrcodeUrl:state.qrURL??'https://ssl.ptlogin2.qq.com/login/fixture-token',qrcodeurl:state.qrURL??'https://ssl.ptlogin2.qq.com/login/fixture-token'};
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(type==='llbot'?{success:!state.fail,data,message:'gateway-secret-must-not-leak'}
      :{code:state.fail?-1:0,data,message:'gateway-secret-must-not-leak'}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  return {state,config:{type,url:'http://127.0.0.1:'+server.address().port,token:'operator-secret-1234'}};
}
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'whalenest-qq-management-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const route={channel:'clawchat',account:'local-agent',sender:'alice',kind:'private',conversation:'dm-alice'};
  const options={instanceId:'qq-fixture',dataDir:join(root,'data'),cwd:root,owners:[{channel:route.channel,account:route.account,sender:route.sender}],
    clawchat:{route,delivery:{configPath:join(root,'connect/config.json')}},qq:{enabled:false}};
  const configPath=join(root,'instance.json');writeState(configPath,options);
  const nativeConfig={enabled:false,ownerQQ:'1',botQQ:'',modules:{},persona:{current:'dafeiyu-original'}};
  writeState(join(options.dataDir,'aurabot/config.json'),nativeConfig);
  const native={getConfig:()=>nativeConfig,setConfig:value=>Object.assign(nativeConfig,value),onebot:{state:'stopped',start(){native.started=true;}}};
  const actor=(text='',operationId='operation-1')=>({route,sessionId:'cc-session',operationId,text});
  return {root,options,configPath,native,nativeConfig,actor};
}

test('gateway HTTP authentication, scanned/online distinction, failures and real logout contract',async t=>{
  for(const type of ['napcat','llbot']) {
    const {state,config}=await loginServer(t,type),gateway=createQQGateway(config);
    const qr=await gateway.qr();assert.match(qr.url,/qq\.com/);
    if(type==='napcat') {
      assert.deepEqual(state.calls[0].body,{hash:digest(config.token+'.napcat')});
      assert.equal(state.calls[1].headers.authorization,'Bearer private-session-secret');
      state.scanned=true;assert.equal((await gateway.status()).state,'scanned');
      await assert.rejects(gateway.logout(),/退出接口/);
    } else assert.equal(state.calls[0].headers['x-webui-token'],digest(config.token));
    state.online=true;assert.deepEqual(await gateway.status(),{state:'online',botQQ:'20000002',name:''});
    state.fail=true;await assert.rejects(gateway.status(),error=>!error.message.includes('gateway-secret'));
    state.fail=false;
    if(type==='llbot') {assert.equal((await gateway.logout()).credentialsRetained,true);assert.equal(state.online,false);}
    assert.ok(state.calls.every(call=>JSON.stringify(call.body).indexOf(config.token)<0));
  }
});

test('gateway refuses an unrelated QR origin and bounds the response before JSON parsing',async t=>{
  const {state,config}=await loginServer(t);state.qrURL='https://qq.com.attacker.example/login';
  await assert.rejects(createQQGateway(config).qr(),/来源不受支持/);
  await assert.rejects(createQQGateway(config,{fetchImpl:async()=>new Response('x'.repeat(1024*1024+1))}).status(),/响应过大/);
});

test('LLBot release login-info uses flat account fields and retains compatibility with nested responses',async()=>{
 let online=true;
 const gateway=createQQGateway({type:'llbot',url:'http://127.0.0.1:3080',token:'local-webui-token'},
  {fetchImpl:async()=>new Response(JSON.stringify({success:true,data:{online,uin:'20000002',nick:'测试QQ',mode:'direct'}}))});
 assert.deepEqual(await gateway.status(),{state:'online',botQQ:'20000002',name:'测试QQ'});
 online=false;assert.deepEqual(await gateway.status(),{state:'offline'});
});

test('local wait timeout removes the QR without claiming native expiry; uncertain switching is never repeated',async t=>{
  const f=fixture(t),{config,state}=await loginServer(t);f.options.qq.gateway=config;
  let clock=Date.now();const deliveries=[];
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock,
    mediaSender:()=>({send:async input=>{deliveries.push(input);return {state:'uncertain'};}})});t.after(()=>manager.close());
  await manager.execute({action:'start_login'},f.actor());clock+=300001;
  assert.equal((await manager.execute({action:'poll'},f.actor())).login.state,'timed-out');
  assert.equal(existsSync(deliveries[0].filePath),false);
  state.online=true;state.fail=true;const actor=f.actor('确认更换机器人QQ','switch-once');
  await assert.rejects(manager.execute({action:'switch_bot',confirm:true},actor),/QQ网关未完成/);
  const count=state.calls.filter(call=>call.path==='/api/logout').length;
  assert.equal(count,1);
  assert.equal((await manager.execute({action:'switch_bot',confirm:true},actor)).switchState,'uncertain');
  assert.equal(state.calls.filter(call=>call.path==='/api/logout').length,count);
});

test('QQ automatically reports native expiration and a later verified login without another chat command',async t=>{
 const f=fixture(t),{config,state}=await loginServer(t,'napcat');f.options.qq.gateway=config;
 let clock=Date.now();const notices=[];
 const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock,
  mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'qr-auto-fixture'})}),queueNotification:value=>notices.push(value)});
 t.after(()=>manager.close());
 const login=await manager.execute({action:'start_login'},f.actor());
 state.phase='expired';clock+=3100;
 const waitFor=async predicate=>{const until=Date.now()+5000;while(!predicate()&&Date.now()<until)await new Promise(r=>setTimeout(r,30));assert.ok(predicate());};
 await waitFor(()=>manager.status().login.state==='expired');
 assert.equal(notices.length,1,'Native expiration is reported before the fixed five-minute timeout');
 state.online=true;clock=login.login.expiresAt+3100;
 await waitFor(()=>manager.status().login.state==='online');
 assert.equal(notices.length,2,'A successful login must still be announced after expiration');
 assert.equal(manager.status().binding,null,'Automatic account detection never links an owner');
});

test('repeating connect during phone confirmation preserves the current attempt instead of fetching another code',async t=>{
 const f=fixture(t),{config,state}=await loginServer(t,'napcat');f.options.qq.gateway=config;
 let images=0;
 const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,mediaSender:()=>({send:async()=>{images++;return {state:'confirmed',messageId:'phone-fixture'};}})});t.after(()=>manager.close());
 const first=await manager.execute({action:'start_login'},f.actor());state.scanned=true;
 const next=await manager.execute({action:'start_login'},f.actor('连接QQ','repeat-during-confirm'));
 assert.equal(next.login.state,'scanned');assert.equal(next.login.id,first.login.id);assert.equal(images,1);assert.equal(next.qrDelivery,undefined);
 const refreshed=await manager.execute({action:'refresh_login'},f.actor('重新扫码','explicit-refresh'));
 assert.notEqual(refreshed.login.id,first.login.id);assert.equal(images,2);
 assert.equal(state.calls.filter(c=>c.path==='/api/QQLogin/RefreshQRcode').length,1,'Only the explicit refresh starts a new QR during phone verification');
});

test('first connect opens scan login and a retry does not interrupt native phone confirmation',async t=>{
 const f=fixture(t),{config,state}=await loginServer(t,'napcat');
 f.options.qq.gateway=config;
 let clock=Date.now(),images=0;
 const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock,
  mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'first-connect-'+(++images)})})});
 t.after(()=>manager.close());
 const first=await manager.execute({action:'connect'},f.actor('连接QQ','first-connect'));
 assert.equal(first.qrDelivery,'delivered');
 assert.equal(first.binding,null);
 const repeated=await manager.execute({action:'start_login'},f.actor('再连接一次QQ','first-connect-again'));
 assert.equal(repeated.login.id,first.login.id);
 assert.equal(images,1);
 state.scanned=true;clock=first.login.expiresAt+1000;
 const resumed=await manager.execute({action:'start_login'},f.actor('连接QQ','phone-still-working'));
 assert.equal(resumed.login.state,'scanned');
 assert.equal(resumed.login.id,first.login.id);
 assert.equal(images,1);
 assert.equal(state.calls.filter(c=>c.path==='/api/QQLogin/RefreshQRcode').length,0);
 state.online=true;
 const connected=await manager.execute({action:'connect'},f.actor('连接QQ','first-connect-verified'));
 assert.equal(connected.login.state,'online');
 assert.equal(connected.nextAction,'provide-owner-qq');
 assert.equal(connected.binding,null);
 assert.equal(connected.confirmationRequired,undefined);
 assert.equal(connected.change,undefined);
});

test('an uncertain QR delivery is checked through its original receipt before offering another image',async t=>{
 const f=fixture(t),{config}=await loginServer(t,'napcat');f.options.qq.gateway=config;
 const mediaRequest='whalenest-media-'+'a'.repeat(64),checks=[];
 let sends=0,received=false;
 const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
  mediaSender:()=>({send:async()=>{sends++;return {state:'uncertain',requestId:mediaRequest};},
   check:async id=>{checks.push(id);return received?{state:'confirmed',requestId:id,messageId:'original-qr'}:{state:'uncertain',requestId:id};}})});
 t.after(()=>manager.close());
 const first=await manager.execute({action:'start_login'},f.actor('连接QQ','original-receipt'));
 assert.equal(first.qrDelivery,'unconfirmed');
 const retry=await manager.execute({action:'start_login'},f.actor('连接QQ','pending-receipt'));
 assert.equal(retry.login.id,first.login.id);
 assert.equal(retry.qrDelivery,'unconfirmed');
 received=true;
 const recovered=await manager.execute({action:'start_login'},f.actor('连接QQ','resolved-receipt'));
 assert.equal(recovered.login.delivery.messageId,'original-qr');
 assert.equal(recovered.reused,true);
 assert.equal(sends,1);
 assert.deepEqual(checks,[mediaRequest,mediaRequest]);
});

test('a recovered QQ reports chat availability once only after the existing channel is verified',async t=>{
 const f=fixture(t),{config,state}=await loginServer(t,'napcat');
 f.options.qq={enabled:true,gateway:config};
 f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
 f.nativeConfig.enabled=true;
 f.native.onebot.state='connecting';
 let verified=false;
 f.native.qqConnectionState=()=>({verified});
 const notices=[];
 const dependencies={configPath:f.configPath,getNative:()=>f.native,queueNotification:notice=>notices.push(notice),
  mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'channel-recovery-qr'})})};
 let manager=createQQConnection(f.options,dependencies);t.after(()=>manager.close());
 await manager.execute({action:'connect'},f.actor('连接QQ','recover-channel'));
 state.online=true;
 assert.equal((await manager.execute({action:'poll'},f.actor())).verified,false);
 assert.equal(notices.length,1);
 assert.match(notices[0].text,/核实QQ聊天通道/);
 const pending=await manager.execute({action:'connect'},f.actor('连接QQ','channel-still-starting'));
 assert.equal(pending.nextAction,'wait-for-channel');
 assert.equal(pending.confirmationRequired,undefined);
 assert.equal(pending.change,undefined);
 f.native.onebot.state='connected';verified=true;
 await manager.execute({action:'poll'},f.actor());
 assert.equal(notices.length,2);
 assert.match(notices[1].text,/QQ聊天已恢复/);
 await manager.close();
 manager=createQQConnection(f.options,dependencies);
 await manager.execute({action:'poll'},f.actor());
 assert.equal(notices.length,2);
});

test('connecting an existing QQ after gateway sign-out prepares a QR before asking to change the channel',async t=>{
 const f=fixture(t),{config,state}=await loginServer(t,'napcat');
 f.options.qq={enabled:true,gateway:config};
 f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
 f.nativeConfig.enabled=true;
 f.native.onebot.state='disconnected';
 state.online=true;
 let images=0;
 const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
  mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'reconnect-qr-'+(++images)})})});
 t.after(()=>manager.close());
 assert.equal((await manager.execute({action:'start_login'},f.actor())).login.state,'online');
 state.online=false;
 const status=await manager.execute({action:'status'},f.actor());
 assert.equal(status.login.state,'waiting');
 assert.equal(status.login.lastKnownState,'online');
 const qr=await manager.execute({action:'connect'},f.actor('连接QQ','restore-existing'));
 assert.equal(qr.qrDelivery,'delivered');
 assert.equal(qr.confirmationRequired,undefined);
 assert.equal(qr.binding.botQQ,'20000002');
 assert.equal(qr.change,undefined);
 const waiting=await manager.execute({action:'connect'},f.actor('连接QQ','still-waiting'));
 assert.equal(waiting.login.state,'waiting');
 assert.equal(images,1);
 state.scanned=true;
 const scanned=await manager.execute({action:'connect'},f.actor('确认连接QQ','scanned-existing'));
 assert.equal(scanned.login.state,'scanned');
 assert.equal(scanned.confirmationRequired,undefined);
 assert.equal(images,1);
 state.online=true;state.botQQ='20000009';
 const wrong=await manager.execute({action:'connect',confirm:true},f.actor('确认连接QQ','wrong-bot'));
 assert.equal(wrong.errorCode,'account-changed');
 assert.equal(wrong.change,undefined);
});

test('QR login delivers a PNG, distinguishes scan from login, validates owner proof then stages one change',async t=>{
  const f=fixture(t),{config,state}=await loginServer(t),onebot=await startMockOneBot();t.after(()=>onebot.close());
  f.options.qq.gateway={...config,onebot:{httpUrl:onebot.httpUrl,wsUrl:onebot.wsUrl,token:onebot.token}};
  writeState(f.configPath,f.options);
  const deliveries=[],notices=[],reloads=[];let clock=Date.now();
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock,
    mediaSender:()=>({async send(input){deliveries.push(input);assert.equal(readFileSync(input.filePath).subarray(0,8).toString('hex'),'89504e470d0a1a0a');return {state:'confirmed',messageId:'cc-qr-42'};}}),
    queueNotification:notice=>notices.push(notice),requestReload:job=>reloads.push(job.id)});
  t.after(()=>manager.close());
  await assert.rejects(manager.execute({action:'start_login'},{...f.actor(),route:{...f.actor().route,sender:'mallory'}}),/主人私聊/);
  const login=await manager.execute({action:'start_login',botQQ:state.botQQ},f.actor());
  assert.equal(login.login.state,'waiting');assert.equal(login.login.delivery.messageId,'cc-qr-42');
  assert.equal(login.qrDelivery,'delivered');assert.equal(login.message,undefined);
  await manager.execute({action:'start_login'},f.actor());assert.equal(deliveries.length,1,'same operation does not send QR twice');
  assert.ok(!JSON.stringify(login).includes('fixture-token'));assert.ok(!JSON.stringify(login).includes(config.token));
  state.online=true;clock+=3100;assert.equal((await manager.execute({action:'poll'},f.actor())).login.state,'online');
  assert.equal(notices.length,1);assert.equal(existsSync(deliveries[0].filePath),false);
  assert.equal(manager.status().binding,null,'login alone never grants owner access');
  const link=await manager.execute({action:'begin_link',botQQ:state.botQQ,ownerQQ:'10000001'},f.actor('', 'link-1'));
  const event={post_type:'message',message_type:'private',self_id:20000002,user_id:10000001,message_id:9,message:link.verificationText};
  assert.equal(manager.handleEvent({...event,user_id:10000003}),false);
  assert.equal(manager.handleEvent({...event,message_type:'group'}),false);
  assert.equal(manager.handleEvent({...event,self_id:20000003}),false);
  assert.equal(manager.handleEvent(event),true);assert.equal(manager.handleEvent(event),false);
  await assert.rejects(manager.execute({action:'confirm_link',confirm:false},f.actor('继续','link-confirm-no')),/confirm=true/);
  const changed=await manager.execute({action:'confirm_link',confirm:true},f.actor('发完了，确认绑定吧','link-confirm'));
  assert.equal(changed.change.state,'queued');assert.equal(f.nativeConfig.enabled,false);
  await manager.afterTurn('other-session');assert.equal(reloads.length,0);
  await manager.afterTurn('cc-session');await manager.afterTurn('cc-session');assert.equal(reloads.length,1);
  assert.ok(!JSON.stringify(changed).includes(onebot.token));
});

test('a retrieved QR does not imply a successful send', async t => {
  const f=fixture(t),{config}=await loginServer(t);
  f.options.qq.gateway=config;
  let receipt;
  const manager=createQQConnection(f.options,{
    mediaSender:()=>({async send(){return receipt;}}),
  });
  t.after(()=>manager.close());
  for(const [response,expected] of [
    [{state:'failed'},'send-failed'],
    [{state:'uncertain'},'unconfirmed'],
    [{state:'confirmed'},'unconfirmed'],
  ]) {
    receipt=response;
    const result=await manager.execute({action:'start_login'},f.actor('',`receipt-${response.state}`));
    assert.equal(result.qrDelivery,expected);
    assert.equal(result.ok,false);
    assert.equal(result.login.delivery.messageId,undefined);
    assert.equal(result.message,undefined);
  }
});

test('offline owner transition migrates original SQLite metadata, keeps native history and receipts, and resumes once',t=>{
  const f=fixture(t),root=f.options.dataDir,id='change-one';
  const storage=createMemoryStorage({directory:()=>join(root,'aurabot')});
  storage.save({items:[{id:'tea',text:'主人喜欢茶',about:'1',speaker:'1',chatId:'private:1'}],
    profiles:{1:{name:'主人'}},insights:{'qq:1':[{text:'耐心'}]},styles:{'qq:1':['温和']},
    processed:{'2026-11-18':{chats:{'private:1':4}}}});storage.close();
  const oldFingerprint=hash(f.options.owners.map(senderKey).sort());
  writeState(join(root,'runtime.json'),{instanceId:f.options.instanceId,ownersFingerprint:oldFingerprint,sharedMemoryOwnerId:'1',
    outbox:{qq:{state:'pending',route:{channel:'qq'}},unknown:{state:'uncertain',route:{channel:'qq'}},cc:{state:'confirmed',messageId:'kept'}}});
  mkdirSync(join(root,'aurabot/chatlog'),{recursive:true});
  writeFileSync(join(root,'aurabot/chatlog/2026-11-18.jsonl'),JSON.stringify({uid:'1',who:'主人',chatId:'private:1',text:'原文1 private:1必须保留'})+'\n');
  writeState(join(root,'aurabot/sessions.json'),{chats:{'private:12345':{sessionId:'qq-old'}}});
  writeState(join(root,'native-session.json'),{raw:'private:1 QQ_HISTORY_CANARY'});
  writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,transition:{id,state:'queued',action:'link',
    instanceId:f.options.instanceId,actor:f.actor().route,configPath:f.configPath,beforeFingerprint:oldFingerprint,
    previousOwnerId:'1',ownerQQ:'10000001',botQQ:'20000002',onebot:{wsUrl:'ws://127.0.0.1:1234',httpToken:'operator-only'}}});
  applyQQTransition(f.options,f.configPath);
  applyQQTransition(f.options,f.configPath);
  const migrated=storage.load();storage.close();
  assert.equal(migrated.items[0].about,'10000001');assert.equal(migrated.items[0].speaker,'10000001');
  assert.ok(migrated.profiles['10000001']);assert.ok(migrated.insights['qq:10000001']);
  assert.equal(migrated.processed['2026-11-18'].chats['private:10000001'],4);
  const runtime=readState(join(root,'runtime.json'));assert.equal(runtime.outbox.qq.state,'suppressed');assert.equal(runtime.outbox.unknown.state,'uncertain');assert.equal(runtime.outbox.cc.messageId,'kept');
  assert.equal(readState(join(root,'native-session.json')).raw,'private:1 QQ_HISTORY_CANARY');
  assert.equal(JSON.parse(readFileSync(join(root,'aurabot/chatlog/2026-11-18.jsonl'))).text,'原文1 private:1必须保留');
  assert.equal(readState(join(root,'aurabot/sessions.json')).chats['private:12345'],undefined);
  Object.assign(f.nativeConfig,readState(join(root,'aurabot/config.json')));
  finishQQTransition(f.options,f.native);assert.equal(f.native.started,true);
  assert.equal(readState(qqManagementFile(f.options)).transition.state,'confirmed');
  assert.equal(applyQQTransition(f.options,f.configPath),null);
});

test('transition refuses live writer and recovers failed boot without erasing later memory or unknown receipts',t=>{
  const f=fixture(t),file=qqManagementFile(f.options),id='recover-one',fp=hash(f.options.owners.map(senderKey).sort());
  writeState(file,{schema:1,instanceId:f.options.instanceId,transition:{id,state:'queued',action:'link',actor:f.actor().route,
    instanceId:f.options.instanceId,configPath:f.configPath,beforeFingerprint:fp,previousOwnerId:'1',ownerQQ:'10000001',botQQ:'20000002',onebot:{}}});
  writeState(join(f.options.dataDir,'runtime.lock'),{pid:process.pid,hostname:hostname()});
  assert.throws(()=>applyQQTransition(f.options,f.configPath),/旧DSH/);
  rmSync(join(f.options.dataDir,'runtime.lock'));
  applyQQTransition(f.options,f.configPath);
  const storage=createMemoryStorage({directory:()=>join(f.options.dataDir,'aurabot')}),raw=storage.load();
  raw.items.push({id:'later',text:'恢复时保留新增数据',about:'10000001'});storage.save(raw);storage.close();
  writeState(join(f.options.dataDir,'runtime.json'),{ownersFingerprint:hash(f.options.owners.map(senderKey).sort()),outbox:{u:{state:'uncertain',messageId:'unknown'}}});
  recoverQQTransition(f.options,f.configPath);
  const kept=storage.load();storage.close();assert.equal(kept.items.find(x=>x.id==='later').text,'恢复时保留新增数据');
  assert.equal(kept.items.find(x=>x.id==='later').about,'1');assert.equal(f.options.qq.enabled,false);
  assert.equal(readState(join(f.options.dataDir,'runtime.json')).outbox.u.state,'uncertain');
  assert.equal(readState(file).transition.state,'failed');
});

test('a historical unknown Core configure is held without replaying its request',async t=>{
  const f=fixture(t),file=qqManagementFile(f.options),id='reload-one';
  const coreFile=f.options.clawchat.delivery.configPath;
  writeState(coreFile,{agents:{'local-agent':{runtime:{pluginId:'whalenest.runtime.deepseek-harness'},runtimeConfig:{instancePath:f.configPath}}}});
  writeState(file,{schema:1,instanceId:f.options.instanceId,transition:{id,state:'queued',reloadState:'uncertain',actor:f.actor().route,instanceId:f.options.instanceId,configPath:f.configPath}});
  let requests=0;
  await reloadQQConnection(f.configPath,id,{fetchImpl:async(url,init)=>{
    requests++;assert.match(url,/127\.0\.0\.1:47822.*configure$/);
    assert.equal(init.headers['X-ClawChat-Connect-Core-Config-Path'],coreFile);
    assert.deepEqual(Object.keys(JSON.parse(init.body).runtimeConfigurations),['local-agent']);
    throw Error('uncertain-network');
  }});
  assert.equal(readState(file).transition.reloadState,'uncertain');
  await reloadQQConnection(f.configPath,id,{fetchImpl:()=>{requests++;}});assert.equal(requests,0);
});

test('one slow background login check cannot queue repeated checks ahead of an owner status request',async t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-qq-poll-'));
 const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'poll',cwd:root,dataDir:join(root,'data'),owners:[route],clawchat:{route},qq:{gateway:{type:'llbot',url:'http://127.0.0.1:3080',token:'private-token'}}};
 let slow=false,slowCalls=0;const gates=[];
 const manager=createQQConnection(options,{fetchImpl:async url=>{
  const login=new URL(url).pathname==='/api/login-info';
  if(login&&slow){slowCalls++;await new Promise(resolve=>gates.push(resolve));}
  return new Response(JSON.stringify({success:true,data:login?{online:false}:{qrcodeUrl:'https://ssl.ptlogin2.qq.com/poll-fixture'}}));
 },mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'poll-fixture'})})});
 t.after(async()=>{slow=false;gates.forEach(resolve=>resolve());await manager.close();rmSync(root,{recursive:true,force:true});});
 const actor={route,sessionId:'original',operationId:'start'};
 await manager.execute({action:'start_login'},actor);slow=true;
 const until=Date.now()+5000;while(!gates.length&&Date.now()<until)await delay(20);assert.equal(gates.length,1);
 await delay(3200); // The second background timer fires while the first is held.
 const query=manager.execute({action:'status'},{...actor,operationId:'query'});
 gates[0]();
 const result=await Promise.race([query,delay(600).then(()=>null)]);
 assert.ok(result,'Owner status must not sit behind a backlog of background checks');
 assert.equal(slowCalls,1);
});

test('queued QQ transitions return reloadAfterTurn with explicit guidance and accurate disconnect/unlink wording',async t=>{
  const f=fixture(t),{config,state}=await loginServer(t);
  state.online=true;
  f.options.qq={enabled:true,gateway:config};
  f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
  f.nativeConfig.enabled=true;
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native});
  t.after(()=>manager.close());
  const disc=await manager.execute({action:'disconnect',confirm:true},f.actor('确认断开QQ','disc-1'));
  assert.equal(disc.change.state,'queued');
  assert.equal(disc.reloadAfterTurn,true);
  assert.match(disc.nextStep ?? '',/结束本轮回复|afterTurn/);
  assert.match(qqManagementMessage(disc),/断开QQ聊天/);
  assert.doesNotMatch(qqManagementMessage(disc),/启用QQ聊天/);
  assert.match(qqManagementMessage({change:{state:'queued',action:'unlink'}}),/解除QQ关联/);
  assert.doesNotMatch(qqManagementMessage({change:{state:'queued',action:'unlink'}}),/启用QQ聊天/);
});

test('botNickname from gateway/OneBot is persisted and exposed while hardcoded persona names are absent',async t=>{
  const f=fixture(t);
  f.options.qq.gateway={type:'llbot',url:'http://127.0.0.1:3080',token:'private-token'};
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
    fetchImpl:async()=>new Response(JSON.stringify({success:true,data:{online:true,uin:'20000002',nick:'小鲸鱼测试号'}}))});
  t.after(()=>manager.close());
  const res=await manager.execute({action:'start_login'},f.actor('连接QQ','nick-1'));
  assert.equal(res.login.state,'online');
  assert.equal(res.login.botNickname,'小鲸鱼测试号');
  assert.equal(manager.status().login.botNickname,'小鲸鱼测试号');
  const connSrc=readFileSync(new URL('../src/qq-connection.mjs',import.meta.url),'utf8');
  const msgSrc=readFileSync(new URL('../src/qq-management-message.mjs',import.meta.url),'utf8');
  assert.equal(connSrc.includes('大肥鱼'),false,'qq-connection.mjs must not hardcode 大肥鱼');
  assert.equal(msgSrc.includes('大肥鱼'),false,'qq-management-message.mjs must not hardcode 大肥鱼');
  assert.match(qqManagementMessage({login:{state:'online',botNickname:'小鲸鱼测试号'}}),/小鲸鱼测试号/);
});

test('SnowLuma gateway treats user_id 0 as reconnecting and noticeOnline honestly reports wrong-account',async t=>{
  let loginId=0;
  const gateway=createQQGateway({type:'snowluma',url:'http://127.0.0.1:5099',token:'private-console-password',
    onebot:{httpUrl:'http://127.0.0.1:3000',httpToken:'private-onebot-token'}},{fetchImpl:async url=>{
    const p=new URL(url).pathname;
    if(p==='/api/login')return Response.json({success:true,token:'tok'});
    if(p==='/api/qq-list')return Response.json({list:[{uin:'20000002'}]});
    if(p==='/get_login_info')return Response.json({status:'ok',data:{user_id:loginId,nickname:''}});
    return Response.json({status:'ok',data:{online:true}});
  }});
  assert.deepEqual(await gateway.status(),{state:'reconnecting'});
  loginId='0';
  assert.deepEqual(await gateway.status(),{state:'reconnecting'});

  const f=fixture(t),{config,state}=await loginServer(t,'napcat');
  f.options.qq={enabled:true,gateway:config};
  f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
  f.nativeConfig.enabled=true;
  f.native.onebot.state='stopped';
  f.native.qqConnectionState=()=>({verified:false,wrongAccount:true});
  const notices=[];
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
    queueNotification:n=>notices.push(n),
    mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'qr-1'})})});
  t.after(()=>manager.close());
  await manager.execute({action:'connect'},f.actor('连接QQ','wrong-notice'));
  state.online=true;
  await manager.execute({action:'poll'},f.actor());
  assert.equal(notices.length,1);
  assert.match(notices[0].text,/不一致/);
});

test('tool preserves non-qqCode error details, switch_bot preflight keeps state intact, poll keeps failed and avoids duplicate online notice',async t=>{
  const f=fixture(t),{config,state}=await loginServer(t,'napcat');
  f.options.qq.gateway=config;
  let clock=100000;
  const notices=[];
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock,
    queueNotification:n=>notices.push(n),
    mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'qr-2'})})});
  t.after(()=>manager.close());
  // Already online when login() runs -> poll() must not send duplicate online push notification
  state.online=true;
  const onlineRes=await manager.execute({action:'start_login'},f.actor('连接QQ','already-online'));
  assert.equal(onlineRes.login.state,'online');
  clock+=4000;
  await manager.execute({action:'poll'},f.actor());
  assert.equal(notices.length,0,'Already-online login must not push a duplicate online notice on poll');

  // switch_bot preflight failure on napcat (no logout API) must preserve existing login state
  await assert.rejects(manager.execute({action:'switch_bot',confirm:true},f.actor('换号','switch-napcat')),/退出接口/);
  assert.equal(manager.status().login.state,'online','Preflight switch_bot failure must not corrupt login state');

  // tool wrapper preserves non-qqCode error detail
  const tool=manager.tool(f.options.clawchat.route,'cc-session');
  const events=[
    {type:'user/message',data:{message:{id:'u1',source:{kind:'user'},content:[{type:'text',text:'换号'}]}}},
    {type:'assistant/message',data:{message:{id:'a1',content:[{type:'tool-call',id:'call-1'}]}}},
  ];
  const toolRes=await tool.execute({action:'switch_bot',confirm:true},
    {callId:'call-1',agent:{session:{id:'cc-session',seq:1,eventAt:i=>events[i]}}});
  assert.equal(toolRes.ok,false);
  assert.match(toolRes.detail ?? '',/退出接口/);

  // Explicit failed login state must not be overwritten back to waiting by poll()
  state.online=false;state.qrURL='https://qq.com.invalid.example/bad';
  const failedRes=await manager.execute({action:'refresh_login'},f.actor('刷新','prep-fail'));
  assert.equal(failedRes.login.state,'failed');
  state.qrURL=undefined;clock+=4000;
  const polled=await manager.execute({action:'poll'},f.actor());
  assert.equal(polled.login.state,'failed','poll() must not overwrite explicit failed state back to waiting');
});

test('bindingNotice drops legacy fixed command and proofClient reconnect error does not kill waiting listener',async t=>{
  const f=fixture(t);
  f.options.qq.gateway={type:'llbot',url:'http://127.0.0.1:3080',token:'private-token',onebot:{wsUrl:'ws://127.0.0.1:3001'}};
  let onStateCb, onEventCb, stopped=0, failNext=false;
  const notices=[];
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
    queueNotification:n=>notices.push(n),
    fetchImpl:async()=>Response.json({success:true,data:{online:true,uin:'20000002',nick:'测试机器人'}}),
    makeOneBot:cfg=>{onStateCb=cfg.onState;onEventCb=cfg.onEvent;return {
      start(){queueMicrotask(()=>cfg.onState('connected'));},
      stop(){stopped++;},
      async call(){if(failNext){failNext=false;throw new Error('transient timeout');}return {user_id:'20000002',nickname:'测试机器人'};},
    };}});
  t.after(()=>manager.close());
  const link=await manager.execute({action:'begin_link',ownerQQ:'10000001'},f.actor('绑定','p26-1'));
  assert.equal(link.association.state,'waiting');
  assert.equal(stopped,0);
  // Simulate reconnect with transient get_login_info failure
  onStateCb('reconnecting');
  failNext=true;
  onStateCb('connected');
  await delay(30);
  assert.equal(stopped,0,'Transient get_login_info error on reconnect must not stop proofClient');
  assert.equal(manager.status().association.state,'waiting');
  // Reconnect succeeds -> listener still accepts owner verification
  onStateCb('connected');
  await delay(30);
  onEventCb({post_type:'message',message_type:'private',self_id:20000002,user_id:10000001,message_id:77,message:link.verificationText});
  await manager.execute({action:'poll'},f.actor());
  assert.equal(manager.status().association.state,'verified');
  assert.equal(notices.length,1);
  assert.equal(notices[0].replyNotice.commands,undefined,'Legacy fixed command must not be emitted');
  assert.doesNotMatch(notices[0].replyNotice.facts ?? '',/确认口令|确认关联/);
});

test('login does not overwrite login/request.json twice when SnowLuma gateway is already reachable',async t=>{
  const f=fixture(t);
  const qrDir=join(f.root,'snow-login');mkdirSync(qrDir,{recursive:true});
  const qrFile=join(qrDir,'qr.json'),reqFile=join(qrDir,'request.json');
  const oldEnv=process.env.CLAWNEST_INSTANCE_ID;process.env.CLAWNEST_INSTANCE_ID='inst-1';
  t.after(()=>{if(oldEnv===undefined)delete process.env.CLAWNEST_INSTANCE_ID;else process.env.CLAWNEST_INSTANCE_ID=oldEnv;});
  const identity={account:'local-agent',agent:'ag',owner:'alice',conversation:'dm-alice'};
  f.options.clawchat.firstBinding=true;
  writeState(join(f.options.dataDir,'first-binding.json'),{identity,platformInstanceId:'inst-1',avatar:{state:'confirmed'}});
  writeState(join(f.options.dataDir,'binding-core.json'),{instanceId:f.options.instanceId,coreEpoch:'e1',platformInstanceId:'inst-1',state:'prepared',identity,pid:process.pid});
  writeState(join(f.options.dataDir,'binding-runtime.json'),{coreEpoch:'e1',identity,pid:process.pid});
  f.options.qq.gateway={type:'snowluma',url:'http://127.0.0.1:5099',token:'private-password',loginQrFile:qrFile,loginRequestFile:reqFile};
  const seenIds=[];
  const timer=setInterval(()=>{
    if(existsSync(reqFile)){
      const req=readState(reqFile,null);
      if(req?.id&&!seenIds.includes(req.id)){
        seenIds.push(req.id);
        writeState(qrFile,{requestId:req.id,phase:'scanned',updatedAt:Date.now()});
      }
    }
  },15);
  t.after(()=>clearInterval(timer));
  let statusSawRequestFile=false;
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
    fetchImpl:async url=>{
      const p=new URL(url).pathname;
      if(p==='/api/qq-list')statusSawRequestFile||=existsSync(reqFile);
      return Response.json(p==='/api/login'?{success:true,token:'t'}:{list:[]});
    }});
  t.after(()=>manager.close());
  const res=await manager.execute({action:'start_login'},f.actor('登录QQ','no-double-req'));
  assert.equal(res.login.state,'scanned');
  assert.equal(statusSawRequestFile,false,'login() must not pre-write request.json when gateway status is already reachable');
  assert.equal(seenIds.length,1,'login() + gateway().qr() must write request.json with a single requestId');
});

test('aurabot-host filters get_login_info user_id 0/\'0\' without tripping wrongAccount and exposes botNickname',async t=>{
  const hostSrc=readFileSync(new URL('../src/aurabot-host.generated.mjs',import.meta.url),'utf8');
  assert.match(hostSrc,/rawUin\s*=\s*String\(info\?\.user_id\s*\?\?\s*''\)\.trim\(\)/);
  assert.match(hostSrc,/\/\^\[1-9\]\\d\*\$\/\.test\(rawUin\)/);
  assert.match(hostSrc,/\/\^\[1-9\]\\d\*\$\/\.test\(evSelf\)/);
  assert.match(hostSrc,/botNickname/);
});

test('stale unrequested queued transition expires cleanly instead of permanently locking companion_qq',async t=>{
  const f=fixture(t),{config}=await loginServer(t);
  f.options.qq={enabled:true,gateway:config};
  f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
  f.nativeConfig.enabled=true;
  let clock=100000;
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock});
  t.after(()=>manager.close());
  const staged=await manager.execute({action:'disconnect',confirm:true},f.actor('断开','stale-q-1'));
  assert.equal(staged.change.state,'queued');
  // afterTurn never ran -> after 2+ minutes, status/poll settles queued to failed so user can retry
  clock+=125000;
  const after=await manager.execute({action:'status'},f.actor('查状态','stale-q-2'));
  assert.equal(after.change.state,'failed');
  const retried=await manager.execute({action:'disconnect',confirm:true},f.actor('再断开','stale-q-3'));
  assert.equal(retried.change.state,'queued');
});

test('applyQQTransition suppresses matching awaiting-delivery jobs in companion-policy.json alongside QQ outbox',t=>{
  const f=fixture(t),root=f.options.dataDir,id='suppress-policy-jobs';
  const oldFingerprint=hash(f.options.owners.map(senderKey).sort());
  writeState(join(root,'runtime.json'),{instanceId:f.options.instanceId,ownersFingerprint:oldFingerprint,sharedMemoryOwnerId:'1',
    outbox:{qqOut:{state:'pending',route:{channel:'qq'},companionJobId:'whalenest-job-qq1'}}});
  writeState(join(root,'companion-policy.json'),{schema:2,scope:'test',settings:{},days:{},reservations:{},jobs:{
    'whalenest-job-qq1':{id:'whalenest-job-qq1',kind:'browse',state:'awaiting-delivery',route:{channel:'qq',account:'20000002',sender:'10000001'}},
    'whalenest-job-qq2':{id:'whalenest-job-qq2',kind:'contact',state:'awaiting-delivery',route:{channel:'qq',account:'20000002',sender:'10000001'}},
    'whalenest-job-cc':{id:'whalenest-job-cc',kind:'browse',state:'awaiting-delivery',route:{channel:'clawchat',account:'local-agent',sender:'alice'}},
    'whalenest-job-held':{id:'whalenest-job-held',kind:'contact',state:'awaiting-delivery',deliveryHeld:true,route:{channel:'qq',account:'20000002',sender:'10000001'}},
  }});
  writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,transition:{id,state:'queued',action:'link',
    instanceId:f.options.instanceId,actor:f.actor().route,configPath:f.configPath,beforeFingerprint:oldFingerprint,
    previousOwnerId:'1',ownerQQ:'10000001',botQQ:'20000002',onebot:{wsUrl:'ws://127.0.0.1:1234'}}});
  applyQQTransition(f.options,f.configPath);
  const policy=readState(join(root,'companion-policy.json'));
  assert.equal(policy.jobs['whalenest-job-qq1'].state,'suppressed');
  assert.equal(policy.jobs['whalenest-job-qq2'].state,'suppressed');
  assert.equal(policy.jobs['whalenest-job-cc'].state,'awaiting-delivery','Non-QQ awaiting-delivery jobs remain untouched');
  assert.equal(policy.jobs['whalenest-job-held'].state,'awaiting-delivery','Already deliveryHeld QQ jobs preserve receipt state');
});

test('P0-1: disconnect and unlink fall back proactivePlatform from qq to clawchat, bump proactiveGeneration, and clean up pending/queued QQ preference jobs',t=>{
  for(const action of ['disconnect','unlink']){
    const f=fixture(t),root=f.options.dataDir;
    f.options.owners.push({channel:'qq',account:'20000002',sender:'10000001'});
    f.options.qq={...f.options.qq,enabled:true};
    writeState(f.configPath,f.options);
    writeState(join(root,'aurabot/config.json'),{enabled:true,ownerQQ:'10000001',botQQ:'20000002',snowluma:{}});
    const oldFingerprint=hash(f.options.owners.map(senderKey).sort());
    writeState(join(root,'runtime.json'),{instanceId:f.options.instanceId,ownersFingerprint:oldFingerprint,sharedMemoryOwnerId:'10000001',outbox:{}});
    writeState(join(root,'companion-policy.json'),{schema:2,scope:'test',proactiveGeneration:3,
      settings:{automatic:true,contactEnabled:true,proactivePlatform:'qq'},days:{},reservations:{},jobs:{
        'job-qq-queued':{id:'job-qq-queued',kind:'contact',state:'queued',targetBasis:'preference',route:{channel:'qq',account:'20000002',sender:'10000001'}},
        'job-qq-deferred':{id:'job-qq-deferred',kind:'browse',state:'deferred'},
        'job-qq-awaiting':{id:'job-qq-awaiting',kind:'diary',state:'awaiting-delivery',targetBasis:'preference',route:{channel:'qq',account:'20000002',sender:'10000001'}},
        'job-qq-held':{id:'job-qq-held',kind:'contact',state:'awaiting-delivery',deliveryHeld:true,targetBasis:'preference',route:{channel:'qq',account:'20000002',sender:'10000001'}},
        'job-cc-awaiting':{id:'job-cc-awaiting',kind:'diary',state:'awaiting-delivery',targetBasis:'origin',route:{channel:'clawchat',account:'local-agent',sender:'alice'}},
      }});
    writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,transition:{id:'p01-'+action,state:'queued',action,
      instanceId:f.options.instanceId,actor:f.actor().route,configPath:f.configPath,beforeFingerprint:oldFingerprint,previousOwnerId:'10000001'}});
    applyQQTransition(f.options,f.configPath);
    const policy=readState(join(root,'companion-policy.json'));
    assert.equal(policy.settings.proactivePlatform,'clawchat',action+' must fall back proactivePlatform to clawchat');
    assert.equal(policy.proactiveGeneration,4,action+' must increment proactiveGeneration');
    assert.equal(policy.jobs['job-qq-queued'].state,'suppressed');
    assert.equal(policy.jobs['job-qq-deferred'].state,'suppressed');
    assert.equal(policy.jobs['job-qq-awaiting'].state,'suppressed');
    assert.equal(policy.jobs['job-qq-held'].state,'awaiting-delivery','deliveryHeld jobs must preserve receipt state');
    assert.equal(policy.jobs['job-cc-awaiting'].state,'awaiting-delivery','Explicit ClawChat origin jobs remain intact');
  }
});

test('Live-3 & Live-4: companion.mjs whalenest-qq-management removes hardcoded persona name and enforces reloadAfterTurn, botNickname, QQ private capabilities, no internal enums, and context boundary',()=>{
  const companionSrc=readFileSync(new URL('../src/companion.mjs',import.meta.url),'utf8');
  assert.equal(companionSrc.includes('大肥鱼'),false,'companion.mjs must not hardcode 大肥鱼');
  const prompt=qqManagementPrompt('小蓝鲸');
  assert.ok(prompt.includes('小蓝鲸'),'Prompt must dynamically inject current persona name');
  assert.equal(prompt.includes('大肥鱼'),false,'Prompt must not contain hardcoded 大肥鱼');
  assert.match(prompt,/reloadAfterTurn=true.*立即结束本轮回复.*afterTurn/);
  assert.match(prompt,/严禁.*sleep|轮询\s*status/);
  assert.match(prompt,/botNickname/);
  assert.match(prompt,/昵称.*头像.*签名/);
  assert.match(prompt,/群白名单/);
  assert.match(prompt,/好友.*加群/);
  assert.match(prompt,/QQ\s*空间互动/);
  assert.match(prompt,/QQ\s*私聊/);
  assert.match(prompt,/严禁.*不支持|只能去手机/);
  assert.match(prompt,/严禁.*confirmed/);
  assert.match(prompt,/verificationText/);
  assert.match(prompt,/严禁.*位数/);
  assert.match(prompt,/长期记忆.*人格.*心情.*日记.*作品/);
  assert.match(prompt,/实时对话上下文.*独立/);
});

test('reconcileStaleTransition settles legacy queued records missing queuedAt via updatedAt, attemptedAt, or expired fallback',async t=>{
  const f=fixture(t),{config}=await loginServer(t);
  f.options.qq={enabled:true,gateway:config};
  f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
  f.nativeConfig.enabled=true;
  let clock=1_000_000;
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,now:()=>clock});
  t.after(()=>manager.close());

  // 1. Legacy queued record without queuedAt, using updatedAt: fresh stays queued, expired settles to failed
  writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,transition:{
    id:'legacy-updated',state:'queued',action:'disconnect',updatedAt:clock-10_000,
    instanceId:f.options.instanceId,actor:f.actor().route,configPath:f.configPath,
  }});
  assert.equal((await manager.execute({action:'status'},f.actor('查1','leg-1'))).change.state,'queued');
  clock+=125_000;
  assert.equal((await manager.execute({action:'status'},f.actor('查2','leg-2'))).change.state,'failed');

  // 2. Legacy queued record without queuedAt, using runtimeActivation.attemptedAt: expires after stuck TTL
  writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,transition:{
    id:'legacy-attempted',state:'queued',action:'disconnect',reloadRequested:true,
    runtimeActivation:{attemptedAt:clock-310_000},
    instanceId:f.options.instanceId,actor:f.actor().route,configPath:f.configPath,
  }});
  assert.equal((await manager.execute({action:'status'},f.actor('查3','leg-3'))).change.state,'failed');

  // 3. Legacy queued record missing ALL timestamps: stamps queuedAt on first observation and expires after TTL instead of permanently locking
  writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,transition:{
    id:'legacy-notimestamp',state:'queued',action:'disconnect',
    instanceId:f.options.instanceId,actor:f.actor().route,configPath:f.configPath,
  }});
  assert.equal((await manager.execute({action:'status'},f.actor('查4a','leg-4a'))).change.state,'queued');
  assert.equal(readState(qqManagementFile(f.options)).transition.queuedAt,clock,'First observation backfills queuedAt for legacy record');
  clock+=125_000;
  const settled=await manager.execute({action:'status'},f.actor('查4b','leg-4b'));
  assert.equal(settled.change.state,'failed');
  assert.equal(settled.change.reload,'reload-expired');
  const retried=await manager.execute({action:'disconnect',confirm:true},f.actor('重试','leg-5'));
  assert.equal(retried.change.state,'queued','Legacy stuck record must no longer permanently lock companion_qq');
});

test('Stage 2 US-003 & US-006: pre-binding prompt/tool/fallback include bot QQ alt account & risk fallback, and QQ channel guidance signposts ClawChat without private links',async t=>{
  const prompt=qqManagementPrompt('鲸鱼娘');
  assert.match(prompt,/小号/);
  assert.match(prompt,/风控/);
  assert.match(prompt,/ClawChat.*兜底/);

  const f=fixture(t);
  const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native});
  t.after(()=>manager.close());
  const tool=manager.tool(f.actor().route,'cc-session');
  assert.match(tool.description,/小号/);
  assert.match(tool.description,/风控/);
  assert.match(tool.description,/ClawChat/);

  const initialMsg=qqManagementMessage({configured:true});
  assert.match(initialMsg,/小号/);
  assert.match(initialMsg,/风控.*ClawChat|ClawChat.*兜底/);
  const qrFallback=qqManagementFallback({qrDelivery:'delivered'});
  assert.match(qrFallback,/小号/);
  assert.match(qrFallback,/风控.*ClawChat|ClawChat.*兜底/);

  const qqGuide=qqChannelGuidancePrompt();
  assert.match(qqGuide,/实时语音电话|实时语音通话/);
  assert.match(qqGuide,/精修|哼唱/);
  assert.match(qqGuide,/ClawChat/);
  assert.match(qqGuide,/8897.*8898|私有.*链接/);
});

test('v1.5.2-rc3 fix 1&2: connect wakes on-demand SnowLuma gateway even when tokenFile is initially missing (coordinated & on-demand-idle), avoids double write when reachable, and status handles missing tokenFile',async t=>{
  // Case 1: Fresh clone (missing tokenFile ENOENT + gateway initially unreachable + coordinated & baseReady=true)
  {
    const f=fixture(t);
    const gwDir=join(f.root,'snowluma-fresh');
    const loginDir=join(gwDir,'login');
    const secretDir=join(gwDir,'connection-secrets');
    mkdirSync(loginDir,{recursive:true});
    const qrFile=join(loginDir,'qr.json');
    const reqFile=join(loginDir,'request.json');
    const tokenFile=join(secretDir,'console-password');
    const oldEnv=process.env.CLAWNEST_INSTANCE_ID;process.env.CLAWNEST_INSTANCE_ID='inst-fresh-wake';
    t.after(()=>{if(oldEnv===undefined)delete process.env.CLAWNEST_INSTANCE_ID;else process.env.CLAWNEST_INSTANCE_ID=oldEnv;});
    const identity={account:'local-agent',agent:'ag',owner:'alice',conversation:'dm-alice'};
    f.options.clawchat.firstBinding=true;
    writeState(join(f.options.dataDir,'first-binding.json'),{identity,platformInstanceId:'inst-fresh-wake',avatar:{state:'confirmed'}});
    writeState(join(f.options.dataDir,'binding-core.json'),{instanceId:f.options.instanceId,coreEpoch:'e-fresh',platformInstanceId:'inst-fresh-wake',state:'prepared',identity,pid:process.pid});
    writeState(join(f.options.dataDir,'binding-runtime.json'),{coreEpoch:'e-fresh',identity,pid:process.pid});
    f.options.qq.gateway={type:'snowluma',url:'http://127.0.0.1:5099',tokenFile,loginQrFile:qrFile,loginRequestFile:reqFile};

    let gatewayReady=false,sawWakeOnly=false,loginPassword=null;
    const qrRequestIds=[];
    const watcher=setInterval(()=>{
      if(!existsSync(reqFile))return;
      const req=readState(reqFile,null);
      if(req?.wakeOnly===true&&!sawWakeOnly){
        sawWakeOnly=true;
        mkdirSync(secretDir,{recursive:true});
        writeFileSync(tokenFile,'bootstrapped-console-password\n');
        gatewayReady=true;
      }else if(req?.id&&!qrRequestIds.includes(req.id)){
        qrRequestIds.push(req.id);
        writeState(qrFile,{requestId:req.id,phase:'waiting',url:'https://ssl.ptlogin2.qq.com/login/fresh-wake-qr',updatedAt:Date.now()});
      }
    },10);
    t.after(()=>clearInterval(watcher));

    const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
      wakePollIntervalMs:15,wakeMaxAttempts:40,
      mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'fresh-wake-qr-msg'})}),
      fetchImpl:async(url,init)=>{
        if(!gatewayReady)throw new Error('ECONNREFUSED');
        const p=new URL(url).pathname;
        if(p==='/api/login'){
          loginPassword=JSON.parse(init.body).password;
          return Response.json({success:true,token:'snow-session-tok'});
        }
        return Response.json({list:[]});
      }});
    t.after(()=>manager.close());

    assert.equal(existsSync(tokenFile),false,'tokenFile must not exist before first wake');
    const res=await manager.execute({action:'connect'},f.actor('连接QQ','fresh-clone-connect'));
    assert.equal(sawWakeOnly,true,'connect must write wakeOnly request.json to wake on-demand gateway');
    assert.equal(loginPassword,'bootstrapped-console-password','gateway must re-read bootstrapped tokenFile on next poll');
    assert.equal(qrRequestIds.length,1,'qr() must write a single QR request after wake');
    assert.equal(res.ok,true,JSON.stringify(res));
    assert.equal(res.qrDelivery,'delivered');
    assert.equal(res.login.state,'waiting');
  }

  // Case 2: Non-coordinated with managed-status.json reason=on-demand-idle -> connect wakes gateway
  {
    const f=fixture(t);
    const gwDir=join(f.root,'snowluma-idle');
    const loginDir=join(gwDir,'login');
    const secretDir=join(gwDir,'connection-secrets');
    mkdirSync(loginDir,{recursive:true});
    const qrFile=join(loginDir,'qr.json');
    const reqFile=join(loginDir,'request.json');
    const tokenFile=join(secretDir,'console-password');
    writeState(join(gwDir,'managed-status.json'),{ready:false,reason:'on-demand-idle',at:Date.now()});
    f.options.qq.gateway={type:'snowluma',url:'http://127.0.0.1:5099',tokenFile,loginQrFile:qrFile,loginRequestFile:reqFile};

    let gatewayReady=false,sawWakeOnly=false;
    const qrRequestIds=[];
    const watcher=setInterval(()=>{
      if(!existsSync(reqFile))return;
      const req=readState(reqFile,null);
      if(req?.wakeOnly===true&&!sawWakeOnly){
        sawWakeOnly=true;
        mkdirSync(secretDir,{recursive:true});
        writeFileSync(tokenFile,'idle-bootstrapped-password\n');
        gatewayReady=true;
      }else if(req?.id&&!qrRequestIds.includes(req.id)){
        qrRequestIds.push(req.id);
        writeState(qrFile,{requestId:req.id,phase:'waiting',url:'https://ssl.ptlogin2.qq.com/login/idle-wake-qr',updatedAt:Date.now()});
      }
    },10);
    t.after(()=>clearInterval(watcher));

    const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
      wakePollIntervalMs:15,wakeMaxAttempts:40,
      mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'idle-wake-qr-msg'})}),
      fetchImpl:async url=>{
        if(!gatewayReady)throw new Error('ECONNREFUSED');
        const p=new URL(url).pathname;
        return Response.json(p==='/api/login'?{success:true,token:'t'}:{list:[]});
      }});
    t.after(()=>manager.close());

    const res=await manager.execute({action:'connect'},f.actor('连接QQ','idle-wake-connect'));
    assert.equal(sawWakeOnly,true,'non-coordinated on-demand-idle must also trigger wakeOnly');
    assert.equal(res.ok,true,JSON.stringify(res));
    assert.equal(res.qrDelivery,'delivered');
  }

  // Case 3: Gateway already reachable -> connect must NOT write wakeOnly request.json
  {
    const f=fixture(t);
    const gwDir=join(f.root,'snowluma-reachable');
    const loginDir=join(gwDir,'login');
    mkdirSync(loginDir,{recursive:true});
    const qrFile=join(loginDir,'qr.json');
    const reqFile=join(loginDir,'request.json');
    const oldEnv=process.env.CLAWNEST_INSTANCE_ID;process.env.CLAWNEST_INSTANCE_ID='inst-reachable';
    t.after(()=>{if(oldEnv===undefined)delete process.env.CLAWNEST_INSTANCE_ID;else process.env.CLAWNEST_INSTANCE_ID=oldEnv;});
    const identity={account:'local-agent',agent:'ag',owner:'alice',conversation:'dm-alice'};
    f.options.clawchat.firstBinding=true;
    writeState(join(f.options.dataDir,'first-binding.json'),{identity,platformInstanceId:'inst-reachable',avatar:{state:'confirmed'}});
    writeState(join(f.options.dataDir,'binding-core.json'),{instanceId:f.options.instanceId,coreEpoch:'e-reach',platformInstanceId:'inst-reachable',state:'prepared',identity,pid:process.pid});
    writeState(join(f.options.dataDir,'binding-runtime.json'),{coreEpoch:'e-reach',identity,pid:process.pid});
    f.options.qq.gateway={type:'snowluma',url:'http://127.0.0.1:5099',token:'already-ready-password',loginQrFile:qrFile,loginRequestFile:reqFile};

    let statusSawRequestFile=false,sawWakeOnly=false;
    const qrRequestIds=[];
    const watcher=setInterval(()=>{
      if(!existsSync(reqFile))return;
      const req=readState(reqFile,null);
      if(req?.wakeOnly)sawWakeOnly=true;
      if(req?.id&&!qrRequestIds.includes(req.id)){
        qrRequestIds.push(req.id);
        writeState(qrFile,{requestId:req.id,phase:'waiting',url:'https://ssl.ptlogin2.qq.com/login/reachable-qr',updatedAt:Date.now()});
      }
    },10);
    t.after(()=>clearInterval(watcher));

    const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,
      wakePollIntervalMs:15,wakeMaxAttempts:20,
      mediaSender:()=>({send:async()=>({state:'confirmed',messageId:'reachable-qr-msg'})}),
      fetchImpl:async url=>{
        const p=new URL(url).pathname;
        if(p==='/api/qq-list')statusSawRequestFile||=existsSync(reqFile);
        return Response.json(p==='/api/login'?{success:true,token:'t'}:{list:[]});
      }});
    t.after(()=>manager.close());

    const res=await manager.execute({action:'connect'},f.actor('连接QQ','reachable-connect'));
    assert.equal(res.ok,true,JSON.stringify(res));
    assert.equal(res.qrDelivery,'delivered');
    assert.equal(statusSawRequestFile,false,'connect must not write request.json before probing reachable gateway');
    assert.equal(sawWakeOnly,false,'reachable gateway must never receive wakeOnly request.json');
    assert.equal(qrRequestIds.length,1);
  }

  // Case 4: Missing tokenFile -> action=status does not throw uncaught ENOENT and does not wake gateway
  {
    const f=fixture(t);
    const gwDir=join(f.root,'snowluma-status-enoent');
    const loginDir=join(gwDir,'login');
    mkdirSync(loginDir,{recursive:true});
    const reqFile=join(loginDir,'request.json');
    const missingTokenFile=join(gwDir,'connection-secrets/console-password');
    writeState(join(gwDir,'managed-status.json'),{ready:false,reason:'on-demand-idle',at:Date.now()});
    f.options.owners.push({channel:'qq',account:'20000002',sender:'30000003'});
    f.options.qq={enabled:false,gateway:{type:'snowluma',url:'http://127.0.0.1:5099',tokenFile:missingTokenFile,loginRequestFile:reqFile}};
    writeState(qqManagementFile(f.options),{schema:1,instanceId:f.options.instanceId,
      login:{id:'hist-login-1',state:'online',botQQ:'20000002',expiresAt:Date.now()}});

    const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native});
    t.after(()=>manager.close());

    const res=await manager.execute({action:'status'},f.actor('查状态','status-enoent'));
    assert.equal(res.ok,true,JSON.stringify(res));
    assert.equal(res.login.state,'unverified');
    assert.equal(res.login.lastKnownState,'online');
    assert.equal(existsSync(reqFile),false,'status must not write wakeOnly request.json');
  }

  // Case 5: Non-coordinated without on-demand-idle does not wake; close() aborts in-flight wake polling immediately
  {
    const f=fixture(t);
    const gwDir=join(f.root,'snowluma-no-wake');
    const loginDir=join(gwDir,'login');
    mkdirSync(loginDir,{recursive:true});
    const reqFile=join(loginDir,'request.json');
    const missingTokenFile=join(gwDir,'connection-secrets/console-password');
    f.options.qq.gateway={type:'snowluma',url:'http://127.0.0.1:5099',tokenFile:missingTokenFile,loginRequestFile:reqFile};

    const manager=createQQConnection(f.options,{configPath:f.configPath,getNative:()=>f.native,wakePollIntervalMs:5000,wakeMaxAttempts:10});
    t.after(()=>manager.close());
    const unavail=await manager.execute({action:'connect'},f.actor('连接QQ','no-wake-connect'));
    assert.equal(unavail.ok,false);
    assert.equal(unavail.errorCode,'gateway-unavailable');
    assert.equal(existsSync(reqFile),false,'non-coordinated non-idle must not write wakeOnly request.json');

    // Now set on-demand-idle and verify close() aborts the wake delay immediately
    writeState(join(gwDir,'managed-status.json'),{ready:false,reason:'on-demand-idle',at:Date.now()});
    const startedAt=Date.now();
    const pending=manager.execute({action:'connect'},f.actor('连接QQ','abort-wake-connect'));
    await delay(25);
    await manager.close();
    const aborted=await pending;
    assert.equal(aborted.ok,false);
    assert.equal(aborted.errorCode,'gateway-unavailable');
    assert.ok(Date.now()-startedAt<1000,'close() must abort wake polling immediately instead of waiting wakePollIntervalMs');
  }
});

test('companion_qq tool filters user/message by source.kind===user and skips trailing runtime-context/time-context',async t=>{
  const f=fixture(t),{config}=await loginServer(t);
  f.options.qq={enabled:false,gateway:config};
  let observedActor=null;
  const manager=createQQConnection(f.options,{
    configPath:f.configPath,
    getNative:()=>f.native,
    mediaSender:(actor)=>{
      observedActor=actor;
      return {send:async()=>({state:'confirmed',messageId:'qr-msg-synth'})};
    },
  });
  t.after(()=>manager.close());
  const route=f.actor().route;
  const tool=manager.tool(route,'cc-session');
  const events=[
    {type:'turn/start',data:{}},
    {type:'user/message',data:{message:{id:'u-real',source:{kind:'user',connectInputId:'in-real'},content:[{type:'text',text:'帮我连接QQ'}]}}},
    {type:'user/message',data:{message:{id:'u-rc',source:{kind:'runtime-context'},content:[{type:'text',text:'<runtime_context>合成上下文</runtime_context>'}]}}},
    {type:'user/message',data:{message:{id:'u-tc',source:{kind:'time-context'},content:[{type:'text',text:'<time_context>2026-12-23</time_context>'}]}}},
    {type:'assistant/message',data:{message:{id:'a-call',content:[{type:'tool-call',id:'call-qq-1',name:'companion_qq'}]}}},
  ];
  const exec={callId:'call-qq-1',agent:{id:'cc-session',session:{id:'cc-session',seq:events.length-1,eventAt:n=>events[n]}}};
  const res=await tool.execute({action:'start_login'},exec);
  assert.equal(res.qrDelivery,'delivered');
  assert.ok(observedActor,'mediaSender should observe actor from companion_qq tool');
  assert.equal(observedActor.text,'帮我连接QQ','companion_qq must read real owner user text instead of trailing synthetic context');
});
