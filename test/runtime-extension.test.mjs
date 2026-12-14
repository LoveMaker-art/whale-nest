import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeState } from '../src/state.mjs';
import { bootstrapInCore, extendRuntimeEntry } from '../src/runtime-extension.mjs';

function makeRuntimeExtensionFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-runtime-ext-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dshHome = join(root, '.dsh');
  const dataDir = join(dshHome, 'companion/aurabot-v1');
  const cwd = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const instancePath = join(dataDir, 'instance.json');
  writeState(instancePath, {
    instanceId: 'runtime-ext-cold-start-test',
    home: dshHome,
    dataDir,
    cwd,
    clawchat: {
      firstBinding: true,
      delivery: {
        connectBin: '/usr/local/bin/clawchat-connect',
        configPath: join(root, 'missing-connect-config.json'),
      },
    },
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: { enabled: false },
  });

  const savedEnv = {
    DSH_HOME: process.env.DSH_HOME,
    WHALENEST_CORE_EPOCH: process.env.WHALENEST_CORE_EPOCH,
    CLAWCHAT_PRESERVE_PUBLICATIONS_ON_SHUTDOWN: process.env.CLAWCHAT_PRESERVE_PUBLICATIONS_ON_SHUTDOWN,
    WHALENEST_NODE_EXECUTABLE: process.env.WHALENEST_NODE_EXECUTABLE,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DSH_HOME = dshHome;
  delete process.env.WHALENEST_CORE_EPOCH;

  return { root, dshHome, dataDir, cwd, instancePath };
}

test('bootstrapInCore passes initialReconcileDelayMs: 5000 on cold start when runtime.json or expressions/seed.json is absent', async t => {
  const f = makeRuntimeExtensionFixture(t);
  const calls = [];
  const startManagedServices = async (path, opts) => {
    calls.push({ path, opts });
    return { status: 'ready', release: async () => {} };
  };
  const serviceArgv = ['node', 'clawchat-connect', 'service', 'exec'];

  // 1. Neither runtime.json nor expressions/seed.json exists -> cold start (5000ms)
  await bootstrapInCore({}, undefined, { startManagedServices, argv: serviceArgv });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, f.instancePath);
  assert.deepEqual(calls[0].opts, { initialReconcileDelayMs: 5000 });

  // 2. Only runtime.json exists (expressions/seed.json still missing) -> cold start (5000ms)
  writeState(join(f.dataDir, 'runtime.json'), { schema: 1 });
  await bootstrapInCore({}, undefined, { startManagedServices, argv: serviceArgv });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].opts, { initialReconcileDelayMs: 5000 });

  // 3. Only expressions/seed.json exists (runtime.json missing) -> cold start (5000ms)
  rmSync(join(f.dataDir, 'runtime.json'), { force: true });
  writeState(join(f.dataDir, 'expressions/seed.json'), { schema: 2, instanceId: 'runtime-ext-cold-start-test', imported: {} });
  await bootstrapInCore({}, undefined, { startManagedServices, argv: serviceArgv });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].opts, { initialReconcileDelayMs: 5000 });
});

test('bootstrapInCore and extendRuntimeEntry keep 0 delay on warm restart once runtime.json and expressions/seed.json exist', async t => {
  const f = makeRuntimeExtensionFixture(t);
  writeState(join(f.dataDir, 'runtime.json'), { schema: 1 });
  writeState(join(f.dataDir, 'expressions/seed.json'), { schema: 2, instanceId: 'runtime-ext-cold-start-test', imported: {} });

  const calls = [];
  const startManagedServices = async (path, opts) => {
    calls.push({ path, opts });
    return { status: 'ready', release: async () => {} };
  };
  const serviceArgv = ['node', 'clawchat-connect', 'service', 'exec'];

  await bootstrapInCore({}, undefined, { startManagedServices, argv: serviceArgv });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, f.instancePath);
  assert.equal(calls[0].opts?.initialReconcileDelayMs ?? 0, 0);

  // extendRuntimeEntry().activate() forwards the same warm-restart behavior
  const base = {
    activate(ctx) {
      ctx.hostCapabilities.get('runtime-provider').register({ create() { return {}; } });
      return { activated: true };
    },
  };
  const context = {
    activationGeneration: 1,
    hostCapabilities: { get: () => ({ register() {} }) },
  };
  await extendRuntimeEntry(base, {
    startManagedServices,
    argv: serviceArgv,
  }).activate(context);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts?.initialReconcileDelayMs ?? 0, 0);

  // Removing expressions/seed.json turns activation back into cold-start staggered boot
  rmSync(join(f.dataDir, 'expressions/seed.json'), { force: true });
  await extendRuntimeEntry(base, {
    startManagedServices,
    argv: serviceArgv,
  }).activate(context);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].opts, { initialReconcileDelayMs: 5000 });
});
