import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {currentCallSession} from './shared-call.mjs';
import {requireCurrentInstanceBinding} from './instance-binding.mjs';
import {startPlatformVoiceBridge} from './platform-voice-bridge.mjs';
import {profileReader,voiceSessionPort,voiceSessionSecret} from './platform-voice-liveware.mjs';
import {runtimeSerial} from './runtime-serial.mjs';
import {readState} from './state.mjs';
import {recordProcessBootEvent} from './telemetry.mjs';

const fault = (code, status = 409) => Object.assign(Error(code), {status, code});
const prewarmTtlMs = 30000;
const activeTurnCacheTtlMs = 30000;

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
}

function runtimeModelOption(model) {
  return {
    id: `${model.provider}:${model.id}`,
    isDefault: model.isDefault === true,
    supportedReasoningEfforts: (model.reasoning?.efforts ?? []).map(effort => typeof effort === 'string' ? effort : effort.id),
    selection: {provider: model.provider, model: model.id},
  };
}

function sameSelection(left, right) {
  return left?.provider === right?.provider
    && left?.model === right?.model
    && (left?.reasoningEffort ?? undefined) === (right?.reasoningEffort ?? undefined);
}

function waitForIdle(agent, signal) {
  if (!agent || (agent.status === 'idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length)) {
    return Promise.resolve();
  }
  const idle = agent.whenIdle();
  if (!signal) return idle;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, {once: true});
    idle.then(value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); });
  });
}

/** Host the loopback voice bridge directly inside the low-CPU DSH process,
 * keeping single-session ownership, serialization with ClawChat text turns,
 * and non-blocking background session verification.
 */
