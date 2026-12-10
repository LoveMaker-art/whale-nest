import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createReplyDelivery,splitCasualBubbles,naturalBubbleDelayMs} from '../src/reply-delivery.mjs';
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

test('US-001: splitCasualBubbles and naturalBubbleDelayMs handle casual bubbles, 4-line cap, pure punctuation merge, and hard guardrails', () => {
  // 1-line & trailing newlines -> no split
  assert.deepEqual(splitCasualBubbles('那是 压箱底的'), ['那是 压箱底的']);
  assert.deepEqual(splitCasualBubbles('点呗\n\n'), ['点呗']);
  assert.deepEqual(splitCasualBubbles('   '), []);

  // 2-3 lines -> split cleanly
  assert.deepEqual(splitCasualBubbles('在发呆呢\n怎么啦'), ['在发呆呢', '怎么啦']);
  assert.deepEqual(splitCasualBubbles('诶 抱一下\r\n\r\n一直使劲确实憋屈\n先别硬撑了'), ['诶 抱一下', '一直使劲确实憋屈', '先别硬撑了']);

  // 4 lines -> lines 3 & 4 merged into 3rd bubble (max 3 bubbles/turn)
  assert.deepEqual(splitCasualBubbles('第一条\n第二条\n第三条\n第四条'), ['第一条', '第二条', '第三条\n第四条']);

  // Pure punctuation orphan line merging
  assert.deepEqual(splitCasualBubbles('哈哈\n！'), ['哈哈\n！']);
  assert.deepEqual(splitCasualBubbles('哈哈\n！\n真的假的'), ['哈哈！', '真的假的']);
  assert.deepEqual(splitCasualBubbles('第一条\n第二条\n第三条\n？'), ['第一条', '第二条', '第三条？']);

  // Hard guardrails: never split
  const fiveLines = '第一条\n第二条\n第三条\n第四条\n第五条';
  assert.deepEqual(splitCasualBubbles(fiveLines), [fiveLines]);
  const over180 = '很'.repeat(100) + '\n' + '长'.repeat(85);
  assert.deepEqual(splitCasualBubbles(over180), [over180]);
  const codeBlock = '给你写好了\n```js\nconst x = 1\n```';
  assert.deepEqual(splitCasualBubbles(codeBlock), [codeBlock]);
  const heading = '# 今日安排\n先去吃饭';
  assert.deepEqual(splitCasualBubbles(heading), [heading]);
  for (const list of ['- 第一项\n- 第二项', '* 第一项\n* 第二项', '• 第一项\n• 第二项', '1. 第一项\n2. 第二项', '1) 第一项\n2) 第二项', '1、第一项\n2、第二项']) {
    assert.deepEqual(splitCasualBubbles(list), [list]);
  }
  const quote = '> 原话在这里\n我觉得挺好';
  assert.deepEqual(splitCasualBubbles(quote), [quote]);
  const table = '| 列1 | 列2 |\n| 值1 | 值2 |';
  assert.deepEqual(splitCasualBubbles(table), [table]);
  const withUrl = '看下这个链接\nhttps://example.com/abc';
  assert.deepEqual(splitCasualBubbles(withUrl), [withUrl]);
  const withImg = '刚画好的\n![pic](/workspace/pic.png)';
  assert.deepEqual(splitCasualBubbles(withImg), [withImg]);

  // naturalBubbleDelayMs formula: clamp(420 + len * 22, 450, 900)
  assert.equal(naturalBubbleDelayMs(''), 450);
  assert.equal(naturalBubbleDelayMs('a'), 450);
  assert.equal(naturalBubbleDelayMs('怎么啦'), 486);
  assert.equal(naturalBubbleDelayMs('一二三四五六七八九十'), 640);
  assert.equal(naturalBubbleDelayMs('很'.repeat(40)), 900);
});

