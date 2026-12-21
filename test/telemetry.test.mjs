import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTelemetry,
  deriveClawNestInstallId,
  recordProcessBootEvent,
  resolveCarrierMode,
  TELEMETRY_CORE_KEYS,
  TELEMETRY_FEATURE_KEYS,
  TELEMETRY_SNAPSHOT_ENUMS,
} from '../src/telemetry.mjs';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function makeTempDir(t, prefix = 'whalenest-telemetry-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(iso = '2026-12-21T04:00:00.000Z') {
  let current = Date.parse(iso);
  return {
    now: () => current,
    advance: (ms) => { current += ms; return current; },
    set: (nextIso) => { current = Date.parse(nextIso); return current; },
  };
}

test('T1: ClawNest install_id derivation matches Python algorithm byte-for-byte and never leaks raw instance ID', async (t) => {
  const instanceId = 'cas-370049818e3ce92cc8e072b6f614ca81';
  const expected = '23ebe30c-8ade-4851-9be2-959f9ddc2b4c';

  const derived = deriveClawNestInstallId(instanceId, 'whale-nest');
  assert.equal(derived, expected);
  assert.match(derived, UUID_V4_RE);
  assert.equal(deriveClawNestInstallId(`  ${instanceId}\n`, 'whale-nest'), expected);
  assert.equal(deriveClawNestInstallId(instanceId), expected);
  assert.notEqual(deriveClawNestInstallId(instanceId, 'other-project'), expected);
  assert.throws(() => deriveClawNestInstallId('   '));

  // Cross-check directly against Python uuid.UUID(bytes=...) when python3 is present
  const pyOut = execFileSync(
    'python3',
    [
      '-B',
      '-c',
      [
        'import hashlib, sys, uuid',
        'pid, iid = sys.argv[1], sys.argv[2]',
        'raw = bytearray(hashlib.sha256(f"{pid}-clawnest-install-id/1:{iid.strip()}".encode("utf-8")).digest()[:16])',
        'raw[6] = (raw[6] & 0x0F) | 0x40',
        'raw[8] = (raw[8] & 0x3F) | 0x80',
        'print(str(uuid.UUID(bytes=bytes(raw))))',
      ].join('\n'),
      'whale-nest',
      instanceId,
    ],
    { encoding: 'utf8', timeout: 5000 },
  ).trim();
  assert.equal(derived, pyOut);

  const dataDir = makeTempDir(t);
  const sent = [];
  const clock = makeClock('2026-12-21T04:00:00.000Z');
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: instanceId },
      now: clock.now,
      fetchImpl: async (_url, init) => {
        sent.push(init.body);
        return { ok: true, status: 202 };
      },
    },
  );
  telemetry.recordCore('boot_ok', 1);
  const res = await telemetry.flush();
  assert.equal(res.ok, true);
  assert.equal(res.sent, 1);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].includes(instanceId), 'raw CLAWNEST_INSTANCE_ID must never appear in payload');
  const payload = JSON.parse(sent[0]);
  assert.equal(payload.schema, 'agent-telemetry/1');
  assert.equal(payload.project_id, 'whale-nest');
  assert.equal(payload.install_id, expected);
  assert.equal(payload.platform, 'clawnest');
  assert.equal(payload.day, '2026-12-21');
  const rawState = readFileSync(join(dataDir, 'telemetry', 'state.json'), 'utf8');
  assert.ok(!rawState.includes(instanceId), 'raw CLAWNEST_INSTANCE_ID must never be written to disk');
});

