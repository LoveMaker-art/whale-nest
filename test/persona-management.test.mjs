import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersonaManagement, originalPersonaId, originalPersonaName, defaultWhaleGirlPersona, isLegacyDefaultPersonaBody } from '../src/persona-management.mjs';
import { currentGreetingPersona } from '../src/greeting.mjs';
import { readPersona, savePersona } from '../vendor/aurabot/src/persona/personas.js';
import { writeState } from '../src/state.mjs';

test('original persona library: CRUD, per-turn selection, persistence and validation', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-persona-'));
  const old = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => { if (old === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = old; rmSync(dataDir, { recursive: true, force: true }); });
  const options = { instanceId: 'persona-test', dataDir }, reference = '你是原始大肥鱼。';
  const manager = createPersonaManagement(options, reference);
  assert.equal(manager.current().body, reference);
  assert.equal(manager.perform().items[0].id, originalPersonaId);
  manager.perform({ action: 'create', id: 'blue', name: '小蓝', body: 'PERSONA_FIXTURE_BLUE' });
  const events = [{ type: 'turn/start' }], session = { get seq() { return events.length - 1; }, eventAt: n => events[n] };
  assert.equal(manager.forTurn(session), reference);
  manager.perform({ action: 'use', id: 'blue' });
  assert.equal(manager.forTurn(session), reference, 'A mid-turn switch applies only to the next turn');
  events.push({ type: 'turn/end' }, { type: 'turn/start' });
  assert.equal(manager.forTurn(session), 'PERSONA_FIXTURE_BLUE');
  assert.throws(() => manager.perform({ action: 'delete', id: 'blue' }), /正在使用/);
  assert.throws(() => manager.perform({ action: 'create', id: 'blue', body: 'duplicate' }), /已存在/);
  for (const id of ['../blue', 'blue/x', '', '__bad\n']) assert.throws(() => manager.perform({ action: 'get', id }), /ID/);
  assert.throws(() => manager.perform({ action: 'update', id: 'blue', body: ' ' }), /正文/);
  assert.throws(() => manager.perform({ action: 'update', id: 'blue', tags: ['x]\nname:bad'] }), /标签/);
  manager.perform({ action: 'update', id: 'blue', body: 'PERSONA_FIXTURE_UPDATED' });
  assert.equal(manager.forTurn(session), 'PERSONA_FIXTURE_BLUE');
  const restarted = createPersonaManagement(options, reference);
  assert.equal(restarted.current().body, 'PERSONA_FIXTURE_UPDATED');
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'persona-state.json'))).currentId, 'blue');
  restarted.perform({ action: 'use', id: originalPersonaId });
  restarted.perform({ action: 'delete', id: 'blue' });
  assert.throws(() => restarted.perform({ action: 'get', id: 'blue' }), /不存在/);
  assert.equal(restarted.current().body, reference);
});

test('US-001: new default whale-girl persona has zero 主人/大肥鱼, keeps 本鱼, and syncs docs asset', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-persona-new-'));
  const old = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => { if (old === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = old; rmSync(dataDir, { recursive: true, force: true }); });
  const asset = readFileSync(new URL('../src/assets/whale-girl-persona.md', import.meta.url), 'utf8');
  const doc = readFileSync(new URL('../docs/whale-girl-persona.md', import.meta.url), 'utf8');
  assert.equal(asset, doc, 'src/assets/whale-girl-persona.md and docs/whale-girl-persona.md must stay byte-identical');
  assert.equal(asset.includes('主人'), false, 'New default persona must contain zero 主人');
  assert.equal(asset.includes('大肥鱼'), false, 'New default persona must contain zero 大肥鱼');
  assert.equal(asset.includes('鲸鱼娘'), true, 'New default persona must identify as 鲸鱼娘');
  assert.equal(asset.includes('本鱼'), true, 'New default persona must preserve 本鱼');

  const def = defaultWhaleGirlPersona();
  assert.equal(def.id, originalPersonaId);
  assert.equal(def.name, originalPersonaName);
  assert.equal(originalPersonaName, '鲸鱼娘');
  assert.equal(def.body, asset.trim());

  const options = { instanceId: 'new-whale', dataDir, cwd: dataDir };
  const manager = createPersonaManagement(options, def.body);
  assert.equal(manager.current().name, '鲸鱼娘');
  assert.equal(manager.current().body, asset.trim());
  assert.equal(currentGreetingPersona(options).body, asset.trim());
  assert.ok(readFileSync(join(dataDir, 'clawchat/greeting.md'), 'utf8').includes(asset.trim()));
});

