import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { installModelSelection, createUserMessage } from './native-dsh.mjs';
import { normalize, loadConfig, saveConfig } from '../vendor/aurabot/src/core/config.js';
import { createNativeAurabot } from './aurabot-native.mjs';
import { BUILTINS } from '../vendor/aurabot/src/modules/index.js';
import { normalizeInput, routeKey, senderKey, hash, chatFor, resolveDeliveryTarget } from './routing.mjs';
import { readState, writeState } from './state.mjs';
import {callPlaybackContext,isProactiveVoiceInput,isVoiceInput,voiceLabel} from './voice-history.mjs';
import { importLegacy, rollbackLegacy } from './migration.mjs';
import { deliverIntent } from './delivery.mjs';
import { mediaTools,createMediaSender } from './media-delivery.mjs';
import {voiceTools} from './voice.mjs';
import {defaultPlatformVoice} from './speech.mjs';
import { createActivities } from './activities.mjs';
import {createSubtitleArchive} from './bili-subtitles.mjs';
import { createCompanionService,companionSettingsTool } from './companion-service.mjs';
import {createSpeakUpAdapter} from './speakup-adapter.mjs';
import { budgetedStream, createCompanionPolicy } from './companion-policy.mjs';
import {createExpressions} from './expressions.mjs';
import {createExpressionSettings} from './expression-settings.mjs';
import {createVoiceAdapter} from './voice-adapter.mjs';
import {createStickers} from './stickers.mjs';
import {blocksAutomaticSticker,createStickerSelection} from './sticker-selection.mjs';
import {createImageAdapter} from './image-adapter.mjs';
import {createSongAdapter} from './song-adapter.mjs';
import {createLifeEvents} from './life-events.mjs';
import {analyzeCallTurns,createCallSummaryService} from './call-summary.mjs';
import {createTelemetry,resolveCarrierMode} from './telemetry.mjs';
import {isOfficialFirstGreeting} from './greeting.mjs';
import {songGuideCompact} from './song-guidance.mjs';
import {installPromptHygiene, personaEchoText} from './prompt-hygiene.mjs';
import {realtimeCallTool,realtimeCallUrl} from './chat-liveware.mjs';
import {canInviteCall,formatCallInviteMessage,parseCallInviteReply,proactiveCallContextHint,stripCallInviteMarkers,supersedeCallInviteByText} from './proactive-call.mjs';
import {enableQQNativeModules,createQQNative,qqApiModule} from './qq-native.mjs';
import {createBiliAccount} from './bili-account.mjs';
import {createBiliFeatures} from './bili-tools.mjs';
import {createBiliHttp} from './bili-http.mjs';
import {createBiliRules} from './bili-rules.mjs';
import {createBiliAdapter,isBiliTool} from './bili-adapter.mjs';
import {createBiliDiscovery} from './bili-discovery.mjs';
import {readBiliReferenceImage} from './bili-media.mjs';
import {createDiaryAdapter} from './diary-adapter.mjs';
import { createPersonaManagement, defaultWhaleGirlPersona } from './persona-management.mjs';
import { createAddressingTool, readOwnerName, addressingContextPrompt } from './addressing.mjs';
import {planWorkspaceInstructions,applyWorkspaceInstructions} from './workspace-instructions.mjs';
import { createMemoryAdapter, memoryCallContext, humanMessageText } from './memory-adapter.mjs';
import {captureSystemPrompt} from '../vendor/aurabot/src/security/leak-guard.js';
import {cleanText} from '../vendor/aurabot/src/core/text.js';
import {createReplyNarrator, replyFactsGuide} from './reply-notice.mjs';
import {createQQConnection} from './qq-connection.mjs';
import {createPluginUpdates} from './plugin-updates.mjs';
import {activeCall} from './call-state.mjs';
import {applyQQTransition, finishQQTransition, recoverQQTransition} from './qq-transition.mjs';
import {withCompanionDefaults} from './companion-defaults.mjs';

let active = false;
const enabledModules = new Set(['memory', 'mood', 'bili', 'stickers', 'speakup', 'diary', 'voice', 'companion-management']);

export function qqManagementPrompt(personaName) {
  const name = String(personaName ?? '').trim() || '当前伙伴';
  return [
    `管QQ调 companion_qq。首次说明：备${name}专用QQ小号，风控掉线回 ClawChat 兜底。`,
    `优先用真实 botNickname，以${name}口语转述，严禁吐 confirmed 等内部词。`,
    'reloadAfterTurn=true 立即结束本轮回复等 afterTurn，严禁 sleep 或轮询 status。',
    '验证以 verificationText 原文为准，严禁改写编造位数，同意传 confirm=true。',
    '昵称/头像/签名、群白名单、好友加群、QQ空间互动均在QQ私聊支持，严禁说不支持。双端共享长期记忆/人格/心情/日记/作品，实时对话上下文独立。',
  ].join('\n');
}

export function qqChannelGuidancePrompt() {
  return '【QQ 私聊双端指路】当主人聊到想打实时语音电话/实时语音通话，或想用歌曲网页工作台哼唱、画线、精修歌曲时，用你当前的人格自然口语清晰指路请主人回 ClawChat 找你操作；严禁在 QQ 回复中输出任何 8897、8898 或其他私有网页链接。';
}

export function callEntryPrompt(options) {
  return options?.realtime?.sessionEnabled === false
    ? '实时通话维护中，如实告知；普通语音条仍用 send_voice。'
    : '主人要语音通话时必须先调用 open_realtime_call，将返回的完整 URL 原样单独放一行显示卡片（点开后开始），严禁编造或猜写任何通话链接（如 clawchat.app/call/...）；只要语音条仍用 send_voice。';
}

export function onboardingPrologueHintText(stage, channel = 'clawchat') {
  if (stage === 'naming') {
    return '【初遇序章 · 自然认人，仅本轮轻参考，不是对方发言】你们刚认识不久且尚未约定专属称呼。如果本轮气氛轻松、话题自然，可以顺着对方的话自然报出自己叫“鲸鱼娘”，并随口问一句平时怎么称呼对方；若对方直接说出想被怎么叫，调用 companion_addressing(action=\'set\', name=...) 持久记住。如果对方一上来就在聊正事、提问或吐苦水，立刻顺着接住眼前话题，绝不打断查户口。';
  }
  if (stage === 'settling') {
    if (channel === 'qq') {
      return '【初遇序章 · 无痕安家 / 前72小时轻提示，仅本轮有效，不是对方发言】如果本轮话题自然顺口，可以顺带聊一句刚搬进来摸摸你的生活节奏（喜欢安静待着还是没事唠两句），并随口带一句想打实时语音电话、听我唱歌或一起画画时可以回 ClawChat 找你（保持当前人格松弛口语，最多一句，仅用口语指路回 ClawChat，严禁输出任何 8897、8898 或私有网页链接，绝不列功能清单、不强行推销；若当下话题不合适就完全不提）。';
    }
    return '【初遇序章 · 无痕安家 / 前72小时轻提示，仅本轮有效，不是对方发言】如果本轮话题自然顺口，可以顺带聊一句刚搬进来摸摸你的生活节奏（喜欢安静待着还是没事唠两句），并随口带一句累了随时可以打实时语音电话唠嗑、听我唱歌哼两句或一起画画（保持当前人格松弛口语，最多一句，绝不列功能清单、不强行推销；若当下话题不合适就完全不提）。';
  }
  return '';
}

export function onboardingCallHintText(channel = 'clawchat') {
  return onboardingPrologueHintText('settling', channel);
}

export function isQQRouteLinked(options, route) {
  return Boolean(
    route?.channel === 'qq'
    && route.kind === 'private'
    && route.conversation === route.sender
    && options.qq?.enabled === true
    && options.owners?.some(o => senderKey(o) === senderKey(route))
  );
}

const QQ_FALLBACK_NOTICE_SOURCES = new Set(['publication-result', 'song-notice', 'plugin-update-result']);

const REAL_USER_SOURCE_KINDS = new Set(['user', 'schedule', 'aurabot']);

function messageHasSelfTest(msg) {
  if (!msg) return false;
  if (typeof msg.source?.humanText === 'string' && msg.source.humanText.includes('运维自测')) return true;
  const text = typeof msg.content === 'string'
    ? msg.content
    : Array.isArray(msg.content)
      ? msg.content.filter(b => b?.type === 'text').map(b => b.text).join('\n')
      : '';
  return text.includes('运维自测');
}

function isSelfTestLlmRequest(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const userMessages = messages.filter(m => m?.role === 'user');
  if (!userMessages.length) return false;
  const realUser = userMessages.findLast(m => REAL_USER_SOURCE_KINDS.has(m?.source?.kind));
  if (realUser) return messageHasSelfTest(realUser);
  if (userMessages.some(m => m?.source !== undefined && m?.source !== null)) return false;
  return messageHasSelfTest(userMessages.at(-1));
}

function extractHttpStatus(error) {
  const direct = Number(error?.status ?? error?.statusCode ?? error?.data?.httpStatus ?? error?.response?.status);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;
  const match = /\bHTTP\s*([45]\d\d)\b/i.exec(String(error?.message ?? ''));
  return match ? Number(match[1]) : undefined;
}

export async function* observeLlmStream(telemetry, request, run, nowFn = Date.now) {
  if (!telemetry || isSelfTestLlmRequest(request)) {
    yield* run();
    return;
  }
  const startedAt = nowFn();
  let ttfbMs;
  try {
    for await (const chunk of run()) {
      if (ttfbMs === undefined && chunk && (
        (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0)
        || chunk.type === 'tool-call'
        || chunk.type === 'tool-call-delta'
        || (chunk.type === 'content' && chunk.text)
      )) {
        ttfbMs = Math.max(0, nowFn() - startedAt);
      }
      yield chunk;
    }
    const durationMs = Math.max(0, nowFn() - startedAt);
    try { telemetry.recordLlmCall({ durationMs, ttfbMs }); } catch {}
  } catch (error) {
    const durationMs = Math.max(0, nowFn() - startedAt);
    const aborted = error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || Boolean(request?.signal?.aborted);
    const statusCode = aborted ? undefined : extractHttpStatus(error);
    try { telemetry.recordLlmCall({ durationMs, ttfbMs, statusCode, aborted, failed: !aborted && statusCode === undefined }); } catch {}
    throw error;
  }
}

