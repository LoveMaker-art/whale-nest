import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { writeState, readState } from '../src/state.mjs';
import { startupStatus } from '../src/startup-state.mjs';
import { serveLiveware, createLivewareSelectionCheck } from '../src/liveware-service.mjs';
import {
  runStagingPreflight,
  parsePluginListOutput,
  findExposurePluginBundle,
  defaultOfficialPluginsDirs,
  buildExposureInstallCommand,
  REQUIRED_PLUGINS,
} from '../src/staging-preflight.mjs';
import { defaultWhaleGirlPersona } from '../src/persona-management.mjs';

async function freePort() {
  const srv = createServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise(resolve => srv.close(resolve));
  return port;
}

test('US-004: liveware-service reloads updated instance.json after first binding and publishes song without restart', { timeout: 30000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-liveware-hot-'));
  const oldInst = process.env.CLAWNEST_INSTANCE_ID;
  process.env.CLAWNEST_INSTANCE_ID = 'hot-clone-instance';
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (oldInst === undefined) delete process.env.CLAWNEST_INSTANCE_ID;
    else process.env.CLAWNEST_INSTANCE_ID = oldInst;
  });

  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const songPort = await freePort();
  const connectBin = join(root, 'fake-connect');
  const connectConfigPath = join(root, 'connect.json');
  writeState(connectConfigPath, { defaultAgent: 'dsh', agents: { dsh: {} } });
  writeFileSync(connectBin, '#!' + process.execPath + '\n' + String.raw`
const [channel, type, action, ...args] = process.argv.slice(2);
const get = flag => args[args.indexOf(flag) + 1];
if (channel === '__clawnest-state') {
  console.log(JSON.stringify({ userId: 'agent-1', ownerId: 'owner-1', conversationId: 'dm-1', connected: true, available: true }));
  process.exit(0);
}
if (channel === 'config') {
  console.log(JSON.stringify({ defaultAgent: 'dsh', agents: { dsh: {} } }));
  process.exit(0);
}
if (channel === 'liveware') {
  const result = action === 'create'
    ? { appId: 'app-songs-hot', name: get('--name'), publicUrl: 'https://app-songs-hot.apps.clawling.io/' }
    : { appId: get('--app-id'), publicUrl: 'https://app-songs-hot.apps.clawling.io/', registeredInClawChat: true };
  console.log(JSON.stringify({ status: 'succeeded', result }));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(connectBin, 0o700);

  // Initial UNBOUND instance.json (exact condition of a freshly cloned container before pairing!)
  const unboundOptions = {
    instanceId: 'hot-clone',
    home: root,
    dataDir,
    cwd: root,
    owners: [],
    realtime: { enabled: false },
    singing: { enabled: true, playback: { enabled: true, port: songPort } },
    clawchat: { firstBinding: true, delivery: { connectBin, configPath: connectConfigPath } },
  };
  const configPath = join(root, 'instance.json');
  writeState(configPath, unboundOptions);

  const entryPath = join(root, 'installed/entry.mjs');
  mkdirSync(join(root, 'installed'), { recursive: true });
  writeFileSync(entryPath, 'export default {};');
  const entry = {
    pluginId: 'whalenest.runtime.deepseek-harness',
    status: 'active',
    version: '1.4.5',
    integrity: 'sha256-fixture',
    activationGeneration: 1,
    activeArtifact: entryPath,
    ownedRoot: join(root, 'installed/whalenest'),
  };
  writeState(join(dataDir, 'installation.json'), {
    schema: 1,
    pluginId: entry.pluginId,
    version: entry.version,
    integrity: entry.integrity,
    activationGeneration: entry.activationGeneration,
    entryPath,
    root: entry.ownedRoot,
  });

  // Build the real production selection check callback BEFORE first binding
  const isCurrent = createLivewareSelectionCheck(configPath, entry, null, {
    getInstalledPlugin: async () => entry,
  });

  // Before first binding: check returns null (not false!), startup not ready yet
  const identity = { account: 'dsh', agent: 'agent-1', owner: 'owner-1', conversation: 'dm-1' };
  writeState(join(dataDir, 'first-binding.json'), {
    id: 'fb-hot-1',
    identity,
    platformInstanceId: 'hot-clone-instance',
    avatar: { state: 'confirmed' },
  });
  writeState(join(dataDir, 'binding-core.json'), {
    instanceId: 'hot-clone',
    coreEpoch: 'epoch-hot',
    platformInstanceId: 'hot-clone-instance',
    state: 'prepared',
    identity,
    pid: process.pid,
  });
  writeState(join(dataDir, 'binding-runtime.json'), {
    coreEpoch: 'epoch-hot',
    identity,
    pid: process.pid,
  });
  assert.equal(await isCurrent(), null, 'Unbound instance.json must pause publication with null');

  // Start serveLiveware BEFORE instance.json has route/owners
  const controller = new AbortController();
  const running = serveLiveware('song', configPath, controller.signal, 30, isCurrent).catch(err => {
    if (err.name !== 'AbortError') throw err;
  });
  t.after(async () => { controller.abort(); await running; });

  await delay(80);
  assert.equal(readState(join(dataDir, 'song-liveware.json'), null), null);

  // Now simulate first binding updating instance.json with verified route & owners (NO process restart!)
  const route = { channel: 'clawchat', kind: 'private', account: 'dsh', sender: 'owner-1', conversation: 'dm-1' };
  const boundOptions = {
    ...unboundOptions,
    owners: [route],
    clawchat: { ...unboundOptions.clawchat, route },
  };
  writeState(configPath, boundOptions);

  // Wait for serveLiveware to hot-reload instance.json and publish song-liveware.json automatically
  let published = null;
  for (let i = 0; i < 80 && !published?.url; i++) {
    published = readState(join(dataDir, 'song-liveware.json'), null);
    if (!published?.url) await delay(50);
  }
  assert.equal(published?.url, 'https://app-songs-hot.apps.clawling.io/');
  const status = startupStatus(boundOptions);
  assert.equal(status.baseReady, true);
  assert.equal(status.songSettled, true);
  assert.equal(status.qqAllowed, true);
  assert.equal(status.backgroundAllowed, true);

  // If activationGeneration changes later, isCurrent must return false so supervisor restarts cleanly
  writeState(join(dataDir, 'installation.json'), {
    schema: 1,
    pluginId: entry.pluginId,
    version: '1.4.6',
    integrity: entry.integrity,
    activationGeneration: 2,
    entryPath,
    root: entry.ownedRoot,
  });
  assert.equal(await isCurrent(), false, 'Changed activationGeneration must return false');
});

test('US-004: staging-preflight blocks missing exposure.liveware with exact installCommand and passes healthy staging & cloned checks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-staging-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const officialDir = join(root, 'official-plugins');
  mkdirSync(officialDir, { recursive: true });
  const bundlePath = join(officialDir, 'clawling.exposure.liveware-0.2.27-linux-x64.connect-plugin');
  writeFileSync(bundlePath, '{}');
  assert.equal(findExposurePluginBundle([officialDir]), bundlePath);

  const healthyPersona = defaultWhaleGirlPersona().body;
  const healthyGreeting = '这是首次见面。无视客户端或系统界面语言，一律使用自然中文打招呼。严禁自称“大肥鱼”，严禁擅自叫“主人”。';
  const badGreeting = '这是首次见面。未另设称呼的默认鲸鱼娘称“主人”，不以平台昵称替换。';
  const legacyPersona = readFileSync(new URL('../vendor/persona-reference/persona.md', import.meta.url), 'utf8');

  const connectConfigPath = join(root, 'connect.json');
  const connectBin = '/usr/local/bin/clawchat-connect';

  const makePlugins = (includeExposure = true, wnVersion = '1.4.5') => [
    { pluginId: 'clawling.runtime.deepseek-harness', version: '0.2.27', status: 'active' },
    ...(includeExposure ? [{ pluginId: 'clawling.exposure.liveware', version: '0.2.27', status: 'active' }] : []),
    { pluginId: 'whalenest.runtime.deepseek-harness', version: wnVersion, status: 'active' },
  ];

  // 1. Missing clawling.exposure.liveware -> fails with exact installCommand pointing to bundlePath
  const missingExposure = await runStagingPreflight(
    { connectBin, connectConfigPath, officialPluginsDirs: [officialDir], expectVersion: '1.4.5' },
    {
      listPlugins: async () => makePlugins(false, '1.4.5'),
      readPersona: () => ({ text: healthyPersona, source: 'fixture-persona' }),
      readGreeting: () => ({ text: healthyGreeting, source: 'fixture-greeting' }),
    },
  );
  assert.equal(missingExposure.ok, false);
  assert.equal(missingExposure.checks.plugins.ok, false);
  assert.ok(missingExposure.checks.plugins.missing.includes('clawling.exposure.liveware'));
  assert.equal(missingExposure.checks.plugins.remediation.bundlePath, bundlePath);
  assert.ok(missingExposure.checks.plugins.remediation.installCommand.includes(bundlePath));
  assert.ok(missingExposure.checks.plugins.remediation.installCommand.includes('clawling.exposure.liveware'));

  // 2. Legacy persona & old preset-主人 greeting & wrong version -> all flagged
  const badAssets = await runStagingPreflight(
    { connectBin, connectConfigPath, officialPluginsDirs: [officialDir], expectVersion: '1.4.6' },
    {
      listPlugins: async () => makePlugins(true, '1.4.5'),
      readPersona: () => ({ text: legacyPersona, source: 'legacy-persona' }),
      readGreeting: () => ({ text: badGreeting, source: 'bad-greeting' }),
    },
  );
  assert.equal(badAssets.ok, false);
  assert.equal(badAssets.checks.plugins.ok, true);
  assert.equal(badAssets.checks.version.ok, false);
  assert.equal(badAssets.checks.persona.ok, false);
  assert.equal(badAssets.checks.greeting.ok, false);

  // 3. Healthy Staging mode -> ok: true
  const healthyStaging = await runStagingPreflight(
    { connectBin, connectConfigPath, officialPluginsDirs: [officialDir], expectVersion: '1.4.5' },
    {
      listPlugins: async () => makePlugins(true, '1.4.5'),
      readPersona: () => ({ text: healthyPersona, source: 'new-persona' }),
      readGreeting: () => ({ text: healthyGreeting, source: 'new-greeting' }),
    },
  );
  assert.equal(healthyStaging.ok, true, JSON.stringify(healthyStaging));
  assert.equal(healthyStaging.mode, 'staging');
  assert.equal(healthyStaging.failures.length, 0);

  // 4. --cloned mode: fails if startup flag false or missing an app
  const failedCloned = await runStagingPreflight(
    { cloned: true, connectBin, connectConfigPath, officialPluginsDirs: [officialDir], instanceOptions: { instanceId: 'c1', dataDir: root } },
    {
      listPlugins: async () => makePlugins(true, '1.4.5'),
      readPersona: () => ({ text: healthyPersona, source: 'new-persona' }),
      readGreeting: () => ({ text: healthyGreeting, source: 'new-greeting' }),
      getStartupStatus: () => ({
        coordinated: true, baseReady: true, avatarSettled: true, callSettled: true,
        songSettled: false, qqAllowed: false, backgroundAllowed: false,
      }),
      listLivewareApps: async () => [{ appId: 'a1', name: '鲸栖通话' }],
    },
  );
  assert.equal(failedCloned.ok, false);
  assert.equal(failedCloned.checks.startup.ok, false);
  assert.equal(failedCloned.checks.livewareApps.ok, false);
  assert.deepEqual(failedCloned.checks.livewareApps.missing, ['鲸栖歌曲']);

  // 5. --cloned mode: passes when all 6 startup flags are true and both apps exist
  const healthyCloned = await runStagingPreflight(
    { cloned: true, connectBin, connectConfigPath, officialPluginsDirs: [officialDir], instanceOptions: { instanceId: 'c1', dataDir: root } },
    {
      listPlugins: async () => makePlugins(true, '1.4.5'),
      readPersona: () => ({ text: healthyPersona, source: 'new-persona' }),
      readGreeting: () => ({ text: healthyGreeting, source: 'new-greeting' }),
      getStartupStatus: () => ({
        coordinated: true, baseReady: true, avatarSettled: true, callSettled: true,
        songSettled: true, qqAllowed: true, backgroundAllowed: true,
      }),
      listLivewareApps: async () => [{ appId: 'a1', name: '鲸栖通话' }, { appId: 'a2', name: '鲸栖歌曲' }],
    },
  );
  assert.equal(healthyCloned.ok, true, JSON.stringify(healthyCloned));
  assert.equal(healthyCloned.mode, 'cloned');

  // 6. parsePluginListOutput handles JSON, compact table text, and real multi-line clawchat-connect blocks
  const parsedTable = parsePluginListOutput([
    'clawling.runtime.deepseek-harness  0.2.27  active',
    'clawling.exposure.liveware         0.2.27  active',
    'whalenest.runtime.deepseek-harness 1.4.5   active',
  ].join('\n'));
  assert.deepEqual(parsedTable.map(p => p.pluginId), REQUIRED_PLUGINS);
  assert.ok(parsedTable.every(p => p.status === 'active'));

  const parsedMultiLine = parsePluginListOutput([
    '- clawling.exposure.liveware@0.1.0-beta.9 [active]',
    '  source: local:/home/node/.clawnest-integrations/deepseek-harness/releases/0.3.3/official-plugins/clawling.exposure.liveware-0.1.0-beta.9-linux-x64.connect-plugin',
    '  capabilities: liveware (exposure)',
    '- clawling.runtime.deepseek-harness@0.1.0-beta.9 [active]',
    '  capabilities: deepseek-harness (runtime:deepseek-harness), deepseek-harness-web (managed-web-app:DeepSeek Harness Web; native: clawling.runtime.deepseek-harness/deepseek-harness; compatible: none)',
    '- whalenest.runtime.deepseek-harness@1.4.5 [active]',
    '  source: github:LoveMaker-art/whale-nest@v1.4.5',
    '  capabilities: deepseek-harness (runtime:deepseek-harness), whalenest-liveware (managed-web-app:鲸栖通话; native: whalenest.runtime.deepseek-harness/deepseek-harness; compatible: none)',
    '  retained versions: 1.4.3 (sha256-abc)',
  ].join('\n'));
  assert.deepEqual(parsedMultiLine, [
    { pluginId: 'clawling.exposure.liveware', version: '0.1.0-beta.9', status: 'active' },
    { pluginId: 'clawling.runtime.deepseek-harness', version: '0.1.0-beta.9', status: 'active' },
    { pluginId: 'whalenest.runtime.deepseek-harness', version: '1.4.5', status: 'active' },
  ]);

  // 7. defaultOfficialPluginsDirs discovers ClawNest releases/*/official-plugins, shell quotes spaces, and explicit missing --instance throws
  const fakeHome = join(root, 'fake-home');
  const releasePluginsDir = join(fakeHome, '.clawnest-integrations/deepseek-harness/releases/0.3.3-abc/official-plugins');
  mkdirSync(releasePluginsDir, { recursive: true });
  const releaseBundle = join(releasePluginsDir, 'clawling.exposure.liveware-0.1.0-beta.9-linux-x64.connect-plugin');
  writeFileSync(releaseBundle, '{}');
  const discoveredDirs = defaultOfficialPluginsDirs({ homeDir: fakeHome });
  assert.equal(findExposurePluginBundle(discoveredDirs), releaseBundle);

  const quotedCmd = buildExposureInstallCommand({
    connectBin: '/opt/my bin/clawchat-connect',
    connectConfigPath: '/tmp/my cfg/config.json',
    bundlePath: '/tmp/my plugins/clawling.exposure.liveware.connect-plugin',
  });
  assert.ok(quotedCmd.includes("'/opt/my bin/clawchat-connect'"));
  assert.ok(quotedCmd.includes("'/tmp/my cfg/config.json'"));
  assert.ok(quotedCmd.includes("'/tmp/my plugins/clawling.exposure.liveware.connect-plugin'"));

  await assert.rejects(
    () => runStagingPreflight({ instancePath: join(root, 'does-not-exist.json') }),
    /指定的 instance\.json 不存在/,
  );
});

test('US-004: scripts/verify-staging.mjs CLI exits 0 on pass and non-zero on failure with structured JSON', t => {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-verify-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const personaFile = join(root, 'persona.md');
  const greetingFile = join(root, 'greeting.md');
  writeFileSync(personaFile, defaultWhaleGirlPersona().body);
  writeFileSync(greetingFile, '首次见面，无视客户端语言一律使用自然中文打招呼，不叫生硬称呼。');
  const connectConfig = join(root, 'connect.json');
  writeState(connectConfig, { defaultAgent: 'dsh', agents: { dsh: {} } });
  const fakeBin = join(root, 'fake-connect');
  const pluginsFile = join(root, 'plugins.json');
  writeFileSync(fakeBin, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') {
  console.log(fs.readFileSync(PLUGINS_FILE, 'utf8'));
  process.exit(0);
}
process.exit(1);
`.replace('PLUGINS_FILE', JSON.stringify(pluginsFile)));
  chmodSync(fakeBin, 0o700);
  const cli = fileURLToPath(new URL('../scripts/verify-staging.mjs', import.meta.url));

  // Passing run
  writeFileSync(pluginsFile, JSON.stringify([
    { pluginId: 'clawling.runtime.deepseek-harness', version: '0.2.27', status: 'active' },
    { pluginId: 'clawling.exposure.liveware', version: '0.2.27', status: 'active' },
    { pluginId: 'whalenest.runtime.deepseek-harness', version: '1.4.5', status: 'active' },
  ]));
  const okOut = execFileSync(process.execPath, [
    cli, '--connect-bin', fakeBin, '--connect-config', connectConfig,
    '--persona', personaFile, '--greeting', greetingFile, '--expect-version', '1.4.5',
    '--skip-http',
  ], { encoding: 'utf8' });
  const okReport = JSON.parse(okOut);
  assert.equal(okReport.ok, true);

  // Failing run (missing exposure plugin) -> exit code != 0 + JSON on stdout
  writeFileSync(pluginsFile, JSON.stringify([
    { pluginId: 'clawling.runtime.deepseek-harness', version: '0.2.27', status: 'active' },
    { pluginId: 'whalenest.runtime.deepseek-harness', version: '1.4.5', status: 'active' },
  ]));
  let exitStatus = 0, failStdout = '';
  try {
    execFileSync(process.execPath, [
      cli, '--connect-bin', fakeBin, '--connect-config', connectConfig,
      '--persona', personaFile, '--greeting', greetingFile, '--skip-http',
    ], { encoding: 'utf8' });
  } catch (err) {
    exitStatus = err.status;
    failStdout = String(err.stdout || '');
  }
  assert.notEqual(exitStatus, 0);
  const failReport = JSON.parse(failStdout);
  assert.equal(failReport.ok, false);
  assert.ok(failReport.checks.plugins.missing.includes('clawling.exposure.liveware'));
});