test('US-001: legacy default persona migrates smoothly while custom edits and other active personas stay untouched', t => {
  const vendorRaw = readFileSync(new URL('../vendor/persona-reference/persona.md', import.meta.url), 'utf8');
  const def = defaultWhaleGirlPersona();
  assert.equal(isLegacyDefaultPersonaBody(vendorRaw), true);
  assert.equal(isLegacyDefaultPersonaBody(def.body), false);

  // Case 1: Legacy unmodified vendor persona -> smooth migration + greeting refresh
  {
    const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-persona-mig-'));
    const old = process.env.AURABOT_DATA_DIR;
    process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
    t.after(() => { if (old === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = old; rmSync(dataDir, { recursive: true, force: true }); });
    const options = { instanceId: 'mig-vendor', dataDir, cwd: dataDir };
    savePersona(originalPersonaId, { name: '大肥鱼', tags: ['原始'], body: vendorRaw });
    writeState(join(dataDir, 'persona-state.json'), { schema: 1, instanceId: 'mig-vendor', currentId: originalPersonaId });
    const manager = createPersonaManagement(options, def.body);
    assert.equal(manager.current().name, '鲸鱼娘');
    assert.equal(manager.current().body, def.body);
    assert.equal(readPersona(originalPersonaId).name, '鲸鱼娘');
    assert.ok(readFileSync(join(dataDir, 'clawchat/greeting.md'), 'utf8').includes(def.body));
  }

  // Case 2: User customized dafeiyu-original -> never overwritten
  {
    const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-persona-custom-'));
    const old = process.env.AURABOT_DATA_DIR;
    process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
    t.after(() => { if (old === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = old; rmSync(dataDir, { recursive: true, force: true }); });
    const options = { instanceId: 'mig-custom', dataDir, cwd: dataDir };
    const customBody = '这是我自己魔改过的大肥鱼人格，绝不能覆盖。';
    savePersona(originalPersonaId, { name: '我的大肥鱼', tags: ['自定义'], body: customBody });
    writeState(join(dataDir, 'persona-state.json'), { schema: 1, instanceId: 'mig-custom', currentId: originalPersonaId });
    const manager = createPersonaManagement(options, def.body);
    assert.equal(manager.current().name, '我的大肥鱼');
    assert.equal(manager.current().body, customBody);
  }

  // Case 3: User switched to another persona -> neither current nor untouched original is clobbered
  {
    const dataDir = mkdtempSync(join(tmpdir(), 'whalenest-persona-other-'));
    const old = process.env.AURABOT_DATA_DIR;
    process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
    t.after(() => { if (old === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = old; rmSync(dataDir, { recursive: true, force: true }); });
    const options = { instanceId: 'mig-other', dataDir, cwd: dataDir };
    savePersona(originalPersonaId, { name: '大肥鱼', tags: ['原始'], body: vendorRaw });
    savePersona('catgirl', { name: '小橘猫', tags: ['自建'], body: '我是用户自建的小橘猫人格。' });
    writeState(join(dataDir, 'persona-state.json'), { schema: 1, instanceId: 'mig-other', currentId: 'catgirl' });
    const manager = createPersonaManagement(options, def.body);
    assert.equal(manager.current().id, 'catgirl');
    assert.equal(manager.current().body, '我是用户自建的小橘猫人格。');
    assert.equal(readPersona(originalPersonaId).body, vendorRaw.trim());
  }
});
