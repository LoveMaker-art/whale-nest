import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readState, writeState } from './state.mjs';

const DEFAULT_PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_BACKOFF_DELAYS_MS = [2000, 5000, 10000, 30000];
const DEFAULT_STABLE_RESET_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_QQ_STOP_TIMEOUT_MS = 20_000;
const SERVICE_NAMES = ['call', 'song', 'qq'];
const QQ_CHILD_ORDER = ['qq', 'snowluma', 'dbus', 'xvfb'];

function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function isSupervisordServiceRunning(serviceName, {
  supervisordDir = join(homedir(), '.clawling/supervisord'),
  supervisordBin = '/opt/clawnest/bin/supervisord',
  runStatus,
} = {}) {
  const confPath = join(supervisordDir, `${serviceName}.conf`);
  if (!existsSync(confPath)) return false;
  let output;
  try {
    output = runStatus
      ? runStatus(serviceName)
      : execFileSync(supervisordBin, ['ctl', 'status', serviceName], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
  } catch {
    return false;
  }
  const text = String(output ?? '');
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const matching = lines.filter(line =>
    line === serviceName || line.startsWith(serviceName + ' ') || line.startsWith(serviceName + '\t')
  );
  const target = matching.length ? matching.join('\n') : text;
  return /\b(?:RUNNING|STARTING)\b/i.test(target);
}

export function detectExternalServices(opts = {}) {
  const result = {};
  for (const name of SERVICE_NAMES) {
    result[name] = isSupervisordServiceRunning(`whalenest-${name}`, opts);
  }
  return result;
}

export function qqLoginRequestActive(options, currentNow = Date.now(), loginWindowMs = DEFAULT_LOGIN_WINDOW_MS) {
  const requestFile = options?.qq?.gateway?.loginRequestFile;
  if (!requestFile) return false;
  const resolved = resolve(requestFile);
  if (!existsSync(resolved)) return false;
  const request = readState(resolved, null);
  if (!request || !Number.isFinite(request.requestedAt)) return false;
  const age = currentNow - request.requestedAt;
  return age >= 0 && age <= loginWindowMs;
}

export function resolveQQManagedStatusFile(options, homeDir = homedir()) {
  if (options?.qq?.gateway?.loginQrFile) {
    return join(dirname(dirname(resolve(options.qq.gateway.loginQrFile))), 'managed-status.json');
  }
  if (options?.qq?.gateway?.loginRequestFile) {
    return join(dirname(dirname(resolve(options.qq.gateway.loginRequestFile))), 'managed-status.json');
  }
  return join(homeDir, '.local/share/whale-nest/qq-gateways/snowluma-v2.4.2/managed-status.json');
}

export function resolveQQGatewayEntry(options, {
  serviceRoot = DEFAULT_PACKAGE_ROOT,
  homeDir = homedir(),
  qqBootstrapPath,
} = {}) {
  const candidates = [];
  if (qqBootstrapPath) candidates.push(resolve(qqBootstrapPath));
  const gateway = options?.qq?.gateway;
  if (gateway?.tokenFile) {
    const tokenPath = resolve(gateway.tokenFile);
    candidates.push(join(dirname(dirname(tokenPath)), 'bootstrap-qq-gateway.py'));
    candidates.push(join(dirname(tokenPath), 'bootstrap-qq-gateway.py'));
  }
  if (gateway?.loginQrFile) {
    candidates.push(join(dirname(dirname(dirname(resolve(gateway.loginQrFile)))), 'bootstrap-qq-gateway.py'));
  }
  if (gateway?.loginRequestFile) {
    candidates.push(join(dirname(dirname(dirname(resolve(gateway.loginRequestFile)))), 'bootstrap-qq-gateway.py'));
  }
  candidates.push(join(homeDir, '.local/share/whale-nest/qq-gateways/bootstrap-qq-gateway.py'));

  for (const candidate of new Set(candidates)) {
    if (existsSync(candidate)) return candidate;
  }
  return join(serviceRoot, 'deploy/serve-qq-gateway.py');
}

function buildChildEnv(kind) {
  const env = { ...process.env };
  for (const key of ['BUN_OPTIONS', 'BUN_BE_BUN', 'WHALENEST_SOURCE_INSTANCE', 'NODE_OPTIONS', 'WHALENEST_STDIN_LEASE', 'WHALENEST_MANAGED_INITIAL_DELAY_MS']) {
    delete env[key];
  }
  if (kind === 'qq') {
    env.PYTHONDONTWRITEBYTECODE = '1';
  } else {
    env.NODE_OPTIONS = '--max-old-space-size=256';
    env.WHALENEST_STDIN_LEASE = '1';
  }
  return env;
}

/**
 * Native plugin-owned service supervisor for call (8897), song (8898) and
 * on-demand qq gateway. Avoids port conflicts with legacy external supervisord
 * units and guarantees clean process-group shutdown on Core exit.
 */
export function createManagedServices(instancePath, deps = {}) {
  const resolvedInstancePath = resolve(instancePath);
  const serviceRoot = deps.serviceRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = deps.homeDir ?? homedir();
  const supervisordDir = deps.supervisordDir ?? join(homeDir, '.clawling/supervisord');
  const supervisordBin = deps.supervisordBin ?? '/opt/clawnest/bin/supervisord';
  const nodeBin = deps.nodeBin
    ?? process.env.WHALENEST_NODE_EXECUTABLE
    ?? (process.versions.bun ? '/usr/local/bin/node' : process.execPath);
  const pythonBin = deps.pythonBin ?? (existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3');
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const initialReconcileDelayMs = Number.isFinite(deps.initialReconcileDelayMs) && deps.initialReconcileDelayMs > 0
    ? Math.floor(deps.initialReconcileDelayMs)
    : 0;
  const loginWindowMs = deps.loginWindowMs ?? DEFAULT_LOGIN_WINDOW_MS;
  const backoffDelaysMs = deps.backoffDelaysMs ?? DEFAULT_BACKOFF_DELAYS_MS;
  const stableResetMs = deps.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const qqStopTimeoutMs = deps.qqStopTimeoutMs ?? Math.max(stopTimeoutMs, DEFAULT_QQ_STOP_TIMEOUT_MS);
  const now = deps.now ?? Date.now;
  const spawnImpl = deps.spawn ?? spawnChild;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const killProcess = deps.killProcess ?? ((pid, sig) => process.kill(pid, sig));
  const customKill = Boolean(deps.killProcess);
  const log = deps.log ?? ((...args) => console.error('[whalenest-managed-services]', ...args));

  const slots = Object.fromEntries(SERVICE_NAMES.map(name => [name, {
    name,
    state: 'stopped',
    child: null,
    pid: null,
    startedAt: null,
    failures: 0,
    nextRetryAt: 0,
    retryTimer: null,
    stopPromise: null,
  }]));

  let running = false;
  let stopping = false;
  let stopAllPromise = null;
  let initialDelayTimer = null;
  let pollTimer = null;
  let lockPath = null;
  let lockToken = null;
  let lastOptions = null;
  let reconcileInFlight = null;
  let reconcilePending = false;

  function safeKill(pid, sig) {
    try {
      killProcess(pid, sig);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') return false;
      return false;
    }
  }

  function readOptions() {
    const options = JSON.parse(readFileSync(resolvedInstancePath, 'utf8'));
    lastOptions = options;
    return options;
  }

  function acquireLock(options) {
    const dataDir = options?.dataDir;
    if (!dataDir) return { acquired: true };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, 'managed-services.lock');
    const token = randomUUID();
    const payload = JSON.stringify({
      schema: 1,
      instanceId: options.instanceId ?? null,
      pid: process.pid,
      token,
      coreEpoch: process.env.WHALENEST_CORE_EPOCH ?? null,
      startedAt: now(),
    }) + '\n';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, 'wx', 0o600);
        try {
          writeFileSync(fd, payload);
        } finally {
          closeSync(fd);
        }
        lockPath = file;
        lockToken = token;
        return { acquired: true };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        let existing = null;
        try {
          existing = JSON.parse(readFileSync(file, 'utf8'));
        } catch {
          existing = null;
        }
        if (Number.isSafeInteger(existing?.pid) && existing.pid > 0 && isPidAlive(existing.pid)) {
          return { acquired: false, ownerPid: existing.pid };
        }
        rmSync(file, { force: true });
      }
    }
    return { acquired: false, ownerPid: null };
  }

  function releaseLock() {
    if (!lockPath || !lockToken) return;
    try {
      const current = readState(lockPath, null);
      if (current?.token === lockToken) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // Ignore lock cleanup errors during shutdown.
    } finally {
      lockPath = null;
      lockToken = null;
    }
  }

  function clearRetryTimer(slot) {
    if (slot.retryTimer) {
      clearTimeout(slot.retryTimer);
      slot.retryTimer = null;
    }
  }

  async function drainResidualQQChildren(guardianPid, options) {
    if (!guardianPid || customKill) return;
    const statusFile = resolveQQManagedStatusFile(options, homeDir);
    const snowDir = dirname(statusFile);
    if (!existsSync(snowDir)) return;
    for (const childName of QQ_CHILD_ORDER) {
      const recordFile = join(snowDir, `${childName}-process.json`);
      const record = readState(recordFile, null);
      if (!record || record.managedBy !== guardianPid || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
        continue;
      }
      if (isPidAlive(record.pid)) {
        safeKill(-record.pid, 'SIGTERM');
        safeKill(record.pid, 'SIGTERM');
        const deadline = Date.now() + 500;
        while (isPidAlive(record.pid) && Date.now() < deadline) {
          await delay(50);
        }
        if (isPidAlive(record.pid)) {
          safeKill(-record.pid, 'SIGKILL');
          safeKill(record.pid, 'SIGKILL');
        }
      }
    }
  }

  function waitForChildExit(child, timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise(resolveWait => {
      let settled = false;
      const done = exited => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off?.('exit', onExit);
        child.off?.('close', onExit);
        resolveWait(exited);
      };
      const onExit = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      child.once('exit', onExit);
      child.once('close', onExit);
    });
  }

  async function stopSlot(name, { idle = false, options = lastOptions } = {}) {
    const slot = slots[name];
    clearRetryTimer(slot);
    if (slot.stopPromise) return await slot.stopPromise;
    if (!slot.child) {
      if (slot.state !== 'external') slot.state = 'stopped';
      slot.failures = 0;
      slot.nextRetryAt = 0;
      return;
    }

    const child = slot.child;
    const pid = slot.pid;
    slot.state = 'stopping';

    const task = (async () => {
      try {
        try {
          child.stdin?.end?.();
        } catch {
          // Ignore already-closed stdin.
        }
        if (name === 'qq' && deps.stopQQDesktop) {
          await deps.stopQQDesktop({ pid, child, options, idle });
        }
        const graceMs = name === 'qq' ? qqStopTimeoutMs : stopTimeoutMs;
        if (pid > 0 && child.exitCode === null && child.signalCode === null) {
          safeKill(pid, 'SIGTERM');
          const exited = await waitForChildExit(child, graceMs);
          if (!exited) {
            if (!safeKill(-pid, 'SIGKILL')) safeKill(pid, 'SIGKILL');
            await waitForChildExit(child, 2000);
          }
        }
        if (pid > 0 && !customKill) {
          if (safeKill(-pid, 'SIGTERM')) {
            await delay(200);
            safeKill(-pid, 'SIGKILL');
          }
        }
        if (name === 'qq') {
          await drainResidualQQChildren(pid, options);
        }
      } finally {
        if (slot.child === child) {
          slot.child = null;
          slot.pid = null;
          slot.startedAt = null;
        }
        slot.failures = 0;
        slot.nextRetryAt = 0;
        slot.state = 'stopped';
        slot.stopPromise = null;
      }

      if (name === 'qq' && idle && (options?.qq?.gateway?.loginQrFile || options?.qq?.gateway?.loginRequestFile)) {
        try {
          const statusFile = resolveQQManagedStatusFile(options, homeDir);
          writeState(statusFile, {
            ready: false,
            loggedIn: false,
            reason: 'on-demand-idle',
            coreEpoch: process.env.WHALENEST_CORE_EPOCH ?? null,
            at: now(),
          });
        } catch (error) {
          log('failed to write qq on-demand-idle status:', error?.message ?? error);
        }
      }
    })();

    slot.stopPromise = task;
    return await task;
  }

  function spawnService(name, options) {
    const slot = slots[name];
    clearRetryTimer(slot);
    let command, args;
    if (name === 'call' || name === 'song') {
      command = nodeBin;
      args = [join(serviceRoot, 'src/liveware-service.mjs'), name, resolvedInstancePath];
    } else {
      command = pythonBin;
      args = ['-B', resolveQQGatewayEntry(options, { serviceRoot, homeDir, qqBootstrapPath: deps.qqBootstrapPath })];
    }

    const usesStdinLease = name === 'call' || name === 'song';
    const spawnOpts = {
      cwd: options?.cwd || undefined,
      env: buildChildEnv(name),
      detached: true,
      stdio: [usesStdinLease ? 'pipe' : 'ignore', 'ignore', 'inherit'],
    };

    let child;
    try {
      child = spawnImpl(command, args, spawnOpts);
    } catch (error) {
      log(`failed to spawn ${name}:`, error?.message ?? error);
      scheduleBackoff(slot);
      return;
    }

    child.stdin?.on?.('error', () => {});

    slot.child = child;
    slot.pid = child.pid ?? null;
    slot.startedAt = now();
    slot.state = 'running';

    let handled = false;
    const onUnexpectedEnd = reason => {
      if (handled) return;
      handled = true;
      const wasIntentional = stopping || slot.state === 'stopping';
      const startedAt = slot.startedAt;
      if (slot.child === child) {
        slot.child = null;
        slot.pid = null;
        slot.startedAt = null;
      }
      if (wasIntentional) {
        slot.state = 'stopped';
        slot.failures = 0;
        slot.nextRetryAt = 0;
        return;
      }
      if (startedAt !== null && now() - startedAt >= stableResetMs) {
        slot.failures = 0;
      }
      log(`${name} exited unexpectedly (${reason}); scheduling restart`);
      scheduleBackoff(slot);
    };

    child.once('error', error => onUnexpectedEnd(error?.message ?? 'spawn-error'));
    child.once('exit', (code, signal) => onUnexpectedEnd(`code=${code} signal=${signal}`));
  }

  function scheduleBackoff(slot) {
    const index = Math.min(slot.failures, backoffDelaysMs.length - 1);
    const delayMs = backoffDelaysMs[index] ?? 2000;
    slot.failures += 1;
    slot.nextRetryAt = now() + delayMs;
    slot.state = 'backoff';
    clearRetryTimer(slot);
    if (!stopping && running) {
      slot.retryTimer = setTimeout(() => {
        slot.retryTimer = null;
        if (!stopping && running) void reconcile();
      }, delayMs);
      slot.retryTimer.unref?.();
    }
  }

  async function runReconcilePass() {
    if (stopping) return;
    let options;
    try {
      options = readOptions();
    } catch (error) {
      log('failed to read instance config:', error?.message ?? error);
      return;
    }

    const external = detectExternalServices({
      supervisordDir,
      supervisordBin,
      runStatus: deps.runStatus,
    });

    const currentNow = now();
    const requestActive = qqLoginRequestActive(options, currentNow, loginWindowMs);
    const qqStatusPath = resolveQQManagedStatusFile(options, homeDir);
    const qqStatus = existsSync(qqStatusPath) ? readState(qqStatusPath, null) : null;
    const qqLoggedIn = qqStatus?.loggedIn === true;

    const desired = {
      call: options.realtime?.enabled === true,
      song: options.singing?.playback?.enabled === true,
      qq: options.qq?.enabled === true || requestActive,
    };

    for (const name of SERVICE_NAMES) {
      const slot = slots[name];
      if (external[name]) {
        clearRetryTimer(slot);
        if (!slot.child) {
          slot.state = 'external';
          slot.failures = 0;
          slot.nextRetryAt = 0;
        }
        continue;
      }
      if (slot.state === 'external') {
        slot.state = 'stopped';
      }

      if (name === 'qq' && slot.child) {
        const shouldKeepQQ = options.qq?.enabled === true || requestActive || qqLoggedIn;
        if (!shouldKeepQQ) {
          await stopSlot('qq', { idle: true, options });
          continue;
        }
        if (slot.startedAt !== null && currentNow - slot.startedAt >= stableResetMs) {
          slot.failures = 0;
        }
        continue;
      }

      if (desired[name]) {
        if (slot.child) {
          if (slot.startedAt !== null && currentNow - slot.startedAt >= stableResetMs) {
            slot.failures = 0;
          }
          continue;
        }
        if (slot.state !== 'stopping' && currentNow >= slot.nextRetryAt) {
          spawnService(name, options);
        }
      } else {
        if (slot.child) {
          await stopSlot(name, { idle: false, options });
        } else if (slot.state === 'backoff') {
          clearRetryTimer(slot);
          slot.state = 'stopped';
          slot.failures = 0;
          slot.nextRetryAt = 0;
        }
      }
    }
  }

  async function reconcile() {
    if (stopping) return;
    if (reconcileInFlight) {
      reconcilePending = true;
      return await reconcileInFlight;
    }
    reconcileInFlight = (async () => {
      try {
        do {
          reconcilePending = false;
          await runReconcilePass();
        } while (reconcilePending && !stopping);
      } finally {
        reconcileInFlight = null;
      }
    })();
    return await reconcileInFlight;
  }

  function startPolling() {
    if (stopping || !running || pollTimer) return;
    pollTimer = setInterval(() => {
      if (!stopping && running) void reconcile();
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  async function start() {
    if (running) return { started: true };
    stopping = false;
    const options = readOptions();
    const lock = acquireLock(options);
    if (!lock.acquired) {
      return { started: false, reason: 'already-locked', ownerPid: lock.ownerPid };
    }
    running = true;
    if (initialReconcileDelayMs > 0) {
      initialDelayTimer = setTimeout(() => {
        initialDelayTimer = null;
        if (stopping || !running) return;
        void reconcile()
          .catch(error => log('initial reconcile failed:', error?.message ?? error))
          .finally(() => {
            startPolling();
          });
      }, initialReconcileDelayMs);
      initialDelayTimer.unref?.();
    } else {
      await reconcile();
      startPolling();
    }
    return { started: true };
  }

  async function stop() {
    if (stopAllPromise) return await stopAllPromise;
    stopping = true;
    running = false;
    if (initialDelayTimer) {
      clearTimeout(initialDelayTimer);
      initialDelayTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const name of SERVICE_NAMES) {
      clearRetryTimer(slots[name]);
    }
    stopAllPromise = (async () => {
      if (reconcileInFlight) {
        await reconcileInFlight.catch(() => {});
      }
      // Orderly teardown: QQ desktop process group first, then call and song.
      await stopSlot('qq', { idle: false });
      await Promise.all([
        stopSlot('call', { idle: false }),
        stopSlot('song', { idle: false }),
      ]);
      releaseLock();
    })();
    return await stopAllPromise;
  }

  function status() {
    return {
      running,
      lockPath,
      services: Object.fromEntries(SERVICE_NAMES.map(name => {
        const slot = slots[name];
        return [name, {
          state: slot.state,
          pid: slot.pid,
          failures: slot.failures,
          nextRetryAt: slot.nextRetryAt,
        }];
      })),
    };
  }

  return { start, reconcile, stop, status };
}
