import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeOwnerName, readOwnerName, addressingContextPrompt, createAddressingTool } from '../src/addressing.mjs';
import { createSpeakUpAdapter } from '../src/speakup-adapter.mjs';
import { createCompanionPolicy } from '../src/companion-policy.mjs';
import { writeState } from '../src/state.mjs';
import { fixtureDirectory, boot, input } from './host-helper.mjs';
import { linkedFixture, until, call as qqCall } from './native-qq-helper.mjs';

const ownerCtx = (kind = 'user', extra = {}) => ({
  agent: {
    session: {
      seq: 0,
      eventAt: () => ({ type: 'user/message', data: { source: { kind, ...extra } } }),
    },
  },
});

test('US-002: normalizeOwnerName trims quotes/whitespace and validates length and control chars', () => {
  assert.equal(normalizeOwnerName('  阿白  '), '阿白');
  assert.equal(normalizeOwnerName('“小陈”'), '小陈');
  assert.equal(normalizeOwnerName('「Alex」'), 'Alex');
  assert.equal(normalizeOwnerName("'Bob'"), 'Bob');
  assert.equal(normalizeOwnerName('一'.repeat(20)), '一'.repeat(20));
  assert.throws(() => normalizeOwnerName(''), /1–20/);
  assert.throws(() => normalizeOwnerName('   '), /1–20/);
  assert.throws(() => normalizeOwnerName('“”'), /1–20/);
  assert.throws(() => normalizeOwnerName('一'.repeat(21)), /1–20/);
  assert.throws(() => normalizeOwnerName('阿白\n主人'), /换行|控制/);
  assert.throws(() => normalizeOwnerName('阿白\u0007'), /换行|控制/);
});

test('US-002: createAddressingTool enforces auth, persists ownerName, refreshes greeting and triggers callback', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-addressing-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let cfg = { ownerName: '' };
  const named = [];
  const options = { instanceId: 'addr-test', dataDir, cwd: dataDir };
  const setConfig = next => {
    cfg = { ...next };
    writeState(join(dataDir, 'aurabot/config.json'), cfg);
    return cfg;
  };
  writeState(join(dataDir, 'aurabot/config.json'), cfg);
  const addressing = createAddressingTool(options, {
    getConfig: () => cfg,
    setConfig,
    getPersona: () => ({ id: 'dafeiyu-original', name: '鲸鱼娘', body: '我是鲸鱼娘。' }),
    onNameSet: name => named.push(name),
  });
  const tool = addressing.tool();

  assert.equal(readOwnerName(() => cfg), '');
  assert.deepEqual(await tool.execute({ action: 'get' }, ownerCtx('user')), {
    ok: true, ownerName: '', hasCustomName: false, effectiveFrom: 'immediate',
  });

  const setRes = await tool.execute({ action: 'set', name: '“阿白”' }, ownerCtx('user'));
  assert.equal(setRes.ok, true);
  assert.equal(setRes.ownerName, '阿白');
  assert.equal(cfg.ownerName, '阿白');
  assert.deepEqual(named, ['阿白']);
  assert.match(readFileSync(join(dataDir, 'clawchat/greeting.md'), 'utf8'), /主人已设置的称呼：“阿白”/);

  // Explicit clear via action='clear'
  const clearRes = await tool.execute({ action: 'clear' }, ownerCtx('user'));
  assert.equal(clearRes.ok, true);
  assert.equal(clearRes.ownerName, '');
  assert.equal(cfg.ownerName, '');
  assert.doesNotMatch(readFileSync(join(dataDir, 'clawchat/greeting.md'), 'utf8'), /主人已设置的称呼：“阿白”/);

  // Clear via set with '你' signal
  await tool.execute({ action: 'set', name: '船长' }, ownerCtx('user'));
  const resetViaSet = await tool.execute({ action: 'set', name: '你' }, ownerCtx('user'));
  assert.equal(resetViaSet.ownerName, '');
  assert.equal(cfg.ownerName, '');

  // Auth rejections: schedule, QQ group, QQ guest, QQ background task
  const schedBlocked = await tool.execute({ action: 'set', name: '黑客' }, ownerCtx('schedule'));
  assert.equal(schedBlocked.ok, false);
  assert.match(schedBlocked.message, /后台|手动/);
  const groupBlocked = await tool.execute({ action: 'set', name: '群友' }, ownerCtx('aurabot', { speaker: { role: 'owner', chat: 'group' } }));
  assert.equal(groupBlocked.ok, false);
  assert.match(groupBlocked.message, /私聊/);
  const guestBlocked = await tool.execute({ action: 'set', name: '路人' }, ownerCtx('aurabot', { speaker: { role: 'guest', chat: 'private' } }));
  assert.equal(guestBlocked.ok, false);
  assert.match(guestBlocked.message, /主人/);
  const bgBlocked = await tool.execute({ action: 'set', name: '任务' }, ownerCtx('aurabot', { taskId: 'whalenest-job-1', speaker: { role: 'owner', chat: 'private' } }));
  assert.equal(bgBlocked.ok, false);
  assert.match(bgBlocked.message, /后台/);
  assert.equal(cfg.ownerName, '');

  // QQ owner private turn is allowed
  const qqSet = await tool.execute({ action: 'set', name: '小鲸鱼搭档' }, ownerCtx('aurabot', { speaker: { role: 'owner', chat: 'private' } }));
  assert.equal(qqSet.ownerName, '小鲸鱼搭档');
  assert.equal(cfg.ownerName, '小鲸鱼搭档');
});

