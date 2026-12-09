import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import {createHash} from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { writeState } from '../src/state.mjs';
import { createFirstBinding, firstBindingPorts, prepareFirstBinding } from '../src/first-binding.mjs';
import { clawchatTextDelivery } from '../src/clawchat-text.mjs';
import {recoverBindingTransition} from '../src/binding-transition.mjs';
import {sourceIdentity,sourceTarget,inspectSourceCandidate} from '../src/source-candidate.mjs';
import { bridgeDirectory, bootBridge } from './bridge-helper.mjs';
import {requireCurrentInstanceBinding} from '../src/instance-binding.mjs';

function parse(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
const avatarUrl = 'https://cdn.example.test/default.png';

async function fresh(t, closeBridge) {
  const fixture = await bridgeDirectory();
  const { options } = fixture;
  options.clawchat.firstBinding = true;
  options.owners = [];
  delete options.clawchat.route;
  writeState(options.clawchat.delivery.configPath, {defaultAgent:'agent',agents:{agent:{}},privateCredential:'not-a-real-token'});
  writeState(fixture.configPath,options);
  fixture.setPlatformState({userId:'bot-user',ownerId:'alice',conversationId:'dm-alice',connected:false,available:false,updatedAt:101});
  t.after(async()=>{try{await closeBridge?.();}finally{await rm(fixture.root,{recursive:true,force:true});}});
  return {...fixture,open:()=>prepareFirstBinding(options,fixture.configPath)};
}

test('first provisioning uses the Connect identity and the live handshake; credentials are neither copied nor used in the greeting request', async t => {
  const f = await fresh(t);
  const binding = f.open();
  assert.deepEqual(f.options.clawchat.route, { channel: 'clawchat', kind: 'private', account: 'agent', sender: 'alice', conversation: 'dm-alice' });
  assert.equal(parse(f.configPath).owners[0].sender, 'alice');
  assert.doesNotMatch(readFileSync(binding.path, 'utf8'), /not-a-real-token/);
  const receipts = [{ id: 'bot-user', avatar_url: '' }, { url: avatarUrl }, { avatar_url: avatarUrl }];
  const calls = [];
  const ports = firstBindingPorts(f.options, binding, undefined, async (_cmd, args) => {
    if(args[0]==='__clawnest-state')return {stdout:JSON.stringify({ownerId:'alice',conversationId:'dm-alice',connected:true})};
    calls.push(args);
    return { stdout: JSON.stringify({status:'succeeded',result:receipts.shift()}) };
  });
  assert.equal(ports.ready(), false);
  f.setPlatformState({connected:true,available:false,updatedAt:90});
  assert.equal(ports.ready(), false);
  f.setPlatformState({available:true,updatedAt:101});
  assert.equal(ports.ready(), true);
  assert.equal(await ports.readProfile(), '');
  await ports.upload('upload', '/local/avatar.png');
  await ports.update('patch', avatarUrl);
  assert.equal(calls[2][calls[2].indexOf('--request-id')+1], 'patch');
  assert.deepEqual(JSON.parse(calls[2][calls[2].indexOf('--input-json')+1]), { avatar_url: avatarUrl });
  f.setPlatformState({conversationId:'someone-else'});
  assert.throws(() => ports.ready(), /identity changed/);
  assert.equal(f.open().conversation,'someone-else');
  assert.equal(parse(binding.path).id,binding.id,'A private chat change retains actor-scoped avatar receipts');
});

test('a clean template without verified activation and an upgrade with old data cannot enroll', async t => {
  const f = await fresh(t);
  f.setPlatformState({userId:null,ownerId:null,conversationId:null});
  assert.throws(() => f.open(), /awaits verified/);
  assert.ok(!existsSync(join(f.options.dataDir, 'first-binding.json')));
  writeState(join(f.options.dataDir, 'runtime.json'), {});
  assert.equal(f.open(), null);
  assert.ok(!existsSync(join(f.options.dataDir, 'first-binding.json')));
});

test('a cloned runtime follows the verified new private chat and leaves greeting delivery to the official owner', async t => {
  const f = await fresh(t);
  f.options.clawchat.route = {channel:'clawchat',kind:'private',account:'agent',sender:'alice',conversation:'source-dm'};
  f.options.owners = [{channel:'clawchat',account:'agent',sender:'alice'}];
  writeState(f.configPath,f.options);
  writeState(join(f.options.dataDir,'runtime.json'),{schema:1,instanceId:f.options.instanceId,sessions:{},inputs:{},outbox:{}});
  const binding=f.open();
  assert.ok(binding,'A copied runtime must not suppress initialization for a new verified identity');
  assert.equal(f.options.clawchat.route.conversation,'dm-alice');
  assert.equal(parse(f.configPath).clawchat.route.conversation,'dm-alice');
  assert.equal(parse(binding.path).greeting.state,'delegated');
  assert.equal(parse(binding.path).avatar.state,'pending');
});

test('a new agent retires only local app references and repeated preparation preserves new progress',async t=>{
  const f=await fresh(t),initial=f.open();
  const song=join(f.options.dataDir,'song-liveware.json');
  writeState(song,{url:'https://app-source.apps.clawling.io/'});
  const runtime={schema:1,instanceId:f.options.instanceId,sessions:{original:{id:'retained'}},outbox:{}};
  writeState(join(f.options.dataDir,'runtime.json'),runtime);
  f.setPlatformState({userId:'new-agent',conversationId:'new-dm'});
  const binding=f.open();
  assert.notEqual(binding.id,initial.id);assert.equal(parse(song),null);
  const managed=parse(join(f.options.dataDir,'managed-liveware.json'));
  assert.equal(managed.stableCall.create.state,'unissued');
  assert.deepEqual(parse(join(f.options.dataDir,'runtime.json')),runtime);
  writeState(song,{url:'https://app-new.apps.clawling.io/'});
  assert.equal(f.open().id,binding.id);
  assert.equal(parse(song).url,'https://app-new.apps.clawling.io/');
  const history=join(f.options.dataDir,'binding-transitions');
  assert.ok(readdirSync(history).some(name=>parse(join(history,name)).identity.agent==='bot-user'),
    'Previous account transitions and their before-values remain attributable');
  const before=parse(f.configPath);
  f.setPlatformState({ownerId:'bob'});
  assert.throws(()=>f.open(),/explicit handover/);
  assert.deepEqual(parse(f.configPath),before);
});

test('platform instance changes wait for a different verified agent; same-instance restarts retain receipts',async t=>{
  const f=await fresh(t);
  const first=prepareFirstBinding(f.options,f.configPath,{platformInstanceId:'source-instance'});
  const before=parse(first.path);
  assert.throws(()=>prepareFirstBinding(f.options,f.configPath,{platformInstanceId:'new-instance'}),
    error=>error.code==='FIRST_BINDING_PENDING');
  assert.deepEqual(parse(first.path),before);
  assert.throws(()=>requireCurrentInstanceBinding(f.options,'new-instance'),error=>error.code==='FIRST_BINDING_PENDING');
  assert.doesNotThrow(()=>requireCurrentInstanceBinding(f.options,'source-instance'));
  assert.equal(prepareFirstBinding(f.options,f.configPath,{platformInstanceId:'source-instance'}).id,first.id);
  f.setPlatformState({userId:'mirror-agent',conversationId:'mirror-dm'});
  const next=prepareFirstBinding(f.options,f.configPath,{platformInstanceId:'new-instance'});
  assert.notEqual(next.id,first.id);assert.equal(parse(next.path).platformInstanceId,'new-instance');
  assert.doesNotThrow(()=>requireCurrentInstanceBinding(f.options,'new-instance'));
  assert.equal(prepareFirstBinding(f.options,f.configPath,{platformInstanceId:'new-instance'}).id,next.id);
});

test('unavailable public identity waits without touching an obsolete private database path or mutating our route',async t=>{
  const f=await fresh(t),config=parse(f.options.clawchat.delivery.configPath);
  f.setPlatformState({userId:null});
  config.stateDbPath=join(f.root,'not-created.sqlite');writeState(f.options.clawchat.delivery.configPath,config);
  const before=parse(f.configPath);
  assert.throws(()=>f.open(),error=>error.code==='FIRST_BINDING_PENDING');
  assert.equal(existsSync(config.stateDbPath),false);assert.deepEqual(parse(f.configPath),before);
});

test('a binding journal recovers an interrupted write and refuses an unrelated edit',async t=>{
  const f=await fresh(t),binding=f.open(),path=join(f.options.dataDir,'first-binding.json');
  const before=parse(path),after={...before,avatar:{state:'preserved'}};
  const journal=join(f.options.dataDir,'binding-transition.json');
  const job={schema:1,instanceId:f.options.instanceId,configPath:f.configPath,identity:before.identity,
    state:'pending',writes:[{path,before,after}]};
  writeState(journal,job);
  assert.throws(()=>recoverBindingTransition(f.configPath,{afterWrite(){throw Error('crash');}}),/crash/);
  recoverBindingTransition(f.configPath);assert.deepEqual(parse(path),after);
  writeState(journal,job);writeState(path,{...before,avatar:{state:'owner-edited'}});
  assert.throws(()=>recoverBindingTransition(f.configPath),/edited during recovery/);
  assert.equal(parse(path).avatar.state,'owner-edited');assert.equal(binding.agent,'bot-user');
});

test('verified route migration re-registers the exact source candidate without weakening its installation fence',async t=>{
  const f=await fresh(t);f.open();
  const root=join(realpathSync(f.root),'candidate');mkdirSync(join(root,'src/assets'),{recursive:true});
  const files={},sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  for(const name of ['package.json','src/runtime-extension.mjs','src/runtime-provider.mjs','src/dsh-bridge.mjs',
    'src/liveware-service.mjs','src/assets/workspace-instructions.json']){
    const body=name==='package.json'?JSON.stringify({version:'fixture'}):'{}';
    writeFileSync(join(root,name),body);files[name]=sha(body);
  }
  const manifest=JSON.stringify({schema:1,version:'fixture',files});writeFileSync(join(root,'source-manifest.json'),manifest);
  const selected={status:'active',version:'installed',integrity:'digest',activationGeneration:2,activeArtifact:'/installed/artifacts/entry.mjs'};
  writeState(join(f.options.dataDir,'source-candidate.json'),{schema:1,mode:'source-test',identity:sourceIdentity(f.options),
    target:sourceTarget(selected),root,version:'fixture',manifestSha256:sha(manifest)});
  writeState(join(f.options.dataDir,'installation.json'),{schema:1,version:selected.version,integrity:selected.integrity,activationGeneration:selected.activationGeneration,entryPath:selected.activeArtifact,root:join(dirname(selected.activeArtifact),'whalenest')});
  f.setPlatformState({conversationId:'new-verified-dm'});
  f.open();assert.equal(inspectSourceCandidate(f.options).root,root);
  assert.equal(inspectSourceCandidate(f.options,{...selected,activationGeneration:3}),null);
  assert.equal(parse(join(f.options.dataDir,'source-candidate.json')).manifestSha256,sha(manifest));
});

test('lost greeting acknowledgement reconciles one request on restart and a pre-existing avatar stays untouched', async t => {
  const f = await fresh(t);
  const binding = f.open();
  const legacy=parse(binding.path);legacy.greeting={state:'sending'};writeState(binding.path,legacy);
  let count = 0, receipt={state:'running'};
  const ports = {
    ready: () => true,
    async send() { count++; throw Error('lost acknowledgement'); },
    receipt: () => receipt,
    readProfile: async () => 'https://cdn.example.test/owner.png',
    upload: () => assert.fail('Existing avatar must not be uploaded'),
    update: () => assert.fail('Existing avatar must not be patched'),
  };
  const say = () => ({ fallback: '备用开场', render: async () => '一条开场白' });
  const a = createFirstBinding(binding, ports, say);
  await Promise.all([a.tick(), a.tick()]);
  assert.equal(count, 0);
  assert.equal(parse(binding.path).greeting.state, 'sending');
  assert.equal(parse(binding.path).avatar.state, 'preserved');
  await a.close();
  receipt = { state: 'succeeded', result: { messageId: 'msg-confirmed' } };
  const restarted = createFirstBinding(binding, ports, () => assert.fail('Do not regenerate a greeting'));
  await restarted.tick();
  assert.equal(count, 0);
  assert.equal(parse(binding.path).greeting.messageId, 'msg-confirmed');
  assert.equal(createFirstBinding(binding, ports, say), null);
});

test('an old unsubmitted greeting delegates to the official sender even when avatar upload is unavailable', async t => {
  const f = await fresh(t);
  const binding = f.open();
  let state = parse(binding.path);
  state.greeting = { state: 'writing', fallback: '我是大肥鱼，来聊会儿吧。' };
  writeState(binding.path, state);
  const first = createFirstBinding(binding, {
    ready: () => true,
    send: async () => assert.fail('Only the official runtime sends the first greeting'),
    readProfile: async () => '',
    upload: async () => { throw Error('upload unavailable'); },
    receipt: () => ({ state: 'failed' }),
  }, () => assert.fail('A restart must not request another completion'));
  await first.tick();
  await first.tick();
  state = parse(binding.path);
  assert.equal(state.greeting.state, 'delegated');
  assert.equal(state.avatar.state, 'unverified');
});

test('native DSH applies the avatar under QQ memory pressure and leaves all greeting delivery to the official runtime', { timeout: 50000 }, async t => {
  let bridge;
  const f = await fresh(t, () => bridge?.close());
  f.setPlatformState({connected:true,available:true});
  const gatewayHome = join(f.root, 'gateway');
  f.options.qq = { enabled: false, gateway: { type: 'snowluma', loginQrFile: join(gatewayHome, 'login/qr.json') } };
  writeState(join(gatewayHome, 'managed-status.json'), { ready: true, deferBackground: true, at: Date.now() });
  const tools = join(f.root, 'first-binding-tools.jsonl'), profile = join(f.root, 'profile-avatar');
  const fake = '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
const a = process.argv.slice(2), name = a[2], id = a[a.indexOf('--request-id')+1];
const [stateFile, tools, profile, url] = FILES;
if(a[0]==='config'){console.log(fs.readFileSync(a[a.indexOf('--config')+1],'utf8'));process.exit(0);}
if(a[0]==='__clawnest-state'){console.log(fs.readFileSync(stateFile,'utf8'));process.exit(0);}
const input = JSON.parse(a[a.indexOf('--input-json')+1]);
let result;
if (name === 'clawchat_send_message' || name === 'clawchat_mention_message') result = {messageId:'real-path-fixture-message'};
else if (name === 'clawchat_get_account_profile') result = {id:'bot-user',avatar_url:fs.existsSync(profile)?fs.readFileSync(profile,'utf8'):''};
else if (name === 'clawchat_upload_avatar_image') {
  if (!fs.readFileSync(input.filePath).subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) process.exit(2);
  result = {url};
} else if (name === 'clawchat_update_account_profile') {
  fs.writeFileSync(profile, input.avatar_url); result = {avatar_url:input.avatar_url};
} else process.exit(3);
fs.appendFileSync(tools,JSON.stringify({ name, input })+'\n');
console.log(JSON.stringify({requestId:id,status:'succeeded',result}));
`.replace('FILES', JSON.stringify([f.platformStateFile, tools, profile, avatarUrl]));
  await writeFile(f.options.clawchat.delivery.connectBin, fake, { mode: 0o700 });
  bridge = await bootBridge(f);
  const file = join(f.options.dataDir, 'first-binding.json');
  await bridge.wait(() => {
    const state = parse(file);
    return state.avatar.state === 'confirmed' && state.greeting.state === 'delegated';
  }, 16000);
  const delivered = (await readFile(tools, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(delivered.filter(x => x.name === 'clawchat_send_message' || x.name === 'clawchat_mention_message').length, 0);
  assert.equal(parse(file).greeting.state, 'delegated');
  assert.equal((await bridge.request('companionStatus', {})).companion.settings.contactEnabled,true);
  await bridge.close();
  writeState(f.options.clawchat.delivery.configPath,{...parse(f.options.clawchat.delivery.configPath),privateCredential:'rotated-fixture-token'});
  // The fixture writes its preinstalled configuration on each boot, as a cloud
  // provisioning race might. The durable first binding must still reconcile it.
  bridge = await bootBridge(f);
  await bridge.request('create', {sessionId:'first-real-chat',whalenestChatId:'dm-alice',cwd:f.root,model:f.options.model});
  await bridge.turn('first-real-chat','first-user-message','你好呀');
  assert.equal((await readFile(tools, 'utf8')).trim().split('\n').length, delivered.length);
});

test('clawchatTextDelivery sends direct private text via clawchat_send_message without mentions and requires real messageId', async () => {
  const calls = [];
  const options = { clawchat: { delivery: { connectBin: '/fixture/connect', configPath: '/fixture/connect.json', ownerDisplay: '主人' } } };
  const route = { channel: 'clawchat', kind: 'private', account: 'agent-1', sender: 'owner-1', conversation: 'dm-1' };
  const delivery = clawchatTextDelivery(options, route, async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return { stdout: JSON.stringify({ status: 'succeeded', result: { messageId: 'msg-direct-1' } }) };
  });
  const receipt = await delivery.sendText({ id: 'req-direct-1', text: '晚上好呀' });
  assert.deepEqual(receipt, { messageId: 'msg-direct-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, '/fixture/connect');
  assert.deepEqual(calls[0].args.slice(0, 7), ['tool', 'call', 'clawchat_send_message', '--agent', 'agent-1', '--request-id', 'req-direct-1']);
  assert.equal(calls[0].args[calls[0].args.indexOf('--config') + 1], '/fixture/connect.json');
  const input = JSON.parse(calls[0].args[calls[0].args.indexOf('--input-json') + 1]);
  assert.deepEqual(input, { chatId: 'dm-1', chatType: 'direct', text: '晚上好呀' });
  assert.equal(Object.hasOwn(input, 'mentions'), false);

  const missingAck = clawchatTextDelivery(options, route, async () => ({ stdout: JSON.stringify({ status: 'succeeded', result: {} }) }));
  await assert.rejects(() => missingAck.sendText({ id: 'req-direct-2', text: 'hi' }), /acknowledgement is missing/);
});