test('T2: local deployment generates random UUID v4 with bound_host_hash and recasts on host change', async (t) => {
  const dataDir = makeTempDir(t);
  const clock = makeClock('2026-12-21T04:00:00.000Z');
  const opts = { dataDir, telemetry: { enabled: true, endpoint: 'http://127.0.0.1:19999/events' } };

  const first = createTelemetry(opts, { env: {}, now: clock.now, hostFingerprint: 'host-machine-A' });
  assert.equal(first.status().platform, 'local');
  assert.equal(first.status().effectiveEnabled, true);
  first.recordUserTurn({ channel: 'clawchat', ok: true });
  await first.shutdown();

  const statePath = join(dataDir, 'telemetry', 'state.json');
  assert.equal(existsSync(statePath), true);
  assert.equal(statSync(statePath).mode & 0o077, 0, 'state.json must be 0o600');
  const stateA = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.match(stateA.install_id, UUID_V4_RE);
  assert.ok(stateA.bound_host_hash && !stateA.bound_host_hash.includes('host-machine-A'));
  assert.equal(stateA.days['2026-12-21'].core.user_turns_ok, 1);

  // Same host preserves UUID and accumulated counts
  const sameHost = createTelemetry(opts, { env: {}, now: clock.now, hostFingerprint: 'host-machine-A' });
  const payloadSame = sameHost.buildPayload('2026-12-21');
  assert.equal(payloadSame.install_id, stateA.install_id);
  assert.equal(payloadSame.core.user_turns_ok, 1);

  // Different host recasts UUID v4 and clears inherited daily counts
  const movedHost = createTelemetry(opts, { env: {}, now: clock.now, hostFingerprint: 'host-machine-B' });
  movedHost.recordCore('boot_ok', 1);
  const payloadMoved = movedHost.buildPayload('2026-12-21');
  assert.match(payloadMoved.install_id, UUID_V4_RE);
  assert.notEqual(payloadMoved.install_id, stateA.install_id);
  assert.equal(payloadMoved.core.user_turns_ok, 0);
  assert.equal(payloadMoved.core.boot_ok, 1);
  assert.ok(!JSON.stringify(payloadMoved).includes('bound_host_hash'));
});

