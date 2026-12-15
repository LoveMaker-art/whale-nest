import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {bootBridge} from './bridge-helper.mjs';
import {linkedFixture,until,call} from './native-qq-helper.mjs';

test('original QQ host and Hub run in real SDK beside ClawChat with shared modules and separate Sessions',{timeout:60000},async t=>{
  const {mock,directory,bridge,data}=await linkedFixture(t);
  const sent=()=>mock.calls.filter(row=>row.action==='send_private_msg');
  const push=(id,text)=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',
    self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),
    message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});
  await until(()=>mock.calls.some(row=>row.action==='get_login_info'));
  push(101,'QQ_BUFFERED_HELLO，谢谢');
  await until(()=>sent().length===1);
  assert.ok(sent()[0].t-mock.calls.find(row=>row.action==='get_login_info').t>=500,'Original login verification buffers early events');
  const native=await bridge.control('nativeState');
  assert.equal(native.webServer,false);
  assert.equal(native.onebotState,'connected');
  assert.equal(native.modules.filter(id=>id==='memory').length,1);
  const qqSession=native.sessions['private:10000001'].sessionId;
  assert.ok(qqSession);
  const ccSession='clawchat-preserved';
  const presets=await bridge.request('presets');
  assert.ok(presets.presets.every(preset=>!preset.id.startsWith('aurabot-')),'QQ-only presets are not offered to ClawChat');
  await bridge.request('create',{sessionId:ccSession,whalenestChatId:'dm-alice',cwd:directory.root,model:directory.options.model});
  await bridge.turn(ccSession,'cc-remember',call('remember',{text:'主人喜欢茉莉茶 SHARED_APPROVED_FACT'}));
  await bridge.turn(ccSession,'cc-canary','CC_RAW_ONLY_CANARY_7324');
  const moodBefore=JSON.parse(await readFile(join(data,'mood.json'),'utf8')).value;
  await bridge.turn(ccSession,'cc-mood-canary','CC秘密7324，谢谢抱抱');
  assert.ok(JSON.parse(await readFile(join(data,'mood.json'),'utf8')).value>moodBefore);
  const before=sent().length;push(102,'请回想我的茉莉茶偏好');
  await until(()=>sent().length===before+1);
  const trace=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  const qqRequest=trace.findLast(row=>row.messages.some(m=>m.source?.kind==='aurabot'));
  assert.ok(JSON.stringify(qqRequest).includes('SHARED_APPROVED_FACT'),'QQ sees the same approved memory');
  assert.ok(!JSON.stringify(qqRequest).includes('CC_RAW_ONLY_CANARY_7324'),'QQ does not inherit the other platform raw Session');
  assert.ok(!JSON.stringify(qqRequest).includes('CC秘密7324'),'Shared mood does not automatically quote the other Session private text');
  assert.ok(qqRequest.tools.some(tool=>tool.name.startsWith('qq_')),'Original QQ tools are not cut by the ClawChat whitelist');
  assert.ok(qqRequest.tools.some(tool=>tool.name==='companion_persona'));
  assert.notEqual(qqSession,ccSession);
  assert.equal((await bridge.control('memoryState')).items.filter(m=>m.text.includes('SHARED_APPROVED_FACT')).length,1);
  await bridge.turn(ccSession,'cc-persona-create',call('companion_persona',{action:'create',id:'blue',body:'PERSONA_FIXTURE_BLUE 你是小蓝。'}));
  await bridge.turn(ccSession,'cc-persona-use',call('companion_persona',{action:'use',id:'blue'}));
  assert.equal((await bridge.control('nativeState')).persona,'blue');
  const beforeBlue=sent().length;push(103,'请用现在的人格回答');
  await until(()=>sent().length===beforeBlue+1);
  const last=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).findLast(row=>row.messages.some(m=>m.source?.kind==='aurabot'));
  assert.ok(JSON.stringify(last.messages.filter(m=>m.role==='system')).includes('PERSONA_FIXTURE_BLUE'));
  const beforeManage=sent().length;push(104,call('companion_persona',{action:'get'}));
  await until(()=>sent().length===beforeManage+1);
  const managed=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).findLast(row=>row.messages.some(m=>m.source?.kind==='aurabot'));
  assert.ok(managed.messages.some(message=>(message.content??[]).some(block=>block.type==='tool-call'&&block.name==='companion_persona')),
    'Native QQ owner can invoke the same management tool through an original aurabot-source turn');
  assert.ok(managed.messages.some(message=>(message.content??[]).some(block=>block.type==='text'&&block.text?.includes('"currentId":"blue"'))));
  const beforeSwitch=sent().length,traceCount=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').length;
  push(105,call('companion_persona',{action:'use',id:'dafeiyu-original'}));
  await until(()=>sent().length===beforeSwitch+1);
  const switchRequests=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).slice(traceCount);
  assert.ok(switchRequests.length>=2,'Native QQ executes a full switching tool loop');
  assert.ok(switchRequests.every(row=>JSON.stringify(row.messages.filter(message=>message.role==='system')).includes('PERSONA_FIXTURE_BLUE')),
    'A native QQ mid-turn switch keeps the original card until the next turn');
  const beforeNext=sent().length;push(106,'用下一轮的人格继续回答');
  await until(()=>sent().length===beforeNext+1);
  const next=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).at(-1);
  assert.ok(!JSON.stringify(next.messages.filter(message=>message.role==='system')).includes('PERSONA_FIXTURE_BLUE'));
  assert.ok(mock.calls.every(row=>row.action!=='send_group_msg'),'No unrelated group delivery');
});

