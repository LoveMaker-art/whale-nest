import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLifeEvents,removeLifeEventByRef} from '../src/life-events.mjs';
import {createCallSummaryService,analyzeCallTurns,parseCallSummaryJson} from '../src/call-summary.mjs';
import {createCompanionPolicy,budgetedStream} from '../src/companion-policy.mjs';
import {createBiliDiscovery} from '../src/bili-discovery.mjs';
import {createSpeakUpAdapter} from '../src/speakup-adapter.mjs';
import {registerCallInvite,dismissCallInvite,supersedeCallInviteByText,canInviteCall} from '../src/proactive-call.mjs';

async function makeFixture(t, {limit} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'whalenest-life-'));
  t.after(() => rm(dataDir, {recursive: true, force: true}));
  let at = Date.parse('2026-12-07T02:00:00Z'); // 10:00 Asia/Shanghai
  const now = () => at;
  const setTime = iso => { at = Date.parse(iso); };
  const advance = ms => { at += ms; };
  const route = {channel: 'clawchat', account: 'agent', sender: 'owner-1', conversation: 'dm', kind: 'private'};
  const options = {
    instanceId: 'life-test',
    dataDir,
    owners: [route],
    clawchat: {route},
    realtime: {enabled: true, sessionEnabled: true, publicOrigin: 'https://app-test.apps.clawling.io/'},
    activities: {enabled: true, automatic: true, ...(limit !== undefined ? {maxDailyBackgroundModelCalls: limit} : {})},
  };
  const policy = createCompanionPolicy(options, route, {now});
  const lifeEvents = createLifeEvents(options, {now});
  return {dataDir, route, options, policy, lifeEvents, now, setTime, advance};
}

test('life-events: idempotent recording, self-test blocking, ref removal, pruning and reset', async t => {
  const f = await makeFixture(t);

  // Self-test blocked
  const ignored = f.lifeEvents.record({id: 'self-1', kind: 'song', summary: '运维自测：测试写歌'});
  assert.equal(ignored.inserted, false);
  assert.equal(f.lifeEvents.list().length, 0);

  // Idempotent insert
  const first = f.lifeEvents.record({id: 'song:req-1', kind: 'song', visibility: 'private_only', summary: '一起写了歌《晚风》', refId: 'req-1', sessionKey: 'clawchat:s1'});
  assert.equal(first.inserted, true);
  const dup = f.lifeEvents.record({id: 'song:req-1', kind: 'song', visibility: 'private_only', summary: '重复写入不应覆盖', refId: 'req-1'});
  assert.equal(dup.inserted, false);
  assert.equal(f.lifeEvents.get('song:req-1').summary, '一起写了歌《晚风》');

  // Song archive removal via standalone helper
  assert.equal(removeLifeEventByRef(f.dataDir, 'song', 'req-1'), 1);
  assert.equal(f.lifeEvents.get('song:req-1'), null);

  // 30-day & 100-item retention pruning
  const oldAt = f.now() - 31 * 24 * 60 * 60 * 1000;
  f.lifeEvents.record({id: 'bili:old', at: oldAt, kind: 'bili', visibility: 'public_safe', summary: '超过30天的旧记录'});
  assert.equal(f.lifeEvents.get('bili:old'), null);

  for (let i = 0; i < 105; i++) {
    f.lifeEvents.record({id: `bili:${i}`, at: f.now() + i, kind: 'bili', visibility: 'public_safe', summary: `视频 ${i}`});
  }
  assert.equal(f.lifeEvents.list().length, 100);
  assert.equal(f.lifeEvents.get('bili:104')?.summary, '视频 104');
  assert.equal(f.lifeEvents.get('bili:0'), null);

  // Reset clears cleanly
  f.lifeEvents.reset();
  assert.equal(f.lifeEvents.list().length, 0);
});

