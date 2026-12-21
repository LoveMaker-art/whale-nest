import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { writeState } from './state.mjs';

export const TELEMETRY_SCHEMA = 'agent-telemetry/1';
export const TELEMETRY_PROJECT_ID = 'whale-nest';
export const DEFAULT_CLAWNEST_ENDPOINT = 'https://noratavern.com/api/telemetry/events';
export const MAX_PAYLOAD_BYTES = 8192;

export const TELEMETRY_CORE_KEYS = Object.freeze([
  'boot_ok',
  'boot_fail',
  'setup_ready',
  'user_turns_total',
  'user_turns_ok',
  'err_4xx',
  'err_5xx',
  'aborted',
  'dur_gt30s',
  'ttfb_p50_ms',
  'ttfb_p95_ms',
]);

export const TELEMETRY_FEATURE_KEYS = Object.freeze([
  'clawchat_user_turns',
  'qq_user_turns',
  'qq_group_turns',
  'qq_bind_ok',
  'qq_reconnect',
  'proactive_sent',
  'proactive_replied',
  'diary_written',
  'voice_msg_ok',
  'voice_msg_fail',
  'voice_call_ok',
  'voice_call_fail',
  'song_ok',
  'song_fail',
  'image_ok',
  'image_fail',
]);

export const TELEMETRY_SNAPSHOT_ENUMS = Object.freeze({
  carrier_mode: Object.freeze(new Set(['clawchat_only', 'qq_only', 'both'])),
  persona_mode: Object.freeze(new Set(['default', 'custom'])),
  proactive_enabled: Object.freeze(new Set(['on', 'off'])),
  qq_linked: Object.freeze(new Set(['yes', 'no'])),
});

const CORE_KEY_SET = new Set(TELEMETRY_CORE_KEYS);
const FEATURE_KEY_SET = new Set(TELEMETRY_FEATURE_KEYS);
const ALLOWED_CHANNELS = new Set(['stable', 'beta', 'canary', 'dev']);
const ENV_FALSE_VALUES = new Set(['0', 'false', 'off', 'no']);
const ENV_TRUE_VALUES = new Set(['1', 'true', 'on', 'yes']);
const DNT_TRUE_VALUES = new Set(['1', 'true', 'yes']);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BACKOFF_DELAYS_MS = Object.freeze([60_000, 300_000, 900_000, 3_600_000]);
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROACTIVE_REPLY_WINDOW_MS = 2 * 60 * 60 * 1000;
const MAX_TTFB_SAMPLES = 512;
const MAX_DEDUPE_KEYS = 512;
const RETENTION_DAYS = 7;
const VALID_PENDING_KINDS = new Set(['boot_ok', 'boot_fail', 'voice_call_fail']);

let cachedPackageVersion = null;

function readPackageVersion() {
  if (cachedPackageVersion !== null) return cachedPackageVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    cachedPackageVersion = typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    cachedPackageVersion = '0.0.0';
  }
  return cachedPackageVersion;
}

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.trunc(num);
}

function sha256Hex(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex');
}

function shanghaiDay(timestampMs) {
  return new Date(Number(timestampMs) + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, value) {
  if (!filePath) return false;
  try {
    writeState(filePath, value);
    return true;
  } catch {
    return false;
  }
}

function validateEndpoint(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'https:' && url.hostname) return url.toString();
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
      return url.toString();
    }
    return '';
  } catch {
    return '';
  }
}

function resolveChannel(env, options, version) {
  const fromEnv = String(env?.AGENT_TELEMETRY_CHANNEL ?? '').trim().toLowerCase();
  if (ALLOWED_CHANNELS.has(fromEnv)) return fromEnv;
  const fromOpt = String(options?.telemetry?.channel ?? '').trim().toLowerCase();
  if (ALLOWED_CHANNELS.has(fromOpt)) return fromOpt;
  return String(version ?? '').includes('-') ? 'beta' : 'stable';
}

function emptyCore() {
  const core = {};
  for (const key of TELEMETRY_CORE_KEYS) core[key] = 0;
  return core;
}

function emptyFeatures() {
  const features = {};
  for (const key of TELEMETRY_FEATURE_KEYS) features[key] = 0;
  return features;
}

