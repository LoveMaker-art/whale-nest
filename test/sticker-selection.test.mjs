import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { normalize } from '../vendor/aurabot/src/core/config.js';
import { createExpressionSettings } from '../src/expression-settings.mjs';
import { blocksAutomaticSticker, createStickerSelection, createStickerFrameFilter, stickerDirections } from '../src/sticker-selection.mjs';
import { createExpressions } from '../src/expressions.mjs';
import { apply as applyAurabotHost } from '../src/aurabot-host.generated.mjs';
import { createFakeDsh } from '../vendor/aurabot/test/helpers/fake-dsh.js';
import { callEntryPrompt } from '../src/companion.mjs';

test('Stage 1 US-004: sticker guidance omits 大肥鱼 and maps 自己 transparently to internal 大肥鱼自己 across the 100-sticker catalog', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whalenest-sticker-sel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stickerDir = join(dataDir, 'aurabot/stickers');
  await mkdir(stickerDir, { recursive: true });
  await writeFile(join(stickerDir, 'fixture.png'), 'fixture');
  const old = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => {
    if (old === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = old;
  });

  // Internal direction contract stays unchanged for catalog and existing user libraries
  assert.deepEqual(stickerDirections, ['大肥鱼自己', '给对方', '一起', '围观']);

  // Build store from the real 100-sticker preset catalog manifest
  const catalogPath = fileURLToPath(new URL('../deploy/stickers/catalog.json', import.meta.url));
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(catalog.items.length, 100);
  const items = catalog.items.map((entry, idx) => ({
    md5: String(idx).padStart(3, '0') + '-' + entry.media.sha256.slice(0, 8),
    name: entry.name,
    file: 'fixture.png',
    tags: [...new Set([...entry.tags, entry.direction])],
  }));
  const store = { library: () => ({ items }) };

  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const options = { instanceId: 'sticker-sel', dataDir, cwd: root, owners: [route], clawchat: { route }, expressions: { enabled: true, stickerChance: 1 } };
  const cfg = normalize({ stickers: { enabled: true, autoEnabled: true, autoChance: 1, caption: false }, dryRun: true });
  const settings = createExpressionSettings(options, cfg);
  const policy = { status: () => ({ settings: { paused: false } }) };
  const selection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy,
    mood: () => ({ sticker: 1 }),
    store: () => store,
    random: () => 0,
  });

  // 1. Prompt guidance injected to model must NOT contain 大肥鱼 and must advertise 自己
  selection.prepare('s1', 1, ['上班摸会儿鱼']);
  const promptGuide = selection.guide('s1');
  assert.match(promptGuide, /表达方向为自己、给对方、一起或围观/);
  assert.equal(promptGuide.includes('大肥鱼'), false, 'Sticker prompt guidance must not expose 大肥鱼 to the model');

  // 2. Frame filter parses both new 自己 and legacy 大肥鱼自己 into internal direction 大肥鱼自己
  const filterNew = createStickerFrameFilter();
  const visibleNew = filterNew.push('摸鱼中<whalenest-sticker>熟人玩笑|摸鱼|自己</whalenest-sticker>') + filterNew.finish();
  assert.equal(visibleNew, '摸鱼中');
  assert.deepEqual(filterNew.decisions, [{ scene: '熟人玩笑', topics: ['摸鱼'], direction: '大肥鱼自己' }]);

  const filterLegacy = createStickerFrameFilter();
  const visibleLegacy = filterLegacy.push('摸鱼中<whalenest-sticker>熟人玩笑|摸鱼|大肥鱼自己</whalenest-sticker>') + filterLegacy.finish();
  assert.equal(visibleLegacy, '摸鱼中');
  assert.deepEqual(filterLegacy.decisions, [{ scene: '熟人玩笑', topics: ['摸鱼'], direction: '大肥鱼自己' }]);

  // 2b. Preceding blank lines before <whalenest-sticker> and trailing blank lines are stripped cleanly across chunk boundaries
  const filterBlank = createStickerFrameFilter();
  const visibleBlank = filterBlank.push('第一行\n第二行') + filterBlank.push('\n\n') + filterBlank.push('<whalenest-sticker>熟人玩笑|摸鱼|自己</whalenest-sticker>\n') + filterBlank.finish();
  assert.equal(visibleBlank, '第一行\n第二行');
  assert.deepEqual(filterBlank.decisions, [{ scene: '熟人玩笑', topics: ['摸鱼'], direction: '大肥鱼自己' }]);

  const filterTrailingNl = createStickerFrameFilter();
  assert.equal(filterTrailingNl.push('第一行\n第二行\n\n') + filterTrailingNl.finish(), '第一行\n第二行');

  // 3. End-to-end stream + pick matches the 100-sticker preset catalog for both formats
  for (const [turn, dirToken] of [[2, '自己'], [3, '大肥鱼自己']]) {
    selection.prepare('s1', turn, ['上班好累想摸鱼']);
    const chunks = await Array.fromAsync(selection.stream({ sessionId: 's1' }, async function* () {
      yield { type: 'text-delta', index: 0, text: `本鱼批准你摸鱼<whalenest-sticker>熟人玩笑|摸鱼|${dirToken}</whalenest-sticker>` };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }));
    assert.equal(chunks.map(c => c.text ?? '').join(''), '本鱼批准你摸鱼');
    const decision = selection.scene('s1', turn);
    assert.deepEqual(decision, { scene: '熟人玩笑', topics: ['摸鱼'], direction: '大肥鱼自己' });
    const picked = selection.pick(route, decision, store);
    assert.ok(picked, `Expected preset catalog match for direction token "${dirToken}"`);
    assert.equal(picked.name, '摸鱼');
    assert.ok(picked.tags.includes('大肥鱼自己'));
  }
});