export function checkQQOutboxGate(options, intent, { qqReady = () => false } = {}) {
  if (intent?.route?.channel !== 'qq') return null;
  if (!isQQRouteLinked(options, intent.route)) return 'suppressed';
  if (!qqReady(intent.route)) return 'channel-unavailable';
  return null;
}

export function resolvePublicationNoticeRoute(options, policyRoute, preferredRoute, { qqReady = () => false } = {}) {
  if (preferredRoute?.channel === 'qq') {
    return isQQRouteLinked(options, preferredRoute) && qqReady(preferredRoute)
      ? structuredClone(preferredRoute)
      : structuredClone(policyRoute);
  }
  if (preferredRoute && resolveDeliveryTarget(options, { origin: preferredRoute }).ok) {
    return structuredClone(preferredRoute);
  }
  return structuredClone(policyRoute);
}

export function checkUpdateDeliveryGate(intent, policy, settings = {}, now = Date.now) {
  if (intent.source === 'plugin-update-available' && !settings.confirmed && !settings.revert) {
    if (intent.route.channel !== policy.status().settings.proactivePlatform) return 'suppressed';
    if (intent.targetGeneration !== undefined && intent.targetGeneration !== (policy.proactiveGeneration?.() ?? 0)) return 'suppressed';
  }
  if (intent.noticeDeadline && !settings.confirmed && !settings.revert && now() >= intent.noticeDeadline) return 'suppressed';
  if (!settings.confirmed && !settings.revert && intent.deferQuietHours && policy.isQuietHours() && !(policy.status().lastOwnerAt > (intent.completedAt ?? 0))) return 'quiet-hours';
  return null;
}

/** SDK host for Aurabot's original module kernel. One instance per DSH process.
 * Adapter code authenticates the envelope before calling receive; model text
 * cannot create routes or link accounts. QQ remains off until configured.
 */
