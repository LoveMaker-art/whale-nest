import {join} from 'node:path';
import {activeCall} from './call-state.mjs';
import {readState,writeState} from './state.mjs';

export const LIVEWARE_NOTICE_TTL_MS = 30 * 60 * 1000;
const MAX_STORED_NOTICES = 20;
const PROACTIVE_SOURCES = new Set([
  'schedule',
  'contact',
  'diary-notice',
  'bili-browse',
  'bili-inbox',
  'song-notice',
  'publication-result',
]);
const urlPattern = /https?:\/\/\S+/gi;

export const livewareNoticesFile = options => join(options.dataDir,'liveware-notices.json');

export function isProactiveNoticeSource(source) {
  return typeof source === 'string' && PROACTIVE_SOURCES.has(source);
}

function cleanNoticeText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/^📞\s*想和你通个电话\s*/,'').replace(urlPattern,'').replace(/\s+/g,' ').trim();
}

function loadStore(options) {
  const raw = readState(livewareNoticesFile(options),null);
  const owner = options?.clawchat?.route?.sender ?? '';
  if (!raw || raw.schema !== 1 || raw.owner !== owner || !Array.isArray(raw.items)) {
    return {schema:1,owner,items:[]};
  }
  return {schema:1,owner,items:raw.items.filter(item => item && typeof item.id === 'string' && typeof item.createdAt === 'number')};
}

/**
 * Record a confirmed ClawChat proactive message for idle Liveware toast delivery.
 * State 3 invariant: never record while a voice call is active (DM-only, quiet).
 * Deduplication: same notice id is recorded at most once.
 */
export function recordLivewareNotice(options, {id, source, text, callInvite = false, inviteId = null, now = Date.now()} = {}) {
  if (!options?.dataDir || !options.clawchat?.route?.sender) return {recorded:false,reason:'unconfigured'};
  if (typeof id !== 'string' || !id.trim()) return {recorded:false,reason:'invalid-id'};
  if (!isProactiveNoticeSource(source)) return {recorded:false,reason:'ignored-source'};
  if (activeCall(options)) return {recorded:false,reason:'active-call'};
  const clean = cleanNoticeText(text);
  if (!clean || clean === '[SKIP]' || clean === '[沉默]') return {recorded:false,reason:'empty'};
  const store = loadStore(options);
  if (store.items.some(item => item.id === id)) return {recorded:false,reason:'duplicate'};
  const entry = {
    id,
    source,
    preview:clean.slice(0,120),
    text:clean.slice(0,400),
    callInvite:Boolean(callInvite),
    ...(inviteId ? {inviteId:String(inviteId)} : {}),
    createdAt:now,
  };
  store.items.push(entry);
  if (store.items.length > MAX_STORED_NOTICES) {
    store.items = store.items.slice(-MAX_STORED_NOTICES);
  }
  writeState(livewareNoticesFile(options), store);
  return {recorded:true,notice:entry};
}

/**
 * List recent proactive notices for owner-authenticated Liveware pages.
 * State 3 invariant: returns empty list while an active call is in progress.
 */
export function listLivewareNotices(options, {after = 0, now = Date.now(), maxAgeMs = LIVEWARE_NOTICE_TTL_MS, activeInviteId, excludeSources} = {}) {
  if (!options?.dataDir || !options.clawchat?.route?.sender) return {activeCall:false,notices:[]};
  if (activeCall(options)) return {activeCall:true,notices:[]};
  const since = Number.isFinite(after) && after > 0 ? after : 0;
  const excluded = Array.isArray(excludeSources) && excludeSources.length ? new Set(excludeSources) : null;
  const store = loadStore(options);
  const notices = store.items
    .filter(item => {
      if (!(item.createdAt > since && now - item.createdAt <= maxAgeMs)) return false;
      if (excluded && excluded.has(item.source)) return false;
      if (item.callInvite && activeInviteId !== undefined) {
        if (!activeInviteId) return false;
        if (item.inviteId && item.inviteId !== activeInviteId) return false;
      }
      return true;
    })
    .map(item => ({
      id:item.id,
      source:item.source,
      preview:item.preview,
      callInvite:Boolean(item.callInvite),
      ...(item.inviteId ? {inviteId:item.inviteId} : {}),
      createdAt:item.createdAt,
    }));
  return {activeCall:false,notices};
}