test('blocksAutomaticSticker blocks realtime call and explicit song confirmation intents while allowing negations and ordinary chat', async t => {
  // Call intents -> MUST block automatic sticker
  for (const input of [
    '我们打个电话吧',
    '来连麦',
    '打个语音电话',
    '打电话吧',
    '通个话',
    '一起语音通话',
    '开通话吧',
    '打语音聊会儿',
    '不要聊工作了，我们打个电话吧',
    '不要聊工作了, 我们打个电话吧',
    '不忙了吧? 我们打个电话吧',
    '别打电话, 打个语音电话吧',
  ]) {
    assert.equal(blocksAutomaticSticker(input), true, `Expected call intent to block automatic sticker: ${input}`);
  }

  // Explicit song generation / confirmation intents -> MUST block automatic sticker
  for (const input of [
    '唱吧',
    '好呀，直接唱吧',
    '帮我写一首歌',
    '给我唱首歌',
    '开始生歌吧',
    '生成这首歌',
    '〔旋律:m1:graft〕唱出来',
  ]) {
    assert.equal(blocksAutomaticSticker(input), true, `Expected song intent to block automatic sticker: ${input}`);
  }

  // Negated call/song intents & ordinary chat -> MUST NOT block automatic sticker
  for (const input of [
    '别打电话',
    '不要打电话',
    '不想打电话',
    '不想打语音电话',
    '不要连麦',
    '别开通话',
    '别打电话! 今天不想聊',
    '别打电话? 好的不打',
    '别唱吧',
    '不要写歌',
    '普通话讲得真标准',
    '今天天气真不错呀',
    '上班摸会儿鱼',
    '帮我搜索一下音乐',
  ]) {
    assert.equal(blocksAutomaticSticker(input), false, `Expected non-blocking input to allow automatic sticker: ${input}`);
  }

  // Guidance must explicitly prevent skipping tools and instruct skipping sticker on call/song links
  const root = await mkdtemp(join(tmpdir(), 'whalenest-sticker-guide-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const options = { instanceId: 'guide-check', dataDir: root, cwd: root, owners: [route], clawchat: { route }, expressions: { enabled: true, stickerChance: 1 } };
  const cfg = normalize({ stickers: { enabled: true, autoEnabled: true, autoChance: 1, caption: false }, dryRun: true });
  const settings = createExpressionSettings(options, cfg);
  const selection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy: { status: () => ({ settings: { paused: false } }) },
    mood: () => ({ sticker: 1 }),
    random: () => 0,
  });
  selection.prepare('s-guide', 1, ['今天好开心']);
  const guideText = selection.guide('s-guide');
  assert.match(guideText, /需调用工具时先调用工具/);
  assert.match(guideText, /回复含通话或作品链接时输出\s*<whalenest-sticker>跳过<\/whalenest-sticker>/);

  // whalenest-call-entry prompt must forbid fabricating call URLs and require open_realtime_call
  const enabledCallPrompt = callEntryPrompt({ realtime: { enabled: true } });
  assert.match(enabledCallPrompt, /open_realtime_call/);
  assert.match(enabledCallPrompt, /严禁编造或猜写任何通话链接/);
  assert.match(enabledCallPrompt, /clawchat\.app\/call/);
  assert.match(enabledCallPrompt, /原样/);
  assert.match(callEntryPrompt({ realtime: { enabled: true, sessionEnabled: false } }), /实时通话维护中/);
});