test('US-001: ClawChat casual multi-line replies split into 2-3 bubbles without sticker, respect guardrails/voice/qqManagement/realtime-call, and stay idempotent', async t => {
  const f = await fixture(t);
  const pauses = [];
  const box = outbox();
  const coordinator = createReplyDelivery(f.options, route, {
    outbox: box,
    pause: async (ms) => { pauses.push(ms); },
  });

  // 1. 3-line casual reply without sticker -> splits into 3 bubbles with 2 natural pauses, 0 replyToMessageId
  const s1 = await runtime(f, coordinator, {
    events: [event('m1', '三个小时？？\n这已经不是开会了\n快摸会儿鱼喘口气')],
    expression: { state: 'skipped' },
  });
  const a1 = await Array.fromAsync(s1.prompt({ ...prompt, turnId: 'split-no-sticker-3' }));
  assert.equal(a1.findLast(a => a.id === 'm1').data.deliveryDisposition, 'projection-only');
  assert.deepEqual(box.calls.map(j => j.input.text), ['三个小时？？', '这已经不是开会了', '快摸会儿鱼喘口气']);
  assert.ok(box.calls.every(j => j.tool === 'clawchat_send_message' && j.input.chatType === 'direct' && !('replyToMessageId' in j.input)));
  assert.deepEqual(pauses, [naturalBubbleDelayMs('这已经不是开会了'), naturalBubbleDelayMs('快摸会儿鱼喘口气')]);

  // Restart / replay of the same turnId must NOT resend confirmed bubbles
  await Array.fromAsync(s1.prompt({ ...prompt, turnId: 'split-no-sticker-3' }));
  assert.equal(box.calls.length, 3, 'Resumed split group must never resend confirmed bubbles');

  // 2. 4-line casual reply -> capped at 3 bubbles
  box.calls.length = 0;
  pauses.length = 0;
  const s2 = await runtime(f, coordinator, {
    events: [event('m2', '第一句\n第二句\n第三句\n第四句')],
    expression: { state: 'skipped' },
  });
  await Array.fromAsync(s2.prompt({ ...prompt, turnId: 'split-4-lines' }));
  assert.deepEqual(box.calls.map(j => j.input.text), ['第一句', '第二句', '第三句\n第四句']);
  assert.equal(pauses.length, 2);

  // 3. Hard guardrails without sticker -> Core single bubble untouched (no interception)
  box.calls.length = 0;
  const guardedCases = [
    ['list', event('g-list', '- 第一项\n- 第二项')],
    ['code', event('g-code', '代码如下\n```js\n1+1\n```')],
    ['url', event('g-url', '戳这个\nhttps://example.com')],
    ['long', event('g-long', '很'.repeat(100) + '\n' + '长'.repeat(85))],
    ['qqmgmt', event('g-qq', '已连接 QQ\n状态正常', 'final', { qqManagement: true })],
  ];
  for (const [label, ev] of guardedCases) {
    const s = await runtime(f, coordinator, { events: [ev], expression: { state: 'skipped' } });
    const acts = await Array.fromAsync(s.prompt({ ...prompt, turnId: 'guard-' + label }));
    assert.equal(box.calls.length, 0, `${label} must not be intercepted into multi-bubble send`);
    assert.equal(acts.findLast(a => a.id === ev.id).data.deliveryDisposition, undefined);
  }

  // 4. Auto voice turn -> never triggers multi-bubble split
  const sVoice = await runtime(f, coordinator, {
    events: [event('g-voice', '第一句\n第二句')],
    expression: { voice: { messageId: 'voice-ack-1' }, replacementText: '' },
  });
  const voiceActs = await Array.fromAsync(sVoice.prompt({ ...prompt, turnId: 'guard-voice' }));
  assert.equal(box.calls.length, 0, 'Auto voice turn must not split');
  assert.equal(voiceActs.findLast(a => a.id === 'g-voice').data.deliveryDisposition, undefined);

  // 5. Realtime call turn -> never triggers multi-bubble split
  const sCall = await runtime(f, coordinator, {
    events: [event('g-call', '第一句\n第二句')],
    expression: { state: 'skipped' },
  });
  const callActs = await Array.fromAsync(sCall.prompt({ ...prompt, turnId: 'guard-call', metadata: { whalenestSource: 'realtime-call' } }));
  assert.equal(box.calls.length, 0, 'Realtime call turn must not split');
  assert.equal(callActs.findLast(a => a.id === 'g-call').data.deliveryDisposition, undefined);
});

test('US-001: multi-bubble reply with pendingSticker sends sticker only after the last bubble is confirmed', async t => {
  const f = await fixture(t);
  const timeline = [];
  const box = outbox(async job => {
    timeline.push('text:' + job.input.text);
    return { state: 'confirmed', messageId: job.id };
  });
  const coordinator = createReplyDelivery(f.options, route, {
    outbox: box,
    pause: async ms => { timeline.push('pause:' + ms); },
  });
  const session = await runtime(f, coordinator, {
    events: [event('st1', '胡说！！那是尾巴蓬松\n再说还不是陪你聊得起劲')],
    expression: { stickerPending: true },
    after: () => timeline.push('sticker'),
  });
  await Array.fromAsync(session.prompt({ ...prompt, turnId: 'split-with-sticker' }));
  assert.deepEqual(timeline, [
    'text:胡说！！那是尾巴蓬松',
    'pause:' + naturalBubbleDelayMs('再说还不是陪你聊得起劲'),
    'text:再说还不是陪你聊得起劲',
    'sticker',
  ]);
});

test('US-001: cancellation during inter-bubble pause stops remaining bubbles and dependent sticker immediately', async t => {
  const f = await fixture(t);
  let pauseStarted;
  const inPause = new Promise(resolve => { pauseStarted = resolve; });
  let stickers = 0;
  const box = outbox();
  const coordinator = createReplyDelivery(f.options, route, {
    outbox: box,
    pause: async (_ms, signal) => {
      pauseStarted();
      await new Promise(resolve => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
  });
  const session = await runtime(f, coordinator, {
    events: [event('c1', '第一句\n第二句\n第三句')],
    expression: { stickerPending: true },
    after: () => { stickers++; },
  });
  const pending = Array.fromAsync(session.prompt({ ...prompt, turnId: 'cancel-mid-pause' }));
  await inPause;
  assert.equal(box.calls.length, 1);
  assert.equal(await session.cancel(), true);
  await pending;
  assert.equal(box.calls.length, 1, 'Cancelled pause must stop remaining bubbles');
  assert.equal(stickers, 0, 'Cancelled multi-bubble send must not send dependent sticker');
});
