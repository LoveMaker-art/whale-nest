import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createReplyDelivery} from '../src/reply-delivery.mjs';
import {extendRuntimeEntry} from '../src/runtime-extension.mjs';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {deliverIntent} from '../src/delivery.mjs';
import {readState,writeState} from '../src/state.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {checkQQOutboxGate} from '../src/companion.mjs';
import {drainOutbox} from '../src/connect-bridge.mjs';
import {OneBotError} from '../vendor/aurabot/src/onebot/client.js';

const route={channel:'clawchat',account:'dsh',sender:'owner',kind:'private',conversation:'chat'};
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'whalenest-reply-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const options={instanceId:'reply',home:root,cwd:root,dataDir:join(root,'data'),owners:[route],expressions:{enabled:true},
  clawchat:{route,delivery:{connectBin:'/fake/official',configPath:'/fake/config',mediaEnabled:true}}};
 await mkdir(join(root,'companion/aurabot-v1'),{recursive:true});await mkdir(options.dataDir);
 await writeFile(join(root,'companion/aurabot-v1/instance.json'),JSON.stringify(options));return {root,options};
}
const event=(id,text,kind='final',extra={})=>({id,position:'0.0',parentId:null,kind:kind==='tool'?'tool':'assistant',state:'complete',source:'live',text,data:{outputKind:kind,...extra}});
const prompt={turnId:'msg-01M77M7TV5FQDA2G04WB146BHX',outputPolicy:{mode:'normal'},workspace:{workingDirectory:'/unused'}};
function outbox(submit=async job=>({state:'confirmed',messageId:job.id})){
 const calls=[],saved=new Map();return {calls,inspect:id=>saved.get(id),async submit(job,options){calls.push(job);const r=await submit(job,options);saved.set(job.id,{...r,id:job.id});return r;}};
}

test('acknowledged reply delivery retains visibility, references and multiple output order without another Core callback',async t=>{
 const f=await fixture(t),box=outbox(),coordinator=createReplyDelivery(f.options,route,{run:()=>assert.fail('Core supplied the public output policy'),outbox:box});
 const events=[event('draft','old','assistant'),event('draft','updated\n\n','assistant'),event('tool','private tool facts','tool'),
  event('control','already delivered','control',{requiredControl:true}),event('answer','**final answer**\n\n')];
 const plan=await coordinator.prepare(events,prompt,'session');
 assert.deepEqual(plan.messages.map(m=>m.text),['updated','**final answer**']);
 const restricted=await coordinator.prepare(events,{...prompt,turnId:'restricted',outputPolicy:{mode:'normal',allowedKinds:['final']}},'restricted-session');
 assert.deepEqual(restricted.messages.map(m=>m.text),['**final answer**']);
 const result=await coordinator.send(plan);assert.equal(result.state,'confirmed');assert.equal(result.followUpAllowed,true);
 assert.ok(box.calls.every(j=>j.tool==='clawchat_send_message'&&j.input.chatType==='direct'&&!('replyToMessageId' in j.input)));
 assert.deepEqual(box.calls.map(j=>j.input.text),['updated','**final answer**']);
 assert.equal((await coordinator.send(plan)).followUpAllowed,false);assert.equal(box.calls.length,2);
});

test('a failed or unknown body holds dependent work and a resumed group never creates a send',async t=>{
 for(const state of ['failed','uncertain']){
  const f=await fixture(t),box=outbox(async()=>({state})),coordinator=createReplyDelivery(f.options,route,{outbox:box});
  const plan=await coordinator.prepare([event('answer','body')],prompt,'session');
  assert.equal((await coordinator.send(plan)).state,'uncertain');
  assert.equal((await coordinator.send(plan)).followUpAllowed,false);assert.equal(box.calls.length,1);
 }
});

test('client turns and Markdown images retain their ordinary renderer; UTF-8 chunks preserve all content',async t=>{
 const f=await fixture(t),box=outbox(),coordinator=createReplyDelivery(f.options,route,{outbox:box});
 assert.equal(await coordinator.prepare([event('image','look ![image](/workspace/image.png)')],prompt,'image-session'),null);
 assert.equal(await coordinator.prepare([event('client','client answer')],{...prompt,metadata:{origin:'client'}},'client-session'),null);
 const text='蓝🐋'.repeat(1800);const plan=await coordinator.prepare([event('long',text)],prompt,'long-session');
 assert.ok(plan.messages.every(m=>Buffer.byteLength(m.text)<=4000));assert.equal(plan.messages.map(m=>m.text).join(''),text);
});