test('QQ private/social host rules strip legacy <sticker:标签> and allow <whalenest-sticker> hidden tag', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whalenest-host-rules-'));
  const prev = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(root, 'aurabot');
  const fake = createFakeDsh({ brain: async () => '' });
  t.after(async () => {
    fake.dispose();
    if (prev === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prev;
    await rm(root, { recursive: true, force: true });
  });

  const cfg = normalize({
    enabled: false,
    dryRun: true,
    ownerQQ: '10000001',
    botQQ: '20000002',
    workspaceDir: root,
    stickers: { enabled: true, autoEnabled: true, autoChance: 1, faces: false },
    song: { enabled: true },
  });
  applyAurabotHost(fake.ctx, { config: cfg, builtins: [] });

  const expectedSentence = '你的整段回复会被直接发到 QQ。只写你要说的话本身，不要写「回复：」之类的前缀，不要用 Markdown。（若本轮上下文抽中自动配表情，须按要求在正文最后另起一行附带隐藏标签 <whalenest-sticker>...</whalenest-sticker>，系统会自动剥离不会发成文字）';
  for (const name of ['aurabot_rules_private', 'aurabot_rules_social']) {
    const rendered = fake.variables.get(name)?.();
    assert.ok(rendered, `${name} variable must be registered`);
    assert.equal(rendered.includes('<sticker:标签>'), false, `${name} must strip legacy <sticker:标签> rule`);
    assert.equal(rendered.includes('qq_song_cover'), false, `${name} must strip qq_song_cover rule`);
    assert.ok(rendered.includes(expectedSentence), `${name} must include <whalenest-sticker> allowance after direct-reply rule`);
  }
  assert.equal(fake.variables.get('aurabot_rules_social')?.().includes('qq_edit_sticker'), false, 'social rules must still strip qq_edit_sticker');
});

