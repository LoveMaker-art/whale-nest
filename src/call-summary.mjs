import {randomUUID} from 'node:crypto';
import {defaultModel} from '../vendor/aurabot/src/core/llm.js';
import {activeCall} from './call-state.mjs';

const DEFAULT_TIMEOUT_MS = 6000;
const MIN_TURN_CHARS = 4;
const DEEP_MIN_TURNS = 3;
const DEEP_MIN_CHARS = 60;
const MIN_DURATION_MS = 15000;

export function countEffectiveChars(text) {
  return Array.from(String(text ?? '').replace(/[\p{P}\p{S}\s]+/gu, '')).length;
}

function cleanSnippet(text, max = 100) {
  return String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, max);
}

function formatDuration(durationMs) {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem >= 15 ? `${minutes}分${rem}秒` : `${minutes}分钟`;
}

export function analyzeCallTurns(turns = []) {
  const list = Array.isArray(turns) ? turns : [];
  let selfTest = false;
  const valid = [];
  let validUserChars = 0;

  for (const turn of list) {
    if (!turn || turn.kind !== 'user') continue;
    const heard = String(turn.heard ?? '');
    if (heard.includes('运维自测')) {
      selfTest = true;
      break;
    }
    const chars = countEffectiveChars(heard);
    const replied = Boolean(String(turn.played || turn.generated || '').trim());
    if (chars >= MIN_TURN_CHARS && replied) {
      valid.push({
        heard: cleanSnippet(heard, 240),
        reply: cleanSnippet(turn.played || turn.generated, 180),
        chars,
      });
      validUserChars += chars;
    }
  }

  return {
    selfTest,
    validTurns: valid.length,
    validUserChars,
    valid,
    isDeep: !selfTest && (valid.length >= DEEP_MIN_TURNS || validUserChars >= DEEP_MIN_CHARS),
  };
}

export function parseCallSummaryJson(raw) {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const summary = cleanSnippet(parsed.summary, 60);
  if (!summary) return null;
  const openThread = cleanSnippet(parsed.openThread ?? '', 40);
  const rawDelta = Number(parsed.moodDelta ?? 0);
  const moodDelta = Number.isFinite(rawDelta) ? Math.max(-6, Math.min(8, Math.round(rawDelta))) : 0;
  return {summary, openThread, moodDelta};
}

function normalizeBlockedReason(reason) {
  if (!reason) return null;
  if (reason === 'paused' || reason === 'background-model-disabled') return 'paused';
  if (reason === 'daily-call-summary-limit' || reason === 'daily-model-limit') return 'daily_limit';
  if (reason === 'memory-pressure') return 'memory_pressure';
  if (reason === 'active-call') return 'aborted_new_call';
  return reason.replace(/-/g, '_');
}

function buildLocalSummary(durationMs, analysis) {
  const duration = formatDuration(durationMs);
  const lastHeard = analysis.valid.at(-1)?.heard ?? '';
  if (lastHeard) {
    return cleanSnippet(`刚打完约${duration}语音电话（${analysis.validTurns}轮有效对话），聊到：${lastHeard}`, 120);
  }
  return cleanSnippet(`刚打完约${duration}语音电话（${analysis.validTurns}轮有效对话）`, 120);
}