function sanitizeCore(raw) {
  const out = emptyCore();
  if (raw && typeof raw === 'object') {
    for (const key of TELEMETRY_CORE_KEYS) out[key] = toNonNegInt(raw[key]);
  }
  return out;
}

function sanitizeFeatures(raw) {
  const out = emptyFeatures();
  if (raw && typeof raw === 'object') {
    for (const key of TELEMETRY_FEATURE_KEYS) out[key] = toNonNegInt(raw[key]);
  }
  return out;
}

function sanitizeSnapshots(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [key, allowed] of Object.entries(TELEMETRY_SNAPSHOT_ENUMS)) {
      const value = raw[key];
      if (typeof value === 'string' && allowed.has(value)) out[key] = value;
    }
  }
  return out;
}

function percentile(samples, p) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return toNonNegInt(Math.round(sorted[idx]));
}

function createEmptyBucket() {
  return {
    seq: 0,
    syncedSeq: 0,
    core: emptyCore(),
    features: emptyFeatures(),
    snapshots: {},
    ttfbSamples: [],
    dedupeKeys: [],
  };
}

function normalizeBucket(raw) {
  const bucket = createEmptyBucket();
  if (!raw || typeof raw !== 'object') return bucket;
  bucket.seq = toNonNegInt(raw.seq);
  bucket.syncedSeq = Math.min(bucket.seq, toNonNegInt(raw.syncedSeq));
  bucket.core = sanitizeCore(raw.core);
  bucket.features = sanitizeFeatures(raw.features);
  bucket.snapshots = sanitizeSnapshots(raw.snapshots);
  if (Array.isArray(raw.ttfbSamples)) {
    bucket.ttfbSamples = raw.ttfbSamples
      .filter((v) => Number.isFinite(Number(v)) && Number(v) >= 0)
      .slice(-MAX_TTFB_SAMPLES)
      .map((v) => Math.round(Number(v)));
    if (bucket.ttfbSamples.length > 0) {
      bucket.core.ttfb_p50_ms = percentile(bucket.ttfbSamples, 50);
      bucket.core.ttfb_p95_ms = percentile(bucket.ttfbSamples, 95);
    }
  }
  if (Array.isArray(raw.dedupeKeys)) {
    bucket.dedupeKeys = raw.dedupeKeys
      .filter((v) => typeof v === 'string' && v.length > 0)
      .slice(-MAX_DEDUPE_KEYS);
  }
  return bucket;
}