test('100-sticker catalog guide direction hints, compound/substring primary matching, tier-2 direction fallback, and strict guardrails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whalenest-sticker-tdd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stickerDir = join(dataDir, 'aurabot/stickers');
  await mkdir(stickerDir, { recursive: true });
  await writeFile(join(stickerDir, 'fixture.png'), 'fixture');
  const prev = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => {
    if (prev === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prev;
  });

  const catalogPath = fileURLToPath(new URL('../deploy/stickers/catalog.json', import.meta.url));
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  const items = catalog.items.map((entry, idx) => ({
    md5: String(idx).padStart(3, '0') + '-' + entry.media.sha256.slice(0, 8),
    name: entry.name,
    file: 'fixture.png',
    tags: [...new Set([...entry.tags, entry.direction])],
  }));
  const store = { library: () => ({ items }) };
  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const qqRoute = { channel: 'qq', account: '20000002', conversation: 'private:10000001' };
  const options = { instanceId: 'sticker-tdd', dataDir, cwd: root, owners: [route], clawchat: { route }, expressions: { enabled: true, stickerChance: 1 } };
  const cfg = normalize({ botQQ: '20000002', stickers: { enabled: true, autoEnabled: true, autoChance: 1, caption: false }, dryRun: true });
  const settings = createExpressionSettings(options, cfg);
  const policy = { status: () => ({ settings: { paused: false } }) };
  const selection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy,
    mood: () => ({ sticker: 1 }),
    store: () => store,
    random: () => 0,
  });

  // 1. guide() annotates each scene with available directions (mapping 大肥鱼自己 -> 自己) and warns against inventing compound words
  selection.prepare('g1', 1, ['晚安呀']);
  const guideText = selection.guide('g1');
  assert.equal(guideText.includes('大肥鱼'), false, 'guide() must never expose 大肥鱼');
  assert.match(guideText, /表达方向为自己、给对方、一起或围观/);
  assert.match(guideText, /回复含通话或作品链接时输出\s*<whalenest-sticker>跳过<\/whalenest-sticker>/);
  assert.match(guideText, /原样.*话题.*勿自造拼词/);
  assert.match(guideText, /音乐：[^\n]*鼓、节拍[^\n]*（方向：自己）/);
  assert.match(guideText, /晚安：[^\n]*（方向：自己\/一起）/);

  // Exact single-item music format check
  const drumSelection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy,
    mood: () => ({ sticker: 1 }),
    store: () => ({ library: () => ({ items: [{ md5: 'drum', name: '鼓', file: 'fixture.png', tags: ['音乐', '鼓', '节拍', '大肥鱼自己'] }] }) }),
    random: () => 0,
  });
  drumSelection.prepare('g-drum', 1, ['打个节拍']);
  assert.match(drumSelection.guide('g-drum'), /音乐：鼓、节拍（方向：自己）/);

  // 2. Real 100-sticker catalog common scenarios (tier-2 direction fallback + compound primary match)
  const parse = frame => {
    const f = createStickerFrameFilter();
    f.push(`好的<whalenest-sticker>${frame}</whalenest-sticker>`);
    f.finish();
    return f.decisions[0] ?? null;
  };
  const expectedHits = [
    ['晚安|钻被窝|给对方', '抱鲸鱼枕头'],
    ['晚安|钻被窝|一起', '抱鲸鱼枕头'],
    ['熟人玩笑|摸鱼|给对方', '摸鱼'],
    ['熟人玩笑|摸鱼划水|给对方', '摸鱼'],
    ['庆祝|完成|给对方', '张开双手欢呼'],
    ['吃喝|饿了|给对方', '扒饭'],
    ['晚安|被窝|给对方', '抱鲸鱼枕头'],
  ];
  for (const [frame, expectedName] of expectedHits) {
    const decision = parse(frame);
    assert.ok(decision, `Expected frame to parse: ${frame}`);
    for (const dest of [route, qqRoute]) {
      const picked = selection.pick(dest, decision, store);
      assert.ok(picked, `Expected pick hit for ${frame} on ${dest.channel}`);
      assert.equal(picked.name, expectedName, `Expected ${expectedName} for ${frame}`);
    }
  }

  // 3. Exact primary beats fuzzy primary; right direction strictly beats wrong direction; usable() keeps strict direction
  const controlledItems = [
    { md5: 'fuzzy-exact-dir', name: '模糊同向', file: 'fixture.png', tags: ['熟人玩笑', '摸鱼', '划水', '大肥鱼自己'] },
    { md5: 'exact-exact-dir', name: '精确同向', file: 'fixture.png', tags: ['熟人玩笑', '摸鱼划水', '大肥鱼自己'] },
    { md5: 'wrong-dir-rich', name: '错向多词', file: 'fixture.png', tags: ['熟人玩笑', '白饭', '自嘲', '蹭饭', '给对方'] },
    { md5: 'right-dir-plain', name: '对向单词', file: 'fixture.png', tags: ['熟人玩笑', '白饭', '大肥鱼自己'] },
    { md5: 'manual-only', name: '不随机图', file: 'fixture.png', tags: ['熟人玩笑', '独家梗', '大肥鱼自己', '不随机'] },
  ];
  const controlledStore = { library: () => ({ items: controlledItems }) };
  assert.equal(
    selection.pick(route, { scene: '熟人玩笑', topics: ['摸鱼划水'], direction: '大肥鱼自己' }, controlledStore)?.md5,
    'exact-exact-dir',
    'Exact primary match must outrank fuzzy/compound match',
  );
  const riceDecision = { scene: '熟人玩笑', topics: ['白饭', '自嘲'], direction: '大肥鱼自己' };
  assert.equal(
    selection.pick(route, riceDecision, controlledStore)?.md5,
    'right-dir-plain',
    'Tier-1 right direction must strictly beat tier-2 wrong direction even with fewer secondary tags',
  );
  assert.equal(
    selection.usable(route, controlledItems[2], riceDecision),
    false,
    'usable() must preserve strict direction check and reject wrong-direction items',
  );

  // 4. Negative cases must still return null (unrelated primary, skip, bad format, NEVER_RANDOM)
  assert.equal(selection.pick(route, { scene: '熟人玩笑', topics: ['火锅', '自嘲'], direction: '大肥鱼自己' }, controlledStore), null);
  assert.equal(selection.pick(route, { scene: '熟人玩笑', topics: ['独家梗'], direction: '给对方' }, controlledStore), null);
  assert.equal(parse('跳过'), null);
  assert.equal(parse('坏格式'), null);
});