test('T3 & T4 & T5: three-layer switch precedence, endpoint overrides, and zero-request defaults', async (t) => {
  const dataDir = makeTempDir(t);
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 202 }; };

  // T3: local open-source default OFF -> zero requests and no telemetry files written
  const localDefault = createTelemetry({ dataDir }, { env: {}, fetchImpl });
  assert.equal(localDefault.status().platform, 'local');
  assert.equal(localDefault.status().effectiveEnabled, false);
  assert.equal(localDefault.status().endpointConfigured, false);
  localDefault.recordUserTurn({ channel: 'clawchat', ok: true });
  await localDefault.flush();
  await localDefault.shutdown();
  assert.equal(calls, 0);
  assert.equal(existsSync(join(dataDir, 'telemetry', 'state.json')), false);

  // Local explicit enable WITHOUT endpoint -> still disabled with endpoint-unconfigured
  const localNoEp = createTelemetry({ dataDir, telemetry: { enabled: true } }, { env: {}, fetchImpl });
  assert.equal(localNoEp.status().enabled, true);
  assert.equal(localNoEp.status().effectiveEnabled, false);
  assert.equal(localNoEp.status().reason, 'endpoint-unconfigured');
  await localNoEp.flush();
  assert.equal(calls, 0);

  // Local explicit enable with invalid protocol (non-localhost http://) -> silently rejected
  const localBadEp = createTelemetry(
    { dataDir, telemetry: { enabled: true, endpoint: 'http://evil.example.com/ingest' } },
    { env: {}, fetchImpl },
  );
  assert.equal(localBadEp.status().effectiveEnabled, false);
  assert.equal(localBadEp.status().endpointConfigured, false);
  assert.equal(localBadEp.status().reason, 'endpoint-unconfigured');

  // T4: ClawNest default ON, default endpoint, overridable by options & env, empty string disables
  const cnDir = makeTempDir(t, 'whalenest-cn-');
  const seenUrls = [];
  const cnDefault = createTelemetry(
    { dataDir: cnDir },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-111' },
      fetchImpl: async (url) => { seenUrls.push(url); return { ok: true, status: 202 }; },
    },
  );
  assert.equal(cnDefault.status().platform, 'clawnest');
  assert.equal(cnDefault.status().effectiveEnabled, true);
  assert.equal(cnDefault.status().endpointConfigured, true);
  cnDefault.recordCore('boot_ok', 1);
  await cnDefault.flush();
  assert.equal(seenUrls[0], 'https://noratavern.com/api/telemetry/events');

  // AGENT_TELEMETRY_ENDPOINT takes precedence over options.telemetry.endpoint
  const cnEnvEp = createTelemetry(
    { dataDir: cnDir, telemetry: { endpoint: 'http://127.0.0.1:10001/opt' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY_ENDPOINT: 'http://127.0.0.1:10002/env' },
      fetchImpl: async (url) => { seenUrls.push(url); return { ok: true, status: 202 }; },
    },
  );
  cnEnvEp.recordCore('boot_ok', 1);
  await cnEnvEp.flush();
  assert.equal(seenUrls[1], 'http://127.0.0.1:10002/env');

  // Explicit empty string endpoint disables reporting even on ClawNest
  const cnEmptyEnvEp = createTelemetry(
    { dataDir: cnDir, telemetry: { endpoint: 'http://127.0.0.1:10001/opt' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY_ENDPOINT: '' }, fetchImpl },
  );
  assert.equal(cnEmptyEnvEp.status().effectiveEnabled, false);
  assert.equal(cnEmptyEnvEp.status().reason, 'endpoint-unconfigured');

  const cnEmptyOptEp = createTelemetry(
    { dataDir: cnDir, telemetry: { endpoint: '' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-111' }, fetchImpl },
  );
  assert.equal(cnEmptyOptEp.status().effectiveEnabled, false);
  assert.equal(cnEmptyOptEp.status().reason, 'endpoint-unconfigured');

  // Layer 2: config.json toggle + persistence (0o600) without touching companion-policy.json
  const policyPath = join(cnDir, 'companion-policy.json');
  writeFileSync(policyPath, JSON.stringify({ intact: true }) + '\n');
  const toggled = cnDefault.setEnabled(false);
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.effectiveEnabled, false);
  assert.equal(toggled.reason, 'user-disabled');
  const cfgPath = join(cnDir, 'telemetry', 'config.json');
  assert.equal(statSync(cfgPath).mode & 0o077, 0, 'config.json must be 0o600');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(cfg.schema, 1);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.source, 'user');
  assert.equal(readFileSync(policyPath, 'utf8'), JSON.stringify({ intact: true }) + '\n');
  const beforeCalls = seenUrls.length;
  cnDefault.recordUserTurn({ channel: 'clawchat', ok: true });
  await cnDefault.flush();
  assert.equal(seenUrls.length, beforeCalls);

  // Re-enabling works
  const reEnabled = cnDefault.setEnabled(true);
  assert.equal(reEnabled.enabled, true);
  assert.equal(reEnabled.effectiveEnabled, true);

  // T5: Env hard-off overrides config.json enabled:true
  for (const envCase of [
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: '0' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: 'false' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: 'OFF' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: 'no' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', DO_NOT_TRACK: '1' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', DO_NOT_TRACK: 'TRUE' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', DO_NOT_TRACK: 'yes' },
  ]) {
    let envCalls = 0;
    const hardOff = createTelemetry(
      { dataDir: cnDir },
      { env: envCase, fetchImpl: async () => { envCalls += 1; return { ok: true, status: 202 }; } },
    );
    assert.equal(hardOff.status().effectiveEnabled, false);
    assert.equal(hardOff.status().reason, 'env-disabled');
    const afterSet = hardOff.setEnabled(true);
    assert.equal(afterSet.userPreference, true);
    assert.equal(afterSet.effectiveEnabled, false);
    assert.equal(afterSet.reason, 'env-disabled');
    hardOff.recordUserTurn({ channel: 'clawchat', ok: true });
    await hardOff.flush();
    assert.equal(envCalls, 0);
  }
});