export function deriveClawNestInstallId(instanceId, projectId = TELEMETRY_PROJECT_ID) {
  const trimmed = String(instanceId ?? '').trim();
  if (!trimmed) throw new Error('CLAWNEST_INSTANCE_ID must be non-empty');
  const raw = Buffer.from(
    createHash('sha256')
      .update(`${projectId}-clawnest-install-id/1:${trimmed}`, 'utf8')
      .digest()
      .subarray(0, 16),
  );
  raw[6] = (raw[6] & 0x0f) | 0x40;
  raw[8] = (raw[8] & 0x3f) | 0x80;
  const hex = raw.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function resolveCarrierMode(recent7dCounts = {}, qqLinked = false) {
  const clawchat = toNonNegInt(recent7dCounts?.clawchat);
  const qq = toNonNegInt(recent7dCounts?.qq);
  if (clawchat > 0 && qq > 0) return 'both';
  if (qq > 0) return 'qq_only';
  if (clawchat > 0) return 'clawchat_only';
  return qqLinked ? 'both' : 'clawchat_only';
}

function resolveTelemetryEndpoint(env, options, platform) {
  if (env && Object.prototype.hasOwnProperty.call(env, 'AGENT_TELEMETRY_ENDPOINT') && env.AGENT_TELEMETRY_ENDPOINT !== undefined) {
    return validateEndpoint(String(env.AGENT_TELEMETRY_ENDPOINT));
  }
  const optTelemetry = options?.telemetry;
  if (optTelemetry && Object.prototype.hasOwnProperty.call(optTelemetry, 'endpoint') && optTelemetry.endpoint !== undefined) {
    return validateEndpoint(String(optTelemetry.endpoint));
  }
  if (platform === 'clawnest') return DEFAULT_CLAWNEST_ENDPOINT;
  return '';
}

function evaluateTelemetryPolicy({ env, options, platform, channel, version, endpoint, userPreference }) {
  const envTelemetry = String(env?.AGENT_TELEMETRY ?? '').trim().toLowerCase();
  const envDnt = String(env?.DO_NOT_TRACK ?? '').trim().toLowerCase();
  const envHardOff = ENV_FALSE_VALUES.has(envTelemetry) || DNT_TRUE_VALUES.has(envDnt);
  const envExplicitOn = !envHardOff && ENV_TRUE_VALUES.has(envTelemetry);
  const envOverride = envHardOff ? 'disabled' : (envExplicitOn ? 'enabled' : null);

  const enabled = userPreference !== null
    ? userPreference
    : (platform === 'clawnest' ? true : (envExplicitOn || options?.telemetry?.enabled === true));

  const endpointConfigured = Boolean(endpoint);
  let effectiveEnabled = false;
  let reason = 'default-local-disabled';

  if (envHardOff) {
    effectiveEnabled = false;
    reason = 'env-disabled';
  } else if (!enabled) {
    effectiveEnabled = false;
    reason = userPreference === false ? 'user-disabled' : 'default-local-disabled';
  } else if (!endpointConfigured) {
    effectiveEnabled = false;
    reason = 'endpoint-unconfigured';
  } else {
    effectiveEnabled = true;
    reason = 'enabled';
  }

  return {
    enabled,
    effectiveEnabled,
    platform,
    channel,
    version,
    reason,
    endpointConfigured,
    envOverride,
    userPreference,
  };
}

export function createTelemetry(options = {}, ports = {}) {
  const env = ports.env ?? process.env;
  const fetchImpl = ports.fetchImpl ?? globalThis.fetch;
  const now = typeof ports.now === 'function' ? ports.now : Date.now;
  const version = typeof ports.version === 'string' && ports.version.trim()
    ? ports.version.trim()
    : readPackageVersion();
  const initialFlushDelayMs = ports.initialFlushDelayMs ?? 5 * 60 * 1000;
  const flushIntervalMs = ports.flushIntervalMs ?? 60 * 60 * 1000;
  const saveIntervalMs = ports.saveIntervalMs ?? 60 * 1000;
  const requestTimeoutMs = ports.requestTimeoutMs ?? 3000;
  const shutdownTimeoutMs = ports.shutdownTimeoutMs ?? 1500;
  const snapshotRescanMs = ports.snapshotRescanMs ?? 5 * 60 * 1000;
  const getSnapshots = typeof ports.getSnapshots === 'function' ? ports.getSnapshots : null;

  const dataDir = typeof options?.dataDir === 'string' && options.dataDir.trim()
    ? resolve(options.dataDir)
    : '';
  const telemetryDir = dataDir ? join(dataDir, 'telemetry') : '';
  const configPath = telemetryDir ? join(telemetryDir, 'config.json') : '';
  const statePath = telemetryDir ? join(telemetryDir, 'state.json') : '';
  const pendingDir = telemetryDir ? join(telemetryDir, 'pending') : '';

  const rawInstanceId = String(env?.CLAWNEST_INSTANCE_ID ?? '').trim();
  const platform = rawInstanceId ? 'clawnest' : 'local';
  const channel = resolveChannel(env, options, version);

  const hostHash = platform === 'local'
    ? sha256Hex(
      ports.hostFingerprint !== undefined
        ? String(ports.hostFingerprint)
        : `${hostname()}\0${process.platform}\0${process.arch}\0${dataDir}`,
    )
    : null;

  const endpoint = resolveTelemetryEndpoint(env, options, platform);

  function readUserPreference() {
    const cfg = readJsonSafe(configPath);
    if (cfg && typeof cfg.enabled === 'boolean') return cfg.enabled;
    return null;
  }

  let userPreference = readUserPreference();

  function evaluateConfig() {
    return evaluateTelemetryPolicy({ env, options, platform, channel, version, endpoint, userPreference });
  }

  let currentStatus = evaluateConfig();
  let dirty = false;
  let started = false;
  let drainingPending = false;
  let initialTimer = null;
  let flushTimer = null;
  let saveTimer = null;
  let lastSnapshotScanAt = 0;
  let consecutiveFailures = 0;
  let nextRetryAt = 0;
  let inFlightFlush = null;

  function loadState() {
    const raw = readJsonSafe(statePath);
    const derivedInstallId = platform === 'clawnest'
      ? deriveClawNestInstallId(rawInstanceId, TELEMETRY_PROJECT_ID)
      : null;

    let installId = derivedInstallId;
    let keepDays = false;

    if (platform === 'clawnest') {
      keepDays = Boolean(raw && raw.install_id === derivedInstallId);
    } else {
      const sameHost = Boolean(
        raw
        && typeof raw.install_id === 'string'
        && UUID_V4_RE.test(raw.install_id)
        && typeof raw.bound_host_hash === 'string'
        && raw.bound_host_hash === hostHash,
      );
      if (sameHost) {
        installId = raw.install_id;
        keepDays = true;
      } else {
        installId = randomUUID();
        keepDays = false;
        if (currentStatus.effectiveEnabled) dirty = true;
      }
    }

    const days = {};
    if (keepDays && raw?.days && typeof raw.days === 'object') {
      for (const [day, rawBucket] of Object.entries(raw.days)) {
        if (DAY_RE.test(day)) days[day] = normalizeBucket(rawBucket);
      }
    }

    let pendingProactiveReply = null;
    if (keepDays && raw?.pending_proactive_reply && typeof raw.pending_proactive_reply === 'object') {
      const p = raw.pending_proactive_reply;
      if (Number.isFinite(p.sentAt) && Number.isFinite(p.expiresAt)) {
        pendingProactiveReply = {
          sentAt: Number(p.sentAt),
          expiresAt: Number(p.expiresAt),
          replied: Boolean(p.replied),
        };
      }
    }

    return {
      schema: 1,
      install_id: installId,
      platform,
      bound_host_hash: hostHash,
      pending_proactive_reply: pendingProactiveReply,
      days,
    };
  }

  const state = loadState();

  function pruneOldDays(referenceMs = now()) {
    const cutoff = shanghaiDay(referenceMs - (RETENTION_DAYS - 1) * DAY_MS);
    let pruned = false;
    for (const day of Object.keys(state.days)) {
      if (!DAY_RE.test(day) || day < cutoff) {
        delete state.days[day];
        pruned = true;
      }
    }
    const remaining = Object.keys(state.days).sort();
    while (remaining.length > RETENTION_DAYS) {
      const oldest = remaining.shift();
      delete state.days[oldest];
      pruned = true;
    }
    if (pruned && currentStatus.effectiveEnabled) dirty = true;
    return pruned;
  }

  pruneOldDays();

  function ensureBucket(day) {
    pruneOldDays();
    if (!state.days[day]) state.days[day] = createEmptyBucket();
    return state.days[day];
  }

  function writeStateNow() {
    if (!statePath || !dirty) return false;
    pruneOldDays();
    const ok = writeJsonSafe(statePath, state);
    if (ok) dirty = false;
    return ok;
  }

  function drainPendingEvents() {
    if (drainingPending || !pendingDir || !currentStatus.effectiveEnabled) return 0;
    drainingPending = true;
    try {
      if (!existsSync(pendingDir)) return 0;
      let entries;
      try {
        entries = readdirSync(pendingDir).filter((name) => name.endsWith('.json')).sort();
      } catch {
        return 0;
      }
      if (entries.length === 0) return 0;

      const cutoff = shanghaiDay(now() - (RETENTION_DAYS - 1) * DAY_MS);
      const consumedFiles = [];
      const corruptFiles = [];
      let mergedCount = 0;

      for (const name of entries) {
        const filePath = join(pendingDir, name);
        const evt = readJsonSafe(filePath);
        if (
          !evt
          || evt.schema !== 1
          || typeof evt.eventId !== 'string'
          || !evt.eventId
          || !VALID_PENDING_KINDS.has(evt.kind)
        ) {
          corruptFiles.push(filePath);
          continue;
        }
        const evtAt = Number.isFinite(Number(evt.at)) ? Number(evt.at) : now();
        const evtDay = shanghaiDay(evtAt);
        if (evtDay >= cutoff) {
          const dedupeKey = `pending:${evt.eventId}`;
          let applied = false;
          if (evt.kind === 'boot_ok') applied = recordCore('boot_ok', 1, { dedupeKey, at: evtAt });
          else if (evt.kind === 'boot_fail') applied = recordCore('boot_fail', 1, { dedupeKey, at: evtAt });
          else if (evt.kind === 'voice_call_fail') applied = recordFeature('voice_call_fail', 1, { dedupeKey, at: evtAt });
          if (applied) mergedCount += 1;
        }
        consumedFiles.push(filePath);
      }

      for (const bad of corruptFiles) {
        try { unlinkSync(bad); } catch {}
      }

      if (consumedFiles.length > 0) {
        // Crash-safe ordering: persist merged state.json BEFORE unlinking pending files.
        const savedOk = !dirty || writeStateNow();
        if (savedOk) {
          for (const done of consumedFiles) {
            try { unlinkSync(done); } catch {}
          }
        }
      }
      return mergedCount;
    } catch {
      return 0;
    } finally {
      drainingPending = false;
    }
  }

  function saveNow() {
    drainPendingEvents();
    return writeStateNow();
  }

  // Drain any pre-boot pending events and persist freshly minted/recast identity when enabled
  if (currentStatus.effectiveEnabled) {
    drainPendingEvents();
    if (dirty) writeStateNow();
  }

  function computeRecent7dCarrierCounts() {
    pruneOldDays();
    let clawchat = 0;
    let qq = 0;
    for (const bucket of Object.values(state.days)) {
      clawchat += toNonNegInt(bucket.features?.clawchat_user_turns);
      qq += toNonNegInt(bucket.features?.qq_user_turns);
    }
    return { clawchat, qq };
  }

  function clearTimers() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
    if (saveTimer) { clearInterval(saveTimer); saveTimer = null; }
  }

  function armTimers() {
    clearTimers();
    if (!started || !currentStatus.effectiveEnabled) return;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void flush();
      if (started && currentStatus.effectiveEnabled) {
        flushTimer = setInterval(() => { void flush(); }, flushIntervalMs);
        flushTimer.unref?.();
      }
    }, initialFlushDelayMs);
    initialTimer.unref?.();

    saveTimer = setInterval(() => { saveNow(); }, saveIntervalMs);
    saveTimer.unref?.();
  }

  function status() {
    return { ...currentStatus };
  }

  function setEnabled(nextEnabled) {
    const enabledBool = Boolean(nextEnabled);
    userPreference = enabledBool;
    writeJsonSafe(configPath, {
      schema: 1,
      enabled: enabledBool,
      source: 'user',
      updatedAt: new Date(now()).toISOString(),
    });
    currentStatus = evaluateConfig();
    if (!currentStatus.effectiveEnabled) {
      clearTimers();
    } else {
      dirty = true;
      saveNow();
      if (started) armTimers();
    }
    return status();
  }

  function markSetupReady(at = now()) {
    if (!currentStatus.effectiveEnabled) return false;
    const bucket = ensureBucket(shanghaiDay(at));
    if (bucket.core.setup_ready < 1) {
      bucket.core.setup_ready = 1;
      bucket.seq += 1;
      dirty = true;
    }
    return true;
  }

  function recordCore(field, delta = 1, optsOrAt = undefined) {
    if (!currentStatus.effectiveEnabled) return false;
    if (!CORE_KEY_SET.has(field)) return false;
    if (field === 'ttfb_p50_ms' || field === 'ttfb_p95_ms') return false;
    const opts = typeof optsOrAt === 'object' && optsOrAt !== null ? optsOrAt : { at: optsOrAt };
    const at = opts.at !== undefined ? opts.at : now();
    if (field === 'setup_ready') return markSetupReady(at);
    const inc = Math.trunc(Number(delta));
    if (!Number.isFinite(inc) || inc <= 0) return false;
    const bucket = ensureBucket(shanghaiDay(at));
    if (opts.dedupeKey !== undefined && opts.dedupeKey !== null && String(opts.dedupeKey) !== '') {
      const hashed = sha256Hex(`core:${field}:${String(opts.dedupeKey)}`).slice(0, 24);
      if (bucket.dedupeKeys.includes(hashed)) return false;
      if (bucket.dedupeKeys.length >= MAX_DEDUPE_KEYS) bucket.dedupeKeys.shift();
      bucket.dedupeKeys.push(hashed);
    }
    bucket.core[field] = toNonNegInt(bucket.core[field]) + inc;
    bucket.seq += 1;
    dirty = true;
    return true;
  }

  function recordLlmCall({ durationMs, ttfbMs, statusCode, aborted = false, failed = false, isSelfTest = false, at = now() } = {}) {
    if (!currentStatus.effectiveEnabled || isSelfTest) return false;
    const bucket = ensureBucket(shanghaiDay(at));
    let changed = false;

    if (ttfbMs !== undefined && ttfbMs !== null && Number.isFinite(Number(ttfbMs)) && Number(ttfbMs) >= 0) {
      const sample = Math.round(Number(ttfbMs));
      if (bucket.ttfbSamples.length >= MAX_TTFB_SAMPLES) bucket.ttfbSamples.shift();
      bucket.ttfbSamples.push(sample);
      bucket.core.ttfb_p50_ms = percentile(bucket.ttfbSamples, 50);
      bucket.core.ttfb_p95_ms = percentile(bucket.ttfbSamples, 95);
      changed = true;
    }

    if (durationMs !== undefined && durationMs !== null && Number.isFinite(Number(durationMs)) && Number(durationMs) > 30_000) {
      bucket.core.dur_gt30s = toNonNegInt(bucket.core.dur_gt30s) + 1;
      changed = true;
    }

    const code = statusCode !== undefined && statusCode !== null ? Number(statusCode) : NaN;
    if (aborted) {
      bucket.core.aborted = toNonNegInt(bucket.core.aborted) + 1;
      changed = true;
    } else if (Number.isFinite(code) && code >= 400 && code <= 499) {
      bucket.core.err_4xx = toNonNegInt(bucket.core.err_4xx) + 1;
      changed = true;
    } else if ((Number.isFinite(code) && code >= 500 && code <= 599) || failed) {
      bucket.core.err_5xx = toNonNegInt(bucket.core.err_5xx) + 1;
      changed = true;
    }

    if (changed) {
      bucket.seq += 1;
      dirty = true;
    }
    return changed;
  }

  function recordFeature(field, delta = 1, { dedupeKey, isSelfTest = false, at = now() } = {}) {
    if (!currentStatus.effectiveEnabled || isSelfTest) return false;
    if (!FEATURE_KEY_SET.has(field)) return false;
    const inc = Math.trunc(Number(delta));
    if (!Number.isFinite(inc) || inc <= 0) return false;
    const bucket = ensureBucket(shanghaiDay(at));

    if (dedupeKey !== undefined && dedupeKey !== null && String(dedupeKey) !== '') {
      const hashed = sha256Hex(`${field}:${String(dedupeKey)}`).slice(0, 24);
      if (bucket.dedupeKeys.includes(hashed)) return false;
      if (bucket.dedupeKeys.length >= MAX_DEDUPE_KEYS) bucket.dedupeKeys.shift();
      bucket.dedupeKeys.push(hashed);
    }

    bucket.features[field] = toNonNegInt(bucket.features[field]) + inc;
    bucket.seq += 1;
    dirty = true;
    return true;
  }

  function recordProactiveSent(sentAt = now(), { dedupeKey } = {}) {
    if (!currentStatus.effectiveEnabled) return false;
    const ts = Number(sentAt);
    if (!Number.isFinite(ts)) return false;
    const bucket = ensureBucket(shanghaiDay(ts));
    if (dedupeKey !== undefined && dedupeKey !== null && String(dedupeKey) !== '') {
      const hashed = sha256Hex(`proactive_sent:${String(dedupeKey)}`).slice(0, 24);
      if (bucket.dedupeKeys.includes(hashed)) return false;
      if (bucket.dedupeKeys.length >= MAX_DEDUPE_KEYS) bucket.dedupeKeys.shift();
      bucket.dedupeKeys.push(hashed);
    }
    bucket.features.proactive_sent = toNonNegInt(bucket.features.proactive_sent) + 1;
    bucket.seq += 1;
    state.pending_proactive_reply = {
      sentAt: ts,
      expiresAt: ts + PROACTIVE_REPLY_WINDOW_MS,
      replied: false,
    };
    dirty = true;
    return true;
  }

  function refreshSnapshots(force = false) {
    if (!currentStatus.effectiveEnabled || !getSnapshots) return false;
    const currentMs = now();
    if (!force && lastSnapshotScanAt > 0 && currentMs - lastSnapshotScanAt < snapshotRescanMs) {
      return false;
    }
    lastSnapshotScanAt = currentMs;
    let raw;
    try {
      raw = getSnapshots({ days: state.days, recent7dCounts: computeRecent7dCarrierCounts() });
    } catch {
      return false;
    }
    const nextSnapshots = sanitizeSnapshots(raw);
    const bucket = ensureBucket(shanghaiDay(currentMs));
    const prevJson = JSON.stringify(bucket.snapshots);
    const nextJson = JSON.stringify(nextSnapshots);
    if (prevJson !== nextJson) {
      bucket.snapshots = nextSnapshots;
      bucket.seq += 1;
      dirty = true;
      return true;
    }
    return false;
  }

  function recordUserTurn({ channel: turnChannel, ok = true, count = 1, isSelfTest = false, isGroup = false, isBackground = false, at = now() } = {}) {
    if (!currentStatus.effectiveEnabled || isSelfTest || isBackground) return false;
    const inc = Math.trunc(Number(count));
    if (!Number.isFinite(inc) || inc <= 0) return false;
    const ts = Number(at);
    const bucket = ensureBucket(shanghaiDay(ts));

    if (isGroup) {
      if (!ok) return false;
      bucket.features.qq_group_turns = toNonNegInt(bucket.features.qq_group_turns) + inc;
      bucket.seq += 1;
      dirty = true;
      return true;
    }

    bucket.core.user_turns_total = toNonNegInt(bucket.core.user_turns_total) + inc;
    if (ok) {
      bucket.core.user_turns_ok = toNonNegInt(bucket.core.user_turns_ok) + inc;
      if (turnChannel === 'qq') {
        bucket.features.qq_user_turns = toNonNegInt(bucket.features.qq_user_turns) + inc;
      } else if (turnChannel === 'clawchat' || turnChannel === 'voice' || turnChannel === 'call') {
        bucket.features.clawchat_user_turns = toNonNegInt(bucket.features.clawchat_user_turns) + inc;
      }

      const pending = state.pending_proactive_reply;
      if (pending && !pending.replied && ts >= pending.sentAt && ts <= pending.expiresAt) {
        pending.replied = true;
        bucket.features.proactive_replied = toNonNegInt(bucket.features.proactive_replied) + 1;
      }
    }

    bucket.seq += 1;
    dirty = true;

    if (getSnapshots && (lastSnapshotScanAt === 0 || ts - lastSnapshotScanAt >= snapshotRescanMs)) {
      refreshSnapshots(false);
    }
    return true;
  }

  function buildPayload(day = shanghaiDay(now())) {
    drainPendingEvents();
    pruneOldDays();
    const bucket = state.days[day];
    if (!bucket) return null;
    if (!UUID_V4_RE.test(state.install_id)) return null;

    const core = sanitizeCore(bucket.core);
    if (bucket.ttfbSamples.length > 0) {
      core.ttfb_p50_ms = percentile(bucket.ttfbSamples, 50);
      core.ttfb_p95_ms = percentile(bucket.ttfbSamples, 95);
    }

    const payload = {
      schema: TELEMETRY_SCHEMA,
      project_id: TELEMETRY_PROJECT_ID,
      install_id: state.install_id,
      day,
      channel,
      version,
      platform,
      sent_at: Math.trunc(now()),
      core,
      features: sanitizeFeatures(bucket.features),
      snapshots: sanitizeSnapshots(bucket.snapshots),
    };

    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) return null;
    return payload;
  }

  async function postWithTimeout(url, body, timeoutMs) {
    const controller = new AbortController();
    let timer = null;
    const timeoutPromise = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch {}
        reject(Object.assign(new Error('Telemetry request timeout'), { name: 'AbortError' }));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      const fetchPromise = Promise.resolve().then(() => fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
      }));
      fetchPromise.catch(() => {});
      return await Promise.race([fetchPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function doFlush({ timeoutMs = requestTimeoutMs, ignoreBackoff = false } = {}) {
    drainPendingEvents();
    pruneOldDays();
    if (!currentStatus.effectiveEnabled || !endpoint || typeof fetchImpl !== 'function') {
      return { ok: false, sent: 0, reason: currentStatus.reason };
    }
    if (!ignoreBackoff && now() < nextRetryAt) {
      return { ok: false, sent: 0, reason: 'backoff' };
    }

    const dirtyDays = Object.keys(state.days)
      .sort()
      .filter((day) => state.days[day].seq > state.days[day].syncedSeq);

    if (dirtyDays.length === 0) return { ok: true, sent: 0 };

    let sent = 0;
    for (const day of dirtyDays) {
      const bucket = state.days[day];
      if (!bucket) continue;
      const snapshotSeq = bucket.seq;
      const payload = buildPayload(day);
      if (!payload) continue;
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) continue;

      try {
        const response = await postWithTimeout(endpoint, body, timeoutMs);
        if (!response || !response.ok) {
          throw new Error(`HTTP ${response?.status ?? 'error'}`);
        }
        bucket.syncedSeq = Math.max(bucket.syncedSeq, snapshotSeq);
        consecutiveFailures = 0;
        nextRetryAt = 0;
        dirty = true;
        sent += 1;
        saveNow();
      } catch {
        const delay = BACKOFF_DELAYS_MS[Math.min(consecutiveFailures, BACKOFF_DELAYS_MS.length - 1)];
        consecutiveFailures += 1;
        nextRetryAt = now() + delay;
        return { ok: false, sent, reason: 'request-failed' };
      }
    }

    return { ok: true, sent };
  }

  async function flush(opts = {}) {
    if (inFlightFlush) return inFlightFlush;
    const run = (async () => {
      try {
        return await doFlush(opts);
      } catch {
        return { ok: false, sent: 0, reason: 'error' };
      } finally {
        inFlightFlush = null;
      }
    })();
    inFlightFlush = run;
    return run;
  }

  function start() {
    if (started) return;
    started = true;
    try {
      if (currentStatus.effectiveEnabled) {
        if (getSnapshots) refreshSnapshots(true);
        saveNow();
        armTimers();
      }
    } catch {}
  }

  async function shutdown() {
    try {
      started = false;
      clearTimers();
      drainPendingEvents();
      if (currentStatus.effectiveEnabled && getSnapshots) {
        refreshSnapshots(true);
      }
      saveNow();
      if (currentStatus.effectiveEnabled && endpoint) {
        await flush({ timeoutMs: shutdownTimeoutMs, ignoreBackoff: true });
        saveNow();
      }
    } catch {}
    return { ok: true };
  }

  return {
    status,
    setEnabled,
    recordCore,
    markSetupReady,
    recordLlmCall,
    recordFeature,
    recordUserTurn,
    recordProactiveSent,
    refreshSnapshots,
    buildPayload,
    flush,
    save: saveNow,
    start,
    shutdown,
  };
}