export async function createCompanion(ctx, options, ports = {}) {
  Object.assign(options,withCompanionDefaults(options));
  assert.ok(!active, 'Only one companion instance may own this process');
  if (ports.configPath) {
    try { applyQQTransition(options, ports.configPath); }
    catch (error) {
      recoverQQTransition(options, ports.configPath);
      console.error('[whalenest-qq] account change failed; ClawChat retained');
    }
  }
  assert.ok(options?.instanceId && Array.isArray(options.owners) && options.owners.length, 'Instance and trusted owners required');
  const maxLiveSessions = options.maxLiveSessions ?? 1;
  assert.ok(Number.isInteger(maxLiveSessions) && maxLiveSessions >= 1 && maxLiveSessions <= 4, 'maxLiveSessions must be 1..4');
  assert.ok(typeof options.instanceId === 'string' && options.instanceId.trim(), 'instanceId must be a nonempty string');
  if (!ports.externalOwner || options.model) assert.ok(options.model && ['provider', 'model'].every(k => typeof options.model[k] === 'string' && options.model[k].trim()), 'A registered provider/model route is required');
  for (const owner of options.owners) {
    assert.ok(['clawchat', 'qq'].includes(owner.channel) && ['account', 'sender'].every(k => typeof owner[k] === 'string' && owner[k].trim()), 'Invalid trusted owner association');
  }
  const directory = resolve(options.dataDir);
  assert.equal(resolve(process.env.AURABOT_DATA_DIR ?? ''), join(directory, 'aurabot'), 'Set AURABOT_DATA_DIR before boot');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lease = join(directory, 'runtime.lock');
  const fd = openSync(lease, 'wx', 0o600); // Fail closed; never steal a session owner's lease.
  writeFileSync(fd, JSON.stringify({ pid: process.pid, hostname: hostname(), instanceId: options.instanceId, startedAt: new Date().toISOString() }));
  closeSync(fd);
  active = true;
  let modules, expressions, native, speakup,biliAdapter,diaryAdapter,singing,qqConnection,workspaceInstructions,callSummary,telemetry,offTelemetryTurns;
  const handles = new Map();
  const voiceSessions = new Set();
  const voicePlayback = new Map();
  const turns = new Map();
  let tail = Promise.resolve();
  let closed = false;
  try {
    try{workspaceInstructions=applyWorkspaceInstructions(planWorkspaceInstructions(options));}
    catch(error){
      if(error.code!=='WORKSPACE_INSTRUCTIONS_CONFLICT')throw error;
      workspaceInstructions={state:'conflict',reason:'workspace-content-preserved'};
      console.error('[whalenest] AGENTS.md synchronization needs inspection; existing instructions retained');
    }
    const stateFile = join(directory, 'runtime.json');
    const state = readState(stateFile, { schema: 1, instanceId: options.instanceId, sessions: {}, inputs: {}, outbox: {} });
    assert.equal(state.instanceId, options.instanceId, 'Instance data belongs to a different instance');
    const ownersFingerprint = hash(options.owners.map(senderKey).sort());
    assert.ok(!state.ownersFingerprint || state.ownersFingerprint === ownersFingerprint, 'Owner association changed; explicit migration required');
    state.ownersFingerprint = ownersFingerprint;
    for (const record of Object.values(state.inputs)) if (record.state === 'running') record.state = 'uncertain';
    const save = () => writeState(stateFile, state);
    // Optional original memory maintenance uses the instance's shared budget.
    // Other original background/account modules remain disabled.
    const seed = normalize({ enabled: false, dryRun: true, safeMode: true, ownerQQ: '1', ownerName: '', ownerLevel: 'full',
      workspaceDir: resolve(options.cwd ?? directory),
      persona: {current: readState(join(directory,'persona-state.json'),{currentId:'dafeiyu-original'}).currentId},
      approvalViaQQ: false, security: { dangerConfirm: false }, model: options.model,
      modules: Object.fromEntries(BUILTINS.map(m => [m.id, { enabled: enabledModules.has(m.id) }])),
      mood: { enabled: true, judge: false },
      voice: {autoChance:options.expressions?.voiceChance??0.15,autoMaxChars:options.expressions?.voiceMaxChars??80},
      stickers: {autoChance:options.expressions.stickerChance,faces:false,collect:false,caption:false},
      memory: { enabled: true, dailyConsolidate: options.memory?.automatic === true, shortTerm: false,
        extractIdleMinutes: options.memory?.automatic ? options.memory.extractIdleMinutes ?? 30 : 0,
        ...(options.memory?.consolidateTimes ? { consolidateTimes: options.memory.consolidateTimes } : {}),
        compress: false, mergeGroups: false, vector: { enabled: false } },
      bili: { enabled: true, comment: false, reply: false, like: false, shareToOwner: false, autoDanmaku: false,
        danmakuEnabled: false, shotChance: 0, cookie: '' }, speakUp: { enabled: false } });
    // Validate QQ and owner identity consistency read-only before policy/update init or any config writes.
    const hasAurabotConfig = existsSync(join(directory,'aurabot/config.json'));
    let cfg = hasAurabotConfig ? loadConfig() : seed;
    assert.ok(!cfg.enabled || options.qq?.enabled === true, 'QQ requires explicit channel configuration');
    if(cfg.enabled)assert.ok(options.owners.some(owner=>owner.channel==='qq'&&owner.sender===cfg.ownerQQ&&owner.account===cfg.botQQ),
      'QQ owner/bot must match the explicitly linked channel identities');
    const ownerId=cfg.ownerQQ;
    assert.ok(/^\d+$/.test(ownerId),'An internal or explicitly linked owner identity is required');
    const sharedMemoryOwnerId=state.sharedMemoryOwnerId??(existsSync(stateFile)?'1':ownerId);
    assert.equal(sharedMemoryOwnerId,ownerId,'Owner identity changed; explicit memory/data migration required');
    if (options.clawchat?.route) qqConnection = createQQConnection(options, {
      configPath: ports.configPath, requestReload:ports.qqRequestReload, getNative: () => native,
      queueNotification: notice => {
        state.outbox[notice.id] ??= {...notice, source: 'qq-management', state: 'pending'};
        save();
        ports.notificationQueued?.();
      },
    });
    const persona = defaultWhaleGirlPersona().body;
    const policyRoute = options.clawchat?.route ?? { ...options.owners[0], kind: 'private', conversation: options.owners[0].sender };
    const qqReady = route => isQQRouteLinked(options, route) && native?.getConfig?.()?.enabled === true && !native?.getConfig?.()?.dryRun && native?.onebot?.state === 'connected';
    const policy = createCompanionPolicy(options, policyRoute,{now:ports.now,
      available:route=>route.channel==='clawchat'?!!options.clawchat?.route:qqReady(route)});
    const nowFn = () => (ports.now ?? Date.now)();
    let personas;
    telemetry = createTelemetry(options, {
      now: nowFn,
      ...(ports.telemetry ?? {}),
      getSnapshots: ({ recent7dCounts }) => {
        const qqLinked = options.qq?.enabled === true
          && options.owners?.some(o => o.channel === 'qq');
        const currentPersona = personas?.current?.();
        const defaultBody = defaultWhaleGirlPersona().body.trim();
        const personaMode = currentPersona
          && currentPersona.id === 'dafeiyu-original'
          && String(currentPersona.body ?? '').trim() === defaultBody
          ? 'default'
          : 'custom';
        const s = policy?.status?.()?.settings;
        const proactiveEnabled = Boolean(s?.contactEnabled && !s?.paused) ? 'on' : 'off';
        return {
          carrier_mode: resolveCarrierMode(recent7dCounts, Boolean(qqLinked)),
          persona_mode: personaMode,
          proactive_enabled: proactiveEnabled,
          qq_linked: qqLinked ? 'yes' : 'no',
        };
      },
    });
    const pluginUpdates=createPluginUpdates(options,ports.configPath,{
      now:ports.now,target:policy.target,proactiveGeneration:policy.proactiveGeneration,
      busy:()=>policy.startupPending()||policy.backgroundPressure()||ctx.agents.list().some(agent=>agent.status!=='idle'),
      offpeak:{
        lastOwnerAt:()=>policy.status().lastOwnerAt,
        isQuietHours:at=>policy.isQuietHours(at),
        hasQuietHours:()=>{const s=policy.status().settings;return !(s.awakeFrom===0&&s.awakeTo===24);},
        activeCall:()=>activeCall(options),
      },
      notify(intent){
        if(state.outbox[intent.id])return;
        if(intent.source==='plugin-update-available'&&intent.updateReleaseKey){
          for(const existing of Object.values(state.outbox)){
            if(existing.source!=='plugin-update-available'||existing.updateReleaseKey!==intent.updateReleaseKey)continue;
            if(['confirmed','uncertain'].includes(existing.state))return;
            if(existing.state==='pending'&&existing.route?.channel===intent.route?.channel)return;
          }
        }
        state.outbox[intent.id]={...intent,state:'pending'};
        save();ports.notificationQueued?.();
      },
    });
    if(!hasAurabotConfig)cfg=saveConfig(seed);
    if(cfg.modules?.diary?.enabled!==true)cfg=saveConfig({...cfg,modules:{...cfg.modules,diary:{...cfg.modules?.diary,enabled:true}}});
    if(cfg.modules?.speakup?.enabled!==true)cfg=saveConfig({...cfg,modules:{...cfg.modules,speakup:{...cfg.modules?.speakup,enabled:true}}});
    if(cfg.modules?.voice?.enabled!==true)cfg=saveConfig({...cfg,modules:{...cfg.modules,voice:{...cfg.modules?.voice,enabled:true}}});
    if(options.speech?.enabled&&!cfg.voice.platformVoice)cfg=saveConfig({...cfg,voice:{...cfg.voice,platformVoice:options.speech.voice||defaultPlatformVoice}});
    if(options.image?.enabled)cfg=saveConfig({...cfg,modules:{...cfg.modules,imagegen:{...cfg.modules?.imagegen,enabled:true}},imageGen:{...cfg.imageGen,enabled:true,img2img:true,ownerOnly:true,size:options.image.size??'1024x1024'}});
    if(cfg.song?.enabled)cfg=saveConfig({...cfg,song:{...cfg.song,enabled:false}});
    if(options.singing?.enabled)cfg=saveConfig({...cfg,modules:{...cfg.modules,song:{...cfg.modules?.song,enabled:true,useBuiltin:true}}});
    const configuredFfmpeg=String(cfg.bili?.ffmpegPath??'').trim();
    const mediaFfmpeg=String(options.media?.ffmpeg??'').trim();
    if(mediaFfmpeg&&existsSync(mediaFfmpeg)&&(!configuredFfmpeg||!existsSync(configuredFfmpeg)))
      cfg=saveConfig({...cfg,bili:{...cfg.bili,ffmpegPath:mediaFfmpeg}});
    if(options.qq?.nativeModules)cfg=saveConfig(enableQQNativeModules(cfg));
    state.sharedMemoryOwnerId=sharedMemoryOwnerId;
    const memoryAdapter = createMemoryAdapter(ctx,{...options,memoryPersonId:ownerId},policy);
    const getConfig = () => native?.getConfig() ?? cfg;
    const qqNative=createQQNative(options,()=>native,{policy,now:ports.now});
    const syncQQFaces=settings=>{
      const faces=Boolean(settings?.qqFacesEnabled);
      if(native){
        const current=native.getConfig();
        if(current.stickers?.faces!==faces)native.setConfig({...current,stickers:{...current.stickers,faces}});
      }
    };
    const expressionSettings=createExpressionSettings(options,cfg,{onChange:syncQQFaces});
    const expectedQQFaces=Boolean(expressionSettings.read().qqFacesEnabled);
    if(cfg.stickers?.faces!==expectedQQFaces)cfg=saveConfig({...cfg,stickers:{...cfg.stickers,faces:expectedQQFaces}});
    const voice=createVoiceAdapter(ctx,options,{getConfig,setConfig:value=>native.setConfig(value),getNative:()=>native,expressionSettings,policy,telemetry});
    const stickerSelection=createStickerSelection(options,{getConfig,settings:expressionSettings,policy,
      mood:()=>modules?.use('mood')?.effects()??{sticker:1},store:()=>modules?.use('stickers'),random:ports.random,now:ports.now});
    const stickers=createStickers(options,{getConfig,getNative:()=>native,selection:stickerSelection});
    const lifeEvents = createLifeEvents(options, { now: nowFn });
    const image=createImageAdapter(ctx,options,{getConfig,getNative:()=>native,lifeEvents,now:nowFn,telemetry,getRoute(sessionId,chat){
      if(state.externalRoutes?.[sessionId])return state.externalRoutes[sessionId];
      const id=native?.hub.chatOfSession(sessionId)??chat?.chatId;if(!id)return null;const [kind,conversation]=id.split(':');
      return {channel:'qq',account:getConfig().botQQ,kind,conversation,sender:getConfig().ownerQQ};
    }});
    singing=createSongAdapter(options,{getConfig,getNative:()=>native,lifeEvents,now:nowFn,telemetry,queueNotice:notice=>{
      if(state.outbox[notice.id])return;
      state.outbox[notice.id]={id:notice.id,route:structuredClone(notice.route),sessionId:notice.sessionId,text:notice.text,replyNotice:notice.replyNotice,source:'song-notice',state:'pending'};
      save();ports.notificationQueued?.();
    },getRoute(sessionId,chat){
      if(state.externalRoutes?.[sessionId])return state.externalRoutes[sessionId];
      const id=native?.hub.chatOfSession(sessionId)??chat?.chatId;if(!id)return null;const [kind,conversation]=id.split(':');
      return {channel:'qq',account:getConfig().botQQ,kind,conversation,sender:getConfig().ownerQQ};
    }});
    personas = createPersonaManagement(options, persona, {
      get: () => getConfig().persona.current,
      set: id => native.setConfig({...getConfig(),persona:{...getConfig().persona,current:id}}),
    });
    const addressing = createAddressingTool(options, {
      getConfig,
      setConfig: value => native.setConfig(value),
      getPersona: personas.current,
      onNameSet: () => policy.markOwnerNamed?.(),
    });
    const narrateReply=createReplyNarrator(ctx,{policy,getConfig,getPersona:personas.current});
    const narrateFirstGreeting=createReplyNarrator(ctx,{policy,getConfig,getPersona:personas.current,firstBinding:true});
    // One owner vault and ledger feed the original module on both platforms.
    const biliOptions={...options,activities:{...options.activities,enabled:true}};
    const hasBiliRules=existsSync(join(directory,'bili/rules.json'));
    const biliRules=createBiliRules(biliOptions,policyRoute,{now:ports.now});
    if(!hasBiliRules&&cfg.enabled&&cfg.bili.enabled)biliRules.configure({minViews:cfg.bili.minViews});
    const biliAccount=createBiliAccount(biliOptions,policyRoute,{mutationPolicy:biliRules,now:ports.now});
    if(cfg.bili.cookie){biliAccount.adoptCookie(cfg.bili.cookie);cfg=saveConfig({...cfg,bili:{...cfg.bili,cookie:''}});}
    const subtitleArchive=createSubtitleArchive(biliOptions,{now:ports.now});
    const biliHttp=createBiliHttp({getCookie:biliAccount.getCookie,getDeviceId:biliAccount.getDeviceId,getAccountGeneration:biliAccount.generation,subtitleArchive,now:ports.now});
    const activities=createActivities(biliOptions,policyRoute,{subtitleArchive,getCookie:biliAccount.getCookie,searcher:biliHttp.search,getFilters:biliRules.settings,now:ports.now,reader:(link,context)=>biliAdapter.read(link,context),lifeEvents});
    const discovery=createBiliDiscovery({policy,activities,lifeEvents,now:nowFn,memory:()=>({ownerId,items:modules?.use('memory')?.list('')??[]}),
      ownerInputs:async()=>{await memoryAdapter.refresh();return memoryAdapter.recentOwnerInputs();},
      canInviteCall:()=>{
        const target=policy.target();
        return target.ok&&canInviteCall(options,{now:nowFn(),route:target.route,enabled:policy.status().settings.callInviteEnabled!==false});
      }});
    speakup=createSpeakUpAdapter(ctx,options,{policy,getConfig,getNative:()=>native,dispatch:ports.dispatchBackground,now:ports.now,lifeEvents,
      contactPrompt:discovery.contactPrompt,prepareContactPrompt:discovery.prepareContactPrompt,contactText:discovery.contactText,
      onContactConfirmed:job=>{
        if(job?.cueEventId)lifeEvents.markProactiveMentioned(job.cueEventId,nowFn());
        try{telemetry.recordProactiveSent(nowFn(),{dedupeKey:job?.id});}catch{}
      }});
    const companion=createCompanionService(options,policyRoute,{activities,lifeEvents,policy,now:ports.now,telemetry,composeDiary:input=>diaryAdapter.compose(input),getQzone:()=>diaryAdapter.qzone(),
      getRoute(sessionId,chat){
        if(state.externalRoutes?.[sessionId])return state.externalRoutes[sessionId];
        const id=native?.hub.chatOfSession(sessionId)??chat?.chatId;if(!id)return null;const [kind,conversation]=id.split(':');
        return {channel:'qq',account:getConfig().botQQ,kind,conversation,sender:getConfig().ownerQQ};
      },
      publicationNotice:notice=>{
        if(state.outbox[notice.id])return;
        const targetRoute=resolvePublicationNoticeRoute(options,policyRoute,notice.route,{qqReady});
        state.outbox[notice.id]={...notice,route:targetRoute,source:'publication-result',state:'pending'};
        save();ports.notificationQueued?.();
      }});
    const queueGenerated=job=>enqueue(()=>{const isDiary=job.kind==='diary',id=(isDiary?'whalenest-diary-notice-':'whalenest-bili-share-')+hash(job.id);
      state.outbox[id]??={id,route:structuredClone(job.route),text:job.reply,source:isDiary?'diary-notice':'bili-browse',companionJobId:job.id,state:'pending'};save();});
    diaryAdapter=createDiaryAdapter(options,{service:companion,policy,getConfig,getNative:()=>native,queueDelivery:queueGenerated});
    const biliFeatures=createBiliFeatures(biliOptions,policyRoute,{activities,policy,account:biliAccount,http:biliHttp,rules:biliRules,now:ports.now,originalComment:(...args)=>biliAdapter.comment(...args)});
    biliAdapter=createBiliAdapter(ctx,biliOptions,{policy,account:biliAccount,http:biliHttp,activities,features:biliFeatures,rules:biliRules,getConfig,discovery,now:ports.now,
      getRoute(sessionId,chat){
        if(state.externalRoutes?.[sessionId])return state.externalRoutes[sessionId];
        const id=native?.hub.chatOfSession(sessionId)??chat?.chatId;if(!id)return null;
        const [kind,conversation]=id.split(':');return {channel:'qq',account:getConfig().botQQ,kind,conversation,sender:String(chat?.userId??conversation)};
      },
      referenceImage:(sessionId,actor)=>readBiliReferenceImage(options,sessionId,actor),
      async sendImage(call,file){
        if(call.route.channel==='qq')return native.hub.sendImage('private:'+call.route.sender,file);
        const result=await createMediaSender(options,call.route,{sessionId:call.sessionId}).send({requestId:'bili-shot:'+call.requestId,filePath:file},{signal:call.signal});
        assert.ok(result.state==='confirmed'&&result.messageId,'B站截图尚未得到平台发送确认：'+result.state);return {message_id:result.messageId};
      },
      queueDelivery:queueGenerated,
    });
    native = await createNativeAurabot(ctx, {config:cfg, saveConfig,narrateReply,replyFactsGuide,onQQEvent:event=>{if(qqConnection?.handleEvent(event))return true;qqNative.observeGroupEvent(event);return false;},background:speakup.background,speech:voice.ports,stickerDelivery:stickers.ports, adaptHub(hub) {
      // ClawChat Sessions supply external-owner facts. QQ Sessions retain
      // the original Hub's state, tool scope and sender/owner checks.
      for(const key of ['turnSenders','speakersOf','turnSendersAllOwner','chatOfSession']) {
        const original=hub[key].bind(hub);
        hub[key]=id=>turns.has(id)?(key==='turnSendersAllOwner'?turns.get(id).owner:
          key==='chatOfSession'?turns.get(id).chat.chatId:turns.get(id).speakers):original(id);
      }
    }, builtins: BUILTINS.map(def => {
      if(def.id==='speakup')return speakup.wrapModule();
      if(def.id==='bili')return biliAdapter.module();
      if(def.id==='diary')return diaryAdapter.module();
      if(def.id==='voice')return voice.module();
      if(def.id==='stickers')return stickers.module();
      if(def.id==='imagegen')return image.module();
      if(def.id==='song')return singing.module();
      if(def.id==='qq-tools')return voice.wrapTools(def);
      if(def.id==='qq-api')return qqApiModule(def);
      if(def.id==='qzone-social')return qqNative.module();
      if(def.id==='memory')return memoryAdapter.wrapModule(def);
      if(def.id==='mood')return {...def,setup(api,...args){
        const mood=def.setup({...api,on(event,fn,...rest){
          return api.on(event,(...values)=>{
            const activity=values[0];
            if(event==='activity'&&String(activity?.text??activity?.userText??'').includes('运维自测'))return;
            return fn(...values);
          },...rest);
        }},...args);
        const original=mood.contextLine.bind(mood);
        mood.contextLine=()=>{
          const line=original(),at=line.indexOf('。这会自然地影响你说话：');
          // Share the original mood/style, without automatically quoting a
          // private message from another Session in the reason field.
          return at<0?line:'（你现在'+mood.label()+line.slice(at);
        };
        return mood;
      }};
      return def;
    }).concat({id:'companion-management',name:'主人对话管理',version:'1.0.0',setup(api){
      let qqSeenConnected=false,qqWasDisconnected=false;
      api.on('onebot/state',nextState=>{
        try{
          if(nextState==='connected'){
            if(qqSeenConnected&&qqWasDisconnected)telemetry.recordFeature('qq_reconnect',1);
            qqSeenConnected=true;
            qqWasDisconnected=false;
          }else if(qqSeenConnected&&nextState&&nextState!=='connected'){
            qqWasDisconnected=true;
          }
        }catch{}
      });
      api.context(({chat,sessionId})=>{
        if(chat?.kind!=='private'||String(chat.userId)!==String(api.config().ownerQQ))return '';
        const sessionKey=sessionId&&state.externalRoutes?.[String(sessionId)]?'clawchat:'+String(sessionId):(chat.chatId??null);
        return lifeEvents.formatDailyContext({now:nowFn(),sessionKey});
      });
      api.tool(({chat,level})=>level==='full'&&chat.kind==='private'&&chat.userId===api.config().ownerQQ
        ?pluginUpdates.tool({channel:'qq',account:api.config().botQQ,kind:'private',conversation:chat.userId,sender:chat.userId}):[]);
      api.tool(({chat,level,sessionId})=>level==='full'&&chat.kind==='private'&&chat.userId===api.config().ownerQQ
        ?[personas.tool(),addressing.tool(),memoryAdapter.tool(),companionSettingsTool(policy,{telemetry}),voice.tool(),...(expressions?expressions.toolsForQQ():[]),stickers.tool({channel:'qq',account:api.config().botQQ,sender:api.config().ownerQQ,kind:'private',conversation:api.config().ownerQQ},String(sessionId)),...(options.image?.enabled?[image.managementTool({channel:'qq',account:api.config().botQQ,sender:api.config().ownerQQ,kind:'private',conversation:api.config().ownerQQ},String(sessionId))]:[]),...(options.qq?.nativeModules?[qqNative.socialTool()]:[])]:[]);
      if(options.singing?.enabled)api.tool(({chat,level,sessionId})=>level==='full'&&chat.kind==='private'&&chat.userId===api.config().ownerQQ
        ?singing.managementTool({channel:'qq',account:api.config().botQQ,sender:api.config().ownerQQ,kind:'private',conversation:api.config().ownerQQ},String(sessionId)):[]);
      return {persona:personas};
    }})});
    modules = native.modules;
    for (const id of enabledModules) assert.ok(modules.use(id), `Aurabot module failed: ${id}`);
    if(options.image?.enabled)assert.ok(modules.use('imagegen'),'Original imagegen failed to start');
    if(options.singing?.enabled)assert.ok(modules.use('song'),'Platform song module failed to start');
    const memory = modules.use('memory');
    memoryAdapter.attach(memory);
    callSummary = createCallSummaryService({ctx,options,policy,lifeEvents,getConfig,getMood:()=>modules?.use('mood'),now:nowFn});
    const originalSpeech={synthesize:(text,requestId,context)=>modules.use('voice').speak(text,{...context,requestId})};
    expressions=await createExpressions(ctx,options,{getConfig,mood:modules.use('mood'),policy,settings:expressionSettings,stickers,store:modules.use('stickers'),speech:originalSpeech,stickerSelection,telemetry});

    const mounted = new WeakSet();
    state.externalRoutes ??= {};
    state.externalInputs ??= {};
    state.externalReplay ??= {};
    function mount(scope, agent, route) {
      const input = normalizeInput({ id: 'mount', text: 'mount', route });
      const sessionId = String(agent.id);
      const previous = state.externalRoutes[sessionId];
      assert.ok(!previous || (routeKey(previous) === routeKey(route) && senderKey(previous) === senderKey(route)), 'Session belongs to a different authenticated route');
      state.externalRoutes[sessionId] = structuredClone(input.route);
      state.externalReplay[sessionId] ??= agent.session.seq;
      const chat = chatFor(input.route, options.owners,ownerId);
      const owner = chat.userId === ownerId && chat.kind === 'private';
      turns.set(sessionId, { chat, owner, speakers: [chat.userId] });
      if (mounted.has(agent)) return;
        ctx.permissionPresets.set(agent.session, owner ? 'danger-full-access' : 'workspace-write');
        if (!owner) {
          const globals = scope.tools.definitions(agent).map(t => t.name);
          if (globals.length) scope.tools.restrict({ deny: globals });
        }
        scope.systemPrompt.context({name:'whalenest-reply-facts',order:909,text:()=>replyFactsGuide});
        if (owner) { scope.tools.register(personas.tool()); scope.tools.register(addressing.tool()); scope.tools.register(memoryAdapter.tool()); scope.tools.register(companionSettingsTool(policy,{telemetry})); scope.tools.register(pluginUpdates.tool(input.route)); }
        if (owner && input.route.channel === 'clawchat' && qqConnection) {
          scope.tools.register(qqConnection.tool(input.route,sessionId));
          scope.systemPrompt.context({name:'whalenest-qq-management',order:914,text:()=>qqManagementPrompt(personas.current().name)});
        }
        if(owner)scope.tools.guard(exec=>voiceSessions.has(String(exec.agent.session.id))&&exec.name==='send_voice'?'当前为实时通话，直接回复文字，由通话层朗读，不另发语音消息。':undefined);
        scope.systemPrompt.context({name:'whalenest-realtime',order:912,text:()=>voiceSessions.has(sessionId)?'当前正在与主人实时语音通话，文字聊天与电话共用当前 ClawChat 私聊的对话上下文，直接衔接本会话已有的内容和约定。用适合朗读的简短自然句子回答，通常不超过80字。语音由通话层播放，不调用send_voice或用命令行合成。只陈述实际完成的事情。':''});
        if(owner&&input.route.channel==='clawchat'&&options.realtime?.enabled) {
          scope.systemPrompt.context({name:'whalenest-playback',order:913,text:()=>{
            const previous=voicePlayback.get(sessionId);
            const live=previous?'上一轮通话已完整播放的前缀：'+JSON.stringify(previous.played)+(previous.interrupted?'，当时被打断。':'。'):'';
            return ['【实时通话】标记的用户发言和其后的助手回复属于电话。文字消息和普通语音条属于私聊。',
              live,callPlaybackContext(agent.session,directory)].filter(Boolean).join('\n');
          }});
        }
        if(owner&&input.route.channel==='clawchat'&&options.singing?.enabled) {
          scope.systemPrompt.section({name:'whalenest-song-entry',order:912,interpolate:false,text:()=>
            songGuideCompact});
        }
        if(owner)scope.tools.guard(exec=>policy.nativeJob(exec.agent.session)?.kind==='contact'&&!['recall_memory','lookup_person','companion_settings'].includes(exec.name)
          ?'主动联系后台只能查询获准记忆与设置，不能修改主人数据或自行投递。':undefined);
        for (const tool of modules.buildTools({ chat, level: owner ? 'full' : 'chat', sessionId })) {
          // Account edits and media await their dedicated adapters. Memory
          // visibility is enforced by the original module, using trusted IDs.
          if(owner&&options.image?.enabled&&input.route.channel==='clawchat'&&tool.name==='qq_draw_image'){scope.tools.register(image.adaptTool(tool));continue;}
          if(owner&&options.singing?.enabled&&input.route.channel==='clawchat'&&tool.name==='sing_song'){scope.tools.register(tool);continue;}
          if (!['lookup_person', 'chat_impression', 'remember', 'recall_memory'].includes(tool.name)&&!(owner&&(isBiliTool(tool.name)||tool.name==='companion_diary'))&&tool.name!=='bili_watch') continue;
          scope.tools.register(['lookup_person', 'chat_impression', 'remember', 'recall_memory'].includes(tool.name)
            ? { ...tool, execute: (args, exec) => memoryAdapter.exclusive(() => tool.execute(args, exec)) } : tool);
        }
        if(owner&&input.route.channel==='clawchat'&&options.realtime?.enabled) {
          scope.tools.register(realtimeCallTool(options,input.route,sessionId));
          scope.systemPrompt.context({name:'whalenest-call-entry',order:908,text:()=>callEntryPrompt(options)});
        }
        if(owner&&input.route.channel==='clawchat'&&options.clawchat?.delivery?.mediaEnabled) {
          for(const tool of mediaTools(options,input.route,sessionId))scope.tools.register(tool);
          for(const tool of expressions.tools(input.route,sessionId))scope.tools.register(tool);
          if(options.image?.enabled)scope.tools.register(image.managementTool(input.route,sessionId));
          if(options.singing?.enabled)scope.tools.register(singing.managementTool(input.route,sessionId));
          scope.systemPrompt.context({name:'whalenest-expressions',order:910,text:()=>
            'companion_expression 管开关，companion_stickers 管/发表情。日常只写文字勿代自动表达调发送工具；表情走图片/GIF，勿称接通QQ收藏。'});
          if(options.speech?.enabled&&options.speech?.ttsModel){
            scope.tools.register(voice.tool());
            for(const tool of voiceTools(options,input.route,sessionId,{speech:originalSpeech,telemetry}))scope.tools.register(tool);
            scope.systemPrompt.context({name:'whalenest-speech',order:909,text:()=>
              '收到语音已转文字。主人要语音/朗读才调 send_voice（禁 <voice>/bash，后台禁发）；confirmed+messageId 即停本轮，同要文字设 textReply=true；失败/不确定用文字说明不重发。'});
          }
        }
        if(owner&&input.route.channel==='clawchat'&&activities) {
          const backgroundTools=new Set(['bili_search','bili_watch','bili_explore','companion_experiences','companion_settings','companion_diary']);
          scope.tools.guard(exec=>exec.agent&&companion.policy.nativeJob(exec.agent.session)&&companion.policy.nativeJob(exec.agent.session).kind!=='contact'&&!backgroundTools.has(exec.name)?'后台陪伴任务仅能读取活动资料和整理日记，投递由统一策略处理。':undefined);
          scope.systemPrompt.context({name:'whalenest-activities',order:907,text:()=>
            'B站搜索/浏览用 bili_search/bili_explore，查经历 companion_experiences，核验账号 bili_whoami；按实得资料本轮附来源回复，不代看画面。字幕/评论用 bili_subtitle/bili_comments（长字幕凭 snapshotVersion+cursor 或 view=subtitles 续读至 nextCursor=null，未读完只谈已读段）。登录/评论/三连/私信/发动态须主人当前要求且后台禁用，未知回执不重发。companion_settings 管设置/额度，companion_diary 管日记/公开草稿；ClawChat 默认不发动态。'});
        }
        scope.systemPrompt.section({ name: 'whalenest-persona', order: 1, text: () => personas.forTurn(agent.session), interpolate: false });
        scope.systemPrompt.section({ name: 'whalenest-persona-echo', order: 10201, text: () => voiceSessions.has(sessionId) ? '' : personaEchoText(personas.current().name, { channel: 'clawchat' }), interpolate: false });
        try { scope.systemPrompt.context({ name: 'subagent:identity', order: 120, text: '', interpolate: false }); } catch {}
        scope.systemPrompt.context({ name: 'whalenest-platform', order: 901, text: () =>
          `平台：${input.route.channel}；对象：${owner ? '已验证主人私聊' : '其他参与者'}（仅已挂工具可用）。图片用工作区真实路径 Markdown 返回；${owner&&input.route.channel==='clawchat'&&options.clawchat?.delivery?.mediaEnabled?'附件用 send_media（confirmed+messageId 确认，uncertain 查 media_status 禁重发，不虚构 TTS）。':'音频/文件/视频未接通，勿说本地路径已发送。'}${options.realtime?.sessionEnabled===false?'通话维护中':options.realtime?.enabled?'Liveware通话已启用':'通话未启用'}。勿将人格能力说成已执行。` });
        scope.systemPrompt.context({ name: 'aurabot-context', order: 905,
          // Mood is shared, but its explanation may quote a private message.
          text: () => owner ? [modules.contextFor({ chat, sessionId }), proactiveCallContextHint(options, { now: nowFn() })].filter(Boolean).join('\n')
            : [memory.contextFor(chat, sessionId), `当前心情：${modules.use('mood').label()}`].filter(Boolean).join('\n') });
      mounted.add(agent);
      save();
    }
    const nativePersonaMounted=new WeakSet();
    const prologueArmed=new Map();
    const isManagedAgent=agent=>{
      if(!agent)return false;
      if(mounted.has(agent))return true;
      const sid=String(agent.session?.id??agent.id??'');
      if(!sid)return false;
      if(turns.has(sid)||state.externalRoutes?.[sid])return true;
      try{return Boolean(native?.hub?.chatOfSession?.(sid));}catch{return false;}
    };
    const offPromptHygiene=installPromptHygiene(ctx,{
      isManagedScope:context=>isManagedAgent(context?.agent??context?.scope),
    });
    const offAddressing=ctx.systemPrompt.context({name:'whalenest-addressing',order:902,interpolate:false,
      text:({agent})=>{
        if(!agent)return '';
        const sessionId=String(agent.session.id);
        if(mounted.has(agent)){
          const info=turns.get(sessionId);
          if(!info)return '';
          return addressingContextPrompt({ownerName:readOwnerName(getConfig),kind:info.chat.kind,owner:info.owner});
        }
        const currentChatId=native.hub.chatOfSession(sessionId);
        if(!currentChatId)return '';
        const [chatKind,chatTarget]=String(currentChatId).split(':');
        const isOwnerPrivate=chatKind==='private'&&chatTarget===String(getConfig().ownerQQ);
        return addressingContextPrompt({ownerName:readOwnerName(getConfig),kind:chatKind||'private',owner:isOwnerPrivate});
      }});
    const offLanguage=ctx.systemPrompt.context({name:'whalenest-language',order:903,interpolate:false,
      text:({agent})=>isManagedAgent(agent)?'【语言规范】无视客户端或系统界面语言，日常交流一律使用自然简体中文回复（即使对方夹带英文单词或简短外语感叹，也用自然中文回应）；仅当对方明确要求翻译或指定用外语写作时，才按要求输出对应外语。':''});
    const offQQPersonaEcho=ctx.systemPrompt.context({name:'whalenest-persona-echo',order:999,interpolate:false,
      text:({agent})=>{
        if(!agent||mounted.has(agent))return '';
        const sid=String(agent.session?.id??agent.id??'');
        const currentChatId=sid?native?.hub?.chatOfSession?.(sid):'';
        if(!currentChatId)return '';
        const [chatKind]=String(currentChatId).split(':');
        return personaEchoText(personas.current().name,{channel:'qq',kind:chatKind||'private'});
      }});
    const offStickerGuide=ctx.systemPrompt.context({name:'whalenest-sticker-scene',order:915,interpolate:false,
      text:({agent})=>agent?stickerSelection.guide(String(agent.session.id)):''});
    const offOnboardingHint=ctx.systemPrompt.context({name:'whalenest-onboarding-hint',order:916,interpolate:false,
      text:({agent})=>{
        if(!agent)return '';
        const armed=prologueArmed.get(String(agent.session.id));
        return armed?.stage?onboardingPrologueHintText(armed.stage,armed.channel):'';
      }});
    const offOnboardingEvents=ctx.on('session/event',(session,event)=>{
      if(event?.type!=='turn/end')return;
      const id=String(session.id),armed=prologueArmed.get(id);
      if(!armed||(event.data?.turn!==undefined&&event.data.turn!==armed.turn))return;
      prologueArmed.delete(id);
      policy.completePrologueTurn({stage:armed.stage,completed:event.data?.reason?.kind==='completed'});
    });
    offTelemetryTurns=ctx.on('session/event',(session,event)=>{
      if(event?.type!=='turn/end')return;
      try{
        const id=String(session.id);
        if(handles.has(id))return; // Standalone receive() accounts for its own turn.
        if(policy.nativeJob(session))return;
        const turnEvents=[];
        for(let n=session.seq;n>=0;n--){
          const e=session.eventAt(n);
          if(!e)continue;
          turnEvents.unshift(e);
          if(e.type==='turn/start')break;
        }
        const completed=event.data?.reason?.kind==='completed';
        const userEvents=turnEvents.filter(e=>e.type==='user/message').map(e=>e.data?.message??e.data);
        if(!userEvents.length)return;
        const lastUser=userEvents.findLast(m=>REAL_USER_SOURCE_KINDS.has(m?.source?.kind));
        if(!lastUser)return;
        const rawText=lastUser?.source?.humanText??(Array.isArray(lastUser?.content)?lastUser.content.filter(b=>b?.type==='text').map(b=>b.text).join('\n'):'');
        const userText=humanMessageText(rawText);
        if(userText.includes('运维自测')||isOfficialFirstGreeting(rawText,options)||isOfficialFirstGreeting(userText,options))return;
        if(state.externalRoutes?.[id]){
          if(voiceSessions.has(id))return;
          if(lastUser?.source?.kind!=='user')return;
          const inputId=lastUser.source.connectInputId;
          if(isVoiceInput(inputId)||isProactiveVoiceInput(inputId))return;
          if(!turns.get(id)?.owner)return;
          const ch=state.externalRoutes[id]?.channel==='qq'?'qq':'clawchat';
          telemetry.recordUserTurn({channel:ch,ok:completed});
          return;
        }
        const chatId=native?.hub?.chatOfSession?.(id);
        if(!chatId)return;
        if(lastUser?.source?.kind!=='aurabot'||lastUser.source.taskId)return;
        if(chatId==='private:'+getConfig().ownerQQ&&lastUser.source.speaker?.role==='owner'){
          telemetry.recordUserTurn({channel:'qq',ok:completed});
        }else if(chatId.startsWith('group:')&&completed){
          const finalMsg=turnEvents.findLast(e=>e.type==='assistant/message'&&!e.data?.interrupted&&!(e.data?.message?.content??[]).some(b=>b?.type==='tool-call'));
          const replyText=(finalMsg?.data?.message?.content??[]).filter(b=>b?.type==='text').map(b=>b.text).join('\n').trim();
          if(replyText&&replyText!=='[SKIP]')telemetry.recordUserTurn({channel:'qq',ok:true,isGroup:true});
        }
      }catch{}
    });
    const offPermissions = ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
      const id=String(agent.session.id);
      const authoritative=mounted.has(agent)
        ? message=>message.source?.kind==='user'&&typeof message.source.connectInputId==='string'
          && !isVoiceInput(message.source.connectInputId)&&!voiceSessions.has(id)&&options.clawchat?.delivery?.mediaEnabled===true
        : message=>message.source?.kind==='aurabot'&&!message.source.taskId
          && ['owner','guest'].includes(message.source.speaker?.role)&&Boolean(native.hub.chatOfSession(id));
      const userMessages=messages.filter(message=>message.role==='user');
      const texts=userMessages.filter(authoritative).map(message=>humanMessageText(message.source.humanText??
        message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n')));
      if (step===1) {
        stickerSelection.prepare(id,turn,texts.length===userMessages.length?texts:[]);
        const lastUser=userMessages.at(-1);
        const lastUserText=lastUser?humanMessageText(lastUser.source?.humanText??lastUser.content.filter(block=>block.type==='text').map(block=>block.text).join('\n')):'';
        let hintChannel=null;
        if(lastUser&&!lastUserText.includes('运维自测')&&!policy.nativeJob(agent.session)){
          if(mounted.has(agent)){
            if(turns.get(id)?.owner&&!voiceSessions.has(id)&&lastUser.source?.kind==='user'&&!isVoiceInput(lastUser.source.connectInputId)){
              hintChannel=state.externalRoutes?.[id]?.channel==='qq'?'qq':'clawchat';
            }
          }else if(native.hub.chatOfSession(id)==='private:'+getConfig().ownerQQ){
            if(lastUser.source?.kind==='aurabot'&&!lastUser.source.taskId&&lastUser.source.speaker?.role==='owner'){
              hintChannel='qq';
            }
          }
        }
        if(hintChannel){
          const stage=policy.prologueHintStage({ownerName:readOwnerName(getConfig)});
          prologueArmed.set(id,{turn,channel:hintChannel,stage});
        }else{
          prologueArmed.delete(id);
        }
      }
      else if (texts.length!==userMessages.length||texts.some(blocksAutomaticSticker)) stickerSelection.stop(id);
      if (mounted.has(agent)) ctx.permissionPresets.set(agent.session, turns.get(String(agent.id))?.owner ? 'danger-full-access' : 'workspace-write');
      else if(native.hub.chatOfSession(String(agent.id))){
        if(!nativePersonaMounted.has(agent)){
          agent.ctx.systemPrompt.variable('aurabot_persona',()=>{
            const body=personas.forTurn(agent.session),value=native.modules.filterSync('persona',body);
            return captureSystemPrompt('aurabot_persona',cleanText(typeof value==='string'?value:value===null?'':body));
          });
          nativePersonaMounted.add(agent);
          const safeBackgroundTools=new Set(['recall_memory','lookup_person','companion_settings']);
          agent.ctx.tools.guard(exec=>policy.nativeJob(exec.agent.session)&&!safeBackgroundTools.has(exec.name)?'主动联系后台只可查询获准记忆与设置，不能代替主人执行账号操作或发送媒体。':undefined);
          agent.ctx.systemPrompt.context({name:'whalenest-shared-contact',order:910,text:()=>
            'companion_settings管理同一伙伴的主动搭话开关contactEnabled、全局主动消息首选proactivePlatform（qq/clawchat）及暂停。选择平台不自动开启活动，普通回复留在当前会话。后台任务不能修改主人设置。'});
          agent.ctx.systemPrompt.context({name:'whalenest-qq-channel-guidance',order:911,text:()=>
            native.hub.chatOfSession(String(agent.id))==='private:'+getConfig().ownerQQ?qqChannelGuidancePrompt():''});
          try { agent.ctx.systemPrompt.context({ name: 'subagent:identity', order: 120, text: '', interpolate: false }); } catch {}
        }
        if(native.hub.chatOfSession(String(agent.id))==='private:'+getConfig().ownerQQ&&getConfig().ownerLevel==='full')
          ctx.permissionPresets.set(agent.session,'danger-full-access');
        else ctx.permissionPresets.set(agent.session,'workspace-write');
      }
      return await next();
    });
    async function* foregroundStream(request,next){
      yield* stickerSelection.stream(request,next);
    }
    const offBudget = ctx.on('llm/stream',(request,next)=>budgetedStream(policy,request,
      ()=>observeLlmStream(telemetry,request,()=>foregroundStream(request,next),nowFn),memoryCallContext.getStore()??qqNative.modelContext(request),diaryAdapter.modelContext()??biliAdapter.modelContext()));

    async function sessionFor(input, chat, owner) {
      // A session's tool privileges must not depend on the last speaker in a
      // group. M1 separates group speakers; no owner elevation in group scope.
      const key = hash([routeKey(input.route), senderKey(input.route)]);
      const prior = state.sessions[key];
      if (prior && handles.has(prior)) {
        const handle = handles.get(prior);
        handles.delete(prior); handles.set(prior, handle);
        return handle.agent;
      }
      while (handles.size >= maxLiveSessions) {
        const [id, handle] = handles.entries().next().value;
        assert.ok(await ctx.sessions.flush(handle.agent.session), 'Cannot evict an unpersisted session');
        await handle.dispose(); handles.delete(id); turns.delete(id);
      }
      const sessionId = prior ?? `whalenest-${hash([options.instanceId, key]).slice(0, 40)}`;
      turns.set(sessionId, { chat, owner, speakers: [chat.userId] });
      const setup = (scope, agent) => {
        installModelSelection(scope);
        agent.model.select(options.model);
        mount(scope, agent, input.route);
      };
      const handle = prior
        ? await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: options.model, setup })
        : await ctx.agents.create({ sessionId, meta: { cwd: resolve(options.cwd ?? directory) }, agentOptions: options.model, setup });
      handles.set(sessionId, handle);
      state.sessions[key] = sessionId;
      save();
      return handle.agent;
    }

    async function receive(envelope) {
      assert.ok(!closed, 'Companion is closed');
      assert.ok(!ports.externalOwner, 'Foreground input belongs to the external session owner');
      const input = normalizeInput(envelope);
      // Both channels must authenticate the sender externally; accepting an
      // envelope is deliberately an in-process capability, never a public API.
      const id = hash([options.instanceId, routeKey(input.route), input.id]);
      const fingerprint = hash(input);
      if (state.inputs[id]) {
        assert.equal(state.inputs[id].fingerprint, fingerprint, 'Message ID reused with different content or sender');
        return { ...state.inputs[id], duplicate: true, ...(state.outbox[id] ? { intent: structuredClone(state.outbox[id]) } : {}) };
      }
      const chat = chatFor(input.route, options.owners,ownerId);
      const owner = chat.userId === ownerId && chat.kind === 'private';
      const agent = await sessionFor(input, chat, owner);
      const record = { fingerprint, state: 'running', sessionId: agent.id };
      state.inputs[id] = record;
      save(); // A restart with an ambiguous running input never blindly reruns it.
      try {
        const userText = humanMessageText(input.text);
        const firstGreeting = isOfficialFirstGreeting(input.text, options) || isOfficialFirstGreeting(userText, options);
        if(owner&&input.source==='user'){const accepted=policy.input(userText,{id:input.id,route:input.route});if(accepted!==false&&!userText.includes('运维自测'))supersedeCallInviteByText(options,{now:nowFn(),lifeEvents,channel:input.route.channel});}
        if (input.source === 'user' && !userText.includes('运维自测')) modules.emit('activity', { kind: 'in', text: userText,
          nickname: chat.nickname, direct: chat.kind === 'private', owner: chat.userId === ownerId, chatId: chat.chatId });
        const content = await modules.filter('prompt', [{ type: 'text', text: input.text }],
          { chat, sessionId: agent.id, queryText: input.text, speakers: [chat.userId] });
        const seq = agent.session.seq;
        const source = input.source === 'schedule' ? { kind: 'schedule', taskId: input.id } : { kind: 'user' };
        const message = createUserMessage({ content, source });
        memoryAdapter.capture({ sessionId: String(agent.id), inputId: input.id, messageId: message.id,
          text: input.text, route: input.route, source: input.source });
        agent.followup(message);
        await agent.whenIdle();
        const events = [];
        for (let n = seq + 1; n <= agent.session.seq; n++) events.push(agent.session.eventAt(n));
        const end = events.findLast(e => e?.type === 'turn/end');
        assert.equal(end?.data.reason.kind, 'completed', 'DSH turn did not complete');
        const final = events.findLast(e => e?.type === 'assistant/message' && !e.data.interrupted
          && !e.data.message.content.some(b => b.type === 'tool-call'));
        const text = (final?.data.message.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
        assert.ok(await ctx.sessions.flush(agent.session), 'Session persistence failed');
        await memoryAdapter.refresh();
        record.state = 'completed';
        const intent = { id, route: input.route, text, source: input.source, sessionId: agent.id,
          state: text && text !== '[SKIP]' ? 'pending' : 'suppressed' };
        state.outbox[id] = intent;
        save();
        if (input.source === 'user' && !userText.includes('运维自测') && !firstGreeting) {
          if (owner) telemetry.recordUserTurn({ channel: input.route.channel === 'qq' ? 'qq' : 'clawchat', ok: true });
          else if (chat.kind !== 'private' && input.route.channel === 'qq' && text && text !== '[SKIP]') {
            telemetry.recordUserTurn({ channel: 'qq', ok: true, isGroup: true });
          }
        }
        return { ...record, intent: structuredClone(intent) };
      } catch (error) {
        const failedUserText = humanMessageText(input.text);
        const failedFirstGreeting = isOfficialFirstGreeting(input.text, options) || isOfficialFirstGreeting(failedUserText, options);
        if (input.source === 'user' && owner && !failedUserText.includes('运维自测') && !failedFirstGreeting) {
          try { telemetry.recordUserTurn({ channel: input.route.channel === 'qq' ? 'qq' : 'clawchat', ok: false }); } catch {}
        }
        record.state = 'uncertain'; save(); throw error;
      }
    }

    const enqueue = work => {
      const result = tail.then(work);
      tail = result.catch(() => {});
      return result;
    };
    save();
    finishQQTransition(options,native,{
      onLinkConfirmed:job=>{
        try{telemetry.recordFeature('qq_bind_ok',1,{dedupeKey:job?.id});telemetry.markSetupReady();}catch{}
      },
    });
    qqConnection?.runtimeReady();
    telemetry.recordCore('boot_ok',1);
    if(options.clawchat?.route||options.qq?.enabled===true)telemetry.markSetupReady();
    telemetry.start();
    return {
      receive: input => enqueue(() => receive(input)),
      status: () => ({ instanceId: options.instanceId, modules: modules.status().filter(m => m.running).map(m => m.id),
        sessionCount: Object.keys(state.sessions).length, liveSessions: ports.externalOwner ? ctx.agents.list().filter(a => mounted.has(a)).length : handles.size, maxLiveSessions, persona: personas.status(), workspaceInstructions, memory: memoryAdapter.status(), expressions:expressions.status(), automaticActivitiesEnabled: !!companion&&companion.policy.status().settings.automatic&&companion.policy.status().dailyModelRequestLimit>0&&!companion.policy.status().settings.paused, imageGeneration:image.status(), nativeScheduleEnabled: Boolean(ports.externalOwner), qqConnected: native.onebot.state==='connected', nativeQQHost:true,
        automaticContactEnabled:policy.status().settings.contactEnabled&&!policy.status().settings.paused,qqNative:qqNative.status(),qqConnection:qqConnection?.status(),singing:singing.status(),
        companion:policy.status(),telemetry:telemetry.status() }),
      async tickBackground(){await speakup.resume();await biliAdapter.resume();await diaryAdapter.resume();return companion.tick(job=>job.kind==='browse'?biliAdapter.run(job):job.kind==='diary'?diaryAdapter.run(job):ports.dispatchBackground?.(job));},
      backgroundPrompt:job=>job.kind==='contact'?job.prompt:companion?.prompt(job),
      tickContact:()=>modules.use('speakup').tick(),
      companion,
      memoryAdapter,
      qqNative,
      qqConnection,
      expressions,
      policy,
      bili:biliFeatures,
      async tickBiliInbox(settings={}){if(policy.startupPending())return {state:'startup-initializing'};if(policy.backgroundPressure())return {state:'memory-pressure'};if(activeCall(options))return {state:'active-call'};return biliFeatures?biliFeatures.inbox.tick(notice=>enqueue(()=>{
        const old=state.outbox[notice.id];if(old)return old.state!=='suppressed';
        const target=policy.target();if(!target.ok)return false;
        state.outbox[notice.id]={id:notice.id,route:target.route,targetBasis:target.basis,targetGeneration:policy.proactiveGeneration(),text:notice.text,replyNotice:notice.replyNotice,source:'bili-inbox',biliNoticeId:notice.id,state:'pending'};save();return true;
      }),settings):{state:'disabled'};},
      abortBiliInbox:()=>biliFeatures?.inbox.abort(),
      acceptBackground:(id,sessionId,inputId)=>policy.accept(id,sessionId,inputId),
      tickPluginUpdates:pluginUpdates.tick,
      pluginUpdateActive:pluginUpdates.active,
      firstGreeting(current) {
        const name=personas.current().name;
        const fallback='嗨，我是'+name+'。你来啦，想先聊点什么？';
        return {fallback,render:()=>narrateFirstGreeting({kind:'first-binding',facts:'新伙伴已连接。你叫'+name+'。',fallback},{current})};
      },
      completeBackgroundTurn:(ids,text,completed)=>{const job=policy.jobForInput(ids);return job?.kind==='contact'?policy.finish(ids,{text:discovery.contactText(text,{excludeJobId:job.id}),completed}):companion?.finish(ids,{text,completed});},
      backgroundDelivery:(intent,settings={})=>{
        if(settings.revert){
          if(intent.biliNoticeId){
            companion.policy.noticeDelivery(intent.biliNoticeId,{revert:true});
            biliFeatures?.inbox?.delivery(intent.biliNoticeId,{revert:true});
            return null;
          }
          return intent.companionJobId?policy.delivery(intent.companionJobId,{revert:true}):null;
        }
        const gate=checkUpdateDeliveryGate(intent,policy,settings,ports.now??Date.now);
        if(gate)return gate;
        const contentJob=intent.companionJobId&&policy.getJob(intent.companionJobId);
        if(contentJob?.kind==='diary'&&!settings.confirmed&&!contentJob.deliveryHeld&&companion.diary.read(contentJob.date).state==='deleted'){
          policy.cancelJob(contentJob.id);return 'suppressed';
        }
        if(intent.biliNoticeId){const source=biliFeatures?.inbox;if(!source)return 'suppressed';
          if(intent.targetBasis==='preference'&&intent.state==='pending'&&!settings.confirmed){
            if(intent.route.channel!==policy.status().settings.proactivePlatform||(intent.targetGeneration??0)!==policy.proactiveGeneration()){source.suppress(intent.biliNoticeId,{reason:'preference-changed'});return 'suppressed';}
            if(!policy.target().ok)return 'channel-unavailable';
          }
          if(!settings.confirmed){
            const qqGate=checkQQOutboxGate(options,intent,{qqReady});
            if(qqGate)return qqGate;
          }
          if(settings.confirmed){companion.policy.noticeDelivery(intent.biliNoticeId,settings);return source.delivery(intent.biliNoticeId,settings);}
          const blocked=source.delivery(intent.biliNoticeId);if(blocked)return blocked;
          const gate=companion.policy.noticeDelivery(intent.biliNoticeId,settings);if(gate)return gate;
          return settings.begin?source.delivery(intent.biliNoticeId,settings):null;
        }
        if(!settings.confirmed){
          const qqGate=checkQQOutboxGate(options,intent,{qqReady});
          if(qqGate)return qqGate;
        }
        const deliveryResult=intent.companionJobId?policy.delivery(intent.companionJobId,settings):null;
        if(intent.companionJobId&&settings.confirmed){
          const confirmedJob=policy.getJob(intent.companionJobId);
          if(confirmedJob?.kind==='contact'){
            if(confirmedJob.cueEventId)lifeEvents.markProactiveMentioned(confirmedJob.cueEventId,nowFn());
            try{telemetry.recordProactiveSent(nowFn(),{dedupeKey:confirmedJob.id});}catch{}
          }
        }
        return deliveryResult;
      },
      reconcileOutboxRoute(id){
        const intent=state.outbox[id];
        if(!intent||intent.state!=='pending')return intent?structuredClone(intent):null;
        if(intent.route?.channel==='qq'&&!isQQRouteLinked(options,intent.route)
          &&QQ_FALLBACK_NOTICE_SOURCES.has(intent.source)&&options.clawchat?.route){
          intent.route=structuredClone(options.clawchat.route);
          save();
        }
        return structuredClone(intent);
      },
      suppressDelivery(id){const intent=state.outbox[id];assert.ok(intent,'Unknown delivery');if(intent.state==='pending'){intent.state='suppressed';save();}},
      // Management-only APIs; a channel must check authenticated instance-owner
      // authorization before exposing these. They are never given to the model.
      bootstrapExternal(snapshot, route) {
        assert.ok(ports.externalOwner, 'Bootstrap requires the native bridge owner');
        normalizeInput({ id: 'bootstrap', text: 'bootstrap', route });
        assert.equal(snapshot.chatId, route.conversation, 'Legacy conversation mismatch');
        assert.equal(snapshot.ownerId, route.sender, 'Legacy owner mismatch');
        const legacy = snapshot.state;
        assert.ok(Array.isArray(legacy.sessions) && Array.isArray(legacy.outbox), 'Legacy route and outbox snapshot required');
        for (const id of legacy.sessions) {
          assert.ok(typeof id === 'string' && id, 'Invalid legacy session ID');
          const old = state.externalRoutes[id];
          assert.ok(!old || (routeKey(old) === routeKey(route) && senderKey(old) === senderKey(route)), 'Legacy session route conflict');
        }
        for (const entry of legacy.outbox) assert.ok(typeof entry.id === 'string' && entry.id, 'Invalid legacy notification ID');
        for (const id of legacy.sessions) state.externalRoutes[id] ??= structuredClone(route);
        for (const entry of legacy.outbox) state.outbox[entry.id] ??= {
          id: entry.id, route: structuredClone(route), source: 'schedule', text: entry.text ?? '',
          state: entry.messageId ? 'confirmed' : 'uncertain', ...(entry.messageId ? { messageId: entry.messageId } : {}),
        };
        state.legacySchedule = { taskId: legacy.taskId ?? null, enabled: legacy.enabled !== false, imported: true };
        save();
      },
      mountExternal(scope, agent, route) {
        assert.ok(ports.externalOwner, 'External mounting is unavailable in standalone mode');
        mount(scope, agent, route);
      },
      externalRoute: id => state.externalRoutes[id] ? structuredClone(state.externalRoutes[id]) : undefined,
      externalSessions: () => Object.keys(state.externalRoutes),
      replayCursor: id => state.externalReplay[id],
      checkpointExternal(id, seq) {
        assert.ok(state.externalRoutes[id] && Number.isSafeInteger(seq) && seq >= -1, 'Invalid replay checkpoint');
        assert.ok(state.externalReplay[id] === undefined || seq >= state.externalReplay[id], 'Replay checkpoint moved backwards');
        state.externalReplay[id] = seq; save();
      },
      async prepareExternal(id, { inputId, text, content }) {
        assert.ok(ports.externalOwner && turns.has(id), 'Unknown externally owned session');
        const turn = turns.get(id), key = hash([id, inputId]);
        const fingerprint = hash(text);
        const previous = state.externalInputs[key];
        if (previous) {
          assert.equal(previous.fingerprint, fingerprint, 'Input identity reused with different text');
          return structuredClone(previous.content);
        }
        const userText = humanMessageText(text);
        const proactiveVoice = isProactiveVoiceInput(inputId);
        if(turn.owner&&!proactiveVoice){
          const accepted=policy.input(userText,{id:inputId,route:state.externalRoutes[id],realtimeVoice:isVoiceInput(inputId)||voiceSessions.has(id)});
          if(accepted!==false&&!isVoiceInput(inputId)&&!userText.includes('运维自测'))supersedeCallInviteByText(options,{now:nowFn(),lifeEvents,channel:state.externalRoutes[id]?.channel??'clawchat'});
        }
        if (!proactiveVoice && !userText.includes('运维自测')) modules.emit('activity', { kind: 'in', text: userText, nickname: turn.chat.nickname,
          direct: turn.chat.kind === 'private', owner: turn.chat.userId === ownerId, chatId: turn.chat.chatId });
        const filtered = await modules.filter('prompt', content, { chat: turn.chat, sessionId: id, queryText: text, speakers: turn.speakers });
        const prepared = isVoiceInput(inputId) ? [{type:'text',text:voiceLabel},...filtered] : filtered;
        if (!proactiveVoice) memoryAdapter.capture({ sessionId: id, inputId, text, route: state.externalRoutes[id] });
        state.externalInputs[key] = { fingerprint, content: prepared };
        save();
        return prepared;
      },
      queueExternalDelivery(sessionId, inputIds, text, terminalSeq) {
        return enqueue(async () => {
          const route = state.externalRoutes[sessionId];
          assert.ok(route, 'No trusted delivery route');
          const id = 'whalenest-schedule-' + createHash('sha256').update(sessionId + ':' + inputIds.join(',')).digest('hex').slice(0, 32);
          const job=policy.jobForInput(inputIds);
          let finalText = text;
          let callInvite;
          if (job?.kind === 'contact') {
            const deduped = discovery.contactText(text,{excludeJobId:job.id});
            const parsed = parseCallInviteReply(text);
            if (deduped === '[沉默]') {
              finalText = '[沉默]';
            } else if (parsed.invited && job.onboarding !== 'silent-icebreak' && route.channel === 'clawchat' && canInviteCall(options, { now: nowFn(), route, enabled: policy.status().settings.callInviteEnabled !== false })) {
              finalText = formatCallInviteMessage(parsed.cleanText, realtimeCallUrl(options, route));
              callInvite = { jobId: job.id, memo: parsed.memo, message: parsed.cleanText };
            } else {
              finalText = stripCallInviteMarkers(deduped);
            }
          }
          state.outbox[id] ??= { id, route: structuredClone(route), sessionId, text: finalText, source: 'schedule',
            ...(job?{companionJobId:job.id}:{}),
            ...(callInvite?{callInvite}:{}),
            state: finalText && finalText !== '[SKIP]' && finalText !== '[沉默]' && !['failed','cancelled','suppressed'].includes(job?.state) ? 'pending' : 'suppressed' };
          if (terminalSeq !== undefined) {
            assert.ok(Number.isSafeInteger(terminalSeq) && terminalSeq >= (state.externalReplay[sessionId] ?? -1), 'Invalid terminal sequence');
            state.externalReplay[sessionId] = terminalSeq;
          }
          save(); return structuredClone(state.outbox[id]);
        });
      },
      memory,
      lifeEvents,
      callSummary,
      onVoiceCallStarting:callId=>callSummary?.onCallStarting(callId),
      onVoiceCallClosed:snapshot=>{
        try{
          if(snapshot&&typeof snapshot.callId==='string'&&snapshot.callId){
            const analysis=analyzeCallTurns(snapshot.turns);
            const endedAt=Number.isFinite(snapshot.endedAt)?snapshot.endedAt:nowFn();
            const startedAt=Number.isFinite(snapshot.startedAt)?snapshot.startedAt:endedAt;
            const durationMs=Math.max(0,endedAt-startedAt);
            if(!analysis.selfTest&&(analysis.validTurns>0||durationMs>=15000)){
              const recorded=telemetry.recordFeature('voice_call_ok',1,{dedupeKey:snapshot.callId});
              if(recorded&&analysis.validTurns>0){
                telemetry.recordUserTurn({channel:'clawchat',ok:true,count:analysis.validTurns});
              }
            }
          }
        }catch{}
        return callSummary?.onCallClosed(snapshot);
      },
      onVoiceCallFailed: () => { try { telemetry.recordFeature('voice_call_fail', 1); } catch {} },
      telemetry,
      voiceInviteHooks:()=>({lifeEvents,mood:modules?.use('mood')}),
      speech: originalSpeech,
      voiceActive: id => voiceSessions.has(id),
      setVoiceSession(id,enabled){assert.ok(turns.has(id),'Unknown voice Session');if(enabled)voiceSessions.add(id);else {voiceSessions.delete(id);voicePlayback.delete(id);}},
      setVoicePlayback(id,value){assert.ok(voiceSessions.has(id),'Inactive voice Session');assert.ok(typeof value?.played==='string'&&value.played.length<=2000&&typeof value.interrupted==='boolean','Invalid playback state');voicePlayback.set(id,{played:value.played,interrupted:value.interrupted});},
      singing,
      native,
      mood: modules.use('mood'),
      importLegacy: snapshot => enqueue(() => memoryAdapter.exclusive(() => importLegacy(snapshot, memory, directory))),
      rollbackLegacy: sourceHash => enqueue(() => memoryAdapter.exclusive(() => rollbackLegacy(sourceHash, directory))),
      outbox: () => structuredClone(Object.values(state.outbox)),
      pendingOutbox: () => structuredClone(Object.values(state.outbox).filter(intent=>intent.state==='pending')),
      async prepareNotice(id) {
        const intent=state.outbox[id];
        if(intent?.state!=='pending')return null;
        if(intent.replyNotice&&intent.noticeExpression!=='ready') {
          if(intent.noticeExpression!=='writing') {
            intent.noticeExpression='writing';save();
            intent.text=await narrateReply(intent.replyNotice);
          }
          intent.noticeExpression='ready';save();
        }
        return structuredClone(intent);
      },
      async deliver(id, adapter) {
        return enqueue(() => deliverIntent(state, id, adapter, save));
      },
      async dispose() {
        if (closed) return;
        closed = true;
        await tail;
        await qqConnection?.close();
        await callSummary?.dispose();
        await singing.close();
        diaryAdapter.close();
        biliAdapter.close();
        await expressions.dispose();
        await speakup.dispose();
        await native.dispose();
        await memoryAdapter.close();
        await telemetry?.shutdown();
        offPermissions();
        offBudget(); offPromptHygiene(); offAddressing(); offLanguage(); offQQPersonaEcho(); offStickerGuide(); offOnboardingHint(); offOnboardingEvents(); offTelemetryTurns?.();
        await biliFeatures?.inbox.dispose();
        for (const handle of handles.values()) await handle.dispose();
        handles.clear(); unlinkSync(lease); active = false;
      },
    };
  } catch (error) {
    offTelemetryTurns?.();
    await telemetry?.shutdown();
    await qqConnection?.close();
    await callSummary?.dispose();
    await singing?.close();
    diaryAdapter?.close();
    biliAdapter?.close();
    await expressions?.dispose();
    await speakup?.dispose();
    await native?.dispose();
    for (const h of handles.values()) await h.dispose();
    unlinkSync(lease); active = false; throw error;
  }
}