test('QQ owner commands use model wording and keep exact references and command effects',{timeout:60000},async t=>{
 const {mock,bridge}=await linkedFixture(t,{limit:2,loginDelayMs:0});
 await bridge.control('companionConfigure',{awakeFrom:0,awakeTo:24});
 const sent=()=>mock.calls.filter(row=>row.action==='send_private_msg');
 const push=(id,text)=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',
   self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),
   message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});
 await until(async()=> (await bridge.control('nativeState')).onebotState==='connected');
 push(901,'/silent');
 await until(()=>sent().length===1);
 const quiet=sent()[0].params.message[0].data.text;
 assert.match(quiet,/^我收到你的指令啦。/);
 assert.match(quiet,/\/active/);
 push(902,'不应在静音期间回复');await delay(350);
 assert.equal(sent().length,1);
 push(903,'/active');
 await until(()=>sent().length===2);
 assert.match(sent()[1].params.message[0].data.text,/^我收到你的指令啦。/);
 push(904,'/help');
 await until(()=>sent().length===3);
 assert.match(sent()[2].params.message[0].data.text,/\/silent 30/);
 assert.equal((await bridge.control('companionState')).usage.modelRequests,2);
});

test('one original speakup sends through QQ then ClawChat, with real SDK guards, shared receipts and no duplicate writer',{timeout:90000},async t=>{
 const f=await linkedFixture(t,{limit:3,contactMode:'guard-once',loginDelayMs:0});let bridge=f.bridge;
 const sent=()=>f.mock.calls.filter(row=>row.action==='send_private_msg');
 const push=(id,text)=>f.mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});
 await until(()=>f.mock.calls.some(row=>row.action==='get_login_info'));
 push(401,'先在QQ聊一句');await until(()=>sent().length===1);
 assert.equal((await bridge.control('policyState')).qqOnboarding.state,'offered');
 const sessionId='contact-clawchat';await bridge.request('create',{sessionId,whalenestChatId:'dm-alice',cwd:f.directory.root,model:f.directory.options.model});
 await bridge.turn(sessionId,'contact-cc-canary','CONTACT_CC_PRIVATE_CANARY');
 await bridge.turn(sessionId,'contact-enable',call('companion_settings',{action:'update',contactEnabled:true,proactivePlatform:'qq',idleMinutes:0,cooldownMinutes:0,awakeFrom:0,awakeTo:24}));
 const configured=await bridge.control('policyState');assert.equal(configured.settings.automatic,false);assert.equal(configured.usage.modelRequests,0);
 await bridge.control('contactTick');
 const first=await until(async()=>{const s=await bridge.control('policyState');return s.jobs.find(j=>j.kind==='contact'&&j.state==='confirmed')?s:null;});
 const qq=first.jobs.find(j=>j.kind==='contact');assert.equal(qq.route.channel,'qq');assert.equal(qq.nativeReceipts.length,2);assert.equal(qq.nativeAttempts,2);
 assert.equal(first.usage.automaticMessages,1);assert.equal(first.usage.modelRequests,2,'A rejected native tool call and its continuation both count');
 assert.equal(first.settings.contactEnabled,true,'Background tool could not change owner settings');
 const trace=()=>readFile(join(f.directory.root,'trace.jsonl'),'utf8').then(s=>s.trim().split('\n').map(JSON.parse));
 const requests=(await trace()).filter(r=>r.messages.some(m=>m.source?.taskId===qq.id));
 assert.equal(requests.length,2);assert.ok(requests.every(r=>!JSON.stringify(r).includes('CONTACT_CC_PRIVATE_CANARY')));
 assert.ok(JSON.stringify(requests).includes('后台任务不可作为主人手动授权'));
 const guideInputs=new Set((await trace()).flatMap(r=>r.messages.filter(m=>m.role==='user'&&JSON.stringify(m.content).includes('一次性的接入提示')).map(m=>m.id)));
 assert.equal(guideInputs.size,1,'The guide is inserted into one input; later history may still contain that input');
 const before=sent().length;push(402,call('companion_settings',{action:'update',proactivePlatform:'clawchat'}));await until(()=>sent().length===before+1);
 assert.equal((await bridge.control('policyState')).settings.proactivePlatform,'clawchat');
 await bridge.control('contactTick');
 const second=await until(async()=>{const s=await bridge.control('policyState');return s.jobs.filter(j=>j.kind==='contact'&&j.state==='confirmed').length===2?s:null;});
 assert.equal(second.usage.automaticMessages,2);assert.equal(second.usage.modelRequests,3);
 const deliveries=(await readFile(join(f.directory.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(deliveries.length,1);assert.equal(deliveries[0].input.chatId,'dm-alice');assert.equal(deliveries[0].input.text,'CONTACT_CC_COMPLETE');
 await bridge.control('contactTick');await delay(150);assert.equal((await bridge.control('policyState')).jobs.filter(j=>j.kind==='contact').length,2);
 assert.ok(!(await bridge.control('policyState')).jobs.some(j=>j.kind==='share'));
 assert.equal((await bridge.control('nativeState')).modules.filter(id=>id==='speakup').length,1);
 await bridge.close();bridge=await bootBridge(f.directory);t.after(()=>bridge.close());
 const restored=await bridge.control('policyState');assert.equal(restored.settings.proactivePlatform,'clawchat');assert.equal(restored.usage.automaticMessages,2);assert.equal(restored.usage.modelRequests,3);assert.ok(restored.qqOnboarding);
 await bridge.control('contactTick');await delay(150);assert.equal((await readFile(join(f.directory.root,'delivered.jsonl'),'utf8')).trim().split('\n').length,1);
});


test('QQ-only tools, profile and request modules run in the original Hub and stay out of ClawChat',{timeout:90000},async t=>{
 const f=await linkedFixture(t,{nativeModules:true,loginDelayMs:0}),{mock,directory,data}=f;let bridge=f.bridge;
 const sent=()=>mock.calls.filter(c=>c.action==='send_private_msg');let id=9100;
 async function ask(name,args,text='运维自测：执行本次明确QQ操作。',sender=10000001){const n=sent().length;mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:sender,message_id:++id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text:text+call(name,args)}}],sender:{user_id:sender,nickname:sender===10000001?'主人':'获准好友'}});await until(()=>sent().slice(n).some(c=>c.params.message.some(s=>s.type==='text'&&s.data.text.includes('fixture complete'))));}
 await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 const native=await bridge.control('nativeState');for(const n of ['qq-tools','qq-api','profile','contacts','qzone-social'])assert.equal(native.modules.filter(x=>x===n).length,1);
 let cfg=JSON.parse(await readFile(join(data,'config.json'),'utf8'));assert.equal(cfg.qzoneSocial.enabled,false);assert.equal(cfg.enabled,true);
 mock.state.history=[{message_id:11,sender:{user_id:10000001,nickname:'主人'},message:[{type:'text',data:{text:'QQ_HISTORY_ONLY'}}]}];
 await ask('qq_chat_history',{count:2});assert.ok(mock.calls.some(c=>c.action==='get_friend_msg_history'));
 await ask('qq_whitelist',{action:'add',kind:'group',id:'30000001'});
 await ask('qq_api_find',{keyword:'群公告'});await ask('qq_api_call',{action:'set_group_card',param:JSON.stringify({group_id:30000001,user_id:10000001,card:'运维名片'})});assert.ok(mock.calls.some(c=>c.action==='set_group_card'));
 await ask('qq_get_profile',{});assert.ok(mock.calls.some(c=>c.action==='get_stranger_info'&&String(c.params.user_id)==='20000002'));
 await ask('qq_set_nickname',{name:'QQ模块验收'});assert.equal(mock.state.selfProfile.nickname,'QQ模块验收');
 await ask('qq_set_signature',{text:'保留原资料逻辑'});assert.equal(mock.state.selfProfile.long_nick,'保留原资料逻辑');
 await ask('qq_set_avatar',{image:'https://fixture.invalid/avatar.png'});assert.ok(mock.calls.some(c=>c.action==='set_qq_avatar'));
 mock.push({post_type:'request',request_type:'friend',self_id:20000002,user_id:10000004,flag:'native-friend',comment:'运维申请'});
 await until(async()=>readFile(join(data,'modules-data/contacts/friend-requests.json'),'utf8').then(s=>JSON.parse(s).some(r=>r.flag==='native-friend')).catch(e=>{if(e.code==='ENOENT')return false;throw e;}));
 await ask('qq_handle_friend_request',{qq:'10000004',approve:true});assert.ok(mock.calls.some(c=>c.action==='set_friend_add_request'&&c.params.flag==='native-friend'));
 mock.push({post_type:'request',request_type:'group',sub_type:'invite',self_id:20000002,user_id:10000004,group_id:30000001,invited_id:20000002,flag:'native-group'});
 await until(async()=>readFile(join(data,'modules-data/contacts/group-requests.json'),'utf8').then(s=>JSON.parse(s).some(r=>r.flag==='native-group')).catch(e=>{if(e.code==='ENOENT')return false;throw e;}));
 await ask('qq_list_group_requests',{});await ask('qq_handle_group_request',{flag:'native-group',approve:false,reason:'仅测试'});assert.ok(mock.calls.some(c=>c.action==='set_group_add_request'&&c.params.flag==='native-group'&&c.params.approve===false));
 await ask('qq_whitelist',{action:'add',kind:'private',id:'10000003'});
 const writes=mock.calls.filter(c=>c.action==='set_group_card').length;await ask('qq_api_call',{action:'set_group_card',param:JSON.stringify({group_id:30000001,user_id:10000004,card:'禁止修改'})},'运维自测，普通好友尝试管理。',10000003);assert.equal(mock.calls.filter(c=>c.action==='set_group_card').length,writes);
 const trace=()=>readFile(join(directory.root,'trace.jsonl'),'utf8').then(s=>s.trim().split('\n').map(JSON.parse));const guest=(await trace()).at(-1);assert.ok(!guest.tools.some(t=>['qq_set_nickname','qq_whitelist','qq_qzone_social','companion_update'].includes(t.name)));
 const groupBefore=mock.calls.filter(c=>c.action==='send_group_msg').length;
 mock.push({post_type:'message',message_type:'group',self_id:20000002,user_id:10000003,group_id:30000001,message_id:++id,time:Math.floor(Date.now()/1000),message:[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:'运维自测，查询当前群文件。'+call('qq_api_call',{action:'get_group_file_system_info',param:JSON.stringify({group_id:30000001})})}}],sender:{user_id:10000003,nickname:'群成员',role:'member'}});
 await until(()=>mock.calls.filter(c=>c.action==='send_group_msg').slice(groupBefore).some(c=>c.params.message.some(s=>s.type==='text'&&s.data.text.includes('fixture complete'))));assert.ok(mock.calls.some(c=>c.action==='get_group_file_system_info'));
 assert.ok(!(await trace()).at(-1).tools.some(t=>t.name==='companion_update'));
 await ask('companion_update',{action:'status'},'运维自测：查看更新。');
 const qqOwner=(await trace()).at(-1);
 assert.ok(qqOwner.tools.some(t=>t.name==='bash'),'QQ owner retains the original complete tools after guest/group turns');
 assert.ok(qqOwner.tools.some(t=>t.name==='companion_update'));
 assert.ok(JSON.stringify(qqOwner.messages).includes('unconfigured'));
 const cc='qq-only-clawchat';await bridge.request('create',{sessionId:cc,whalenestChatId:'dm-alice',cwd:directory.root,model:directory.options.model});const status=await bridge.request('companionStatus',{sessionId:cc});assert.equal(status.qqNative.configured,true);assert.equal(status.qqNative.modules.length,5);assert.equal(status.qqNative.automaticSocial,false);
 assert.ok(!status.tools.some(n=>['qq_api_call','qq_api_find','qq_set_nickname','qq_get_profile','qq_whitelist','qq_qzone_social'].includes(n)));
 assert.ok(status.tools.includes('companion_update'));
 assert.ok(status.tools.includes('bash'),'QQ social restrictions do not remove the ClawChat owner tools');
 const before=mock.calls.filter(c=>['get_qzone_feeds','comment_qzone','like_qzone'].includes(c.action)).length;assert.equal(before,0,'Loading the social module never starts an automatic run');
 await bridge.close();bridge=await bootBridge(directory);t.after(()=>bridge.close());const after=await bridge.control('nativeState');assert.equal(after.modules.filter(n=>n==='contacts').length,1);cfg=JSON.parse(await readFile(join(data,'config.json'),'utf8'));assert.equal(cfg.qzoneSocial.enabled,false);assert.ok(cfg.allow.private.includes('10000003'));assert.deepEqual(JSON.parse(await readFile(join(data,'modules-data/contacts/group-requests.json'),'utf8')),[]);
});

