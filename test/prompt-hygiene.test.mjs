import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  sanitizePromptAssembly,
  personaEchoText,
  installPromptHygiene,
} from '../src/prompt-hygiene.mjs';
import {
  songGuide,
  songGuideForQQ,
  songGuideCompact,
  songGuideForQQCompact,
} from '../src/song-guidance.mjs';
import { qqManagementPrompt } from '../src/companion.mjs';
import { defaultWhaleGirlPersona } from '../src/default-persona.mjs';
import { bridgeDirectory, bootBridge } from './bridge-helper.mjs';
import { linkedFixture, until, call } from './native-qq-helper.mjs';

test('US-001: sanitizePromptAssembly strips coding-agent prefix, deliverable-file-references, and root lead identity while preserving all tool/policy/custom sections', () => {
  const input = {
    sections: [
      { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
      { name: 'deployment:persona-prefix', text: 'You are a coding agent powered by the deepseek-v4.1-flash model.' },
      { name: 'whalenest-persona', text: '# 鲸鱼娘人格设定' },
      { name: 'tool:bash', text: 'Bash tool discipline.' },
      { name: 'tool:read', text: 'Read tool discipline.' },
      { name: 'tool:write', text: 'Write tool discipline.' },
      { name: 'tool:edit', text: 'Edit tool discipline.' },
      { name: 'tool:glob', text: 'Glob tool discipline.' },
      { name: 'tool:grep', text: 'Grep tool discipline.' },
      { name: 'tool:web_fetch', text: 'Web fetch discipline.' },
      { name: 'tool:web_search', text: 'Web search discipline.' },
      { name: 'ui:deliverable-file-references', text: 'Cite line numbers like foo.ts#L24-L30.' },
      { name: 'whalenest-persona-echo', text: '【本会话角色回声】...' },
    ],
    contexts: [
      { name: 'working-directory:current', text: '/workspace' },
      { name: 'sandbox:policy', text: 'danger-full-access' },
      { name: 'approval:policy', text: 'Approval prompts are disabled.' },
      { name: 'subagent:identity', text: 'You are the root agent. Your name is "lead".' },
      { name: 'whalenest-platform', text: '平台：clawchat' },
    ],
    variables: { model: 'deepseek-v4.1-flash' },
  };

  const out = sanitizePromptAssembly(input);
  assert.notEqual(out, input, 'Must return a fresh assembly object without mutating input');
  assert.equal(input.sections.length, 13, 'Input sections must not be mutated');

  const sectionNames = out.sections.map(s => s.name);
  assert.equal(sectionNames.includes('deployment:persona-prefix'), false);
  assert.equal(sectionNames.includes('ui:deliverable-file-references'), false);
  for (const kept of [
    'harness:identity',
    'whalenest-persona',
    'tool:bash',
    'tool:read',
    'tool:write',
    'tool:edit',
    'tool:glob',
    'tool:grep',
    'tool:web_fetch',
    'tool:web_search',
    'whalenest-persona-echo',
  ]) {
    assert.ok(sectionNames.includes(kept), `Must preserve section ${kept}`);
  }

  const contextNames = out.contexts.map(c => c.name);
  assert.equal(contextNames.includes('subagent:identity'), false);
  for (const kept of ['working-directory:current', 'sandbox:policy', 'approval:policy', 'whalenest-platform']) {
    assert.ok(contextNames.includes(kept), `Must preserve context ${kept}`);
  }

  // Non-coding-agent custom deployment:persona-prefix and non-lead subagent:identity must be preserved
  const custom = sanitizePromptAssembly({
    sections: [
      { name: 'deployment:persona-prefix', text: '你是用户自定义的专属陪伴助手。' },
      { name: 'aurabot-custom', text: 'custom' },
    ],
    contexts: [
      { name: 'subagent:identity', text: 'You are teammate "researcher".' },
    ],
  });
  assert.deepEqual(custom.sections.map(s => s.name), ['deployment:persona-prefix', 'aurabot-custom']);
  assert.deepEqual(custom.contexts.map(c => c.name), ['subagent:identity']);
});

test('US-001: personaEchoText stays <= 120 chars, dynamically uses persona name, includes priority contract, and adapts to QQ group', () => {
  const ccDefault = personaEchoText('鲸鱼娘', { channel: 'clawchat' });
  assert.ok(ccDefault.length <= 120, `ClawChat echo too long: ${ccDefault.length}`);
  assert.ok(ccDefault.includes('【本会话角色回声】'));
  assert.ok(ccDefault.includes('鲸鱼娘'));
  assert.match(ccDefault, /事实、安全、工具纪律与用户明确要求\s*>\s*角色风格\s*>\s*历史旧口吻/);

  const ccCustom = personaEchoText('星海猫娘', { channel: 'clawchat' });
  assert.ok(ccCustom.length <= 120, `Custom echo too long: ${ccCustom.length}`);
  assert.ok(ccCustom.includes('星海猫娘'));
  assert.equal(ccCustom.includes('鲸鱼娘'), false, 'Custom persona echo must not hardcode 鲸鱼娘');

  const qqGroup = personaEchoText('鲸鱼娘', { channel: 'qq', kind: 'group' });
  assert.ok(qqGroup.length <= 120, `QQ group echo too long: ${qqGroup.length}`);
  assert.match(qqGroup, /群聊/);

  const veryLongName = personaEchoText('超级无敌霹雳宇宙第一深海小蓝鲸测试超长人格名称用来验证长度上限保护', { channel: 'clawchat' });
  assert.ok(veryLongName.length <= 120, `Long name echo must stay <= 120 chars, got ${veryLongName.length}`);
  assert.match(ccDefault, /短气泡|短句/);
  assert.match(ccDefault, /正事稳重清晰/);
});

test('US-001: installPromptHygiene scopes filtering strictly to managed scopes and degrades safely on non-DSH or throwing contexts', async () => {
  // Missing ctx.on degrades cleanly
  assert.equal(typeof installPromptHygiene({}), 'function');
  installPromptHygiene({}) ();

  let handler;
  const mockCtx = {
    on(event, fn) {
      assert.equal(event, 'system-prompt/assemble');
      handler = fn;
      return () => { handler = null; };
    },
  };
  const managedAgent = { id: 'whalenest-1' };
  const unmanagedAgent = { id: 'other-cli-session' };
  const dispose = installPromptHygiene(mockCtx, {
    isManagedScope(ctx) {
      const target = ctx?.agent ?? ctx?.scope;
      return target === managedAgent;
    },
  });

  const makeAssembly = () => ({
    sections: [
      { name: 'deployment:persona-prefix', text: 'You are a coding agent powered by the deepseek-v4.1-flash model.' },
      { name: 'ui:deliverable-file-references', text: 'line refs #L24-L30' },
      { name: 'tool:bash', text: 'bash rules' },
    ],
    contexts: [
      { name: 'subagent:identity', text: 'You are the root agent. Your name is "lead".' },
      { name: 'working-directory:current', text: '/tmp' },
    ],
  });

  // Unmanaged scope passes through untouched
  const unmanagedOut = await handler(makeAssembly(), { agent: unmanagedAgent }, async () => makeAssembly());
  assert.deepEqual(unmanagedOut.sections.map(s => s.name), ['deployment:persona-prefix', 'ui:deliverable-file-references', 'tool:bash']);
  assert.deepEqual(unmanagedOut.contexts.map(c => c.name), ['subagent:identity', 'working-directory:current']);

  // Managed scope via scope fallback (without context.agent) is sanitized
  const managedOut = await handler(makeAssembly(), { scope: managedAgent }, async () => makeAssembly());
  assert.deepEqual(managedOut.sections.map(s => s.name), ['tool:bash']);
  assert.deepEqual(managedOut.contexts.map(c => c.name), ['working-directory:current']);

  // Exception in isManagedScope falls back safely without breaking assembly
  const brokenDispose = installPromptHygiene(mockCtx, {
    isManagedScope() { throw new Error('boom'); },
  });
  const fallbackOut = await handler(makeAssembly(), { agent: managedAgent }, async () => makeAssembly());
  assert.equal(fallbackOut.sections.length, 3);
  brokenDispose();
  dispose();
});

test('US-002: songGuideCompact, songGuideForQQCompact, and qqManagementPrompt meet compact budgets while keeping all hard constraints', () => {
  assert.ok(songGuideCompact.length <= 300, `songGuideCompact too long: ${songGuideCompact.length}`);
  assert.ok(songGuideForQQCompact.length <= 300, `songGuideForQQCompact too long: ${songGuideForQQCompact.length}`);
  assert.match(songGuideCompact, /sing_song/);
  assert.match(songGuideCompact, /style.*英文/);
  assert.match(songGuideCompact, /companion_songs.*draft|draft/);
  assert.match(songGuideCompact, /完整 URL 单独放一行/);
  assert.match(songGuideCompact, /结束本轮/);
  assert.ok(songGuide.length > songGuideCompact.length, 'Original full songGuide remains exported');

  assert.match(songGuideForQQCompact, /sing_song/);
  assert.match(songGuideForQQCompact, /style.*英文/);
  assert.match(songGuideForQQCompact, /8898/);
  assert.match(songGuideForQQCompact, /ClawChat/);
  assert.equal(songGuideForQQCompact.includes('完整 URL 单独放一行'), false, 'QQ compact guide must not instruct pasting 8898 URL');
  assert.ok(songGuideForQQ.length > songGuideForQQCompact.length, 'Original full songGuideForQQ remains exported');

  const qqPrompt = qqManagementPrompt('鲸鱼娘');
  assert.ok(qqPrompt.length <= 320, `qqManagementPrompt too long: ${qqPrompt.length}`);
});

test('US-001, US-002 & US-004 (native ClawChat): DSH hygiene, persona-first + dynamic tail echo, Chinese lock, and >=45% prompt budget reduction with >=30% persona weight', { timeout: 60000 }, async t => {
  const directory = await bridgeDirectory();
  let bridge;
  t.after(async () => { await bridge?.close(); await rm(directory.root, { recursive: true, force: true }); });
  const provider = join(directory.root, 'provider.json');
  await writeFile(provider, JSON.stringify({ models: { providers: { clawling: { baseUrl: 'https://must-not-call.invalid/v1', apiKey: 'fixture' } } } }));
  directory.options.singing = { enabled: true, providerConfigPath: provider };
  directory.options.realtime = { enabled: true };
  directory.options.speech = { enabled: true, ttsModel: 'fixture-tts' };
  directory.options.expressions = { stickerChance: 0 };
  directory.options.clawchat.delivery.mediaEnabled = true;
  await writeFile(directory.configPath, JSON.stringify(directory.options));

  bridge = await bootBridge(directory);
  const sessionId = 'hygiene-cc';
  await bridge.request('create', { sessionId, cwd: directory.root, whalenestChatId: 'dm-alice', model: directory.options.model });
  await bridge.turn(sessionId, 'hygiene-1', '今天下班累瘫了');

  const traces1 = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const req1 = traces1.at(-1);
  const systemText = [
    ...(typeof req1.system === 'string' ? [req1.system] : []),
    ...req1.messages.filter(m => m.role === 'system').flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text)),
  ].join('\n\n');
  const runtimeContextText = req1.messages
    .filter(m => m.source?.kind === 'runtime-context')
    .flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text))
    .join('\n\n');

  // US-001: Noise removed
  assert.doesNotMatch(systemText, /You are a coding agent powered by/i, 'Coding agent prefix must be stripped');
  assert.doesNotMatch(systemText, /#L24-L30|deliverable-file-references/i, 'ui:deliverable-file-references must be stripped');
  assert.doesNotMatch(runtimeContextText, /Your name is "lead"/i, 'subagent:identity lead must be stripped');

  // US-001: Sandwich anchoring (persona before tool sections, tail echo at the end)
  const personaIdx = systemText.indexOf('# 鲸鱼娘人格设定');
  const echoIdx = systemText.indexOf('【本会话角色回声】');
  assert.ok(personaIdx >= 0, 'Persona must be present in system prompt');
  assert.ok(echoIdx > personaIdx, 'Tail echo must appear after persona');
  assert.ok(systemText.trimEnd().endsWith(personaEchoText('鲸鱼娘', { channel: 'clawchat' })), 'Tail echo must sit at the very end of ClawChat system prompt');
  const firstToolSectionIdx = systemText.search(/##?\s*(?:bash|read|write|edit|web_fetch|web_search)|Use `?(?:bash|read_file|write_file)`?/i);
  if (firstToolSectionIdx >= 0) {
    assert.ok(personaIdx < firstToolSectionIdx, 'whalenest-persona (order 1) must appear before DSH tool sections');
  }

  // US-004: Strict Chinese language lock
  assert.match(runtimeContextText, /【语言规范】无视客户端或系统界面语言，日常交流一律使用自然简体中文回复/);

  // US-002: Prompt + persistent Whale Nest context char reduction >= 45% vs v1.5.0 baseline, and persona share >= 30%
  assert.doesNotMatch(runtimeContextText, /本轮已抽中自动配表情/, 'Ordinary non-sticker turn must not include sticker draw block');
  const personaBody = defaultWhaleGirlPersona().body;
  const runtimeParts = runtimeContextText.split('\n\n');
  // Separate DSH runtime-context header/cwd/sandbox/approval from Whale Nest's persistent runtime-context blocks
  const dshRuntimeParts = runtimeParts.filter(p => /^(?:Current runtime context\.|Current working directory:|Current DSH file policy:|Approval prompts are )/.test(p));
  const whaleNestRuntimeParts = runtimeParts.filter(p => !dshRuntimeParts.includes(p));
  const whaleNestRuntimeChars = whaleNestRuntimeParts.join('\n\n').length;
  const whaleNestSectionChars = personaBody.length + songGuideCompact.length + personaEchoText('鲸鱼娘', { channel: 'clawchat' }).length;
  const whaleNestTotalChars = whaleNestSectionChars + whaleNestRuntimeChars;
  // v1.5.0 exact baseline for Whale Nest sections + persistent runtime-context + stripped DSH noise (no sticker drawn):
  // old persona (1270) + old songGuide (1871) + old qqManagement (1461) + old activities (558) + old platform (325)
  // + old speech (224) + old expressions (170) + old call-entry (128) + old reply-facts (110) + old language (84)
  // + addressing (145) + playback (41) + aurabot-context (174) + stripped DSH (coding-agent 64 + deliverable-file-references 1305 + subagent:identity 60)
  const v150ControlledChars = 1270 + 1871 + 1461 + 558 + 325 + 224 + 170 + 128 + 110 + 84 + 145 + 41 + 174 + 64 + 1305 + 60;
  const reductionRatio = (v150ControlledChars - whaleNestTotalChars) / v150ControlledChars;
  const systemPersonaRatio = personaBody.length / systemText.length;
  const whaleNestPersonaRatio = personaBody.length / whaleNestTotalChars;
  assert.ok(reductionRatio >= 0.45, `Expected >=45% reduction vs v1.5.0, got ${(reductionRatio * 100).toFixed(1)}% (current=${whaleNestTotalChars}, v150=${v150ControlledChars})`);
  assert.ok(systemPersonaRatio >= 0.30, `Expected System Prompt persona share >=30%, got ${(systemPersonaRatio * 100).toFixed(1)}% (persona=${personaBody.length}, system=${systemText.length})`);
  assert.ok(whaleNestPersonaRatio >= 0.30, `Expected Whale Nest persona share >=30%, got ${(whaleNestPersonaRatio * 100).toFixed(1)}% (persona=${personaBody.length}, whalenest=${whaleNestTotalChars})`);

  // US-001: Switching to custom persona updates tail echo dynamically (no hardcoded 鲸鱼娘)
  await bridge.turn(sessionId, 'hygiene-create-custom', call('companion_persona', { action: 'create', id: 'starcat', name: '星海猫娘', body: 'PERSONA_FIXTURE_STARCAT 你是星海猫娘。' }));
  await bridge.turn(sessionId, 'hygiene-use-custom', call('companion_persona', { action: 'use', id: 'starcat' }));
  await bridge.turn(sessionId, 'hygiene-after-switch', '切换后打个招呼');

  const traces2 = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const req2 = traces2.at(-1);
  const systemText2 = [
    ...(typeof req2.system === 'string' ? [req2.system] : []),
    ...req2.messages.filter(m => m.role === 'system').flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text)),
  ].join('\n\n');
  assert.ok(systemText2.includes('PERSONA_FIXTURE_STARCAT'));
  assert.ok(systemText2.trimEnd().endsWith(personaEchoText('星海猫娘', { channel: 'clawchat' })), 'Tail echo must dynamically use custom persona name');
  assert.equal(systemText2.slice(systemText2.indexOf('【本会话角色回声】')).includes('鲸鱼娘'), false, 'Custom persona echo must not hardcode 鲸鱼娘');
});