test('call-invite terminal outcomes: dismissed nudges mood -2 once/day, expired and superseded do not penalize mood', async t => {
  const f = await makeFixture(t);
  const moodLog = [];
  const mood = {nudge(delta, reason) { moodLog.push({delta, reason}); }};

  // 1) Dismissed -> records event + mood -2
  const inv1 = registerCallInvite(f.options, {jobId: 'job-1', memo: '分享新歌', message: '想聊聊', now: f.now()});
  const res1 = dismissCallInvite(f.options, {now: f.now() + 1000, lifeEvents: f.lifeEvents, mood});
  assert.equal(res1.dismissed, true);
  assert.equal(f.lifeEvents.get('call-invite:' + inv1.id)?.kind, 'call_invite');
  assert.equal(moodLog.length, 1);
  assert.equal(moodLog[0].delta, -2);

  // 2) Second dismissed on same day -> records event, NO second mood penalty
  const inv2 = registerCallInvite(f.options, {jobId: 'job-2', memo: '晚点聊', message: '再约一次', now: f.now() + 2000});
  dismissCallInvite(f.options, {now: f.now() + 3000, lifeEvents: f.lifeEvents, mood});
  assert.equal(f.lifeEvents.get('call-invite:' + inv2.id)?.kind, 'call_invite');
  assert.equal(moodLog.length, 1);

  // 3) Expired -> records event, NO mood penalty (even on next day)
  f.advance(24 * 60 * 60 * 1000);
  const inv3 = registerCallInvite(f.options, {jobId: 'job-3', memo: '中午聊', message: '在吗', now: f.now(), ttlMs: 10000});
  canInviteCall(f.options, {now: f.now() + 20000, route: f.route});
  assert.equal(f.lifeEvents.get('call-invite:' + inv3.id)?.kind, 'call_invite');
  assert.equal(moodLog.length, 1);

  // 4) Superseded by text -> records event, NO mood penalty
  const inv4 = registerCallInvite(f.options, {jobId: 'job-4', memo: '聊聊画', message: '接电话吗', now: f.now() + 30000});
  supersedeCallInviteByText(f.options, {now: f.now() + 35000, lifeEvents: f.lifeEvents});
  assert.equal(f.lifeEvents.get('call-invite:' + inv4.id)?.kind, 'call_invite');
  assert.equal(moodLog.length, 1);
});