test('T7: strict whitelist serializer blocks private data, unknown keys, invalid enums, and >8KB payloads', async (t) => {
  const dataDir = makeTempDir(t);
  const clock = makeClock('2026-12-21T04:00:00.000Z');
  const sent = [];
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-secret-id' },
      now: clock.now,
      version: '1.5.4-rc.1',
      getSnapshots: () => ({
        carrier_mode: 'both',
        persona_mode: 'custom',
        proactive_enabled: 'on',
        qq_linked: 'yes',
        affinity_bucket: 'should-be-dropped',
        chat_text: '私聊原文 QQ 123456789 sk-secret-key',
      }),
      fetchImpl: async (_url, init) => { sent.push(init.body); return { ok: true, status: 202 }; },
    },
  );

  // Attempt injecting non-whitelisted keys & negative numbers
  assert.equal(telemetry.recordCore('chat_text', 1), false);
  assert.equal(telemetry.recordCore('boot_ok', -5), false);
  assert.equal(telemetry.recordFeature('user_qq_number', 123456), false);
  assert.equal(telemetry.recordFeature('song_ok', 1, { dedupeKey: 'secret-song-title-sk-123' }), true);
  assert.equal(telemetry.recordFeature('song_ok', 1, { dedupeKey: 'secret-song-title-sk-123' }), false, 'dedupeKey prevents double counting');
  telemetry.refreshSnapshots(true);

  const payload = telemetry.buildPayload('2026-12-21');
  assert.equal(payload.channel, 'beta', 'prerelease version defaults to beta channel');
  assert.equal(payload.version, '1.5.4-rc.1');
  assert.deepEqual(Object.keys(payload.core).sort(), [...TELEMETRY_CORE_KEYS].sort());
  assert.deepEqual(Object.keys(payload.features).sort(), [...TELEMETRY_FEATURE_KEYS].sort());
  assert.deepEqual(Object.keys(payload.snapshots).sort(), Object.keys(TELEMETRY_SNAPSHOT_ENUMS).sort());
  assert.equal(payload.features.song_ok, 1);

  const json = JSON.stringify(payload);
  assert.ok(Buffer.byteLength(json, 'utf8') <= 8192);
  assert.ok(!json.includes('私聊原文'));
  assert.ok(!json.includes('123456789'));
  assert.ok(!json.includes('sk-secret-key'));
  assert.ok(!json.includes('secret-song-title'));
  assert.ok(!json.includes('affinity_bucket'));
  assert.ok(!json.includes('cas-secret-id'));

  // Invalid enum values in snapshots are silently omitted
  const badSnapDir = makeTempDir(t);
  const badSnap = createTelemetry(
    { dataDir: badSnapDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-bad-snap' },
      now: clock.now,
      getSnapshots: () => ({ carrier_mode: 'invalid_mode', persona_mode: 'default', proactive_enabled: 'maybe', qq_linked: 'no' }),
    },
  );
  badSnap.recordCore('boot_ok', 1);
  badSnap.refreshSnapshots(true);
  assert.deepEqual(badSnap.buildPayload('2026-12-21').snapshots, { persona_mode: 'default', qq_linked: 'no' });

  // Oversized payload (>8192 bytes) is blocked before sending
  const hugeVersion = '1.5.4-' + 'a'.repeat(9000);
  const huge = createTelemetry(
    { dataDir: makeTempDir(t), telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-huge' },
      now: clock.now,
      version: hugeVersion,
      fetchImpl: async () => { sent.push('SHOULD_NOT_SEND'); return { ok: true, status: 202 }; },
    },
  );
  huge.recordCore('boot_ok', 1);
  assert.equal(huge.buildPayload('2026-12-21'), null);
  const hugeRes = await huge.flush();
  assert.equal(hugeRes.sent, 0);
  assert.equal(sent.length, 0);
});