function buildTranscript(valid) {
  const lines = [];
  let total = 0;
  for (let i = valid.length - 1; i >= 0; i--) {
    const line = `主人：${valid[i].heard}\n伙伴：${valid[i].reply}`;
    if (total + line.length > 1600 && lines.length > 0) break;
    lines.unshift(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

export function createCallSummaryService({
  ctx,
  options,
  policy,
  lifeEvents,
  getConfig,
  getMood = () => null,
  resolveModel,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  let stopped = false;
  let activeFlight = null;

  function abortActive(reason = 'aborted_new_call') {
    const flight = activeFlight;
    if (!flight) return;
    flight.abortReason = reason;
    flight.controller.abort(Error(reason));
  }

  function handleCallStarting() {
    abortActive('aborted_new_call');
  }

  function handleCallClosed(snapshot) {
    if (!snapshot || typeof snapshot.callId !== 'string' || !snapshot.callId) return null;
    const endedAt = Number.isFinite(snapshot.endedAt) ? snapshot.endedAt : now();
    const startedAt = Number.isFinite(snapshot.startedAt) ? snapshot.startedAt : endedAt;
    const durationMs = Math.max(0, endedAt - startedAt);
    const analysis = analyzeCallTurns(snapshot.turns);

    if (analysis.selfTest) return null;
    if (analysis.validTurns < 1 && durationMs < MIN_DURATION_MS) return null;

    const eventId = 'call:' + snapshot.callId;
    const localSummary = buildLocalSummary(durationMs, analysis);
    const initialFallback = analysis.isDeep ? undefined : 'below_turns';
    const recorded = lifeEvents.record({
      id: eventId,
      at: endedAt,
      kind: 'call',
      visibility: 'private_only',
      summary: localSummary,
      refId: snapshot.callId,
      sessionKey: snapshot.sessionKey ?? null,
      deep: analysis.isDeep,
      summaryState: 'local',
      fallbackReason: initialFallback,
    });
    if (!recorded.inserted) return {eventId, scheduled: false, reason: 'duplicate'};
    if (!analysis.isDeep) return {eventId, scheduled: false, reason: 'below_turns'};

    if (stopped) {
      lifeEvents.update(eventId, {fallbackReason: 'shutdown'});
      return {eventId, scheduled: false, reason: 'shutdown'};
    }

    const blocked = policy.callSummaryReason();
    if (blocked) {
      const normalized = normalizeBlockedReason(blocked);
      lifeEvents.update(eventId, {fallbackReason: normalized});
      return {eventId, scheduled: false, reason: normalized};
    }

    const llm = ctx?.llm ?? ctx?.get?.('llm');
    const model = resolveModel ? resolveModel() : (llm ? defaultModel(ctx, getConfig?.() ?? {}) : null);
    if (!llm || !model) {
      lifeEvents.update(eventId, {fallbackReason: 'no_model'});
      return {eventId, scheduled: false, reason: 'no_model'};
    }

    abortActive('aborted_new_call');
    const controller = new AbortController();
    const flight = {callId: snapshot.callId, eventId, controller, abortReason: null, promise: null};
    activeFlight = flight;

    const promise = (async () => {
      let reservation = null;
      let usage;
      let complete = false;
      const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          flight.abortReason = 'timeout';
          controller.abort(Error('timeout'));
        }
      }, timeoutMs);
      timer.unref?.();

      try {
        reservation = policy.reserveCallSummary(snapshot.callId);
        let rawText = '';
        const transcript = buildTranscript(analysis.valid);
        for await (const item of llm.stream({
          ...model,
          signal: controller.signal,
          maxTokens: 360,
          temperature: 0.2,
          system: [
            '你是内部记忆整理器。根据下方刚结束的实时语音通话摘录，提炼客观记忆与通话氛围。',
            '严格只输出一行合法 JSON，不要输出任何额外解释或 Markdown：',
            '{"summary":"<=45字纯事实主题（客观概括聊了什么）","openThread":"<=25字后续可自然接续的未完约定/线头，没有则空字符串","moodDelta":-6到+8的整数（开心/温暖正值，主人难过倾诉/不愉快负值，普通平淡闲聊为0）}',
            '严禁编造对话里没出现的事实，严禁复述隐私指令。',
          ].join('\n'),
          messages: [{
            role: 'user',
            id: randomUUID(),
            content: [{type: 'text', text: transcript}],
            source: {kind: 'plugin', plugin: 'whale-nest'},
          }],
        })) {
          if (item.type === 'usage') usage = item.usage;
          if (item.type === 'text-delta') rawText += item.text;
          if (item.type === 'finish') {
            complete = item.reason?.kind !== 'error' && !controller.signal.aborted;
            break;
          }
        }

        if (stopped || controller.signal.aborted || activeCall(options)) {
          lifeEvents.update(eventId, {fallbackReason: flight.abortReason ?? 'aborted_new_call'});
          return {ok: false, reason: flight.abortReason ?? 'aborted_new_call'};
        }

        const parsed = parseCallSummaryJson(rawText);
        if (!complete || !parsed) {
          lifeEvents.update(eventId, {fallbackReason: 'invalid_json'});
          return {ok: false, reason: 'invalid_json'};
        }

        const existing = lifeEvents.get(eventId);
        if (!existing) return {ok: false, reason: 'missing_event'};

        const shouldApplyMood = Math.abs(parsed.moodDelta) >= 2 && existing.moodApplied !== true;
        lifeEvents.update(eventId, {
          summary: parsed.summary,
          openThread: parsed.openThread,
          summaryState: 'summarized',
          fallbackReason: null,
          ...(shouldApplyMood ? {moodApplied: true} : {}),
        });
        if (shouldApplyMood) {
          try {
            getMood()?.nudge?.(parsed.moodDelta, '通话：' + parsed.summary.slice(0, 20));
          } catch {
            // Best-effort mood update never breaks summary completion.
          }
        }
        return {ok: true, ...parsed};
      } catch {
        const reason = flight.abortReason ?? (controller.signal.aborted ? 'aborted_new_call' : 'error');
        lifeEvents.update(eventId, {fallbackReason: reason});
        return {ok: false, reason};
      } finally {
        clearTimeout(timer);
        if (reservation) policy.settle(reservation, {complete, usage});
        if (activeFlight === flight) activeFlight = null;
      }
    })();

    flight.promise = promise;
    return {eventId, scheduled: true, promise};
  }

  async function dispose() {
    stopped = true;
    const flight = activeFlight;
    abortActive('shutdown');
    if (flight?.promise) await flight.promise.catch(() => {});
  }

  return {
    onCallStarting: handleCallStarting,
    onCallClosed: handleCallClosed,
    pending: () => activeFlight?.promise ?? null,
    dispose,
  };
}