test('call-summary: turn filtering, >=3 turns or >=60 chars threshold, moodDelta, abort on redial, daily cap 3 and pause', async t => {
  const f = await makeFixture(t);
  const moodLog = [];
  const mood = {nudge(delta, reason) { moodLog.push({delta, reason}); }};

  // Pure unit checks on turn filtering
  const filtered = analyzeCallTurns([
    {kind: 'opening_invite', heard: '[opening_invite]', played: '喂喂'},
    {kind: 'silence_nudge', heard: '[silence_nudge]', played: '还在吗'},
    {kind: 'user', heard: '嗯嗯！', played: '怎么啦'}, // <4 effective chars -> ignored
    {kind: 'user', heard: '今天工作好累啊', played: '辛苦啦'},
  ]);
  assert.equal(filtered.validTurns, 1);
  assert.equal(filtered.isDeep, false);

  let streamBehavior = async function*() {
    yield {type: 'text-delta', text: JSON.stringify({summary: '聊了工作压力大，打算周六去公园散心', openThread: '周六去公园散心', moodDelta: -3})};
    yield {type: 'usage', usage: {inputTokens: 120, outputTokens: 40}};
    yield {type: 'finish', reason: {kind: 'stop'}};
  };
  let llmCalls = 0;
  const ctx = {
    llm: {
      stream(req) {
        llmCalls++;
        return streamBehavior(req);
      },
    },
  };
  const svc = createCallSummaryService({
    ctx,
    options: f.options,
    policy: f.policy,
    lifeEvents: f.lifeEvents,
    getMood: () => mood,
    resolveModel: () => ({provider: 'mock', model: 'mock-1'}),
    now: f.now,
    timeoutMs: 120,
  });

  // 1) Short call (<3 turns & <60 chars) -> local anchor only, 0 model calls, 0 mood change
  const shortRes = svc.onCallClosed({
    callId: 'vs_short001',
    sessionKey: 'clawchat:s1',
    startedAt: f.now() - 20000,
    endedAt: f.now(),
    turns: [{kind: 'user', heard: '刚到家打个招呼', played: '欢迎回家'}],
  });
  assert.equal(shortRes.scheduled, false);
  assert.equal(shortRes.reason, 'below_turns');
  assert.equal(llmCalls, 0);
  assert.equal(f.lifeEvents.get('call:vs_short001')?.summaryState, 'local');
  assert.equal(moodLog.length, 0);

  // 2) Self-test call -> strictly ignored
  const selfRes = svc.onCallClosed({
    callId: 'vs_selftest1',
    startedAt: f.now() - 60000,
    endedAt: f.now(),
    turns: [
      {kind: 'user', heard: '运维自测：今天聊了很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多很多内容', played: '收到'},
    ],
  });
  assert.equal(selfRes, null);
  assert.equal(f.lifeEvents.get('call:vs_selftest1'), null);
  assert.equal(llmCalls, 0);

  // 3) Deep call via >=60 chars (only 1 turn!) -> triggers async summary + moodDelta -3
  const deepChars = svc.onCallClosed({
    callId: 'vs_deepchars1',
    sessionKey: 'clawchat:s1',
    startedAt: f.now() - 90000,
    endedAt: f.now(),
    turns: [{
      kind: 'user',
      heard: '今天在公司改需求改到头晕眼花，老板临时又加了一堆会，感觉整个人都要散架了，真想周六一个人去公园草坪上晒太阳放空半天什么工作都不想管',
      played: '抱抱你，周六一定要好好给自己放个假呀',
    }],
  });
  assert.equal(deepChars.scheduled, true);
  assert.equal(f.lifeEvents.get('call:vs_deepchars1')?.summaryState, 'local', 'Sync local anchor written immediately');
  await deepChars.promise;
  const updated1 = f.lifeEvents.get('call:vs_deepchars1');
  assert.equal(updated1.summaryState, 'summarized');
  assert.equal(updated1.openThread, '周六去公园散心');
  assert.equal(moodLog.length, 1);
  assert.equal(moodLog[0].delta, -3);
  assert.equal(f.policy.status().usage.byKind.call_summary, 1);

  // 4) Deep call via >=3 turns + aborted immediately when new call starts
  streamBehavior = async function*(req) {
    await new Promise((resolve, reject) => {
      req.signal.addEventListener('abort', () => reject(req.signal.reason), {once: true});
    });
    yield {type: 'finish'};
  };
  const abortedRun = svc.onCallClosed({
    callId: 'vs_aborted1',
    sessionKey: 'clawchat:s1',
    startedAt: f.now() - 120000,
    endedAt: f.now(),
    turns: [
      {kind: 'user', heard: '第一轮聊晚饭吃啥', played: '想吃啥'},
      {kind: 'user', heard: '第二轮说想吃火锅', played: '好主意'},
      {kind: 'user', heard: '第三轮说明晚去买菜', played: '行呀'},
    ],
  });
  assert.equal(abortedRun.scheduled, true);
  svc.onCallStarting('vs_newcall_immediate');
  await abortedRun.promise;
  assert.equal(f.lifeEvents.get('call:vs_aborted1')?.summaryState, 'local');
  assert.equal(f.lifeEvents.get('call:vs_aborted1')?.fallbackReason, 'aborted_new_call');
  assert.equal(f.policy.status().usage.byKind.call_summary, 2);

  // 5) Invalid JSON degrades cleanly to local anchor
  streamBehavior = async function*() {
    yield {type: 'text-delta', text: '不是合法JSON文本'};
    yield {type: 'finish', reason: {kind: 'stop'}};
  };
  const badJson = svc.onCallClosed({
    callId: 'vs_badjson1',
    startedAt: f.now() - 120000,
    endedAt: f.now(),
    turns: [
      {kind: 'user', heard: '第一轮聊聊周末计划', played: '说说看'},
      {kind: 'user', heard: '第二轮聊买的新耳机', played: '好用吗'},
      {kind: 'user', heard: '第三轮聊新番剧集', played: '我也想看'},
    ],
  });
  await badJson.promise;
  assert.equal(f.lifeEvents.get('call:vs_badjson1')?.summaryState, 'local');
  assert.equal(f.lifeEvents.get('call:vs_badjson1')?.fallbackReason, 'invalid_json');
  assert.equal(f.policy.status().usage.byKind.call_summary, 3);

  // 6) 4th deep call on same day -> blocked by daily_limit (3/day), 0 extra model calls
  const callsBefore4 = llmCalls;
  const fourth = svc.onCallClosed({
    callId: 'vs_fourth1',
    startedAt: f.now() - 120000,
    endedAt: f.now(),
    turns: [
      {kind: 'user', heard: '第一轮聊聊今天天气', played: '有点凉'},
      {kind: 'user', heard: '第二轮聊聊明天安排', played: '早点睡'},
      {kind: 'user', heard: '第三轮聊聊晚安话题', played: '晚安啦'},
    ],
  });
  assert.equal(fourth.scheduled, false);
  assert.equal(fourth.reason, 'daily_limit');
  assert.equal(llmCalls, callsBefore4);
  assert.equal(f.lifeEvents.get('call:vs_fourth1')?.fallbackReason, 'daily_limit');

  assert.deepEqual(parseCallSummaryJson('```json\n{"summary":"聊了旅行","openThread":"查机票","moodDelta":99}\n```'), {
    summary: '聊了旅行', openThread: '查机票', moodDelta: 8,
  });
});