test('ClawChat expressions afterReply delivers tier-2 direction-fallback stickers via resolvedScene', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whalenest-expr-after-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stickerDir = join(dataDir, 'aurabot/stickers');
  await mkdir(stickerDir, { recursive: true });
  await writeFile(join(stickerDir, 'fixture.png'), 'fixture');
  const prev = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => {
    if (prev === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prev;
  });

  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const options = { instanceId: 'expr-after', dataDir, cwd: root, owners: [route], clawchat: { route }, expressions: { enabled: true, stickerChance: 1, voiceChance: 0 } };
  const cfg = normalize({ botQQ: '20000002', stickers: { enabled: true, autoEnabled: true, autoChance: 1, caption: false }, voice: { enabled: false, autoChance: 0 }, dryRun: true });
  const settings = createExpressionSettings(options, cfg);
  const policy = { status: () => ({ settings: { paused: false } }) };
  const sleepSticker = { md5: 'sleep-014', name: '抱鲸鱼枕头', file: 'fixture.png', tags: ['晚安', '抱枕', '睡前', '钻被窝', '大肥鱼自己'] };
  let markUsedCount = 0;
  const store = {
    library: () => ({ items: [sleepSticker] }),
    markUsed: () => { markUsedCount++; },
    dispose() {},
  };
  const selection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy,
    mood: () => ({ sticker: 1 }),
    store: () => store,
    random: () => 0,
  });

  const sent = [];
  const expressions = await createExpressions(
    { sessions: { flush: async () => true } },
    options,
    {
      getConfig: () => cfg,
      mood: { label: () => '开心', effects: () => ({ voice: 0, sticker: 1 }) },
      policy,
      settings,
      store,
      stickerSelection: selection,
      random: () => 0,
      senderFor: () => ({
        send: async payload => {
          sent.push(payload);
          return { state: 'confirmed', messageId: 'cc-ack-' + sent.length };
        },
      }),
    },
  );
  t.after(() => expressions.dispose());

  // Simulate model outputting tier-2 direction mismatch: 晚安|钻被窝|给对方
  selection.prepare('cc-session', 1, ['困啦准备睡了']);
  await Array.fromAsync(selection.stream({ sessionId: 'cc-session' }, async function* () {
    yield { type: 'text-delta', index: 0, text: '早点钻被窝睡个好觉呀<whalenest-sticker>晚安|钻被窝|给对方</whalenest-sticker>' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }));
  const rawDecision = selection.scene('cc-session', 1);
  assert.deepEqual(rawDecision, { scene: '晚安', topics: ['钻被窝'], direction: '给对方' });
  assert.equal(selection.usable(route, sleepSticker, rawDecision), false, 'raw wrong-direction decision stays rejected by usable()');
  assert.deepEqual(selection.resolvedScene(sleepSticker, rawDecision), { scene: '晚安', topics: ['钻被窝'], direction: '大肥鱼自己' });

  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { message: { source: { kind: 'user', connectInputId: 'in-1' }, content: [{ type: 'text', text: '困啦准备睡了' }] } } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '早点钻被窝睡个好觉呀' }] } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const agent = { id: 'cc-session', session: { id: 'cc-session', seq: 3, eventAt: n => events[n] } };

  const beforeReply = await expressions.reply(agent, 'in-1', { allowVoice: false });
  assert.equal(beforeReply.state, 'completed');
  assert.equal(beforeReply.stickerPending, true);
  assert.equal(sent.length, 0);

  const afterReply = await expressions.reply(agent, 'in-1', { allowVoice: false, afterReply: true });
  assert.equal(afterReply.state, 'completed');
  assert.equal(afterReply.sticker?.state, 'confirmed');
  assert.equal(sent.length, 1, 'Tier-2 direction-fallback sticker must be delivered on ClawChat afterReply');
  assert.equal(markUsedCount, 1);
});