async function runtime(f,coordinator,{after=()=>{},events=[event('answer','body')],expression={stickerPending:true}}={}){
 const native={async *prompt(){yield* events;},async expressReply(input){if(input.afterReply){after();return {state:'completed'};}return expression;},async cancel(){return true;},async close(){}};
 let registered;
 const base={async activate(context){context.hostCapabilities.get('runtime-provider').register({create:()=>({async start(){return native;}})});}};
 await extendRuntimeEntry(base,{replyDeliveryFactory:()=>coordinator}).activate({hostCapabilities:{get:()=>({register:p=>{registered=p;}})}});
 return registered.create({homePath:f.root},{}).start({bindingId:'dsh',chatId:'chat',sessionId:'session'});
}

test('Runtime projections remove the original body before official send and sticker waits for actual confirmation',async t=>{
 const f=await fixture(t);let release,started,stickers=0;const began=new Promise(r=>started=r),ack=new Promise(r=>release=r);
 const box=outbox(async job=>{started();await ack;return {state:'confirmed',messageId:job.id};});
 const coordinator=createReplyDelivery(f.options,route,{outbox:box}),session=await runtime(f,coordinator,{after:()=>stickers++});
 assert.equal(session.afterClawChatReply,undefined);
 const pending=Array.fromAsync(session.prompt(prompt));await began;assert.equal(stickers,0);
 release();const activities=await pending;
 assert.equal(stickers,1);assert.equal(box.calls.length,1);
 assert.equal(activities.findLast(a=>a.id==='answer').data.deliveryDisposition,'projection-only');
 await Array.fromAsync(session.prompt(prompt));assert.equal(stickers,1);assert.equal(box.calls.length,1,'Resume must neither resend body nor revive sticker');
});

test('Runtime cancellation stops waiting for a body and cannot authorize a later sticker',async t=>{
 const f=await fixture(t);let started,stickers=0;const began=new Promise(r=>started=r);
 const box=outbox(async(_job,{signal})=>{started();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));return {state:'uncertain'};});
 const session=await runtime(f,createReplyDelivery(f.options,route,{outbox:box}),{after:()=>stickers++});
 const pending=Array.fromAsync(session.prompt(prompt));await began;assert.equal(await session.cancel(),true);await pending;assert.equal(stickers,0);
});

test('an ordinary reply with no selected sticker never invokes the official text coordinator',async t=>{
 const f=await fixture(t),coordinator={prepare(){assert.fail('No sticker means no text interception');}};
 const session=await runtime(f,coordinator,{expression:{state:'skipped'}});
 const activities=await Array.fromAsync(session.prompt(prompt));assert.equal(activities.at(-1).text,'body');assert.equal(activities.at(-1).data.deliveryDisposition,undefined);
});

test('Delivery acknowledgement and uncertain outcome survive restart without replay', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'whalenest-outbox-')), 'state.json');
  let state = { outbox: {
    good: { id: 'good', state: 'pending', route: { channel: 'clawchat' }, text: 'hello' },
    lost: { id: 'lost', state: 'pending', text: 'timeout' },
    rejected: { id: 'rejected', state: 'pending', text: 'not sent' },
  } };
  const save = () => writeState(file, state);
  let count = 0;
  const adapter = { async sendText(intent) {
    count++;
    assert.equal(readState(file).outbox[intent.id].state, 'uncertain', 'Intent saved before external side effect');
    return { messageId: 'ack-123' };
  } };
  assert.equal((await deliverIntent(state, 'good', adapter, save)).state, 'confirmed');
  state = readState(file);
  await deliverIntent(state, 'good', adapter, save);
  assert.equal(count, 1);
  await assert.rejects(deliverIntent(state, 'lost', { sendText: async () => { throw new Error('Connection lost after send'); } }, save));
  state = readState(file);
  assert.equal((await deliverIntent(state, 'lost', adapter, save)).state, 'uncertain');
  assert.equal(count, 1, 'Unknown send outcome is not blindly retried');
  await assert.rejects(deliverIntent(state, 'rejected', { sendText: async () => { throw Object.assign(new Error('Offline before send'), { definitelyNotSent: true }); } }, save));
  assert.equal(state.outbox.rejected.state, 'pending');
  await deliverIntent(state, 'rejected', adapter, save);
  assert.equal(count, 2);
});