test('daily context skips <5m same-session events and proactive contact consumes at most 1 openThread only on confirmed delivery', async t => {
  const f = await makeFixture(t);
  f.policy.configure({idleMinutes: 0, cooldownMinutes: 0});

  f.lifeEvents.record({
    id: 'painting:p1',
    at: f.now() - 2 * 60 * 1000, // 2m ago in clawchat:s1
    kind: 'painting',
    visibility: 'private_only',
    summary: '一起画了海边夕阳',
    sessionKey: 'clawchat:s1',
  });
  f.lifeEvents.record({
    id: 'call:c1',
    at: f.now() - 10 * 60 * 1000, // 10m ago
    kind: 'call',
    visibility: 'private_only',
    summary: '昨晚深度通话聊了散心计划',
    openThread: '周六去公园散心',
    sessionKey: 'clawchat:s1',
  });
  f.lifeEvents.record({
    id: 'call:c2',
    at: f.now() - 30 * 60 * 1000, // 30m ago (older openThread)
    kind: 'call',
    visibility: 'private_only',
    summary: '早些时候聊了电影',
    openThread: '看新上映的动画电影',
    sessionKey: 'clawchat:s1',
  });

  // Same session skips 2m-ago painting, includes 10m-ago call
  const sameSessionCtx = f.lifeEvents.formatDailyContext({now: f.now(), sessionKey: 'clawchat:s1'});
  assert.ok(!sameSessionCtx.includes('海边夕阳'), 'Same-session <5m event skipped');
  assert.ok(sameSessionCtx.includes('散心计划'), 'Older event included');
  assert.ok(sameSessionCtx.includes('严禁主动关联或提起'));

  // Different session (e.g. QQ private) sees the 2m-ago painting immediately
  const otherSessionCtx = f.lifeEvents.formatDailyContext({now: f.now(), sessionKey: 'private:owner-1'});
  assert.ok(otherSessionCtx.includes('海边夕阳'));

  // Proactive contact selects ONLY 1 newest unconsumed openThread (call:c1)
  const discovery = createBiliDiscovery({
    policy: f.policy,
    activities: {discoveryHistory: () => ({count: 0, items: []})},
    lifeEvents: f.lifeEvents,
    now: f.now,
  });
  const prep1 = discovery.prepareContactPrompt('主动问候');
  assert.equal(prep1.cueEventId, 'call:c1');
  assert.ok(prep1.prompt.includes('周六去公园散心'));

  // Queuing + suppressing as [沉默] must NOT consume the cue
  const jobSuppressed = f.policy.queueContact(prep1.prompt, {cueEventId: prep1.cueEventId});
  f.policy.accept(jobSuppressed.id, 's1', 'in-1');
  f.policy.finish(['in-1'], {text: '[沉默]', completed: true});
  assert.equal(f.lifeEvents.get('call:c1')?.proactiveMentionedAt, undefined);

  // Confirmed delivery marks call:c1 consumed; next proactive turn advances to call:c2
  f.lifeEvents.markProactiveMentioned('call:c1', f.now());
  const prep2 = discovery.prepareContactPrompt('次日问候');
  assert.equal(prep2.cueEventId, 'call:c2');
  assert.ok(prep2.prompt.includes('看新上映的动画电影'));

  // Consuming call:c2 leaves no unconsumed cue
  f.lifeEvents.markProactiveMentioned('call:c2', f.now());
  const prep3 = discovery.prepareContactPrompt('第三天问候');
  assert.equal(prep3.cueEventId, null);
});