test('guide() includes turn marker on consecutive drawn turns to bypass runtime-context dedup, keeps undrawn empty, and fallbackDecision matches 本鱼', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whalenest-sticker-r2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const stickerDir = join(dataDir, 'aurabot/stickers');
  await mkdir(stickerDir, { recursive: true });
  await writeFile(join(stickerDir, 'fixture.png'), 'fixture');
  const prev = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => {
    if (prev === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prev;
  });

  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const options = { instanceId: 'sticker-r2', dataDir, cwd: root, owners: [route], clawchat: { route }, expressions: { enabled: true, stickerChance: 0.5 } };
  const cfg = normalize({ botQQ: '20000002', stickers: { enabled: true, autoEnabled: true, autoChance: 0.5, caption: false }, dryRun: true });
  const settings = createExpressionSettings(options, cfg);
  const policy = { status: () => ({ settings: { paused: false } }) };
  const items = [
    { md5: 'moyu-1', name: '摸鱼', file: 'fixture.png', tags: ['熟人玩笑', '摸鱼', '上班', '划水', '大肥鱼自己'] },
  ];
  const store = { library: () => ({ items }) };
  let drawVal = 0;
  const selection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy,
    mood: () => ({ sticker: 1 }),
    store: () => store,
    random: () => drawVal,
  });

  // Consecutive drawn turns emit distinct turn-tagged guidance headers
  selection.prepare('multi', 1, ['今天好开心']);
  const g1 = selection.guide('multi');
  assert.ok(g1.startsWith('本轮已抽中自动配表情（第 1 轮）。'), `Turn 1 guide should include turn number: ${g1.slice(0, 40)}`);
  assert.equal(selection.guide('multi'), g1, 'Same turn should remain stable across repeated guide() reads');

  selection.prepare('multi', 2, ['再来聊会儿']);
  const g2 = selection.guide('multi');
  assert.ok(g2.startsWith('本轮已抽中自动配表情（第 2 轮）。'), `Turn 2 guide should include turn number: ${g2.slice(0, 40)}`);
  assert.notEqual(g2, g1, 'Consecutive drawn turns must produce different guide strings to refresh DSH runtime-context');
  assert.equal(g2.includes('大肥鱼'), false, 'guide() must never expose 大肥鱼');

  // Undrawn turn still returns empty string so KV cache is untouched
  drawVal = 0.99;
  selection.prepare('multi', 3, ['普通聊天']);
  assert.equal(selection.guide('multi'), '', 'Undrawn turn must return empty string');

  // Null/undefined turn falls back cleanly without emitting 第 null/undefined 轮
  drawVal = 0;
  selection.prepare('multi', null, ['普通聊天']);
  const gNull = selection.guide('multi');
  assert.ok(gNull.startsWith('本轮已抽中自动配表情。'), `Null turn should omit turn marker cleanly: ${gNull.slice(0, 40)}`);

  // Without store, guide() still includes the turn marker when drawn
  const noStoreSelection = createStickerSelection(options, {
    getConfig: () => cfg,
    settings,
    policy,
    mood: () => ({ sticker: 1 }),
    random: () => 0,
  });
  noStoreSelection.prepare('nostore', 4, ['聊会儿天']);
  assert.ok(noStoreSelection.guide('nostore').startsWith('本轮已抽中自动配表情（第 4 轮）。'));

  // fallbackDecision recognizes 本鱼 as 大肥鱼自己 signal when model omits sticker frame
  selection.prepare('fb', 5, ['上班好累想摸鱼']);
  await Array.fromAsync(selection.stream({ sessionId: 'fb' }, async function* () {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '本鱼也在偷偷摸鱼呢' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }));
  const fbDecision = selection.scene('fb', 5);
  assert.deepEqual(fbDecision, { scene: '熟人玩笑', direction: '大肥鱼自己', topics: ['摸鱼'] });
  assert.equal(selection.pick(route, fbDecision, store)?.md5, 'moyu-1');
});