test('US-002: addressingContextPrompt isolates private ownerName in QQ groups and forbids default 主人 when unset', () => {
  const emptyPrivate = addressingContextPrompt({ ownerName: '', kind: 'private', owner: true });
  assert.match(emptyPrivate, /自然称呼对方为「你」/);
  assert.match(emptyPrivate, /严禁擅自叫「主人」/);
  assert.match(emptyPrivate, /companion_addressing/);

  const namedPrivate = addressingContextPrompt({ ownerName: '阿白', kind: 'private', owner: true });
  assert.match(namedPrivate, /阿白/);
  assert.match(namedPrivate, /「你」交替/);

  const groupPrompt = addressingContextPrompt({ ownerName: '宝贝阿白', kind: 'group', owner: false });
  assert.match(groupPrompt, /严禁在群里喊出私聊约定的专属称呼/);
  assert.equal(groupPrompt.includes('宝贝阿白'), false, 'Group prompt must never leak the private ownerName');

  const guestPrivate = addressingContextPrompt({ ownerName: '宝贝阿白', kind: 'private', owner: false });
  assert.equal(guestPrivate.includes('宝贝阿白'), false, 'Guest prompt must never leak the private ownerName');
});

test('US-002: silent icebreak prompt has zero hardcoded 主人 when ownerName is empty', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-icebreak-addr-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let at = Date.parse('2026-12-07T17:00:00Z');
  const cc = { channel: 'clawchat', account: 'agent', sender: 'alice', kind: 'private', conversation: 'dm' };
  const options = { instanceId: 'ice-empty-owner', dataDir, owners: [cc], clawchat: { firstBinding: true, route: cc } };
  const now = () => at;
  const policy = createCompanionPolicy(options, cc, { now });
  const dispatched = [];
  const adapter = createSpeakUpAdapter({}, options, {
    policy, now, random: () => 0.99,
    getConfig: () => ({ enabled: false, ownerQQ: '1', ownerName: '', speakUp: { minIntervalMinutes: 60, maxIntervalMinutes: 180 } }),
    getNative: () => ({}),
    dispatch: job => { dispatched.push(job); policy.accept(job.id, 'cc', 'ice-empty-1'); return true; },
  });
  t.after(() => adapter.dispose());
  const speakup = adapter.wrapModule().setup({ config: () => ({}), core: { mutes: { muted: () => false } }, log: { info() {} }, use: () => null, every() {}, route() {} });
  const offsets = policy.status().todayOffsets;
  at = Date.parse('2026-12-08T01:00:00Z') + offsets.contact * 60_000;
  await speakup.tick();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].prompt.includes('主人'), false, 'Silent icebreak must not hardcode 主人 when ownerName is empty');
});

