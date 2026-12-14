import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readState, writeState } from '../src/state.mjs';
import { startupStatus } from '../src/startup-state.mjs';
import { createManagedServices, detectExternalServices } from '../src/managed-services.mjs';
import { startManagedServicesWorker } from '../src/managed-services-worker.mjs';
import { bootstrapInCore, extendRuntimeEntry } from '../src/runtime-extension.mjs';

function makeTempDir(t, prefix = 'whalenest-managed-svc-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.stdin = Object.assign(new EventEmitter(), {
    ended: false,
    end() {
      this.ended = true;
    },
  });
  child.kill = sig => {
    child.signals.push(sig ?? 'SIGTERM');
    return true;
  };
  child.finish = (code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  return child;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function getProcessGroupId(pid) {
  const res = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' });
  assert.equal(res.status, 0, `ps failed for pid ${pid}: ${res.stderr}`);
  const pgid = Number(res.stdout.trim());
  assert.ok(Number.isSafeInteger(pgid) && pgid > 0, `invalid pgid output: ${res.stdout}`);
  return pgid;
}

async function waitForPidExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await delay(40);
  }
  return !isPidAlive(pid);
}

test('startupStatus handles missing coreEpoch and null liveware records without TypeError, and settles unstarted/idle optional QQ', t => {
  const dataDir = makeTempDir(t, 'whalenest-startup-null-');
  const oldId = process.env.CLAWNEST_INSTANCE_ID;
  process.env.CLAWNEST_INSTANCE_ID = 'fresh-clone';
  t.after(() => {
    if (oldId === undefined) delete process.env.CLAWNEST_INSTANCE_ID;
    else process.env.CLAWNEST_INSTANCE_ID = oldId;
  });
  const identity = { account: 'dsh', agent: 'clone-agent', owner: 'owner', conversation: 'clone-dm' };
  const gatewayDir = join(dataDir, 'qq-gateways', 'snowluma-v2.4.2');
  const options = {
    instanceId: 'clone-test',
    dataDir,
    cwd: dataDir,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    clawchat: { firstBinding: true, route: { account: 'dsh', sender: 'owner', conversation: 'clone-dm' } },
    qq: { enabled: false, gateway: { type: 'snowluma', loginQrFile: join(gatewayDir, 'login/qr.json') } },
  };
  writeState(join(dataDir, 'first-binding.json'), {
    identity,
    platformInstanceId: 'fresh-clone',
    avatar: { state: 'confirmed' },
  });

  // binding-core.json, managed-liveware.json and song-liveware.json are all missing (null)
  const cold = startupStatus(options);
  assert.equal(cold.coordinated, true);
  assert.equal(cold.coreEpoch, undefined);
  assert.equal(cold.baseReady, false);
  assert.equal(cold.callSettled, false);
  assert.equal(cold.songSettled, false);
  assert.equal(cold.qqSettled, true);
  assert.equal(cold.backgroundAllowed, false);

  // Now bring base + call + song up with QQ disabled and managed-status.json still absent
  writeState(join(dataDir, 'binding-core.json'), {
    instanceId: 'clone-test',
    coreEpoch: 'epoch-1',
    platformInstanceId: 'fresh-clone',
    state: 'prepared',
    identity,
    pid: process.pid,
  });
  writeState(join(dataDir, 'binding-runtime.json'), {
    coreEpoch: 'epoch-1',
    identity,
    pid: process.pid,
  });
  writeState(join(dataDir, 'managed-liveware.json'), { legacy: { url: 'stable' }, publication: { url: 'managed' } });
  writeState(join(dataDir, 'song-liveware.json'), { url: 'https://song.example.test/' });

  const readyNoQQ = startupStatus(options);
  assert.equal(readyNoQQ.baseReady, true);
  assert.equal(readyNoQQ.qqSettled, true);
  assert.equal(readyNoQQ.backgroundAllowed, true);

  // Explicit on-demand-idle marker also settles QQ
  writeState(join(gatewayDir, 'managed-status.json'), {
    ready: false,
    loggedIn: false,
    reason: 'on-demand-idle',
    coreEpoch: 'epoch-1',
    at: Date.now(),
  });
  const readyIdleQQ = startupStatus(options);
  assert.equal(readyIdleQQ.qqSettled, true);
  assert.equal(readyIdleQQ.backgroundAllowed, true);

  // Enabled QQ without managed-status.json must NOT settle prematurely
  rmSync(join(gatewayDir, 'managed-status.json'), { force: true });
  const enabledNoStatus = startupStatus({ ...options, qq: { ...options.qq, enabled: true } });
  assert.equal(enabledNoStatus.qqSettled, false);
  assert.equal(enabledNoStatus.backgroundAllowed, false);
});