test('T8 & T9 & T10: anti-pollution turn gating, 2h single proactive reply, and LLM TTFB/error guardrails', (t) => {
  const dataDir = makeTempDir(t);
  const clock = makeClock('2026-12-21T02:00:00.000Z'); // 10:00 Asia/Shanghai
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-metrics' }, now: clock.now },
  );

  // setup_ready is idempotent per day
  telemetry.markSetupReady();
  telemetry.markSetupReady();

  // Excluded turns: self-test, background, and QQ group never pollute user_turns_*
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true, isSelfTest: true });
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true, isBackground: true });
  telemetry.recordUserTurn({ channel: 'qq', ok: true, isGroup: true });
  let snap = telemetry.buildPayload('2026-12-21');
  assert.equal(snap.core.setup_ready, 1);
  assert.equal(snap.core.user_turns_total, 0);
  assert.equal(snap.core.user_turns_ok, 0);
  assert.equal(snap.features.qq_group_turns, 1);

  // T9: Proactive sent -> 30m later 3 consecutive owner turns -> proactive_replied is strictly 1
  telemetry.recordProactiveSent();
  clock.advance(30 * 60 * 1000);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  telemetry.recordUserTurn({ channel: 'qq', ok: true });
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });

  // Proactive sent -> >2h later owner turn -> proactive_replied does NOT increment
  telemetry.recordProactiveSent();
  clock.advance(2 * 60 * 60 * 1000 + 1000);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });

  // Voice call turns (2 turns) + failed turn (total +1, ok +0)
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true, count: 2 });
  telemetry.recordUserTurn({ channel: 'qq', ok: false });

  // T10: LLM calls TTFB samples [100, 200, 300, 1000], >30s duration, 4xx, 5xx, aborted, and self-test exclusion
  telemetry.recordLlmCall({ durationMs: 1200, ttfbMs: 1000 });
  telemetry.recordLlmCall({ durationMs: 800, ttfbMs: 100 });
  telemetry.recordLlmCall({ durationMs: 31000, ttfbMs: 300 });
  telemetry.recordLlmCall({ durationMs: 500, ttfbMs: 200 });
  telemetry.recordLlmCall({ durationMs: 400, statusCode: 429 });
  telemetry.recordLlmCall({ durationMs: 400, statusCode: 503 });
  telemetry.recordLlmCall({ durationMs: 400, failed: true });
  telemetry.recordLlmCall({ durationMs: 400, aborted: true });
  telemetry.recordLlmCall({ durationMs: 50000, ttfbMs: 9999, statusCode: 500, isSelfTest: true });

  snap = telemetry.buildPayload('2026-12-21');
  assert.equal(snap.core.user_turns_total, 7);
  assert.equal(snap.core.user_turns_ok, 6);
  assert.equal(snap.features.clawchat_user_turns, 5);
  assert.equal(snap.features.qq_user_turns, 1);
  assert.equal(snap.features.proactive_sent, 2);
  assert.equal(snap.features.proactive_replied, 1);
  assert.equal(snap.core.dur_gt30s, 1);
  assert.equal(snap.core.err_4xx, 1);
  assert.equal(snap.core.err_5xx, 2);
  assert.equal(snap.core.aborted, 1);
  assert.equal(snap.core.ttfb_p50_ms, 200);
  assert.equal(snap.core.ttfb_p95_ms, 1000);

  // Carrier mode helper covers all 4 cases
  assert.equal(resolveCarrierMode({ clawchat: 2, qq: 1 }, true), 'both');
  assert.equal(resolveCarrierMode({ clawchat: 0, qq: 3 }, true), 'qq_only');
  assert.equal(resolveCarrierMode({ clawchat: 1, qq: 0 }, false), 'clawchat_only');
  assert.equal(resolveCarrierMode({ clawchat: 0, qq: 0 }, true), 'both');
  assert.equal(resolveCarrierMode({ clawchat: 0, qq: 0 }, false), 'clawchat_only');
});