export function recordProcessBootEvent(dataDir, options = {}, kind, ports = {}) {
  try {
    if (!dataDir || !VALID_PENDING_KINDS.has(kind)) return false;
    const resolvedDir = resolve(String(dataDir));
    const env = ports.env ?? process.env;
    const now = typeof ports.now === 'function' ? ports.now : Date.now;
    const version = typeof ports.version === 'string' && ports.version.trim()
      ? ports.version.trim()
      : readPackageVersion();
    const platform = String(env?.CLAWNEST_INSTANCE_ID ?? '').trim() ? 'clawnest' : 'local';
    const channel = resolveChannel(env, options, version);
    const endpoint = resolveTelemetryEndpoint(env, options, platform);
    const cfg = readJsonSafe(join(resolvedDir, 'telemetry', 'config.json'));
    const userPreference = cfg && typeof cfg.enabled === 'boolean' ? cfg.enabled : null;
    const policyStatus = evaluateTelemetryPolicy({ env, options, platform, channel, version, endpoint, userPreference });
    if (!policyStatus.effectiveEnabled) return false;
    const ts = Math.trunc(Number(now()));
    const eventId = randomUUID();
    const pendingFile = join(resolvedDir, 'telemetry', 'pending', `${ts}-${eventId}.json`);
    return writeJsonSafe(pendingFile, { schema: 1, eventId, kind, at: ts });
  } catch {
    return false;
  }
}