test('createManagedServices boots call/song, keeps qq off by default, wakes qq on demand, and reclaims qq when idle', async t => {
  const root = makeTempDir(t);
  const dataDir = join(root, 'data');
  const gatewayBase = join(root, 'qq-gateways');
  const snowDir = join(gatewayBase, 'snowluma-v2.4.2');
  const loginDir = join(snowDir, 'login');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(loginDir, { recursive: true });
  const bootstrapPy = join(gatewayBase, 'bootstrap-qq-gateway.py');
  writeFileSync(bootstrapPy, '#!/usr/bin/env python3\n');

  const instancePath = join(root, 'instance.json');
  const loginRequestFile = join(loginDir, 'request.json');
  const loginQrFile = join(loginDir, 'qr.json');
  const tokenFile = join(snowDir, 'operator-password');
  const managedStatusFile = join(snowDir, 'managed-status.json');
  const options = {
    instanceId: 'svc-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: {
      enabled: false,
      gateway: { type: 'snowluma', tokenFile, loginQrFile, loginRequestFile },
    },
  };
  writeState(instancePath, options);

  let currentTime = 1_700_000_000_000;
  let nextPid = 41000;
  const spawned = [];
  const childrenByPid = new Map();
  const signals = [];

  const manager = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: join(root, '.clawling/supervisord'),
    pollIntervalMs: 60_000,
    now: () => currentTime,
    spawn(cmd, args, spawnOpts) {
      const child = makeFakeChild(nextPid++);
      const entry = { cmd, args, spawnOpts, child };
      spawned.push(entry);
      childrenByPid.set(child.pid, child);
      return child;
    },
    killProcess(pid, sig) {
      signals.push([pid, sig]);
      const absPid = Math.abs(pid);
      const child = childrenByPid.get(absPid);
      if (child && child.exitCode === null && (sig === 'SIGTERM' || sig === 'SIGKILL')) {
        queueMicrotask(() => {
          if (child.exitCode === null) child.finish(0, sig);
        });
      }
    },
    isPidAlive: pid => {
      if (pid === process.pid) return true;
      const child = childrenByPid.get(Math.abs(pid));
      return Boolean(child && child.exitCode === null);
    },
    log() {},
  });
  t.after(() => manager.stop());

  const started = await manager.start();
  assert.equal(started.started, true);
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), true);

  // Only call and song started; qq stays off
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].args[1], 'call');
  assert.equal(spawned[1].args[1], 'song');
  assert.deepEqual(spawned[0].spawnOpts.stdio, ['pipe', 'ignore', 'inherit']);
  assert.equal(spawned[0].spawnOpts.env.WHALENEST_STDIN_LEASE, '1');
  assert.deepEqual(spawned[1].spawnOpts.stdio, ['pipe', 'ignore', 'inherit']);
  assert.equal(spawned[1].spawnOpts.env.WHALENEST_STDIN_LEASE, '1');
  assert.equal(manager.status().services.call.state, 'running');
  assert.equal(manager.status().services.song.state, 'running');
  assert.equal(manager.status().services.qq.state, 'stopped');

  // Single-instance lock blocks a second manager while first is alive
  const second = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: join(root, '.clawling/supervisord'),
    spawn() {
      assert.fail('Locked manager must not spawn services');
    },
    log() {},
  });
  const secondStart = await second.start();
  assert.equal(secondStart.started, false);
  assert.equal(secondStart.reason, 'already-locked');

  // Write a fresh loginRequestFile (wakeOnly: true) -> wakes QQ using bootstrap-qq-gateway.py
  writeState(loginRequestFile, { wakeOnly: true, requestedAt: currentTime });
  await manager.reconcile();
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].args[0], '-B');
  assert.equal(spawned[2].args[1], bootstrapPy);
  assert.equal(spawned[2].spawnOpts.env.PYTHONDONTWRITEBYTECODE, '1');
  assert.deepEqual(spawned[2].spawnOpts.stdio, ['ignore', 'ignore', 'inherit']);
  assert.equal(spawned[2].spawnOpts.env.WHALENEST_STDIN_LEASE, undefined);
  assert.equal(manager.status().services.qq.state, 'running');

  // While managed-status.json reports loggedIn: true, QQ must NOT be reclaimed even after login window expires
  writeState(managedStatusFile, { ready: true, loggedIn: true, at: currentTime });
  currentTime += 20 * 60 * 1000;
  await manager.reconcile();
  assert.equal(manager.status().services.qq.state, 'running');

  // After user logs out / disconnects (loggedIn: false) and login request is expired -> reclaim QQ and write on-demand-idle
  writeState(managedStatusFile, { ready: true, loggedIn: false, at: currentTime });
  await manager.reconcile();
  assert.equal(manager.status().services.qq.state, 'stopped');
  const statusAfterIdle = readState(managedStatusFile, null);
  assert.equal(statusAfterIdle?.ready, false);
  assert.equal(statusAfterIdle?.reason, 'on-demand-idle');

  // Remove bootstrap-qq-gateway.py and trigger via qq.enabled=true -> falls back to deploy/serve-qq-gateway.py
  rmSync(bootstrapPy, { force: true });
  writeState(instancePath, { ...options, qq: { ...options.qq, enabled: true } });
  await manager.reconcile();
  assert.equal(spawned.length, 4);
  assert.equal(spawned[3].args[0], '-B');
  assert.match(spawned[3].args[1], /deploy\/serve-qq-gateway\.py$/);
  assert.equal(spawned[3].spawnOpts.env.PYTHONDONTWRITEBYTECODE, '1');

  await manager.stop();
  assert.equal(spawned[0].child.stdin.listenerCount('error') > 0, true, 'call child.stdin must bind error listener');
  assert.equal(spawned[1].child.stdin.listenerCount('error') > 0, true, 'song child.stdin must bind error listener');
  assert.equal(spawned[0].child.stdin.ended, true, 'stopSlot must close call child.stdin');
  assert.equal(spawned[1].child.stdin.ended, true, 'stopSlot must close song child.stdin');
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), false);

  // Stale lock (dead PID) is cleaned up and acquired automatically
  writeState(join(dataDir, 'managed-services.lock'), { schema: 1, instanceId: 'svc-test', pid: 99999999, token: 'stale' });
  const recovered = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: join(root, '.clawling/supervisord'),
    pollIntervalMs: 60_000,
    isPidAlive: pid => pid === process.pid,
    spawn() {
      const child = makeFakeChild(nextPid++);
      childrenByPid.set(child.pid, child);
      return child;
    },
    killProcess(pid, sig) {
      const child = childrenByPid.get(Math.abs(pid));
      if (child && child.exitCode === null) child.finish(0, sig);
    },
    log() {},
  });
  t.after(() => recovered.stop());
  const recStart = await recovered.start();
  assert.equal(recStart.started, true);
  await recovered.stop();
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), false);
});