test('Stage 2 US-003 & US-006 native: failed QQ first turn preserves onboarding guide until completion, already-selected QQ skips guide, and QQ owner prompt signposts ClawChat without private links',{timeout:90000},async t=>{
 // 1. Failed first QQ DM keeps qqOnboarding unconsumed; next completed turn consumes it; QQ owner prompt has colloquial ClawChat signposting while group chat does not
 {
  const f=await linkedFixture(t,{loginDelayMs:0});
  await f.bridge.control('nativeConfigure',{allow:{private:[],groups:['30000001']}});
  const sent=()=>f.mock.calls.filter(row=>row.action==='send_private_msg');
  const readTrace=async()=>(await readFile(join(f.directory.root,'trace.jsonl'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(JSON.parse);
  const push=(id,text)=>f.mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});
  await until(()=>f.mock.calls.some(row=>row.action==='get_login_info'));

  // Turn 1 fails mid-inference -> onboarding guide MUST NOT be consumed
  push(5101,'初次见面 FAIL_TURN');
  await until(async()=>(await readTrace()).some(r=>JSON.stringify(r.messages).includes('FAIL_TURN')));
  await delay(300);
  assert.equal(sent().length,0);
  assert.equal((await f.bridge.control('policyState')).qqOnboarding,null,'Failed first QQ turn must not consume onboarding');

  // Turn 2 completes -> onboarding guide injected and consumed on completion; QQ owner system prompt has ClawChat signposting
  push(5102,'这次正常聊一句');
  await until(()=>sent().length===1);
  assert.equal((await f.bridge.control('policyState')).qqOnboarding?.state,'offered');
  const tracesAfter2=await readTrace();
  const t2=tracesAfter2.findLast(r=>r.messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('这次正常聊一句')));
  assert.ok(t2);
  const t2User=t2.messages.findLast(m=>m.role==='user'&&JSON.stringify(m.content).includes('这次正常聊一句'));
  assert.ok(JSON.stringify(t2User.content).includes('一次性的接入提示'),'Second turn after failure must still inject onboarding guide');
  const t2System=JSON.stringify(t2.messages.filter(m=>m.role==='system'||m.source?.kind==='runtime-context'));
  assert.match(t2System,/QQ 私聊双端指路/);
  assert.match(t2System,/8897.*8898|私有网页/);

  // Turn 3 -> onboarding guide is NOT injected again
  push(5103,'第三句正常聊天');
  await until(()=>sent().length===2);
  const tracesAfter3=await readTrace();
  const t3User=tracesAfter3.at(-1).messages.findLast(m=>m.role==='user'&&JSON.stringify(m.content).includes('第三句正常聊天'));
  assert.equal(JSON.stringify(t3User.content).includes('一次性的接入提示'),false,'Completed onboarding must not repeat on subsequent turns');

  // Group chat must NOT leak owner ClawChat signposting prompt
  const gSent=()=>f.mock.calls.filter(row=>row.action==='send_group_msg');
  f.mock.push({post_type:'message',message_type:'group',self_id:20000002,user_id:10000003,group_id:30000001,message_id:5104,time:Math.floor(Date.now()/1000),message:[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:'群里打个招呼'}}],sender:{user_id:10000003,nickname:'群友',role:'member'}});
  await until(()=>gSent().length===1);
  const gTrace=(await readTrace()).at(-1);
  const gSystem=JSON.stringify(gTrace.messages.filter(m=>m.role==='system'||m.source?.kind==='runtime-context'));
  assert.equal(gSystem.includes('QQ 私聊双端指路'),false,'Group chat must not receive owner ClawChat signposting');
 }

 // 2. Owner already switched proactivePlatform='qq' in ClawChat before first QQ chat -> skips onboarding guide
 {
  const f=await linkedFixture(t,{loginDelayMs:0});
  const sent=()=>f.mock.calls.filter(row=>row.action==='send_private_msg');
  const readTrace=async()=>(await readFile(join(f.directory.root,'trace.jsonl'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(JSON.parse);
  await until(()=>f.mock.calls.some(row=>row.action==='get_login_info'));
  const cc='preselect-qq-cc';
  await f.bridge.request('create',{sessionId:cc,whalenestChatId:'dm-alice',cwd:f.directory.root,model:f.directory.options.model});
  await f.bridge.turn(cc,'cc-set-qq',call('companion_settings',{action:'update',proactivePlatform:'qq'}));
  assert.equal((await f.bridge.control('policyState')).settings.proactivePlatform,'qq');
  f.mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:5201,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text:'我已经在ClawChat选好QQ啦'}}],sender:{user_id:10000001,nickname:'主人'}});
  await until(()=>sent().length===1);
  const traces=await readTrace();
  assert.equal(traces.some(r=>JSON.stringify(r.messages).includes('一次性的接入提示')),false,'Pre-selected QQ must skip onboarding guide');
  assert.equal((await f.bridge.control('policyState')).qqOnboarding?.state,'skipped');
 }
});