test('US-002 native: fresh instance starts with empty ownerName, persists across restart, preserves legacy ownerName, and blocks unauthorized callers', { timeout: 60000 }, async t => {
  const call = (name, args) => 'FOUNDATION_TOOL ' + JSON.stringify({ name, args });
  const directory = await fixtureDirectory();
  let host = await boot(directory);
  t.after(() => host?.close());

  const cfgPath = join(directory.options.dataDir, 'aurabot/config.json');
  assert.equal(JSON.parse(await readFile(cfgPath, 'utf8')).ownerName, '', 'Fresh instance must initialize empty ownerName');

  await host.request('receive', { input: input('addr-set', call('companion_addressing', { action: 'set', name: '船长' })) });
  assert.equal(JSON.parse(await readFile(cfgPath, 'utf8')).ownerName, '船长');

  // Stranger and schedule cannot overwrite ownerName
  await host.request('receive', { input: input('addr-stranger', call('companion_addressing', { action: 'set', name: '陌生人' }), { sender: 'bob', conversation: 'dm-bob' }) });
  await host.request('receive', { input: { ...input('addr-schedule', call('companion_addressing', { action: 'set', name: '定时任务' })), source: 'schedule' } });
  assert.equal(JSON.parse(await readFile(cfgPath, 'utf8')).ownerName, '船长');

  // Next turn prompt sees the updated ownerName
  await host.request('receive', { input: input('addr-check', '今天天气不错') });
  const traceRows = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const lastCtx = JSON.stringify(traceRows.at(-1).messages.filter(m => m.source?.kind === 'runtime-context'));
  assert.match(lastCtx, /称呼对方为「船长」/);

  // Restart preserves existing ownerName (same path as legacy instances)
  await host.close();
  host = await boot(directory);
  assert.equal(JSON.parse(await readFile(cfgPath, 'utf8')).ownerName, '船长');

  // Clear restores empty ownerName
  await host.request('receive', { input: input('addr-clear', call('companion_addressing', { action: 'clear' })) });
  assert.equal(JSON.parse(await readFile(cfgPath, 'utf8')).ownerName, '');
});

test('US-002 native QQ: owner private chat can set ownerName and QQ group isolates private ownerName', { timeout: 90000 }, async t => {
  const f = await linkedFixture(t, { nativeModules: true, loginDelayMs: 0 });
  const { mock, directory, data } = f;
  const sentPrivate = () => mock.calls.filter(c => c.action === 'send_private_msg');
  const sentGroup = () => mock.calls.filter(c => c.action === 'send_group_msg');
  let msgId = 7100;

  await until(() => mock.calls.some(c => c.action === 'get_login_info'));
  // Whitelist group 30000001 and set secret ownerName via QQ owner private chat
  const n0 = sentPrivate().length;
  mock.push({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    self_id: 20000002, user_id: 10000001, message_id: ++msgId, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '运维自测：加群白名单' + qqCall('qq_whitelist', { action: 'add', kind: 'group', id: '30000001' }) } }],
    sender: { user_id: 10000001, nickname: '原昵称' },
  });
  await until(() => sentPrivate().length > n0);

  const n1 = sentPrivate().length;
  mock.push({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    self_id: 20000002, user_id: 10000001, message_id: ++msgId, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '以后叫我秘密昵称阿白吧' + qqCall('companion_addressing', { action: 'set', name: '秘密昵称阿白' }) } }],
    sender: { user_id: 10000001, nickname: '原昵称' },
  });
  await until(() => sentPrivate().length > n1);
  assert.equal(JSON.parse(await readFile(join(data, 'config.json'), 'utf8')).ownerName, '秘密昵称阿白');

  // Now send a group message mentioning the bot -> group prompt MUST inject anti-embarrassment isolation and NOT expose companion_addressing
  const g0 = sentGroup().length;
  mock.push({
    post_type: 'message', message_type: 'group',
    self_id: 20000002, user_id: 10000001, group_id: 30000001, message_id: ++msgId, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'at', data: { qq: '20000002' } }, { type: 'text', data: { text: '群里打个招呼' } }],
    sender: { user_id: 10000001, nickname: '群名片老白', role: 'member' },
  });
  await until(() => sentGroup().length > g0);

  const trace = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const groupReq = trace.at(-1);
  const groupRuntimeCtx = JSON.stringify(groupReq.messages.filter(m => m.source?.kind === 'runtime-context'));
  assert.match(groupRuntimeCtx, /严禁在群里喊出私聊约定的专属称呼/);
  assert.equal(groupRuntimeCtx.includes('秘密昵称阿白'), false, 'QQ group runtime context must not leak private ownerName');
  assert.equal(groupReq.tools.some(tool => tool.name === 'companion_addressing'), false, 'QQ group must not expose companion_addressing');
});