test('per-task quotas prevent starvation on busy days, smoothly upgrade legacy limit=5, and honor limit=0 & paused=true', async t => {
  // Legacy instance.json with maxDailyBackgroundModelCalls: 5 smoothly upgrades to per-task + 20 ceiling
  const f = await makeFixture(t, {limit: 5});
  f.policy.configure({idleMinutes: 0, cooldownMinutes: 0, interests: ['音乐']});
  assert.equal(f.policy.status().dailyModelRequestLimit, 20);
  assert.equal(f.policy.status().perTaskLimits.call_summary, 3);
  assert.equal(f.policy.status().perTaskLimits.reply_notice, 6);

  // 1) Browse 1 round (2 model calls)
  const browse = await f.policy.tick({dispatch: job => { f.policy.accept(job.id, 's-b', 'in-b'); return true; }});
  f.policy.settle(f.policy.reserve(browse.jobId), {complete: true});
  f.policy.settle(f.policy.reserve(browse.jobId), {complete: true});
  assert.throws(() => f.policy.reserve(browse.jobId), /daily-browse-limit/);
  f.policy.finish(['in-b'], {text: '看了音乐视频', completed: true});
  f.policy.delivery(browse.jobId, {begin: true});
  f.policy.delivery(browse.jobId, {confirmed: true});

  // 2) Contact (2 calls) + Notice (3 calls) + Call summary (3 calls) = 10 total calls already!
  const contact = f.policy.queueContact('主动打招呼');
  f.policy.accept(contact.id, 's-c', 'in-c');
  f.policy.settle(f.policy.reserve(contact.id), {complete: true});
  f.policy.finish(['in-c'], {text: '晚上好呀', completed: true});
  f.policy.delivery(contact.id, {begin: true});
  f.policy.delivery(contact.id, {confirmed: true});

  for (let i = 0; i < 3; i++) f.policy.settle(f.policy.reserveNotice(), {complete: true});
  for (let i = 0; i < 3; i++) f.policy.settle(f.policy.reserveCallSummary('vs_' + i), {complete: true});
  assert.equal(f.policy.callSummaryReason(), 'daily-call-summary-limit');

  // 3) At 21:45 Asia/Shanghai (13:45Z, past evening diary jitter), BOTH memory (1) and diary (1) STILL pass!
  f.setTime('2026-12-07T13:45:00Z');
  assert.equal(f.policy.maintenanceReason('memory'), null);
  const memCtx = {kind: 'memory', runId: 'mem-1', allowed: () => true};
  await Array.fromAsync(budgetedStream(f.policy, {messages: []}, async function*() { yield {type: 'finish'}; }, memCtx));
  assert.equal(f.policy.maintenanceReason('memory'), 'daily-memory-limit');

  const diary = await f.policy.tick({hasDiarySources: () => true, dispatch: job => { f.policy.accept(job.id, 's-d', 'in-d'); return true; }});
  assert.equal(f.policy.getJob(diary.jobId).kind, 'diary');
  f.policy.settle(f.policy.reserve(diary.jobId), {complete: true});
  assert.throws(() => f.policy.reserve(diary.jobId), /daily-diary-limit/);

  const usage = f.policy.status().usage;
  assert.equal(usage.byKind.browse, 2);
  assert.equal(usage.byKind.contact, 1);
  assert.equal(usage.byKind.reply_notice, 3);
  assert.equal(usage.byKind.call_summary, 3);
  assert.equal(usage.byKind.memory, 1);
  assert.equal(usage.byKind.diary, 1);
  assert.equal(usage.modelRequests, 11);

  // 4) paused = true blocks ALL 7 kinds including call_summary
  f.policy.configure({paused: true});
  assert.equal(f.policy.callSummaryReason(), 'paused');
  assert.equal(f.policy.maintenanceReason('reply_notice'), 'paused');

  // 5) Explicit maxDailyBackgroundModelCalls = 0 strictly disables all 7 kinds including call_summary
  const zero = await makeFixture(t, {limit: 0});
  assert.equal(zero.policy.callSummaryReason(), 'background-model-disabled');
  assert.equal(zero.policy.maintenanceReason('memory'), 'background-model-disabled');
});

