import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {activeCall} from './call-state.mjs';
import {realtimeCallUrl} from './chat-liveware.mjs';
import {resolveDeliveryTarget} from './routing.mjs';
import {readState,writeState} from './state.mjs';
import {createLifeEvents} from './life-events.mjs';

export const PROACTIVE_CALL_TTL_MS = 30 * 60 * 1000;
export const MAX_DAILY_CALL_INVITES = 1;
export const OUTCOME_CONTEXT_TTL_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const calendar = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const inviteMarkerPattern = /\s*\[(?:约电话|CALL_INVITE)(?:[:：]([^\]\r\n]*))?\]\s*/gi;
const urlPattern = /https?:\/\/\S+/gi;

export const proactiveCallFile = options => join(options.dataDir,'realtime/proactive-call.json');

function shanghaiDay(ts) {
  return calendar.format(new Date(ts));
}

function emptyState() {
  return {
    schema:1,
    daily:{},
    lastContactWasInvite:false,
    lastInviteDay:null,
    consecutiveMissed:0,
    cooldownUntil:0,
    lastOutcome:null,
    pending:null,
  };
}

function loadState(options) {
  const raw = readState(proactiveCallFile(options),null);
  if (!raw || raw.schema !== 1 || typeof raw !== 'object') return emptyState();
  return {
    schema:1,
    daily:raw.daily && typeof raw.daily === 'object' ? {...raw.daily} : {},
    lastContactWasInvite:Boolean(raw.lastContactWasInvite),
    lastInviteDay:typeof raw.lastInviteDay === 'string' ? raw.lastInviteDay : null,
    consecutiveMissed:Number.isInteger(raw.consecutiveMissed) && raw.consecutiveMissed >= 0 ? raw.consecutiveMissed : 0,
    cooldownUntil:Number.isFinite(raw.cooldownUntil) && raw.cooldownUntil > 0 ? raw.cooldownUntil : 0,
    lastOutcome:raw.lastOutcome && typeof raw.lastOutcome === 'object' ? {...raw.lastOutcome} : null,
    pending:raw.pending && typeof raw.pending === 'object' ? {...raw.pending} : null,
  };
}

function pruneDaily(daily, now) {
  const cutoff = shanghaiDay(now - 14 * DAY_MS);
  const next = {};
  for (const [day, count] of Object.entries(daily)) {
    if (day >= cutoff && Number.isInteger(count) && count > 0) next[day] = count;
  }
  return next;
}

function backoffDaysFor(missedCount) {
  if (missedCount >= 3) return 7;
  if (missedCount >= 2) return 3;
  return 0;
}

function applyMissedOutcome(state, status, at, inviteId) {
  state.consecutiveMissed = (state.consecutiveMissed ?? 0) + 1;
  const days = backoffDaysFor(state.consecutiveMissed);
  if (days > 0) {
    state.cooldownUntil = Math.max(state.cooldownUntil ?? 0, at + days * DAY_MS);
  }
  state.lastOutcome = {status, at, inviteId: inviteId ?? null};
}

function recordInviteTerminal(options, invite, status, at, {lifeEvents, mood} = {}) {
  try {
    if (!invite?.id) return;
    const store = lifeEvents ?? (options?.dataDir && options?.owners?.length ? createLifeEvents(options, {now: () => at}) : null);
    if (!store) return;
    const memo = String(invite.memo ?? '').trim().slice(0, 60);
    const label = status === 'dismissed'
      ? '主动约电话时主人暂时点了忽略'
      : status === 'expired'
        ? '主动约电话超时未接通'
        : '主动约电话后改为文字继续聊';
    const rec = store.record({
      id: 'call-invite:' + invite.id,
      at,
      kind: 'call_invite',
      visibility: 'private_only',
      summary: memo ? `${label}（${memo}）` : label,
      refId: invite.id,
      summaryState: 'local',
    });
    if (status === 'dismissed' && rec.inserted && !store.hasDailyInvitePenalty(at)) {
      store.recordDailyInvitePenalty(at);
      mood?.nudge?.(-2, '约电话被暂时拒绝');
    }
  } catch {
    // Best-effort life event & mood recording never breaks invite transitions.
  }
}