test('R4-1: owner @ in unwhitelisted group sends throttled private hint without replying in group or auto-whitelisting',{timeout:60000},async t=>{
 const {mock,bridge,data}=await linkedFixture(t,{loginDelayMs:0});
 await until(()=>mock.calls.some(r=>r.action==='get_login_info'));
 await bridge.control('nativeConfigure',{allow:{private:[],groups:['30000001']}});
 const dmSent=()=>mock.calls.filter(r=>r.action==='send_private_msg'&&String(r.params.user_id)==='10000001');
 const groupSent=()=>mock.calls.filter(r=>r.action==='send_group_msg');
 const pushGroup=(groupId,userId,id,message)=>mock.push({
  post_type:'message',message_type:'group',self_id:20000002,user_id:userId,group_id:groupId,message_id:id,
  time:Math.floor(Date.now()/1000),message,sender:{user_id:userId,nickname:userId===10000001?'主人':'群友',role:'member'},
 });

 // 1. Owner @bot in unwhitelisted group -> 1 private hint with group ID, 0 group replies, whitelist untouched
 pushGroup(904830926,10000001,6101,[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:' 在吗'}}]);
 await until(()=>dmSent().length===1);
 const hintText=dmSent()[0].params.message.filter(s=>s.type==='text').map(s=>s.data.text).join('');
 assert.match(hintText,/904830926/,'private hint must include the unwhitelisted group ID');
 assert.match(hintText,/白名单/,'private hint must mention whitelist');
 await delay(200);
 assert.equal(groupSent().length,0,'must remain silent in unwhitelisted group');
 const cfgAfter=JSON.parse(await readFile(join(data,'config.json'),'utf8'));
 assert.deepEqual(cfgAfter.allow.groups,['30000001'],'must never auto-add unwhitelisted group');

 // 2. Repeat owner @bot in same group within 10 minutes -> throttled (no second hint)
 pushGroup(904830926,10000001,6102,[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:' 再喊一次'}}]);
 await delay(250);
 assert.equal(dmSent().length,1,'same group must be throttled within 10m cooldown');
 assert.equal(groupSent().length,0);

 // 3. Non-owner @bot in another unwhitelisted group -> 0 notifications
 pushGroup(904830927,10000003,6103,[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:' 群友喊一下'}}]);
 // 4. Owner speaking WITHOUT @bot in another unwhitelisted group -> 0 notifications
 pushGroup(904830928,10000001,6104,[{type:'text',data:{text:' 没艾特机器人'}}]);
 await delay(250);
 assert.equal(dmSent().length,1,'non-owner @ and non-@ messages must never trigger hints');
 assert.equal(groupSent().length,0);

 // 5. Paused state -> 0 notifications even when owner @bot in a new unwhitelisted group
 await bridge.control('policyConfigure',{paused:true});
 pushGroup(904830929,10000001,6105,[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:' 暂停时喊一下'}}]);
 await delay(250);
 assert.equal(dmSent().length,1,'paused state must suppress unwhitelisted group hints');
 await bridge.control('policyConfigure',{paused:false});

 // 6. Whitelisted group -> normal group reply, NO whitelist hint
 pushGroup(30000001,10000001,6106,[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:' 白名单群里喊一下'}}]);
 await until(()=>groupSent().length>=1);
 assert.equal(dmSent().length,1,'whitelisted group must not trigger whitelist hint');
});