test('createManagedServices retries crashed services with exponential backoff and resets after stable run', async t => {
  const root = makeTempDir(t);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const instancePath = join(root, 'instance.json');
  writeState(instancePath, {
    instanceId: 'backoff-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: false } },
    qq: { enabled: false },
  });

  let nowMs = 10_000;
  let nextPid = 51000;
  const children = [];

  const manager = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: join(root, '.clawling/supervisord'),
    pollIntervalMs: 60_000,
    backoffDelaysMs: [2000, 5000, 10000, 30000],
    stableResetMs: 60_000,
    now: () => nowMs,
    spawn() {
      const child = makeFakeChild(nextPid++);
      children.push(child);
      return child;
    },
    killProcess(pid, sig) {
      const child = children.find(c => c.pid === Math.abs(pid));
      if (child && child.exitCode === null) child.finish(0, sig);
    },
    log() {},
  });
  t.after(() => manager.stop());

  await manager.start();
  assert.equal(children.length, 1);

  // Crash #1 -> 2000ms backoff
  children[0].finish(1);
  assert.equal(manager.status().services.call.state, 'backoff');
  assert.equal(manager.status().services.call.nextRetryAt, 12_000);
  nowMs = 11_999;
  await manager.reconcile();
  assert.equal(children.length, 1);
  nowMs = 12_000;
  await manager.reconcile();
  assert.equal(children.length, 2);

  // Crash #2 -> 5000ms backoff
  children[1].finish(1);
  assert.equal(manager.status().services.call.nextRetryAt, 17_000);
  nowMs = 17_000;
  await manager.reconcile();
  assert.equal(children.length, 3);

  // Stable run >= 60s -> next crash resets backoff to 2000ms
  nowMs += 65_000;
  children[2].finish(1);
  assert.equal(manager.status().services.call.nextRetryAt, nowMs + 2000);
});

test('createManagedServices detects and avoids running legacy supervisord services without port conflict', async t => {
  const root = makeTempDir(t);
  const dataDir = join(root, 'data');
  const supDir = join(root, '.clawling/supervisord');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(supDir, { recursive: true });
  writeFileSync(join(supDir, 'whalenest-call.conf'), '[program:whalenest-call]\n');
  writeFileSync(join(supDir, 'whalenest-song.conf'), '[program:whalenest-song]\n');
  writeFileSync(join(supDir, 'whalenest-qq.conf'), '[program:whalenest-qq]\n');

  const statusMap = {
    'whalenest-call': 'whalenest-call                   Running   pid 101, uptime 0:10:00\n',
    'whalenest-song': 'whalenest-song                   Stopped   Not started\n',
    'whalenest-qq': 'whalenest-qq                     STARTING  pid 102\n',
  };
  const external = detectExternalServices({
    supervisordDir: supDir,
    runStatus: name => statusMap[name] ?? '',
  });
  assert.deepEqual(external, { call: true, song: false, qq: true });

  const instancePath = join(root, 'instance.json');
  writeState(instancePath, {
    instanceId: 'legacy-compat',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: { enabled: true },
  });

  const spawnedKinds = [];
  const children = [];
  let nextPid = 61000;
  const manager = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: supDir,
    pollIntervalMs: 60_000,
    runStatus: name => statusMap[name] ?? '',
    spawn(_cmd, args) {
      spawnedKinds.push(args[1] ?? args[0]);
      const child = makeFakeChild(nextPid++);
      children.push(child);
      return child;
    },
    killProcess(pid, sig) {
      const child = children.find(c => c.pid === Math.abs(pid));
      if (child && child.exitCode === null) child.finish(0, sig);
    },
    log() {},
  });
  t.after(() => manager.stop());

  await manager.start();
  // call & qq are running under legacy supervisord -> skipped; song is stopped -> managed by worker
  assert.deepEqual(spawnedKinds, ['song']);
  assert.equal(manager.status().services.call.state, 'external');
  assert.equal(manager.status().services.song.state, 'running');
  assert.equal(manager.status().services.qq.state, 'external');
});