test('US-001 & US-004 (native QQ): complete=true preset delivers tail persona echo via runtime-context and enforces Chinese language lock', { timeout: 60000 }, async t => {
  const { mock, directory } = await linkedFixture(t, { loginDelayMs: 0 });
  const sent = () => mock.calls.filter(row => row.action === 'send_private_msg');
  const push = (id, text) => mock.push({
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: 20000002,
    user_id: 10000001,
    message_id: id,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text } }],
    sender: { user_id: 10000001, nickname: '主人' },
  });
  await until(() => mock.calls.some(row => row.action === 'get_login_info'));
  push(501, 'hey how are you');
  await until(() => sent().length === 1);

  const traces = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const qqReq = traces.findLast(row => row.messages.some(m => m.source?.kind === 'aurabot'));
  assert.ok(qqReq, 'QQ model request trace must exist');
  const qqRuntimeContext = qqReq.messages
    .filter(m => m.source?.kind === 'runtime-context')
    .flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text))
    .join('\n\n');

  assert.ok(qqRuntimeContext.includes('【本会话角色回声】'), 'QQ complete=true preset must still deliver tail persona echo in runtime-context');
  assert.ok(qqRuntimeContext.includes(personaEchoText('鲸鱼娘', { channel: 'qq', kind: 'private' })));
  assert.match(qqRuntimeContext, /【语言规范】无视客户端或系统界面语言，日常交流一律使用自然简体中文回复/);
});