test('R4-2: QQ group chat blocks diagnostic qq_api actions while keeping normal group queries and owner private calls',{timeout:60000},async t=>{
 const {mock,directory,bridge}=await linkedFixture(t,{nativeModules:true,loginDelayMs:0});
 await until(()=>mock.calls.some(r=>r.action==='get_login_info'));
 const diagGroups=['30000001','30000002','30000003'];
 const allowGroups=[...diagGroups,'30000004','30000005'];
 await bridge.control('nativeConfigure',{allow:{private:[],groups:allowGroups}});
 const groupSent=()=>mock.calls.filter(r=>r.action==='send_group_msg');
 const dmSent=()=>mock.calls.filter(r=>r.action==='send_private_msg');
 const readTrace=async()=>(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 let id=6200;

 // Group chat: owner invokes diagnostic actions (distinct groups so groupBuf older history does not shadow FOUNDATION_TOOL)
 const blockedActions=['get_status','get_online_clients','get_version_info'];
 for(let i=0;i<blockedActions.length;i++){
  const action=blockedActions[i],gid=Number(diagGroups[i]);
  const n=groupSent().length;
  mock.push({
   post_type:'message',message_type:'group',self_id:20000002,user_id:10000001,group_id:gid,message_id:++id,
   time:Math.floor(Date.now()/1000),
   message:[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:'群里查诊断 '+call('qq_api_call',{action,param:'{}'})}}],
   sender:{user_id:10000001,nickname:'主人',role:'owner'},
  });
  await until(()=>groupSent().length>n);
  assert.equal(mock.calls.filter(c=>c.action===action).length,0,`group chat must block OneBot ${action}`);
 }
 const groupTrace=(await readTrace()).findLast(r=>r.messages.some(m=>m.source?.kind==='aurabot'&&m.source?.speaker?.chat==='group'));
 assert.match(JSON.stringify(groupTrace.messages),/系统诊断接口/,'group diagnostic refusal should explain why');
 assert.match(JSON.stringify(groupTrace.messages.filter(m=>m.role==='system')),/普通群聊闲聊.*qq_api_find/,'social rules must forbid casual qq_api calls');

 // Group chat: normal group notice query still works
 const nNotice=groupSent().length;
 mock.push({
  post_type:'message',message_type:'group',self_id:20000002,user_id:10000001,group_id:30000004,message_id:++id,
  time:Math.floor(Date.now()/1000),
  message:[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:'查群公告 '+call('qq_api_call',{action:'_get_group_notice',param:JSON.stringify({group_id:30000004})})}}],
  sender:{user_id:10000001,nickname:'主人',role:'owner'},
 });
 await until(()=>groupSent().length>nNotice);
 assert.equal(mock.calls.filter(c=>c.action==='_get_group_notice').length,1,'normal group notice query must remain allowed');

 // Group chat: owner-requested set_group_card still works
 const nCard=groupSent().length;
 mock.push({
  post_type:'message',message_type:'group',self_id:20000002,user_id:10000001,group_id:30000005,message_id:++id,
  time:Math.floor(Date.now()/1000),
  message:[{type:'at',data:{qq:'20000002'}},{type:'text',data:{text:'改群名片 '+call('qq_api_call',{action:'set_group_card',param:JSON.stringify({group_id:30000005,user_id:10000001,card:'新名片'})})}}],
  sender:{user_id:10000001,nickname:'主人',role:'owner'},
 });
 await until(()=>groupSent().length>nCard);
 assert.equal(mock.calls.filter(c=>c.action==='set_group_card').length,1,'owner-requested group card update must remain allowed');

 // Owner private chat: get_status still works
 const nDm=dmSent().length;
 mock.push({
  post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:++id,
  time:Math.floor(Date.now()/1000),
  message:[{type:'text',data:{text:'私聊查状态 '+call('qq_api_call',{action:'get_status',param:'{}'})}}],
  sender:{user_id:10000001,nickname:'主人'},
 });
 await until(()=>dmSent().length>nDm);
 assert.equal(mock.calls.filter(c=>c.action==='get_status').length,1,'owner private chat must retain get_status');
});