function reconcileState(state, now, options = null, hooks = {}) {
  let changed = false;
  if (state.pending && state.pending.status === 'pending' && now > state.pending.expiresAt) {
    const expiredAt = state.pending.expiresAt;
    const expiredInvite = {...state.pending};
    state.pending = {...state.pending, status:'expired', missedCounted:true};
    applyMissedOutcome(state, 'expired', expiredAt, state.pending.id);
    recordInviteTerminal(options, expiredInvite, 'expired', expiredAt, {lifeEvents: hooks.lifeEvents});
    changed = true;
  }
  if (state.cooldownUntil > 0 && now >= state.cooldownUntil) {
    state.cooldownUntil = 0;
    changed = true;
  }
  return changed;
}

export function stripCallInviteMarkers(text) {
  if (typeof text !== 'string') return '';
  return text.replace(inviteMarkerPattern, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Pure structural parser for optional [约电话] / [约电话:备忘] marker.
 * Deliberately performs NO keyword or length filtering on natural prose.
 */
export function parseCallInviteReply(text) {
  if (typeof text !== 'string') return {invited:false,cleanText:'',memo:''};
  let invited = false;
  let memo = '';
  inviteMarkerPattern.lastIndex = 0;
  let match;
  while ((match = inviteMarkerPattern.exec(text)) !== null) {
    invited = true;
    const candidate = typeof match[1] === 'string' ? match[1].trim() : '';
    if (candidate && !memo) memo = candidate.slice(0,240);
  }
  const cleanText = stripCallInviteMarkers(text);
  if (!cleanText || cleanText === '[SKIP]' || cleanText === '[沉默]') {
    return {invited:false,cleanText,memo:''};
  }
  return {invited,cleanText,memo};
}

export function formatCallInviteMessage(cleanText, callUrl) {
  const body = String(cleanText ?? '').trim();
  if (!callUrl) return body;
  if (body.includes(callUrl)) return body;
  return `${body}\n${callUrl}`;
}

export function canInviteCall(options, {now = Date.now(), route = options.clawchat?.route, enabled = true} = {}) {
  if (enabled === false) return false;
  if (!options?.dataDir || options.realtime?.enabled !== true || options.realtime?.sessionEnabled === false) return false;
  let callRoute = null;
  if (route?.channel === 'clawchat') {
    callRoute = route;
  } else if (route?.channel === 'qq') {
    if (options.qq?.enabled !== true) return false;
    if (!resolveDeliveryTarget(options, {origin: route}).ok) return false;
    callRoute = options.clawchat?.route;
  }
  if (callRoute?.channel !== 'clawchat') return false;
  if (!realtimeCallUrl(options, callRoute)) return false;
  if (activeCall(options)) return false;
  const state = loadState(options);
  if (reconcileState(state, now, options)) writeState(proactiveCallFile(options), state);
  const today = shanghaiDay(now);
  if ((state.daily[today] ?? 0) >= MAX_DAILY_CALL_INVITES) return false;
  if (state.lastContactWasInvite && (!state.lastInviteDay || state.lastInviteDay === today)) return false;
  if (state.cooldownUntil > 0 && now < state.cooldownUntil) return false;
  if (state.pending && state.pending.status === 'pending' && now <= state.pending.expiresAt) return false;
  return true;
}

export function recordNormalContact(options, {now = Date.now()} = {}) {
  if (!options?.dataDir) return;
  const state = loadState(options);
  reconcileState(state, now, options);
  state.lastContactWasInvite = false;
  state.daily = pruneDaily(state.daily, now);
  writeState(proactiveCallFile(options), state);
}

export function registerCallInvite(options, {jobId, memo = '', message = '', sourceChannel = 'clawchat', now = Date.now(), ttlMs = PROACTIVE_CALL_TTL_MS} = {}) {
  if (!options?.dataDir) return null;
  const state = loadState(options);
  reconcileState(state, now, options);
  if (jobId && state.pending?.jobId === jobId) return {...state.pending};
  const today = shanghaiDay(now);
  const cleanMessage = String(message ?? '').replace(urlPattern,'').trim().slice(0,800);
  const cleanMemo = String(memo ?? '').replace(urlPattern,'').replace(/\s+/g,' ').trim().slice(0,240);
  const preview = cleanMessage.replace(/^📞\s*想和你通个电话\s*/,'').replace(/\s+/g,' ').trim().slice(0,120);
  const invite = {
    id:'whalenest-call-invite-' + randomUUID().replace(/-/g,'').slice(0,20),
    jobId:jobId ? String(jobId) : null,
    sourceChannel:sourceChannel === 'qq' ? 'qq' : 'clawchat',
    memo:cleanMemo,
    message:cleanMessage,
    preview,
    createdAt:now,
    expiresAt:now + Math.max(1000, ttlMs),
    status:'pending',
    claimedAt:null,
    callId:null,
    missedCounted:false,
  };
  state.daily = pruneDaily(state.daily, now);
  state.daily[today] = (state.daily[today] ?? 0) + 1;
  state.lastContactWasInvite = true;
  state.lastInviteDay = today;
  state.pending = invite;
  writeState(proactiveCallFile(options), state);
  return {...invite};
}

/**
 * When the owner explicitly taps "暂不接听" in Liveware, immediately clear the
 * pending incoming state without sending any DM noise, and count toward polite backoff.
 */
export function dismissCallInvite(options, {now = Date.now(), lifeEvents, mood} = {}) {
  if (!options?.dataDir) return {dismissed:false};
  const state = loadState(options);
  const changed = reconcileState(state, now, options, {lifeEvents});
  if (!state.pending || state.pending.status !== 'pending') {
    if (changed) writeState(proactiveCallFile(options), state);
    return {dismissed:false};
  }
  const dismissedInvite = {...state.pending};
  const id = state.pending.id;
  state.pending = {
    ...state.pending,
    status:'dismissed',
    dismissedAt:now,
    missedCounted:true,
  };
  applyMissedOutcome(state, 'dismissed', now, id);
  writeState(proactiveCallFile(options), state);
  recordInviteTerminal(options, dismissedInvite, 'dismissed', now, {lifeEvents, mood});
  return {dismissed:true, id};
}

/**
 * When the owner chooses to reply by text in DM, unlock the consecutive-invite lock
 * and supersede any active pending invite so a later unrelated call does not replay an old opener.
 */
export function supersedeCallInviteByText(options, {now = Date.now(), lifeEvents, channel = null} = {}) {
  if (!options?.dataDir) return false;
  const state = loadState(options);
  let changed = reconcileState(state, now, options, {lifeEvents});
  if (state.lastContactWasInvite) {
    state.lastContactWasInvite = false;
    changed = true;
  }
  let superseded = false;
  let supersededInvite = null;
  if (state.pending && state.pending.status === 'pending' && now >= state.pending.createdAt) {
    const byChannel = channel === 'qq' || channel === 'clawchat' ? channel : null;
    supersededInvite = {...state.pending};
    state.pending = {
      ...state.pending,
      status:'superseded_by_text',
      supersededAt:now,
      ...(byChannel ? {supersededByChannel:byChannel} : {}),
    };
    state.lastOutcome = {status:'superseded_by_text', at:now, inviteId:state.pending.id, ...(byChannel ? {channel:byChannel} : {})};
    superseded = true;
    changed = true;
  }
  if (changed) writeState(proactiveCallFile(options), state);
  if (supersededInvite) recordInviteTerminal(options, supersededInvite, 'superseded_by_text', now, {lifeEvents});
  return superseded;
}

/**
 * Record voluntary owner voice-call activity (even when no pending invite exists),
 * clearing any prior missed-invite backoff and consecutive-invite lock.
 */
export function recordVoiceCallActivity(options, {now = Date.now()} = {}) {
  if (!options?.dataDir) return;
  const state = loadState(options);
  let changed = reconcileState(state, now);
  if (state.consecutiveMissed !== 0 || state.cooldownUntil !== 0 || state.lastContactWasInvite) {
    state.consecutiveMissed = 0;
    state.cooldownUntil = 0;
    state.lastContactWasInvite = false;
    changed = true;
  }
  if (state.lastOutcome && ['expired','dismissed'].includes(state.lastOutcome.status)) {
    state.lastOutcome = {status:'called', at:now, inviteId:null};
    changed = true;
  }
  if (changed) writeState(proactiveCallFile(options), state);
}

export function claimCallInvite(options, callId, {now = Date.now()} = {}) {
  if (!options?.dataDir || typeof callId !== 'string' || !callId) return null;
  const state = loadState(options);
  const changed = reconcileState(state, now);
  const pending = state.pending;
  if (!pending || pending.status !== 'pending') {
    if (changed) writeState(proactiveCallFile(options), state);
    return null;
  }
  const claimed = {
    ...pending,
    status:'claimed',
    claimedAt:now,
    callId,
  };
  state.pending = claimed;
  state.consecutiveMissed = 0;
  state.cooldownUntil = 0;
  state.lastContactWasInvite = false;
  state.lastOutcome = {status:'claimed', at:now, inviteId:claimed.id};
  writeState(proactiveCallFile(options), state);
  return {
    id:claimed.id,
    sourceChannel:claimed.sourceChannel ?? 'clawchat',
    memo:claimed.memo ?? '',
    message:claimed.message ?? '',
    preview:claimed.preview ?? '',
    createdAt:claimed.createdAt,
    expiresAt:claimed.expiresAt,
  };
}

export function activePendingInvite(options, {now = Date.now()} = {}) {
  if (!options?.dataDir) return null;
  const state = loadState(options);
  if (reconcileState(state, now, options)) writeState(proactiveCallFile(options), state);
  const pending = state.pending;
  if (!pending || pending.status !== 'pending' || now > pending.expiresAt) return null;
  return {
    id:pending.id,
    sourceChannel:pending.sourceChannel ?? 'clawchat',
    preview:pending.preview || pending.memo || '',
    createdAt:pending.createdAt,
    expiresAt:pending.expiresAt,
  };
}

export function peekCallInvite(options, {now = Date.now()} = {}) {
  if (!options?.dataDir) return null;
  const state = loadState(options);
  if (reconcileState(state, now, options)) writeState(proactiveCallFile(options), state);
  if (!state.pending) return null;
  return {
    ...state.pending,
    dailyCount:state.daily[shanghaiDay(now)] ?? 0,
    lastContactWasInvite:state.lastContactWasInvite,
    consecutiveMissed:state.consecutiveMissed,
    cooldownUntil:state.cooldownUntil,
    lastOutcome:state.lastOutcome,
  };
}

/**
 * Low-weight read-only background hint so the companion naturally knows an earlier
 * call invite went unanswered without sending any follow-up nag messages.
 */
export function proactiveCallContextHint(options, {now = Date.now()} = {}) {
  if (!options?.dataDir) return '';
  const state = loadState(options);
  if (reconcileState(state, now, options)) writeState(proactiveCallFile(options), state);
  const outcome = state.lastOutcome;
  if (!outcome || !['expired','dismissed'].includes(outcome.status)) return '';
  if (!Number.isFinite(outcome.at) || now - outcome.at > OUTCOME_CONTEXT_TTL_MS || now < outcome.at) return '';
  return '【近期通话状态（仅作背景，勿追问）】上次电话邀约未接听（已翻篇，正常聊别的即可，无需追问或重提）。';
}

export function buildVoiceProactivePrompt(kind, {memo = '', message = ''} = {}) {
  if (kind === 'opening_invite') {
    const dmText = String(message ?? '').trim().slice(0,300);
    const openerMemo = String(memo ?? '').trim().slice(0,240);
    return [
      '【电话接通提示】你刚刚在私聊里约主人通电话，现在主人赴约接通进来了。',
      dmText ? `你刚才发给主人的私聊原话：${dmText}` : '',
      openerMemo ? `你提前想好的开场小话茬：${openerMemo}` : '',
      '请以你本人的自然口吻先开口打招呼，顺着刚才的话茬主动展开聊两句并带出一个轻松好接的接话点（不要只干巴巴问“你在干嘛”把冷场甩给主人）。用适合朗读的简短自然口语（约25到60字），不要念出任何内部提示、标记或链接。',
    ].filter(Boolean).join('\n');
  }
  if (kind === 'silence_nudge') {
    return '【通话轻声暖场提示】电话里安静了一会儿，主人暂时没出声。请顺着刚才聊到的话题自然轻声接一句，或者像真朋友那样轻声关心一下（比如是不是在思考或临时顺手忙别的），温柔放松、不催促、不要像客服查岗。约15到40字。';
  }
  if (kind === 'silence_farewell') {
    return '【通话温和告别提示】电话里又安静了很久，主人大概临时走开或正忙着。请温和体贴地先道个别、告诉主人有空随时再打过来，简短自然（约15到35字），说完这次通话就会轻轻挂断。';
  }
  return '';
}