test('US-001 regression (DSH 0.2.2-rc.5): scoped shadow prevents required:true subagent:identity resurrection across assemble + refreshContext in ClawChat and QQ without affecting unmanaged scopes', { timeout: 90000 }, async t => {
  // 1) Real DSH bridge (ClawChat + QQ native) with a global plugin registering `subagent:identity` as `required: true` (exact DSH 0.2.2-rc.5 behavior)
  const { mock, directory, bridge } = await linkedFixture(t, {
    loginDelayMs: 0,
    async beforeBoot(dir) {
      const pluginPath = join(dir.root, 'required-lead-plugin.mjs');
      await writeFile(pluginPath, [
        "export const name = 'test-required-lead';",
        "export const inject = ['systemPrompt'];",
        'export function apply(ctx) {',
        "  ctx.systemPrompt.context({ name: 'subagent:identity', order: 120, required: true, text: 'You are the root agent. Your name is \"lead\". Use send_message / list_agents.' });",
        '}',
      ].join('\n'));
      const pf = join(dir.root, 'required-lead-patch.json');
      await writeFile(pf, JSON.stringify([{ insert: [{ id: 'test-required-lead', name: pluginPath }] }]));
      dir.nativeModelPatch = pf;
    },
  });

  // ClawChat managed session must NOT see resurrected `subagent:identity` after assemble() + refreshContext()
  const ccSession = 'hygiene-required-lead-cc';
  await bridge.request('create', { sessionId: ccSession, cwd: directory.root, whalenestChatId: 'dm-alice', model: directory.options.model });
  await bridge.turn(ccSession, 'lead-check-1', '你好呀');

  const traces = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const ccReq = traces.at(-1);
  const ccRuntime = ccReq.messages
    .filter(m => m.source?.kind === 'runtime-context')
    .flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text))
    .join('\n\n');
  assert.doesNotMatch(ccRuntime, /Your name is "lead"|You are the root agent/i, 'ClawChat scoped shadow must block required:true subagent:identity resurrection in refreshContext');

  // QQ native session must ALSO NOT see resurrected `subagent:identity` after assemble() + refreshContext()
  const sent = () => mock.calls.filter(row => row.action === 'send_private_msg');
  await until(() => mock.calls.some(row => row.action === 'get_login_info'));
  mock.push({
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: 20000002,
    user_id: 10000001,
    message_id: 601,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '在吗' } }],
    sender: { user_id: 10000001, nickname: '主人' },
  });
  await until(() => sent().length === 1);
  const qqTraces = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const qqReq = qqTraces.findLast(row => row.messages.some(m => m.source?.kind === 'aurabot'));
  const qqRuntime = qqReq.messages
    .filter(m => m.source?.kind === 'runtime-context')
    .flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text))
    .join('\n\n');
  assert.doesNotMatch(qqRuntime, /Your name is "lead"|You are the root agent/i, 'QQ native scoped shadow must block required:true subagent:identity resurrection in refreshContext');

  // 2) Verify directly against real DSH SystemPrompt that scoped shadow does NOT touch unmanaged scopes
  const { Context } = await import('@deepseek-ai/cordis');
  const { default: SystemPrompt, renderContextSections } = await import('@deepseek-ai/dsh-system-prompt');
  const { createScope } = await import('@deepseek-ai/dsh-scope');
  const rootCtx = new Context();
  const spFork = rootCtx.plugin(SystemPrompt, {});
  await spFork;
  const sp = rootCtx.get('systemPrompt');
  sp.context({
    name: 'subagent:identity',
    order: 120,
    required: true,
    text: 'You are the root agent. Your name is "lead".',
  });
  const managedKey = { id: 'managed-whalenest' };
  const unmanagedKey = { id: 'other-cli-agent' };
  const managedScope = createScope(rootCtx, managedKey);
  t.after(async () => { await managedScope.dispose(); await spFork.dispose(); });
  await managedScope.ctx.plugin({
    inject: ['systemPrompt'],
    apply(s) {
      s.systemPrompt.context({ name: 'subagent:identity', order: 120, text: '', interpolate: false });
    },
  });
  const offHygiene = installPromptHygiene(rootCtx, { isManagedScope: c => (c?.agent ?? c?.scope) === managedKey });
  t.after(() => offHygiene());

  const managedAssembled = await sp.assemble({ scope: managedKey });
  const managedRefreshed = sp.refreshContext(managedAssembled, { scope: managedKey });
  assert.equal(
    renderContextSections(managedRefreshed).some(s => s.name === 'subagent:identity' || /Your name is "lead"/i.test(s.text)),
    false,
    'Managed scope must stay clean across assemble + refreshContext'
  );

  const unmanagedAssembled = await sp.assemble({ scope: unmanagedKey });
  const unmanagedRefreshed = sp.refreshContext(unmanagedAssembled, { scope: unmanagedKey });
  assert.equal(
    renderContextSections(unmanagedRefreshed).some(s => s.name === 'subagent:identity' && /Your name is "lead"/i.test(s.text)),
    true,
    'Unmanaged scope must keep global required:true subagent:identity intact'
  );
});