test('managed-services-worker cleanly drains all child processes and lock when stdin lease closes', { timeout: 15000 }, async t => {
  const root = makeTempDir(t, 'whalenest-worker-lease-');
  const dataDir = join(root, 'data');
  const stubRoot = join(root, 'stub-pkg');
  mkdirSync(join(stubRoot, 'src'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const stubEntry = join(stubRoot, 'entry.mjs');
  writeFileSync(stubEntry, 'export default {};\n');
  writeFileSync(
    join(stubRoot, 'src/liveware-service.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function serveLiveware(kind, configPath, signal) {
  const dataDir = JSON.parse(readFileSync(configPath, 'utf8')).dataDir;
  writeFileSync(join(dataDir, 'child-' + kind + '.pid'), String(process.pid));
  await new Promise(resolve => {
    if (signal.aborted) return resolve();
    const keepAlive = setInterval(() => {}, 10_000);
    signal.addEventListener('abort', () => { clearInterval(keepAlive); resolve(); }, { once: true });
  });
}
export function createLivewareSelectionCheck() { return async () => true; }
`
  );

  writeState(join(dataDir, 'installation.json'), {
    schema: 1,
    pluginId: 'whalenest.runtime.deepseek-harness',
    root: stubRoot,
    entryPath: stubEntry,
    version: '1.0.0-fixture',
    activationGeneration: 1,
  });

  const instancePath = join(root, 'instance.json');
  writeState(instancePath, {
    instanceId: 'worker-lease-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: { enabled: false },
  });

  const worker = await startManagedServicesWorker(instancePath, {
    singleton: false,
    nodeExecutable: process.execPath,
    env: { HOME: root },
  });
  t.after(() => worker.release());

  assert.equal(worker.status, 'ready');
  assert.ok(Number.isSafeInteger(worker.pid) && worker.pid > 0);
  // Worker must run in its own detached process group so supervisord killasgroup on Core cannot SIGKILL it early
  assert.equal(getProcessGroupId(worker.pid), worker.pid, 'worker must lead its own detached process group');
  assert.notEqual(getProcessGroupId(worker.pid), getProcessGroupId(process.pid), 'worker must not share parent process group');

  // Wait for both real call and song child processes to write their PIDs
  const callPidFile = join(dataDir, 'child-call.pid');
  const songPidFile = join(dataDir, 'child-song.pid');
  let callPid, songPid;
  for (let i = 0; i < 80; i++) {
    if (existsSync(callPidFile) && existsSync(songPidFile)) {
      callPid = Number(readFileSync(callPidFile, 'utf8').trim());
      songPid = Number(readFileSync(songPidFile, 'utf8').trim());
      if (callPid > 0 && songPid > 0) break;
    }
    await delay(50);
  }
  assert.ok(callPid > 0 && isPidAlive(callPid), 'call child should be running');
  assert.ok(songPid > 0 && isPidAlive(songPid), 'song child should be running');
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), true);

  // Close stdin lease via release() -> worker must exit cleanly and leave 0 orphan processes
  await worker.release();
  assert.equal(isPidAlive(worker.pid), false, 'worker should have exited');
  assert.equal(isPidAlive(callPid), false, 'call child must not be orphaned');
  assert.equal(isPidAlive(songPid), false, 'song child must not be orphaned');
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), false, 'lock file must be cleaned up');
});

test('Bug 5: SIGKILL on managed-services-worker leaves 0 orphan call/song/grandchild processes via WHALENEST_STDIN_LEASE and standalone CLI is unaffected', { timeout: 15000 }, async t => {
  const root = makeTempDir(t, 'whalenest-stdin-lease-');
  const dataDir = join(root, 'data');
  const stubRoot = join(root, 'stub-pkg');
  mkdirSync(join(stubRoot, 'src'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const stubEntry = join(stubRoot, 'entry.mjs');
  writeFileSync(stubEntry, 'export default {};\n');
  // Stub serveLiveware: "call" also spawns a grandchild process (simulating python3 :8897) and kills it on abort
  writeFileSync(
    join(stubRoot, 'src/liveware-service.mjs'),
    `import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function serveLiveware(kind, configPath, signal) {
  const dataDir = JSON.parse(readFileSync(configPath, 'utf8')).dataDir;
  writeFileSync(join(dataDir, 'child-' + kind + '.pid'), String(process.pid));
  let grandchild = null;
  if (kind === 'call') {
    grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
    writeFileSync(join(dataDir, 'grandchild-call.pid'), String(grandchild.pid));
  }
  try {
    await new Promise(resolve => {
      if (signal.aborted) return resolve();
      const keepAlive = setInterval(() => {}, 10_000);
      signal.addEventListener('abort', () => { clearInterval(keepAlive); resolve(); }, { once: true });
    });
  } finally {
    if (grandchild && grandchild.exitCode === null) {
      grandchild.kill('SIGTERM');
      await new Promise(resolve => grandchild.once('exit', resolve));
    }
  }
}
export function createLivewareSelectionCheck() { return async () => true; }
`
  );

  writeState(join(dataDir, 'installation.json'), {
    schema: 1,
    pluginId: 'whalenest.runtime.deepseek-harness',
    root: stubRoot,
    entryPath: stubEntry,
    version: '1.0.0-fixture',
    activationGeneration: 1,
  });

  const instancePath = join(root, 'instance.json');
  writeState(instancePath, {
    instanceId: 'sigkill-worker-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: { enabled: false },
  });

  // 1. SIGKILL worker directly -> stdin pipe EOF must abort call (+ grandchild) & song with 0 orphans
  const worker = await startManagedServicesWorker(instancePath, {
    singleton: false,
    nodeExecutable: process.execPath,
    env: { HOME: root },
  });
  let callPid, grandchildPid, songPid;
  t.after(() => {
    for (const pid of [grandchildPid, callPid, songPid, worker.pid]) {
      if (pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  });

  const callPidFile = join(dataDir, 'child-call.pid');
  const grandchildPidFile = join(dataDir, 'grandchild-call.pid');
  const songPidFile = join(dataDir, 'child-song.pid');
  for (let i = 0; i < 80; i++) {
    if (existsSync(callPidFile) && existsSync(grandchildPidFile) && existsSync(songPidFile)) {
      callPid = Number(readFileSync(callPidFile, 'utf8').trim());
      grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
      songPid = Number(readFileSync(songPidFile, 'utf8').trim());
      if (callPid > 0 && grandchildPid > 0 && songPid > 0) break;
    }
    await delay(50);
  }
  assert.ok(callPid > 0 && isPidAlive(callPid), 'call child should be running');
  assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid), 'call grandchild should be running');
  assert.ok(songPid > 0 && isPidAlive(songPid), 'song child should be running');

  process.kill(worker.pid, 'SIGKILL');
  await worker.stopped;
  assert.equal(await waitForPidExit(callPid, 5000), true, 'call must exit immediately on worker SIGKILL');
  assert.equal(await waitForPidExit(grandchildPid, 5000), true, 'call grandchild (:8897) must not be orphaned');
  assert.equal(await waitForPidExit(songPid, 5000), true, 'song must exit immediately on worker SIGKILL');

  // 2. Direct liveware-service.mjs CLI with WHALENEST_STDIN_LEASE='1' exits 0 on stdin EOF
  const livewareEntry = fileURLToPath(new URL('../src/liveware-service.mjs', import.meta.url));
  rmSync(songPidFile, { force: true });
  const leased = spawn(process.execPath, [livewareEntry, 'song', instancePath], {
    env: { ...process.env, HOME: root, WHALENEST_STDIN_LEASE: '1' },
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  t.after(() => { if (leased.exitCode === null) leased.kill('SIGKILL'); });
  for (let i = 0; i < 60 && !existsSync(songPidFile); i++) await delay(40);
  assert.equal(existsSync(songPidFile), true, 'leased liveware-service should have started');
  const leasedExit = new Promise(resolve => leased.once('exit', (code, signal) => resolve({ code, signal })));
  leased.stdin.end();
  const leasedOutcome = await Promise.race([leasedExit, delay(4000).then(() => null)]);
  assert.deepEqual(leasedOutcome, { code: 0, signal: null }, 'WHALENEST_STDIN_LEASE=1 must exit cleanly with code 0 on stdin EOF');

  // 3. Direct standalone CLI without WHALENEST_STDIN_LEASE ignores stdin EOF and stays running until SIGTERM
  rmSync(songPidFile, { force: true });
  const standaloneEnv = { ...process.env, HOME: root };
  delete standaloneEnv.WHALENEST_STDIN_LEASE;
  const standalone = spawn(process.execPath, [livewareEntry, 'song', instancePath], {
    env: standaloneEnv,
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  t.after(() => { if (standalone.exitCode === null) standalone.kill('SIGKILL'); });
  for (let i = 0; i < 60 && !existsSync(songPidFile); i++) await delay(40);
  assert.equal(existsSync(songPidFile), true, 'standalone liveware-service should have started');
  standalone.stdin.end();
  await delay(250);
  assert.equal(standalone.exitCode, null, 'standalone CLI without WHALENEST_STDIN_LEASE must stay alive after stdin EOF');
  const standaloneExit = new Promise(resolve => standalone.once('exit', (code, signal) => resolve({ code, signal })));
  standalone.kill('SIGTERM');
  const standaloneOutcome = await Promise.race([standaloneExit, delay(4000).then(() => null)]);
  assert.deepEqual(standaloneOutcome, { code: 0, signal: null }, 'standalone CLI should still exit cleanly on SIGTERM');
});

test('runtime-extension activate() bootstraps core epoch, binding-core, FIRST_BINDING_PENDING greeting hold, AGENTS.md, and worker in service exec mode', async t => {
  const root = makeTempDir(t, 'whalenest-ext-boot-');
  const dshHome = join(root, '.dsh');
  const dataDir = join(dshHome, 'companion/aurabot-v1');
  const cwd = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const instancePath = join(dataDir, 'instance.json');
  writeState(instancePath, {
    instanceId: 'ext-boot-test',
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
    CLAWNEST_INSTANCE_ID: process.env.CLAWNEST_INSTANCE_ID,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.DSH_HOME = dshHome;
  process.env.CLAWNEST_INSTANCE_ID = 'clone-inst-1';
  delete process.env.WHALENEST_CORE_EPOCH;
  delete process.env.CLAWCHAT_PRESERVE_PUBLICATIONS_ON_SHUTDOWN;
  delete process.env.WHALENEST_NODE_EXECUTABLE;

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

  // Non-service CLI mode must NOT run core bootstrap
  const workerCalls = [];
  const fakeWorker = async path => {
    workerCalls.push(path);
    return { status: 'ready', release: async () => {} };
  };
  await extendRuntimeEntry(base, {
    startManagedServices: fakeWorker,
    argv: ['node', 'clawchat-connect', 'status'],
  }).activate(context);
  assert.equal(process.env.WHALENEST_CORE_EPOCH, undefined);
  assert.equal(existsSync(join(dataDir, 'binding-core.json')), false);
  assert.equal(workerCalls.length, 0);

  // Service exec mode without serve-media.mjs -> generates epoch, writes binding-core, holds greeting, syncs AGENTS.md, starts worker
  const result = await extendRuntimeEntry(base, {
    startManagedServices: fakeWorker,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
  }).activate(context);
  assert.deepEqual(result, { activated: true });
  const generatedEpoch = process.env.WHALENEST_CORE_EPOCH;
  assert.match(generatedEpoch, /^[0-9a-f-]{36}$/i);
  assert.equal(process.env.CLAWCHAT_PRESERVE_PUBLICATIONS_ON_SHUTDOWN, '1');
  assert.ok(process.env.WHALENEST_NODE_EXECUTABLE);

  const bindingCore = readState(join(dataDir, 'binding-core.json'), null);
  assert.equal(bindingCore?.coreEpoch, generatedEpoch);
  assert.equal(bindingCore?.state, 'starting');
  assert.equal(bindingCore?.platformInstanceId, 'clone-inst-1');

  // FIRST_BINDING_PENDING holds greeting.md to empty string without throwing
  assert.equal(readFileSync(join(cwd, 'clawchat/greeting.md'), 'utf8'), '');
  // Managed AGENTS.md synced
  assert.match(readFileSync(join(cwd, 'AGENTS.md'), 'utf8'), /whalenest:capabilities:begin/);
  assert.deepEqual(workerCalls, [instancePath]);

  // Preset WHALENEST_CORE_EPOCH (legacy serve-media.mjs path) must be preserved
  process.env.WHALENEST_CORE_EPOCH = 'preset-legacy-epoch';
  await extendRuntimeEntry(base, {
    startManagedServices: fakeWorker,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
  }).activate(context);
  assert.equal(process.env.WHALENEST_CORE_EPOCH, 'preset-legacy-epoch');
  assert.equal(readState(join(dataDir, 'binding-core.json'), null)?.coreEpoch, 'preset-legacy-epoch');

  // User-edited managed AGENTS.md conflict must be preserved without breaking activation
  writeFileSync(join(cwd, 'AGENTS.md'), '<!-- whalenest:capabilities:begin -->\nuser custom edit\n<!-- whalenest:capabilities:end -->\n');
  await extendRuntimeEntry(base, {
    startManagedServices: fakeWorker,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
  }).activate(context);
  assert.match(readFileSync(join(cwd, 'AGENTS.md'), 'utf8'), /user custom edit/);
});

test('bootstrapInCore recovers dead-process runtime.lock safely and never deletes active SDK or live PID lock', async t => {
  const root = makeTempDir(t, 'whalenest-boot-lock-');
  const dshHome = join(root, '.dsh');
  const dataDir = join(dshHome, 'companion/aurabot-v1');
  const cwd = join(root, 'workspace');
  const procRoot = join(root, 'proc');
  const profileDir = join(dshHome, 'profiles/sdk');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(procRoot, { recursive: true });

  const instancePath = join(dataDir, 'instance.json');
  const leasePath = join(dataDir, 'runtime.lock');
  writeState(instancePath, {
    instanceId: 'boot-lock-test',
    home: dshHome,
    dataDir,
    cwd,
    clawchat: {
      firstBinding: true,
      delivery: { connectBin: '/usr/local/bin/clawchat-connect', configPath: join(root, 'missing.json') },
    },
    realtime: { enabled: false },
    singing: { playback: { enabled: false } },
    qq: { enabled: false },
  });

  const savedDshHome = process.env.DSH_HOME;
  const savedEpoch = process.env.WHALENEST_CORE_EPOCH;
  t.after(() => {
    if (savedDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedDshHome;
    if (savedEpoch === undefined) delete process.env.WHALENEST_CORE_EPOCH;
    else process.env.WHALENEST_CORE_EPOCH = savedEpoch;
  });
  process.env.DSH_HOME = dshHome;
  delete process.env.WHALENEST_CORE_EPOCH;

  const deadChild = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(deadChild.status, 0);
  assert.ok(deadChild.pid);
  const deadLease = { pid: deadChild.pid, hostname: hostname(), instanceId: 'boot-lock-test', startedAt: '2026-12-11T00:00:00Z' };

  // 1. Dead-process lock WITHOUT cordis.patch.yml -> cleaned up when sdkProcesses is empty
  writeFileSync(leasePath, JSON.stringify(deadLease));
  await bootstrapInCore({}, undefined, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
    processRoot: procRoot,
  });
  assert.equal(existsSync(leasePath), false, 'Dead runtime.lock without cordis.patch.yml must be recovered');

  // 2. Dead-process lock WITH cordis.patch.yml -> cleaned up and legacy sdk-jsonrpc-server disable migrated
  mkdirSync(profileDir, { recursive: true });
  const profileFile = join(profileDir, 'cordis.patch.yml');
  writeFileSync(profileFile, '- id: sandbox-policy\n  config:\n    mode: danger-full-access\n- id: sdk-jsonrpc-server\n  disabled: true\n');
  writeFileSync(leasePath, JSON.stringify(deadLease));
  await bootstrapInCore({}, undefined, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
    processRoot: procRoot,
  });
  assert.equal(existsSync(leasePath), false, 'Dead runtime.lock with cordis.patch.yml must be recovered');
  assert.equal(readFileSync(profileFile, 'utf8').includes('sdk-jsonrpc-server'), false);

  // 3. Active SDK present in /proc -> MUST NOT delete runtime.lock (even if lock PID is dead) and MUST NOT block startup
  const fakeSdkProc = join(procRoot, '4242');
  mkdirSync(fakeSdkProc, { recursive: true });
  writeFileSync(join(fakeSdkProc, 'cmdline'), ['node', 'dsh', '--profile', 'sdk', ''].join('\0'));
  writeFileSync(join(fakeSdkProc, 'environ'), `DSH_HOME=${dshHome}\0`);
  writeFileSync(leasePath, JSON.stringify(deadLease));
  const activeSdkResult = await bootstrapInCore({}, undefined, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
    processRoot: procRoot,
  });
  assert.ok(activeSdkResult?.coreEpoch, 'Active SDK guard must not block bootstrapInCore');
  assert.equal(existsSync(leasePath), true, 'Active SDK runtime.lock must NOT be deleted');
  rmSync(fakeSdkProc, { recursive: true, force: true });

  // 4. Live PID in runtime.lock -> MUST NOT delete runtime.lock and MUST NOT block startup
  const liveLease = { pid: process.pid, hostname: hostname(), instanceId: 'boot-lock-test', startedAt: '2026-12-11T00:00:00Z' };
  writeFileSync(leasePath, JSON.stringify(liveLease));
  const livePidResult = await bootstrapInCore({}, undefined, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
    processRoot: procRoot,
  });
  assert.ok(livePidResult?.coreEpoch, 'Live PID guard must not block bootstrapInCore');
  assert.equal(existsSync(leasePath), true, 'Live PID runtime.lock must NOT be deleted');

  // 5. Customized cordis.patch.yml causes prepareConnectorStartup to throw -> fallback still recovers dead runtime.lock
  writeFileSync(profileFile, '- id: sdk-jsonrpc-server\n  disabled: true\n  config:\n    enabled: false\n');
  writeFileSync(leasePath, JSON.stringify(deadLease));
  const fallbackResult = await bootstrapInCore({}, undefined, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'service', 'exec'],
    processRoot: procRoot,
  });
  assert.ok(fallbackResult?.coreEpoch, 'prepareConnectorStartup throw must not block bootstrapInCore');
  assert.equal(existsSync(leasePath), false, 'Fallback must still recover dead runtime.lock when prepareConnectorStartup throws');
});

test('startVoiceSession retries with bounded backoff on transient startup failure and clears retry timer on close', async t => {
  const root = makeTempDir(t, 'whalenest-voice-retry-');
  const dshHome = join(root, '.dsh');
  const dataDir = join(dshHome, 'companion/aurabot-v1');
  mkdirSync(dataDir, { recursive: true });
  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const instancePath = join(dataDir, 'instance.json');
  writeState(instancePath, {
    instanceId: 'voice-retry-test',
    home: dshHome,
    dataDir,
    cwd: root,
    owners: [route],
    clawchat: { route },
    realtime: { enabled: true },
  });

  // 1. Transient EADDRINUSE on attempt 1 -> retries after backoff and succeeds on attempt 2, then closes cleanly
  let attempts = 0;
  let closedCount = 0;
  const secondSucceeded = Promise.withResolvers();
  let provider;
  const base = {
    activate(ctx) {
      ctx.hostCapabilities.get('runtime-provider').register({
        create() {
          return {
            async prepare() { return { ok: true }; },
            async close() {},
          };
        },
      });
    },
  };
  await extendRuntimeEntry(base, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'status'],
    voiceSessionRetryDelays: [20, 40, 80],
    startVoiceSession: async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error('listen EADDRINUSE: address already in use 127.0.0.1:8896');
        err.code = 'EADDRINUSE';
        throw err;
      }
      secondSucceeded.resolve();
      return { close: async () => { closedCount++; } };
    },
  }).activate({
    hostCapabilities: { get: () => ({ register: p => { provider = p; } }) },
  });

  const adapter = provider.create({ homePath: dshHome }, {});
  await adapter.prepare();
  await secondSucceeded.promise;
  assert.equal(attempts, 2, 'Should retry after initial transient failure and succeed');
  await adapter.close();
  assert.equal(closedCount, 1, 'Recovered voiceSession must be closed on adapter.close()');

  // 2. Pending retry timer is cancelled on close() so no late retry fires
  let attemptsAfterClose = 0;
  const firstFailed = Promise.withResolvers();
  let provider2;
  await extendRuntimeEntry(base, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'status'],
    voiceSessionRetryDelays: [30, 60, 120],
    startVoiceSession: async () => {
      attemptsAfterClose++;
      firstFailed.resolve();
      throw new Error('listen EADDRINUSE');
    },
  }).activate({
    hostCapabilities: { get: () => ({ register: p => { provider2 = p; } }) },
  });

  const adapter2 = provider2.create({ homePath: dshHome }, {});
  await adapter2.prepare();
  await firstFailed.promise;
  await delay(5); // Let catch handler schedule retry timer
  await adapter2.close();
  await delay(80); // Past the 30ms backoff window
  assert.equal(attemptsAfterClose, 1, 'close() must clear pending voiceSession retry timer');

  // 3. Persistent failure stops after bounded retries (1 initial + 3 retries = 4 total attempts)
  let boundedAttempts = 0;
  let provider3;
  await extendRuntimeEntry(base, {
    startManagedServices: null,
    argv: ['node', 'clawchat-connect', 'status'],
    voiceSessionRetryDelays: [10, 10, 10],
    startVoiceSession: async () => {
      boundedAttempts++;
      throw new Error('persistent EADDRINUSE');
    },
  }).activate({
    hostCapabilities: { get: () => ({ register: p => { provider3 = p; } }) },
  });

  const adapter3 = provider3.create({ homePath: dshHome }, {});
  await adapter3.prepare();
  await delay(120);
  assert.equal(boundedAttempts, 4, 'Should stop after initial attempt + 3 bounded retries');
  await adapter3.close();
});

test('createManagedServices defers first reconcile and polling when initialReconcileDelayMs > 0 and clears timer on stop()', async t => {
  const root = makeTempDir(t, 'whalenest-managed-delay-');
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const instancePath = join(root, 'instance.json');
  writeState(instancePath, {
    instanceId: 'delay-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: false } },
    qq: { enabled: false },
  });

  // 1. Delayed start: returns { started: true } with lock held, does not spawn immediately, then reconciles and starts polling
  let nextPid = 71000;
  const spawned = [];
  const childrenByPid = new Map();
  const manager = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: join(root, '.clawling/supervisord'),
    initialReconcileDelayMs: 90,
    pollIntervalMs: 50,
    spawn(cmd, args) {
      const child = makeFakeChild(nextPid++);
      spawned.push({ cmd, args, child });
      childrenByPid.set(child.pid, child);
      return child;
    },
    killProcess(pid, sig) {
      const child = childrenByPid.get(Math.abs(pid));
      if (child && child.exitCode === null) child.finish(0, sig);
    },
    log() {},
  });
  t.after(() => manager.stop());

  const started = await manager.start();
  assert.equal(started.started, true);
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), true);
  assert.equal(spawned.length, 0, 'Must not spawn services synchronously when initialReconcileDelayMs > 0');
  assert.equal(manager.status().services.call.state, 'stopped');

  await delay(40);
  assert.equal(spawned.length, 0, 'Must still defer before initialReconcileDelayMs elapses');

  await delay(90);
  assert.equal(spawned.length, 1, 'First reconcile must fire after initialReconcileDelayMs');
  assert.equal(spawned[0].args[1], 'call');
  assert.equal(manager.status().services.call.state, 'running');

  // Regular polling must be active after the delayed first reconcile
  writeState(instancePath, {
    instanceId: 'delay-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: { enabled: false },
  });
  await delay(110);
  assert.equal(spawned.length, 2, 'Regular poll interval must run after delayed initial reconcile');
  assert.equal(spawned[1].args[1], 'song');
  await manager.stop();
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), false);

  // 2. stop() before initialReconcileDelayMs elapses must clear the delay timer without leaking or spawning later
  const cancelledSpawns = [];
  const cancelled = createManagedServices(instancePath, {
    homeDir: root,
    supervisordDir: join(root, '.clawling/supervisord'),
    initialReconcileDelayMs: 80,
    pollIntervalMs: 50,
    spawn(cmd, args) {
      const child = makeFakeChild(nextPid++);
      cancelledSpawns.push({ cmd, args, child });
      return child;
    },
    log() {},
  });
  const cancelledStart = await cancelled.start();
  assert.equal(cancelledStart.started, true);
  assert.equal(cancelledSpawns.length, 0);
  await cancelled.stop();
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), false);
  await delay(140);
  assert.equal(cancelledSpawns.length, 0, 'stop() must clear pending initialReconcileDelayMs timer');
});

test('startManagedServicesWorker forwards initialReconcileDelayMs via WHALENEST_MANAGED_INITIAL_DELAY_MS and cancels cleanly on early release', { timeout: 15000 }, async t => {
  const root = makeTempDir(t, 'whalenest-worker-delay-');
  const dataDir = join(root, 'data');
  const stubRoot = join(root, 'stub-pkg');
  mkdirSync(join(stubRoot, 'src'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const stubEntry = join(stubRoot, 'entry.mjs');
  writeFileSync(stubEntry, 'export default {};\n');
  writeFileSync(
    join(stubRoot, 'src/liveware-service.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function serveLiveware(kind, configPath, signal) {
  const dataDir = JSON.parse(readFileSync(configPath, 'utf8')).dataDir;
  writeFileSync(join(dataDir, 'child-' + kind + '.pid'), String(process.pid));
  await new Promise(resolve => {
    if (signal.aborted) return resolve();
    const keepAlive = setInterval(() => {}, 10_000);
    signal.addEventListener('abort', () => { clearInterval(keepAlive); resolve(); }, { once: true });
  });
}
export function createLivewareSelectionCheck() { return async () => true; }
`
  );
  writeState(join(dataDir, 'installation.json'), {
    schema: 1,
    pluginId: 'whalenest.runtime.deepseek-harness',
    root: stubRoot,
    entryPath: stubEntry,
    version: '1.0.0-fixture',
    activationGeneration: 1,
  });

  const instancePath = join(root, 'instance.json');
  writeState(instancePath, {
    instanceId: 'worker-delay-test',
    dataDir,
    cwd: root,
    realtime: { enabled: true },
    singing: { playback: { enabled: true } },
    qq: { enabled: false },
  });

  const callPidFile = join(dataDir, 'child-call.pid');
  const songPidFile = join(dataDir, 'child-song.pid');

  // 1. Worker becomes ready immediately, defers spawning children until initialReconcileDelayMs elapses
  const worker = await startManagedServicesWorker(instancePath, {
    singleton: false,
    nodeExecutable: process.execPath,
    initialReconcileDelayMs: 350,
    env: { HOME: root },
  });
  t.after(() => worker.release());
  assert.equal(worker.status, 'ready');
  await delay(80);
  assert.equal(existsSync(callPidFile), false, 'call must not spawn before initialReconcileDelayMs');
  assert.equal(existsSync(songPidFile), false, 'song must not spawn before initialReconcileDelayMs');

  let callPid, songPid;
  for (let i = 0; i < 80; i++) {
    if (existsSync(callPidFile) && existsSync(songPidFile)) {
      callPid = Number(readFileSync(callPidFile, 'utf8').trim());
      songPid = Number(readFileSync(songPidFile, 'utf8').trim());
      if (callPid > 0 && songPid > 0) break;
    }
    await delay(50);
  }
  assert.ok(callPid > 0 && isPidAlive(callPid), 'call child should start after initialReconcileDelayMs');
  assert.ok(songPid > 0 && isPidAlive(songPid), 'song child should start after initialReconcileDelayMs');
  await worker.release();
  assert.equal(isPidAlive(callPid), false);
  assert.equal(isPidAlive(songPid), false);

  // 2. Releasing before a long initialReconcileDelayMs exits promptly without spawning children
  rmSync(callPidFile, { force: true });
  rmSync(songPidFile, { force: true });
  const earlyWorker = await startManagedServicesWorker(instancePath, {
    singleton: false,
    nodeExecutable: process.execPath,
    initialReconcileDelayMs: 5000,
    env: { HOME: root },
  });
  t.after(() => earlyWorker.release());
  const releaseStart = Date.now();
  await earlyWorker.release();
  assert.ok(Date.now() - releaseStart < 2000, 'Releasing worker before initial delay must exit promptly');
  assert.equal(existsSync(callPidFile), false);
  assert.equal(existsSync(songPidFile), false);
  assert.equal(existsSync(join(dataDir, 'managed-services.lock')), false);
});