test('T12: 7-day Asia/Shanghai rolling buffer, dirty seq sync, exponential backoff, timeout degradation, and shutdown flush', async (t) => {
  const dataDir = makeTempDir(t);
  const clock = makeClock('2026-12-10T15:30:00.000Z'); // 2026-12-10 23:30 Asia/Shanghai
  let mode = 'ok';
  const deliveries = [];

  const fetchImpl = async (_url, init) => {
    if (mode === '500') return { ok: false, status: 500 };
    if (mode === 'timeout') {
      return await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    deliveries.push(JSON.parse(init.body));
    return { ok: true, status: 202 };
  };

  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-rolling' },
      now: clock.now,
      fetchImpl,
      requestTimeoutMs: 50,
      shutdownTimeoutMs: 100,
    },
  );

  // Day boundary in Asia/Shanghai: 15:30Z -> Dec 10; 16:30Z -> Dec 11
  telemetry.recordCore('boot_ok', 1);
  assert.ok(telemetry.buildPayload('2026-12-10'));
  clock.set('2026-12-10T16:30:00.000Z'); // 2026-12-11 00:30 Asia/Shanghai
  telemetry.recordCore('boot_ok', 1);
  assert.ok(telemetry.buildPayload('2026-12-11'));

  // Flush sends both dirty days in ascending order; second flush sends zero requests
  const r1 = await telemetry.flush();
  assert.equal(r1.ok, true);
  assert.equal(r1.sent, 2);
  assert.deepEqual(deliveries.map((d) => d.day), ['2026-12-10', '2026-12-11']);
  const r2 = await telemetry.flush();
  assert.equal(r2.ok, true);
  assert.equal(r2.sent, 0);

  // Failure triggers backoff and keeps syncedSeq unchanged
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  mode = '500';
  const fail1 = await telemetry.flush();
  assert.equal(fail1.ok, false);
  // Immediately retrying during 60s backoff skips network
  mode = 'ok';
  const duringBackoff = await telemetry.flush();
  assert.equal(duringBackoff.reason, 'backoff');
  assert.equal(deliveries.length, 2);

  // After 60s backoff expires, timeout failure triggers 5m (300s) backoff silently without throwing
  clock.advance(60_001);
  mode = 'timeout';
  const fail2 = await telemetry.flush();
  assert.equal(fail2.ok, false);
  clock.advance(299_000);
  mode = 'ok';
  assert.equal((await telemetry.flush()).reason, 'backoff');

  // After 300s backoff expires, recovery flushes dirty day successfully
  clock.advance(2_000);
  const recovered = await telemetry.flush();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.sent, 1);
  assert.equal(deliveries.at(-1).core.user_turns_ok, 1);

  // Advance 9 days to Dec 20 -> buckets older than 7 days (Dec 10, Dec 11) are pruned
  clock.set('2026-12-20T04:00:00.000Z');
  telemetry.recordCore('boot_ok', 1);
  assert.equal(telemetry.buildPayload('2026-12-10'), null);
  assert.equal(telemetry.buildPayload('2026-12-11'), null);
  assert.ok(telemetry.buildPayload('2026-12-20'));

  // shutdown() persists latest increments and performs bounded best-effort flush
  await telemetry.shutdown();
  assert.equal(deliveries.at(-1).day, '2026-12-20');
  const persisted = JSON.parse(readFileSync(join(dataDir, 'telemetry', 'state.json'), 'utf8'));
  assert.equal(persisted.days['2026-12-10'], undefined);
  assert.equal(persisted.days['2026-12-20'].syncedSeq, persisted.days['2026-12-20'].seq);
});