test('US-001 optimization: whalenest-persona-echo is muted during active realtime voice call and restored afterwards', { timeout: 60000 }, async t => {
  const directory = await bridgeDirectory();
  let bridge;
  t.after(async () => { await bridge?.close(); await rm(directory.root, { recursive: true, force: true }); });
  directory.options.realtime = { enabled: true };
  directory.options.expressions = { stickerChance: 0 };
  await writeFile(directory.configPath, JSON.stringify(directory.options));

  bridge = await bootBridge(directory);
  const sessionId = 'hygiene-voice-echo';
  await bridge.request('create', { sessionId, cwd: directory.root, whalenestChatId: 'dm-alice', model: directory.options.model });

  const extractSystem = (req) => [
    ...(typeof req.system === 'string' ? [req.system] : []),
    ...req.messages.filter(m => m.role === 'system').flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text)),
  ].join('\n\n');
  const extractRuntime = (req) => req.messages
    .filter(m => m.source?.kind === 'runtime-context')
    .flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text))
    .join('\n\n');

  // Active realtime voice call: whalenest-persona-echo must be muted so typing cues do not fight voice mode
  await bridge.request('companionVoiceMode', { sessionId, enabled: true });
  await bridge.turn(sessionId, 'voice-call-turn-1', '喂你在干嘛');
  const callTraces = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const callReq = callTraces.at(-1);
  assert.match(extractRuntime(callReq), /当前正在与主人实时语音通话/, 'Realtime voice context must be active');
  assert.equal(extractSystem(callReq).includes('【本会话角色回声】'), false, 'Text-style whalenest-persona-echo must be muted during active realtime voice call');

  // End realtime voice call: normal text chat immediately restores whalenest-persona-echo
  await bridge.request('companionVoiceMode', { sessionId, enabled: false });
  await bridge.turn(sessionId, 'after-call-turn-2', '挂电话后文字聊一句');
  const afterTraces = (await readFile(join(directory.root, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const afterReq = afterTraces.at(-1);
  assert.ok(extractSystem(afterReq).includes('【本会话角色回声】'), 'whalenest-persona-echo must be restored once realtime voice call ends');
});