test('P0-4 & P2-12: QQ outbox gate, per-item try/catch preventing ClawChat HOL blocking, isDefiniteFailure vs uncertain, and no premature begin leak', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'whalenest-p04-drain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cc = { channel: 'clawchat', account: 'dsh', sender: 'owner', kind: 'private', conversation: 'chat' };
  const qq = { channel: 'qq', account: '20000002', sender: '10000001', kind: 'private', conversation: '10000001' };
  const options = { instanceId: 'p04', dataDir: dir, owners: [cc, qq], clawchat: { route: cc }, qq: { enabled: true }, activities: { automatic: true, maxDailyBackgroundModelCalls: 10 } };
  let at = Date.parse('2026-12-08T04:00:00Z');
  let qqConnected = false;
  const qqReady = () => options.qq?.enabled === true && options.owners.some(o => o.channel === 'qq' && o.account === qq.account && o.sender === qq.sender) && qqConnected;

  // 1. checkQQOutboxGate gates song-notice / publication-result / plugin-update-result / plugin-update-available uniformly
  for (const source of ['song-notice', 'publication-result', 'plugin-update-available', 'plugin-update-result']) {
    assert.equal(checkQQOutboxGate(options, { id: 'q-' + source, route: qq, source, state: 'pending' }, { qqReady }), 'channel-unavailable', source + ' must defer when QQ temporarily unavailable');
  }
  qqConnected = true;
  assert.equal(checkQQOutboxGate(options, { id: 'q-ok', route: qq, source: 'song-notice', state: 'pending' }, { qqReady }), null);
  const unbound = { ...options, owners: [cc], qq: { enabled: false } };
  assert.equal(checkQQOutboxGate(unbound, { id: 'q-unbound-avail', route: qq, source: 'plugin-update-available', state: 'pending' }, { qqReady: () => false }), 'suppressed');

  // 2. drainOutbox: per-item try/catch + isDefiniteFailure + real timeout uncertain + no premature begin leak on null return
  const policy = createCompanionPolicy(options, cc, { now: () => at, available: r => r.channel === 'clawchat' || qqReady() });
  policy.configure({ awakeFrom: 0, awakeTo: 24, idleMinutes: 0, cooldownMinutes: 0, proactivePlatform: 'qq', maxProactivePerDay: 5 });
  const job = policy.queueContact('QQ 通知');
  policy.accept(job.id, 's1', 'in-1');
  policy.finish(['in-1'], { text: '你好呀', completed: true });

  const state = {
    outbox: {
      'qq-null': { id: 'qq-null', route: qq, text: '你好呀', source: 'bili-browse', companionJobId: job.id, state: 'pending' },
      'qq-definite': { id: 'qq-definite', route: qq, text: '歌曲通知', source: 'song-notice', state: 'pending' },
      'qq-timeout': { id: 'qq-timeout', route: qq, text: '超时通知', source: 'song-notice', state: 'pending' },
      'cc-after': { id: 'cc-after', route: cc, text: '排在后面的ClawChat通知', source: 'plugin-update-result', state: 'pending' },
    },
  };
  const save = () => {};
  const ccDelivered = [];
  let sendMode = 'per-id';
  const core = {
    policy,
    native: {
      getConfig: () => ({ enabled: true, dryRun: false }),
      onebot: { get state() { return qqConnected ? 'connected' : 'disconnected'; } },
      hub: {
        async sendSegments(_chat, segs) {
          const txt = segs[0]?.data?.text ?? '';
          if (sendMode === 'ok') return { message_id: 'qq-ack-' + txt.length };
          if (txt === '你好呀') return null; // simulates sendSegments returning null before sending!
          if (txt === '歌曲通知') throw new OneBotError('send_private_msg', { status: 'failed', retcode: 100, message: 'rejected' });
          if (txt === '超时通知') throw new OneBotError('send_private_msg', { message: '超时' }, { uncertain: true });
          return { message_id: 'qq-ack-default' };
        },
      },
    },
    pendingOutbox: () => Object.values(state.outbox).filter(i => i.state === 'pending').map(i => structuredClone(i)),
    prepareNotice: async id => state.outbox[id]?.state === 'pending' ? structuredClone(state.outbox[id]) : null,
    suppressDelivery: id => { if (state.outbox[id]?.state === 'pending') state.outbox[id].state = 'suppressed'; },
    reconcileOutboxRoute: id => state.outbox[id] ? structuredClone(state.outbox[id]) : null,
    backgroundDelivery: (intent, settings = {}) => {
      if (!settings.confirmed && !settings.revert) {
        const qqGate = checkQQOutboxGate(options, intent, { qqReady });
        if (qqGate) return qqGate;
      }
      return intent.companionJobId ? policy.delivery(intent.companionJobId, settings) : null;
    },
    deliver: (id, adapter) => deliverIntent(state, id, adapter, save),
  };

  await drainOutbox({
    core, options, route: cc, closed: () => false,
    send: { async sendText(intent) { ccDelivered.push(intent.id); return { messageId: 'cc-ack-1' }; } },
  });

  // ClawChat item behind failing QQ items MUST NOT be head-of-line blocked!
  assert.deepEqual(ccDelivered, ['cc-after']);
  assert.equal(state.outbox['cc-after'].state, 'confirmed');
  // P2-12: sendSegments returning null must keep intent pending, NOT charge automaticMessages, and NOT lock deliveryHeld=true!
  assert.equal(state.outbox['qq-null'].state, 'pending');
  assert.equal(policy.getJob(job.id).deliveryHeld, false, 'sendSegments returning null must not leave deliveryHeld=true');
  assert.equal(policy.status().usage.automaticMessages, 0, 'sendSegments returning null must not waste daily quota');
  // P0-4: definite OneBot failure -> definitelyNotSent: true -> stays pending (retryable)
  assert.equal(state.outbox['qq-definite'].state, 'pending');
  // P0-4: real OneBot timeout -> stays uncertain (anti-resend bottom line!)
  assert.equal(state.outbox['qq-timeout'].state, 'uncertain');

  // Once QQ recovers and sendSegments succeeds, both qq-null and qq-definite deliver cleanly!
  sendMode = 'ok';
  await drainOutbox({
    core, options, route: cc, closed: () => false,
    send: { async sendText(intent) { ccDelivered.push(intent.id); return { messageId: 'cc-ack-2' }; } },
  });
  assert.equal(state.outbox['qq-null'].state, 'confirmed');
  assert.equal(state.outbox['qq-definite'].state, 'confirmed');
  assert.equal(state.outbox['qq-timeout'].state, 'uncertain', 'Uncertain timeout must never resend');
  assert.equal(policy.status().usage.automaticMessages, 1);
});