test('recordProcessBootEvent safely records boot_fail and voice_call_fail to dataDir without touching installDir', (t) => {
  const dataDir = makeTempDir(t);
  const clock = makeClock('2026-12-21T04:00:00.000Z');

  // Local disabled -> returns false, creates no files
  assert.equal(recordProcessBootEvent(dataDir, {}, 'boot_fail', { env: {}, now: clock.now }), false);
  assert.equal(existsSync(join(dataDir, 'telemetry', 'state.json')), false);

  // ClawNest enabled -> records boot_fail & voice_call_fail and persists cleanly
  const env = { CLAWNEST_INSTANCE_ID: 'cas-boot-helper' };
  assert.equal(recordProcessBootEvent(dataDir, {}, 'boot_fail', { env, now: clock.now }), true);
  assert.equal(recordProcessBootEvent(dataDir, {}, 'voice_call_fail', { env, now: clock.now }), true);

  const reader = createTelemetry({ dataDir }, { env, now: clock.now });
  const payload = reader.buildPayload('2026-12-21');
  assert.equal(payload.core.boot_fail, 1);
  assert.equal(payload.features.voice_call_fail, 1);
});

test('start() auto-flushes over real loopback HTTP, debounces snapshots, isolates cloned ClawNest state, and recovers from corrupt JSON', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        contentType: req.headers['content-type'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}/api/telemetry/events`;

  const dataDir = makeTempDir(t);
  const clock = makeClock('2026-12-21T04:00:00.000Z');
  let snapCalls = 0;
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint, channel: 'canary' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-http-e2e' },
      now: clock.now,
      initialFlushDelayMs: 25,
      flushIntervalMs: 5000,
      saveIntervalMs: 5000,
      snapshotRescanMs: 5 * 60 * 1000,
      getSnapshots: () => {
        snapCalls += 1;
        return { carrier_mode: 'clawchat_only', persona_mode: 'default', proactive_enabled: 'on', qq_linked: 'no' };
      },
    },
  );

  telemetry.start();
  assert.equal(snapCalls, 1);
  // Second turn within 5m does not re-scan snapshots
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  assert.equal(snapCalls, 1);
  // Turn after 5m triggers debounced snapshot rescan
  clock.advance(5 * 60 * 1000 + 1);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  assert.equal(snapCalls, 2);

  // Wait for initial auto-flush timer (not dependent on any web UI)
  await new Promise((resolve) => setTimeout(resolve, 120));
  await telemetry.shutdown();

  assert.equal(received.length, 1);
  assert.equal(received[0].method, 'POST');
  assert.match(received[0].contentType, /application\/json/);
  assert.equal(received[0].body.channel, 'canary');
  assert.equal(received[0].body.core.user_turns_ok, 2);
  assert.equal(received[0].body.snapshots.carrier_mode, 'clawchat_only');

  // Cloned ClawNest container with a new CLAWNEST_INSTANCE_ID drops inherited source counts
  const cloned = createTelemetry(
    { dataDir, telemetry: { endpoint } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-cloned-fresh', AGENT_TELEMETRY_CHANNEL: 'dev' }, now: clock.now },
  );
  assert.equal(cloned.buildPayload('2026-12-21'), null);
  cloned.recordCore('boot_ok', 1);
  const clonedPayload = cloned.buildPayload('2026-12-21');
  assert.equal(clonedPayload.channel, 'dev');
  assert.equal(clonedPayload.core.user_turns_ok, 0);
  assert.equal(clonedPayload.core.boot_ok, 1);

  // Corrupt state.json and config.json recover silently without throwing
  const corruptDir = makeTempDir(t);
  mkdirSync(join(corruptDir, 'telemetry'), { recursive: true, mode: 0o700 });
  writeFileSync(join(corruptDir, 'telemetry', 'state.json'), '{not-valid-json');
  writeFileSync(join(corruptDir, 'telemetry', 'config.json'), '{also-corrupt');
  const recovered = createTelemetry(
    { dataDir: corruptDir, telemetry: { endpoint } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-corrupt' }, now: clock.now },
  );
  assert.equal(recovered.status().effectiveEnabled, true);
  recovered.recordCore('boot_ok', 1);
  assert.equal(recovered.buildPayload('2026-12-21').core.boot_ok, 1);
});
