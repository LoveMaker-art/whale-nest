import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createManagedServices } from './managed-services.mjs';

const activeWorkers = new Map();

/**
 * Spawn an isolated Node worker that supervises call/song/on-demand qq under a
 * stdin pipe lease. When the host Core exits or crashes, stdin closes and the
 * worker drains every managed child group cleanly with zero orphans.
 */
export async function startManagedServicesWorker(instancePath, opts = {}) {
  const key = resolve(instancePath);
  const useSingleton = opts.singleton !== false;
  if (useSingleton && activeWorkers.has(key)) {
    return await activeWorkers.get(key);
  }

  const node = opts.nodeExecutable
    ?? process.env.WHALENEST_NODE_EXECUTABLE
    ?? (process.versions.bun ? '/usr/local/bin/node' : process.execPath);
  const env = { ...process.env, ...(opts.env ?? {}) };
  for (const name of ['BUN_OPTIONS', 'NODE_OPTIONS', 'BUN_BE_BUN', 'WHALENEST_SOURCE_INSTANCE']) {
    delete env[name];
  }
  env.NODE_OPTIONS = '--max-old-space-size=256';
  if (Number.isSafeInteger(opts.initialReconcileDelayMs) && opts.initialReconcileDelayMs >= 0) {
    env.WHALENEST_MANAGED_INITIAL_DELAY_MS = String(opts.initialReconcileDelayMs);
  } else if (!Object.hasOwn(opts.env ?? {}, 'WHALENEST_MANAGED_INITIAL_DELAY_MS')) {
    delete env.WHALENEST_MANAGED_INITIAL_DELAY_MS;
  }

  const startupTimeoutMs = opts.startupTimeoutMs ?? 8000;
  const releaseTimeoutMs = opts.releaseTimeoutMs ?? 25_000;

  const launch = (async () => {
    const child = spawn(node, [fileURLToPath(import.meta.url), '--serve', key], {
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const stopped = new Promise(resolveClose => child.once('close', code => resolveClose(code)));
    let closing;
    const clearSingleton = () => {
      if (useSingleton && activeWorkers.get(key) === launch) {
        activeWorkers.delete(key);
      }
    };
    const release = () => closing ??= (async () => {
      clearSingleton();
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      const timer = setTimeout(() => {
        try {
          if (child.pid > 0) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore already-exited child.
          }
        }
      }, releaseTimeoutMs);
      timer.unref?.();
      try {
        return await stopped;
      } finally {
        clearTimeout(timer);
      }
    })();

    child.stdin.on('error', () => {});
    child.once('close', clearSingleton);

    try {
      const receipt = await new Promise((resolveReady, rejectReady) => {
        let pending = '';
        const timer = setTimeout(() => rejectReady(Error('Managed services worker did not start')), startupTimeoutMs);
        const done = (error, value) => {
          clearTimeout(timer);
          if (error) rejectReady(error);
          else resolveReady(value);
        };
        child.once('error', error => done(error));
        child.once('close', () => done(Error('Managed services worker exited during startup')));
        child.stdout.on('data', chunk => {
          pending += chunk;
          if (pending.length > 4096) return done(Error('Invalid managed services worker receipt'));
          while (pending.includes('\n')) {
            const end = pending.indexOf('\n');
            const line = pending.slice(0, end);
            pending = pending.slice(end + 1);
            if (!line.trim()) continue;
            try {
              const message = JSON.parse(line);
              if (message.event === 'ready') {
                return done(null, { status: 'ready', pid: child.pid });
              }
              if (message.event === 'already-locked') {
                return done(null, { status: 'already-locked', pid: null, ownerPid: message.ownerPid ?? null });
              }
              throw Error('Unexpected managed services worker receipt');
            } catch (error) {
              return done(error);
            }
          }
        });
      });

      if (receipt.status === 'already-locked') {
        clearSingleton();
        await stopped;
        return {
          pid: null,
          status: 'already-locked',
          ownerPid: receipt.ownerPid,
          release: async () => {},
          stopped,
        };
      }

      return {
        pid: child.pid,
        status: 'ready',
        release,
        stopped,
      };
    } catch (error) {
      await release();
      throw error;
    }
  })();

  if (useSingleton) {
    activeWorkers.set(key, launch);
    launch.catch(() => {
      if (activeWorkers.get(key) === launch) activeWorkers.delete(key);
    });
  }
  return await launch;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, instancePath] = process.argv.slice(2);
  assert.equal(mode, '--serve');
  assert.ok(instancePath, 'Instance configuration path is required');
  assert.ok(!process.versions.bun, 'The managed services worker requires Node');

  const rawInitialDelay = process.env.WHALENEST_MANAGED_INITIAL_DELAY_MS;
  const parsedInitialDelay = rawInitialDelay !== undefined && /^\d+$/.test(rawInitialDelay.trim())
    ? Number(rawInitialDelay.trim())
    : 0;
  const initialReconcileDelayMs = Number.isSafeInteger(parsedInitialDelay) && parsedInitialDelay > 0
    ? parsedInitialDelay
    : 0;
  const manager = createManagedServices(instancePath, { initialReconcileDelayMs });
  const started = await manager.start();
  const notify = value => process.stdout.write(JSON.stringify(value) + '\n');

  if (!started.started) {
    notify({ event: 'already-locked', ownerPid: started.ownerPid ?? null });
    process.exit(0);
  }

  notify({ event: 'ready', pid: process.pid });
  let stopping;
  const stop = () => stopping ??= manager.stop()
    .catch(error => {
      console.error('[whalenest-managed-services] shutdown error:', error?.message ?? error);
    })
    .finally(() => {
      process.stdin.pause();
    });
  process.stdin.resume();
  process.stdin.once('end', () => void stop());
  process.stdin.once('close', () => void stop());
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
}