test('activities writer records public_safe bili event and non-owner / group contexts receive zero life events', async t => {
  const f = await makeFixture(t);
  const {createActivities} = await import('../src/activities.mjs');
  const activities = createActivities(f.options, f.route, {
    now: f.now,
    lifeEvents: f.lifeEvents,
    reader: async () => ({
      ok: true,
      read: {
        info: {bvid: 'BV1xx411c7mD', title: '深夜日式拉面做法', author: '厨师', page: 1},
        digest: '熬猪骨汤底配溏心蛋',
        subtitle: '',
        comments: [],
        coverage: {comments: false, vision: false},
      },
    }),
  });
  const ran = await activities.run({link: 'https://www.bilibili.com/video/BV1xx411c7mD', sessionId: 's-bili', requestId: 'req-bili-1'});
  assert.equal(ran.ok, true);
  const items = f.lifeEvents.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'bili');
  assert.equal(items[0].visibility, 'public_safe');
  assert.ok(items[0].summary.includes('深夜日式拉面做法'));

  // Simulate companion-management context gate: strictly owner private only
  const ownerId = '10001';
  const gate = chat => (chat?.kind !== 'private' || String(chat.userId) !== ownerId)
    ? ''
    : f.lifeEvents.formatDailyContext({now: f.now() + 10 * 60 * 1000, sessionKey: chat.chatId});
  assert.equal(gate({kind: 'group', userId: ownerId, chatId: 'group:999'}), '', 'QQ group gets 0 injection');
  assert.equal(gate({kind: 'private', userId: '20002', chatId: 'private:20002'}), '', 'Non-owner DM gets 0 injection');
  assert.ok(gate({kind: 'private', userId: ownerId, chatId: 'private:10001'}).includes('深夜日式拉面做法'), 'Owner private DM receives daily context');
});

