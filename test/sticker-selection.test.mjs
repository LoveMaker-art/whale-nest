import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { normalize } from '../vendor/aurabot/src/core/config.js';
import { createExpressionSettings } from '../src/expression-settings.mjs';
import { createStickerSelection, createStickerFrameFilter, stickerDirections } from '../src/sticker-selection.mjs';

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