export async function startDshVoiceRuntime({ctx, configPath, handles, methods, business, ready, readCurrent}) {
  const noop = {active: false, serialize: async run => run(), onSessionActivity() {}, async close() {}};
  if (!configPath) return noop;
  const resolvedPath = configPath instanceof URL ? fileURLToPath(configPath) : resolve(configPath);
  if (!existsSync(resolvedPath)) return noop;
  let options;
  try { options = JSON.parse(readFileSync(resolvedPath, 'utf8')); } catch { return noop; }
  if (!options?.realtime?.enabled || options.realtime.sessionEnabled === false || !options.clawchat?.route) return noop;
  const route = options.clawchat.route;
  const port = voiceSessionPort(options);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || port === (options.realtime.port ?? 8897)) return noop;

  const scope = createHash('sha256').update(JSON.stringify([
    options.instanceId, route.channel ?? 'clawchat', route.kind ?? 'private',
    route.account, route.conversation, route.sender,
  ])).digest('hex');
  const sharedSessionsFile = join(options.dataDir, 'realtime/shared-sessions', scope + '.json');
  const readSessionKey = readCurrent ?? currentCallSession(options);
  const serial = runtimeSerial();
  let closed = false;
  let cachedSession = null;
  let refreshFlight = null;
  let refreshAbort = null;
  let pinnedThread = null;
  let pinnedSessionRef = null;
  let cachedModels = null;
  let cachedModelsAt = 0;

  async function listModels({fresh = false} = {}) {
    if (!fresh && cachedModels && Date.now() - cachedModelsAt < 30000) return cachedModels;
    await ready;
    const raw = await methods.models();
    cachedModels = raw.map(runtimeModelOption);
    cachedModelsAt = Date.now();
    return cachedModels;
  }

  function invalidateSessionCache(reason = 'activity') {
    if (cachedSession) cachedSession.invalidated = true;
    if (reason === 'create') cachedSession = null;
  }

  function refreshBackground() {
    if (closed || refreshFlight) return refreshFlight;
    refreshAbort = new AbortController();
    const signal = refreshAbort.signal;
    refreshFlight = Promise.resolve().then(() => readSessionKey(signal)).then(result => {
      if (closed) return;
      const changed = Boolean(pinnedSessionRef && result.sessionKey !== pinnedSessionRef);
      cachedSession = {
        result,
        checkedAt: Date.now(),
        invalidated: changed,
      };
    }).catch(() => {
      // Background refresh failures never break an active call; next stale turn rechecks synchronously.
    }).finally(() => {
      refreshFlight = null;
      refreshAbort = null;
    });
    return refreshFlight;
  }

  async function resolveCurrentSession(expectedRef, signal) {
    const now = Date.now();
    if (expectedRef) {
      if (cachedSession?.invalidated || (cachedSession && cachedSession.result.sessionKey !== expectedRef)) {
        throw fault('session_changed');
      }
      if (cachedSession && now - cachedSession.checkedAt < activeTurnCacheTtlMs) {
        return cachedSession.result;
      }
      const fresh = await readSessionKey(signal);
      cachedSession = {result: fresh, checkedAt: Date.now(), invalidated: false};
      if (fresh.sessionKey !== expectedRef) throw fault('session_changed');
      return fresh;
    }
    // Dial / prepareCall path: reuse only a very recent, non-invalidated prewarm check.
    if (cachedSession && !cachedSession.invalidated && now - cachedSession.checkedAt < prewarmTtlMs) {
      return cachedSession.result;
    }
    const fresh = await readSessionKey(signal);
    cachedSession = {result: fresh, checkedAt: Date.now(), invalidated: false};
    return fresh;
  }

  function createInProcessSession(thread) {
    let preparedKey;
    return {
      async prepareVoice(input, {reuse = false} = {}) {
        assert.ok(!closed, 'Direct DSH voice runtime is closed');
        assert.ok(typeof input.workspace?.workingDirectory === 'string', 'Native Session needs a workspace');
        const rawDir = input.workspace.workingDirectory;
        if (reuse && preparedKey === thread + '\0' + rawDir && handles.has(thread)) return thread;
        const cwd = await realpath(rawDir);
        const existing = handles.get(thread);
        if (existing) {
          assert.equal(existing.agent.session.header.cwd, cwd, 'Native Session workspace changed');
          preparedKey = thread + '\0' + rawDir;
          return thread;
        }
        const resumed = await methods.resume({sessionId: thread, whalenestChatId: route.conversation});
        await business.record('resume', {sessionId: thread, whalenestChatId: route.conversation});
        assert.equal(resumed.header.cwd, cwd, 'Native Session workspace changed');
        assert.equal(resumed.sessionId, thread, 'Native Session identity changed');
        preparedKey = thread + '\0' + rawDir;
        return thread;
      },
      voiceMode: Object.assign(
        (enabled, playback) => business.voiceMode({
          sessionId: thread,
          enabled,
          ...(playback !== undefined ? {playback} : {}),
        }),
        {acceptsPlayback: true},
      ),
      voicePlayback: playback => business.voicePlayback({sessionId: thread, playback}),
      async cancel() {
        if (!handles.has(thread)) return false;
        await methods.cancel({sessionId: thread});
        return true;
      },
      async *prompt(input) {
        assert.ok(!closed, 'Direct DSH voice runtime is closed');
        const handle = handles.get(thread);
        assert.ok(handle, 'Direct DSH voice Session is not active');
        if (input.model) {
          const desired = {
            provider: input.model.provider,
            model: input.model.model,
            ...(input.reasoningEffort ? {reasoningEffort: input.reasoningEffort} : {}),
          };
          const current = handle.agent.model?.current?.() ?? handle.modelSelection?.current;
          if (!sameSelection(current, desired)) {
            await methods.selectModel({sessionId: thread, model: desired});
          }
        }

        const queue = [];
        let wake = null;
        let finished = false;
        let failure = null;
        let turnNumber = null;
        let sawStart = false;
        const textById = new Map();

        const push = item => {
          queue.push(item);
          if (wake) { const resolve = wake; wake = null; resolve(); }
        };
        const finish = err => {
          if (finished) return;
          finished = true;
          if (err) failure = err;
          if (wake) { const resolve = wake; wake = null; resolve(); }
        };

        const off = ctx.on('session/event', (session, event) => {
          if (String(session.id) !== thread || finished) return;
          const data = event?.data && typeof event.data === 'object' ? event.data : {};
          if (event.type === 'turn/start') {
            sawStart = true;
            if (Number.isSafeInteger(data.turn)) turnNumber = data.turn;
            return;
          }
          if (!sawStart && event.type === 'user/message') return;
          if (event.type === 'tool/call') {
            sawStart = true;
            push({kind: 'tool', state: 'streaming', source: 'live'});
            return;
          }
          if (event.type === 'assistant/chunk') {
            sawStart = true;
            const chunk = data.chunk && typeof data.chunk === 'object' ? data.chunk : {};
            if (chunk.type !== 'text-delta' || typeof chunk.text !== 'string' || !chunk.text) return;
            const turn = Number.isSafeInteger(data.turn) ? data.turn : (turnNumber ?? 0);
            const step = Number.isSafeInteger(data.step) ? data.step : 0;
            const id = `dsh:${thread}:assistant:${turn}:${step}`;
            const nextText = (textById.get(id) ?? '') + chunk.text;
            textById.set(id, nextText);
            push({
              id,
              kind: 'assistant',
              text: nextText,
              state: 'streaming',
              source: 'live',
              data: {nativeSeq: event.seq, nativeType: event.type, outputKind: 'assistant'},
            });
            return;
          }
          if (event.type === 'assistant/message') {
            sawStart = true;
            const turn = Number.isSafeInteger(data.turn) ? data.turn : (turnNumber ?? 0);
            const step = Number.isSafeInteger(data.step) ? data.step : 0;
            const id = `dsh:${thread}:assistant:${turn}:${step}`;
            const text = extractText(data.message?.content) || textById.get(id) || '';
            if (text) {
              textById.set(id, text);
              push({
                id,
                kind: 'assistant',
                text,
                state: 'complete',
                source: 'live',
                data: {nativeSeq: event.seq, nativeType: event.type, outputKind: 'assistant'},
              });
            }
            return;
          }
          if (event.type === 'turn/end') {
            const reasonKind = data.reason?.kind;
            if (reasonKind === 'error') {
              finish(Error(data.reason?.message || 'DSH voice turn failed'));
            } else {
              finish(null);
            }
          }
        });

        try {
          input.voiceSignal?.throwIfAborted();
          await methods.prompt({
            sessionId: thread,
            inputId: input.turnId,
            text: input.prompt,
            whalenestSource: 'realtime-call',
          });
          await input.onAccepted?.();
          while (true) {
            while (queue.length) yield queue.shift();
            if (finished) break;
            await new Promise(resolve => { wake = resolve; });
          }
          if (failure && !input.voiceSignal?.aborted) throw failure;
        } finally {
          off();
          await handle.agent.whenIdle().catch(() => {});
          // Refresh ClawChat session binding in the background during TTS playback so the next turn has 0ms wait.
          void refreshBackground();
        }
      },
    };
  }

  async function withCallSession(request, signal, run) {
    await ready;
    requireCurrentInstanceBinding(options);
    assert.ok(!closed, 'Direct DSH voice runtime is closed');
    assert.equal(request.chatId, route.conversation);
    assert.equal(request.ownerId, route.sender);
    const lease = await serial.acquire(signal);
    try {
      return await lease.run(async () => {
        signal.throwIfAborted();
        assert.ok(!closed, 'Direct DSH voice runtime is closed');
        const current = await resolveCurrentSession(request.sessionRef, signal);
        signal.throwIfAborted();
        assert.ok(!closed, 'Direct DSH voice runtime is closed');
        assert.equal(current.chatId, route.conversation);
        assert.equal(current.userId, route.sender);
        const state = readState(sharedSessionsFile, {schema: 1, scope, sessions: {}});
        assert.ok(state.schema === 1 && state.scope === scope && state.sessions && typeof state.sessions === 'object',
          'Shared call state belongs to another identity');
        const record = state.sessions[current.sessionId];
        if (!record?.thread || !record.direction?.workspace?.workingDirectory) throw fault('chat_session_not_observed');
        const activeHandle = handles.get(record.thread);
        if (activeHandle) await waitForIdle(activeHandle.agent, signal);
        signal.throwIfAborted();
        pinnedThread = record.thread;
        pinnedSessionRef = current.sessionKey;
        return await run(createInProcessSession(record.thread), {...record.direction, sessionRef: current.sessionKey});
      });
    } finally {
      lease.release();
    }
  }

  let bridgeServer;
  try {
    bridgeServer = await startPlatformVoiceBridge(options, {
      secret: voiceSessionSecret(options),
      withCallSession,
      listModels: () => listModels(),
      readProfile: profileReader(options.clawchat),
      onPrewarm() {
        void refreshBackground();
        void listModels().catch(() => {});
      },
      onCallStarting(callId) {
        business?.onVoiceCallStarting?.(callId);
      },
      onCallClosed(snapshot) {
        pinnedThread = null;
        pinnedSessionRef = null;
        cachedSession = null;
        business?.onVoiceCallClosed?.(snapshot);
      },
      onInviteDismissed() {
        return business?.voiceInviteHooks?.() ?? {};
      },
      port,
    });
  } catch (error) {
    recordProcessBootEvent(options?.dataDir, options, 'voice_call_fail');
    process.stderr.write('[whalenest-dsh-voice] direct voice bridge skipped: ' + (error?.message ?? error) + '\n');
    return noop;
  }

  return {
    active: true,
    port: bridgeServer.port,
    async serialize(run) {
      const lease = await serial.acquire();
      try { return await lease.run(run); }
      finally { lease.release(); }
    },
    onSessionActivity(method, sessionId) {
      if (method === 'create') {
        invalidateSessionCache('create');
      } else if (pinnedThread && sessionId && sessionId !== pinnedThread) {
        invalidateSessionCache('switched');
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      refreshAbort?.abort();
      await bridgeServer.close();
    },
  };
}