test('connect-bridge drainOutbox safely guards non-object thrown errors when checking definitelyNotSent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'whalenest-bridge-nonobj-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cc = { channel: 'clawchat', account: 'local-agent', sender: 'alice', kind: 'private', conversation: 'dm-alice' };
  const qq = { channel: 'qq', account: '20000002', sender: '10000001', kind: 'private', conversation: '10000001' };
  const options = { instanceId: 'nonobj-test', dataDir: dir, owners: [cc, qq], clawchat: { route: cc }, qq: { enabled: true } };
  const state = {
    outbox: {
      'qq-str': { id: 'qq-str', state: 'pending', route: qq, text: 'throw-string', source: 'song-notice' },
      'qq-null': { id: 'qq-null', state: 'pending', route: qq, text: 'throw-null', source: 'song-notice' },
    },
  };
  const errors = [];
  const core = {
    native: {
      getConfig: () => ({ enabled: true, dryRun: false }),
      onebot: { state: 'connected' },
      hub: {
        async sendSegments(_chat, segs) {
          if (segs[0]?.data?.text === 'throw-string') throw 'raw-string-error';
          throw null;
        },
      },
    },
    pendingOutbox: () => Object.values(state.outbox).filter(i => i.state === 'pending').map(i => structuredClone(i)),
    prepareNotice: async id => state.outbox[id]?.state === 'pending' ? structuredClone(state.outbox[id]) : null,
    suppressDelivery: () => {},
    reconcileOutboxRoute: id => state.outbox[id] ? structuredClone(state.outbox[id]) : null,
    backgroundDelivery: () => null,
    deliver: (id, adapter) => deliverIntent(state, id, adapter, () => {}),
  };
  await drainOutbox({ core, options, route: cc, closed: () => false, onError: (intent, err) => errors.push({ id: intent.id, err }) });
  assert.equal(errors.length, 2);
  assert.ok(errors.every(e => e.err instanceof Error), 'Non-object errors must be wrapped into Error instances');
  assert.equal(state.outbox['qq-str'].state, 'uncertain');
  assert.equal(state.outbox['qq-null'].state, 'uncertain');
  const bridgeSrc = readFileSync(new URL('../src/connect-bridge.mjs', import.meta.url), 'utf8');
  assert.match(bridgeSrc, /typeof error === 'object' && error !== null/);
});