test('phase2: multi-source private diary, mild-redacted public preview, private-only call block, and Bili cross-modal keywords', async t => {
  const f = await makeFixture(t);
  const {createDiary} = await import('../src/diary.mjs');
  const {createDiaryPublisher} = await import('../src/diary-publisher.mjs');
  const emptyActivities = {diarySources: () => [], discoveryHistory: () => ({count: 0, items: []})};

  let composedInputs = [];
  const diary = createDiary(f.options, f.route, {
    activities: emptyActivities,
    lifeEvents: f.lifeEvents,
    now: f.now,
    compose: async input => {
      composedInputs.push(input);
      return {text: '今天一起完成了一些很开心的事，记在私人日记里。'};
    },
  });
  const publisher = createDiaryPublisher(f.options, f.route, {
    diary,
    now: f.now,
    getQzone: () => ({
      config: () => ({enabled: true, dryRun: false, qzone: {audience: {visibility: 'friends'}}}),
      connected: () => true,
    }),
  });

  // 1) Short call + call_invite alone do NOT trigger a diary
  const day1 = '2026-12-05';
  const day1At = Date.parse('2026-12-05T06:00:00Z');
  f.lifeEvents.record({id: 'call:short-1', at: day1At, kind: 'call', visibility: 'private_only', summary: '10秒短通话', deep: false});
  f.lifeEvents.record({id: 'call-invite:inv-1', at: day1At + 1000, kind: 'call_invite', visibility: 'private_only', summary: '约电话超时未接'});
  const emptyRes = await diary.write({date: day1, requestId: 'req-day1'});
  assert.equal(emptyRes.state, 'empty', 'Short calls and call invites must not fabricate a diary');

  // 2) Deep call ONLY -> private diary succeeds, public preview strictly refuses (private-only)
  const day2 = '2026-12-06';
  const day2At = Date.parse('2026-12-06T08:00:00Z');
  f.lifeEvents.record({id: 'call:deep-1', at: day2At, kind: 'call', visibility: 'private_only', summary: '主人倾诉在某某科技加班委屈', openThread: '周六去海边散心', deep: true, summaryState: 'summarized'});
  const callOnlyDiary = await diary.write({date: day2, requestId: 'req-day2'});
  assert.equal(callOnlyDiary.ok, true);
  assert.equal(publisher.preview(day2).state, 'private-only');
  assert.equal(publisher.qq.preview(day2, 'friends').state, 'private-only');

  // 3) Song + Painting + Deep Call on today -> private diary gets all 3, public preview gets ONLY fixed redacted sentence (0 titles/prompts/call text)
  const day3 = '2026-12-07';
  f.lifeEvents.record({id: 'song:s-secret', at: f.now() - 3600e3, kind: 'song', visibility: 'private_only', summary: '一起写了歌《秘密情歌CANARY》（民谣）'});
  f.lifeEvents.record({id: 'painting:p-secret', at: f.now() - 1800e3, kind: 'painting', visibility: 'private_only', summary: '一起画了图：秘密画作CANARY海边夕阳'});
  f.lifeEvents.record({id: 'call:c-secret', at: f.now() - 900e3, kind: 'call', visibility: 'private_only', summary: '私密通话CANARY聊公司裁员', deep: true, summaryState: 'summarized'});
  const richDiary = await diary.write({date: day3, requestId: 'req-day3'});
  assert.equal(richDiary.ok, true);
  assert.equal(composedInputs.at(-1).sources.length, 3);

  const ccPrev = publisher.preview(day3);
  assert.equal(ccPrev.ok, true);
  assert.ok(ccPrev.text.includes('今天还画了画、写了首新歌，心情挺不错的。'));
  assert.ok(!ccPrev.text.includes('CANARY'), 'No private song title, painting prompt, or call detail may leak into ClawChat moment preview');
  assert.ok(!ccPrev.text.includes('裁员'));

  const qqPrev = publisher.qq.preview(day3, 'friends');
  assert.equal(qqPrev.ok, true);
  assert.ok(qqPrev.text.includes('今天还画了画、写了首新歌，心情挺不错的。'));
  assert.ok(!qqPrev.text.includes('CANARY'), 'No private details may leak into QQ Qzone preview');

  // 4) Bili cross-modal keywords planner receives 7-day substantial clues + privacy redline, excludes short calls & call_invite
  const discovery = createBiliDiscovery({policy: f.policy, activities: emptyActivities, lifeEvents: f.lifeEvents, now: f.now});
  let capturedPrompt = '';
  const kws = await discovery.keywords(async p => {
    capturedPrompt = p;
    return JSON.stringify([{keyword: '民谣吉他指弹', topic: '民谣', mode: 'familiar'}]);
  });
  assert.deepEqual(kws, ['民谣吉他指弹']);
  assert.ok(capturedPrompt.includes('隐私脱敏硬规'));
  assert.ok(capturedPrompt.includes('海边夕阳'));
  assert.ok(!capturedPrompt.includes('10秒短通话'), 'Short call excluded from Bili clues');
  assert.ok(!capturedPrompt.includes('约电话超时未接'), 'Call invite excluded from Bili clues');
});


