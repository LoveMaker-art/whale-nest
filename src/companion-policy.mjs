import {startupStatus} from './startup-state.mjs';
import {activeCall} from './call-state.mjs';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {readState,writeState} from './state.mjs';
import {hash,routeKey,senderKey,ownerScope,resolveDeliveryTarget} from './routing.mjs';
import {parseReply} from '../vendor/aurabot/src/chat/reply.js';
import {withCompanionDefaults,defaultInterests} from './companion-defaults.mjs';
import {instanceMemoryPressure} from './memory-pressure.mjs';

export function localClock(at,zone='Asia/Shanghai') {
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(at)).map(x=>[x.type,x.value]));
 return {date:`${p.year}-${p.month}-${p.day}`,minutes:Number(p.hour)*60+Number(p.minute)};
}
const terminal=new Set(['confirmed','failed','cancelled','suppressed']);
const CONTACT_STALE_MS=15*60*1000;
const BROWSE_STALE_MS=3*60*60*1000;
const UNCERTAIN_BLOCK_MS=30*60*1000;
const DIARY_MAX_COOLDOWN_MIN=120;
const DEFAULT_SAFETY_CEILING=20;
const LEGACY_SHARED_CEILING=5;
const ONBOARDING_WINDOW_MS=72*60*60*1000;
const SILENT_ICEBREAK_MIN_MS=2*60*60*1000;
const SILENT_ICEBREAK_MAX_MS=48*60*60*1000;
const FIRST_VOICE_MAX_TURNS=4;
const CALL_HINT_MIN_TURNS=3;
const SETTLING_MAX_TURNS=4;
const PROLOGUE_STAGES=new Set(['opening','naming','settling','echo_pending','done']);
function derivePrologueStage(o){
 if(!o?.eligible||o.graduatedAt!==null)return 'done';
 if(typeof o.prologueStage==='string'&&PROLOGUE_STAGES.has(o.prologueStage))return o.prologueStage;
 if(o.callHintDone)return 'echo_pending';
 const turns=Number.isInteger(o.ownerTurns)&&o.ownerTurns>=0?o.ownerTurns:0;
 if(turns===0)return 'opening';
 if(turns<=2)return 'naming';
 if(turns<=SETTLING_MAX_TURNS)return 'settling';
 return 'echo_pending';
}
const emptyByKind=()=>({contact:0,browse:0,diary:0,memory:0,call_summary:0,reply_notice:0,qq_social:0});
function hasHistoricalQQPrivateSessions(dataDir,options){
 const qqSessions=readState(join(dataDir,'aurabot','sessions.json'),null);
 if(!qqSessions||typeof qqSessions!=='object')return false;
 const chats=qqSessions.chats&&typeof qqSessions.chats==='object'?qqSessions.chats:qqSessions;
 const qqOwners=new Set((options.owners??[]).filter(o=>o.channel==='qq').map(o=>`private:${o.sender}`));
 for(const [key,value] of Object.entries(chats)){
  if(!key.startsWith('private:')||!value)continue;
  if(qqOwners.size===0||qqOwners.has(key))return true;
 }
 return false;
}
function hasHistoricalSessions(dataDir){
 const rt=readState(join(dataDir,'runtime.json'),null);
 if(rt&&['sessions','externalRoutes','inputs','externalInputs','outbox'].some(k=>rt[k]&&Object.keys(rt[k]).length>0))return true;
 if(existsSync(join(dataDir,'aurabot','speakup.json')))return true;
 const qqSessions=readState(join(dataDir,'aurabot','sessions.json'),null);
 if(qqSessions&&typeof qqSessions==='object'&&Object.keys(qqSessions).length>0)return true;
 return false;
}
export function createCompanionPolicy(options,route,{now=Date.now,available=()=>true,memoryPressure=instanceMemoryPressure}={}) {
 const rawLimit=options?.activities?.maxDailyBackgroundModelCalls;
 const rawCeiling=options?.activities?.backgroundSafetyCeiling;
 if(rawLimit!==undefined)assert.ok(Number.isInteger(rawLimit)&&rawLimit>=0&&rawLimit<=100,'Invalid background request ceiling');
 if(rawCeiling!==undefined)assert.ok(Number.isInteger(rawCeiling)&&rawCeiling>=0&&rawCeiling<=100,'Invalid background safety ceiling');
 options=withCompanionDefaults(options);
 const dataDir=resolve(options.dataDir),scope=ownerScope(options),legacyScope=hash([options.instanceId,routeKey(route),senderKey(route)]),file=join(dataDir,'companion-policy.json');
 const existed=existsSync(file);
 const initial={schema:2,scope,settings:{automatic:options.activities.automatic===true,contactEnabled:options.activities.contactEnabled!==false,callInviteEnabled:true,proactivePlatform:'clawchat',paused:false,timezone:'Asia/Shanghai',awakeFrom:9,awakeTo:23,idleMinutes:120,cooldownMinutes:240,maxProactivePerDay:2,maxBrowsePerDay:1,diaryHour:21,interests:[...defaultInterests]},lastOwnerAt:now(),lastAutomaticAt:0,days:{},jobs:{},reservations:{}};
 const state=readState(file,initial);
 assert.ok(state.scope===scope||state.schema===1&&state.scope===legacyScope,'Companion policy belongs to another owner');
 state.schema=2;state.scope=scope;state.settings={...initial.settings,...state.settings};
 if(!state.onboarding){
  const opt=options.onboarding?.enabled;
  const freshEnabled=opt===true||(opt!==false&&options.clawchat?.firstBinding===true);
  const eligible=Boolean(freshEnabled&&!existed&&!hasHistoricalSessions(dataDir));
  state.onboarding=eligible
   ?{eligible:true,boundAt:now(),ownerTurns:0,firstVoiceDone:false,silentIcebreak:'pending',callHintDone:false,graduatedAt:null,prologueStage:'opening'}
   :{eligible:false,boundAt:null,ownerTurns:0,firstVoiceDone:false,silentIcebreak:'ineligible',callHintDone:false,graduatedAt:null,prologueStage:'done'};
 }else{
  const o=state.onboarding;
  const normalized={
   eligible:Boolean(o.eligible),
   boundAt:Number.isFinite(o.boundAt)?o.boundAt:null,
   ownerTurns:Number.isInteger(o.ownerTurns)&&o.ownerTurns>=0?o.ownerTurns:0,
   firstVoiceDone:Boolean(o.firstVoiceDone),
   silentIcebreak:typeof o.silentIcebreak==='string'?o.silentIcebreak:(o.eligible?'pending':'ineligible'),
   callHintDone:Boolean(o.callHintDone),
   graduatedAt:Number.isFinite(o.graduatedAt)?o.graduatedAt:null,
   prologueStage:typeof o.prologueStage==='string'?o.prologueStage:undefined,
  };
  normalized.prologueStage=derivePrologueStage(normalized);
  state.onboarding=normalized;
 }
 if(!state.contact){
  const legacy=readState(join(dataDir,'aurabot','speakup.json'),{});
  if(legacy.count>0){
   const date=localClock(legacy.last||now()).date,bucket=state.days[date]??={modelRequests:0,automaticMessages:0,inputTokens:0,outputTokens:0,byKind:emptyByKind()};
   assert.equal(bucket.automaticMessages,0,'Existing QQ and ClawChat contact counts require explicit reconciliation');
   bucket.automaticMessages=legacy.count;
   state.lastAutomaticAt=Math.max(state.lastAutomaticAt,legacy.last||0);
  }
  state.contact={nextAt:legacy.nextAt||0,last:legacy.last||0,sequence:0};
 }
 const perTaskMode=rawLimit===0?false:(rawCeiling!==undefined||rawLimit===undefined||rawLimit===LEGACY_SHARED_CEILING||rawLimit>=DEFAULT_SAFETY_CEILING);
 const limit=rawLimit===0?0:(rawCeiling!==undefined?rawCeiling:(rawLimit===undefined||rawLimit===LEGACY_SHARED_CEILING?DEFAULT_SAFETY_CEILING:rawLimit));
 assert.ok(Number.isInteger(limit)&&limit>=0&&limit<=100,'Invalid background request ceiling');
 const save=()=>writeState(file,state),clock=(at=now())=>localClock(at,state.settings.timezone);
 function isQuietHours(at=now()){
  const s=state.settings;
  if(s.awakeFrom===0&&s.awakeTo===24)return false;
  const c=clock(at);
  return c.minutes<s.awakeFrom*60||c.minutes>=s.awakeTo*60;
 }
 for(const job of Object.values(state.jobs)){
  if(job.state==='running'){
   job.state='uncertain';
   job.uncertainAt??=(Number.isFinite(job.startedAt)&&now()-job.startedAt>=UNCERTAIN_BLOCK_MS)?job.startedAt:now();
  }
  if(job.onboarding==='silent-icebreak'&&job.state==='uncertain'&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak='uncertain';
 }
 for(const job of Object.values(state.jobs))if(job.kind==='share'&&!terminal.has(job.state)&&!job.deliveryHeld&&job.state!=='uncertain'){
  job.cancelRequested=true;job.state='cancelled';job.retiredReason='original-speakup-replaces-share';
 }
 const qqConfigured=options.qq?.enabled===true&&options.owners?.some(o=>o.channel==='qq');
 if(!state.qqOnboarding&&qqConfigured&&!state.qqOnboardingLegacyChecked){
  if(hasHistoricalQQPrivateSessions(dataDir,options)){
   state.qqOnboarding={id:'whalenest-qq-guide-'+hash(scope),at:now(),state:'skipped',reason:'legacy-qq-history'};
  }
  state.qqOnboardingLegacyChecked=true;
 }
 if(state.settings.proactivePlatform==='qq'&&!qqConfigured&&options.clawchat?.route){
  state.settings.proactivePlatform='clawchat';
  state.proactiveGeneration=(state.proactiveGeneration??0)+1;
  for(const job of Object.values(state.jobs)){
   if(!terminal.has(job.state)&&!job.deliveryHeld&&job.state!=='running'&&job.state!=='uncertain'
     &&(job.route?.channel==='qq'||job.targetBasis==='preference'||!job.route)){
    job.cancelRequested=true;job.state='suppressed';job.reason='qq-association-changed';
   }
  }
 }
 function refreshOnboarding(at=now()){
  const o=state.onboarding;
  if(!o?.eligible||o.graduatedAt!==null||!Number.isFinite(o.boundAt))return false;
  const elapsed=at-o.boundAt;
  let dirty=false;
  if(elapsed>=ONBOARDING_WINDOW_MS){
   o.graduatedAt=at;
   if(o.silentIcebreak==='pending')o.silentIcebreak='expired';
   o.prologueStage='done';
   dirty=true;
  }else if(elapsed>SILENT_ICEBREAK_MAX_MS&&o.silentIcebreak==='pending'){
   o.silentIcebreak='expired';
   dirty=true;
  }
  if(dirty)save();
  return o.graduatedAt===null;
 }
 function isSilentOwnerLocked(){
  return Boolean(state.onboarding?.eligible&&state.onboarding.ownerTurns===0);
 }
 refreshOnboarding();
 sweepStaleJobs();
 save();let ticking=false;
 const gateway=options.qq?.gateway;
 const gatewayStatus=gateway?.type==='snowluma'&&gateway.loginQrFile
  ?join(dirname(dirname(resolve(gateway.loginQrFile))),'managed-status.json'):null;
 function backgroundPressure(){
  if(memoryPressure())return true;
  if(!gatewayStatus)return false;
  try{
   const status=readState(gatewayStatus,{});
   const age=now()-status.at;
   return status.ready===true&&status.deferBackground===true&&age>=0&&age<=20000;
  }catch{return false;}
 }
 function day(date=clock().date){
  const bucket=state.days[date]??={modelRequests:0,automaticMessages:0,inputTokens:0,outputTokens:0,byKind:emptyByKind()};
  bucket.byKind={...emptyByKind(),...(bucket.byKind??{})};
  return bucket;
 }
 function kindLimit(kind){
  const s=state.settings;
  if(kind==='contact')return s.maxProactivePerDay<=0?0:s.maxProactivePerDay*2;
  if(kind==='browse')return s.maxBrowsePerDay*2;
  if(kind==='diary')return 1;
  if(kind==='memory')return 1;
  if(kind==='call_summary')return 3;
  if(kind==='reply_notice')return 6;
  if(kind==='qq_social')return 2;
  return limit;
 }
 function budgetBlocked(kind){
  if(limit===0)return 'background-model-disabled';
  const bucket=day();
  if(bucket.modelRequests>=limit)return 'daily-model-limit';
  if(kind==='call_summary'&&bucket.byKind.call_summary>=3)return 'daily-call-summary-limit';
  if(perTaskMode&&kind&&Object.hasOwn(bucket.byKind,kind)&&bucket.byKind[kind]>=kindLimit(kind))return 'daily-'+kind.replace(/_/g,'-')+'-limit';
  return null;
 }
 const target=()=>resolveDeliveryTarget(options,{automatic:true,preferred:state.settings.proactivePlatform,available});
 function reason({message=false,externalNotice=false,kind,continuing=false,silentIcebreak=false,ignoreActiveCall=false}={}) {
  const s=state.settings,c=clock();
  if(!startupStatus(options).backgroundAllowed)return 'startup-initializing';
  if(s.paused)return 'paused';
  if(kind==='contact'?!s.contactEnabled:!s.automatic&&!externalNotice)return kind==='contact'?'contact-disabled':'automatic-disabled';
  if(!ignoreActiveCall&&activeCall(options))return 'active-call';
  if(c.minutes<s.awakeFrom*60||c.minutes>=s.awakeTo*60)return 'quiet-hours';
  if(message){
   if(!silentIcebreak&&now()-state.lastOwnerAt<s.idleMinutes*60000)return 'owner-recently-active';
   const cd=kind==='diary'?Math.min(s.cooldownMinutes,DIARY_MAX_COOLDOWN_MIN):s.cooldownMinutes;
   if(!continuing&&now()-state.lastAutomaticAt<cd*60000)return 'cooldown';
   if(day().automaticMessages>s.maxProactivePerDay||!continuing&&day().automaticMessages>=s.maxProactivePerDay)return 'daily-message-limit';
   if(!continuing){const morning=dailyOffsets(c.date).contact;if(morning>0&&c.minutes<s.awakeFrom*60+morning)return 'morning-jitter';}
  }else{
   const blocked=budgetBlocked(kind);
   if(blocked)return blocked;
  }
  return null;
 }
 function configure(patch){
  const keys=new Set(['automatic','contactEnabled','callInviteEnabled','proactivePlatform','paused','awakeFrom','awakeTo','idleMinutes','cooldownMinutes','maxProactivePerDay','maxBrowsePerDay','diaryHour','interests']);
  for(const key of Object.keys(patch))assert.ok(keys.has(key),'Unsupported setting: '+key);
  const next={...state.settings,...patch};
  for(const key of ['automatic','contactEnabled','callInviteEnabled','paused'])assert.equal(typeof next[key],'boolean',key+' must be boolean');
  assert.ok(['clawchat','qq'].includes(next.proactivePlatform),'Unsupported proactive platform');
  if(next.proactivePlatform!==state.settings.proactivePlatform){
   const resolved=resolveDeliveryTarget(options,{automatic:true,preferred:next.proactivePlatform,available});
   assert.ok(resolved.ok,'Cannot select proactive platform: '+resolved.reason);
  }
  for(const [key,min,max]of[['awakeFrom',0,23],['awakeTo',1,24],['idleMinutes',0,1440],['cooldownMinutes',0,1440],['maxProactivePerDay',0,10],['maxBrowsePerDay',0,10],['diaryHour',0,23]])assert.ok(Number.isInteger(next[key])&&next[key]>=min&&next[key]<=max,'Invalid '+key);
  assert.ok(next.awakeFrom<next.awakeTo,'Contact window must be ordered');
  assert.ok(Array.isArray(next.interests)&&next.interests.length<=10&&next.interests.every(x=>typeof x==='string'&&x.trim()&&x.length<=100),'Provide up to 10 short interests');
  next.interests=next.interests.map(x=>x.trim());const previous=state.settings;state.settings=next;
  if(previous.proactivePlatform!==next.proactivePlatform)state.proactiveGeneration=(state.proactiveGeneration??0)+1;
  if(next.proactivePlatform==='qq')state.qqPlatformChosen=true;
  if(next.cooldownMinutes<previous.cooldownMinutes&&state.contact?.nextAt){
   const base=Math.max(state.contact.last||0,state.lastAutomaticAt||0);
   state.contact.nextAt=Math.min(state.contact.nextAt,(base||now())+next.cooldownMinutes*60000);
  }
  for(const job of Object.values(state.jobs))if(!terminal.has(job.state)){
   const disabled=next.paused||(job.kind==='contact'?!next.contactEnabled:!next.automatic);
   const rerouted=previous.proactivePlatform!==next.proactivePlatform&&!job.deliveryHeld&&(job.targetBasis==='preference'||(!job.targetBasis&&['queued','deferred'].includes(job.state)));
   if(disabled||rerouted){job.cancelRequested=true;if(job.state!=='running'&&job.state!=='uncertain')job.state='cancelled';}
  }
  save();return status();
 }
 function dailyOffset(date,kind,min,max){
  const span=Math.max(0,max-min),n=parseInt(hash([scope,date,kind]).slice(0,8),16);
  return min+(span?n%(span+1):0);
 }
 function dailyOffsets(date){
  const s=state.settings,hasQuietHours=s.awakeFrom>0||s.awakeTo<24,awakeSpan=Math.max(0,(s.awakeTo-s.awakeFrom)*60);
  const contact=hasQuietHours&&s.idleMinutes>0?Math.min(dailyOffset(date,'contact-morning',15,90),Math.max(0,awakeSpan-60)):0;
  const browse=hasQuietHours&&s.idleMinutes>0?Math.min(dailyOffset(date,'browse-morning',30,180),Math.max(0,awakeSpan-60)):0;
  const diary=s.diaryHour>0&&hasQuietHours?Math.min(dailyOffset(date,'diary-evening',5,40),Math.max(0,s.awakeTo*60-s.diaryHour*60-15)):0;
  return {contact,browse,diary};
 }
 function status(){refreshOnboarding();const c=clock();return {settings:structuredClone(state.settings),date:c.date,todayOffsets:dailyOffsets(c.date),dailyModelRequestLimit:limit,perTaskLimits:perTaskMode?{contact:kindLimit('contact'),browse:kindLimit('browse'),diary:kindLimit('diary'),memory:kindLimit('memory'),call_summary:kindLimit('call_summary'),reply_notice:kindLimit('reply_notice'),qq_social:kindLimit('qq_social')}:null,usage:structuredClone(day()),platformBilling:'not-connected; local limits are not a platform balance',blockedReason:reason()??(backgroundPressure()?'memory-pressure':null),contactBlockedReason:contactReason(),proactiveTarget:target(),lastOwnerAt:state.lastOwnerAt,lastAutomaticAt:state.lastAutomaticAt,contact:{...state.contact},qqOnboarding:state.qqOnboarding??null,onboarding:structuredClone(state.onboarding),jobs:Object.values(state.jobs).slice(-20).map(j=>({...j}))};}
 function input(text,{id,route:origin,source='user',realtimeVoice=false}={}){if(source!=='user'||text.includes('运维自测'))return false;
  if(origin)assert.ok(origin.kind==='private'&&options.owners?.some(o=>senderKey(o)===senderKey(origin)),'Verified owner interaction required');
  if(id){state.ownerInputs??={};const key=hash([origin?routeKey(origin):'',id]);if(state.ownerInputs[key])return false;state.ownerInputs[key]=now();const keys=Object.keys(state.ownerInputs);for(const k of keys.slice(0,Math.max(0,keys.length-256)))delete state.ownerInputs[k];}
  state.lastOwnerAt=now();
  refreshOnboarding();
  if(!realtimeVoice){
   state.onboarding.ownerTurns=(state.onboarding.ownerTurns??0)+1;
   if(state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak='skipped-replied';
   if(state.onboarding.eligible&&state.onboarding.graduatedAt===null){
    if(state.onboarding.prologueStage==='opening')state.onboarding.prologueStage='naming';
    if(state.onboarding.prologueStage==='naming'&&state.onboarding.ownerTurns>=CALL_HINT_MIN_TURNS)state.onboarding.prologueStage='settling';
    if(state.onboarding.prologueStage==='settling'&&state.onboarding.ownerTurns>SETTLING_MAX_TURNS)state.onboarding.prologueStage='echo_pending';
   }
  }
  save();return true;}
 function jobForInput(ids){return Object.values(state.jobs).find(job=>ids.includes(job.inputId));}
 function requestJob(request){
  const message=request.messages.findLast(m=>m.role==='user'&&['user','schedule','aurabot'].includes(m.source?.kind));
  if(!['schedule','aurabot'].includes(message?.source?.kind)||!String(message.source.taskId??'').startsWith('whalenest-job-'))return null;
  const job=state.jobs[message.source.taskId];assert.ok(job&&job.sessionId===String(request.sessionId),'Unknown background job identity');return job;
 }
 function nativeJob(session){
  for(let seq=session.seq;seq>=0;seq--){const event=session.eventAt(seq);if(event?.type!=='user/message')continue;const message=event.data.message??event.data;
   if(!['user','schedule','aurabot'].includes(message.source?.kind))continue;
   const job=['schedule','aurabot'].includes(message.source.kind)?state.jobs[message.source.taskId]??null:null;
   if(job)assert.equal(job.sessionId,String(session.id),'Background session identity mismatch');return job;
  }return null;
 }
 function reserve(jobId){const job=state.jobs[jobId];assert.ok(job&&job.state==='running'&&!job.cancelRequested,'Background job is not active');
  const blocked=reason({kind:job.kind,ignoreActiveCall:true});assert.equal(blocked,null,'Background request blocked: '+blocked);const date=clock().date,id=randomUUID(),bucket=day(date);bucket.modelRequests++;
  if(Object.hasOwn(bucket.byKind,job.kind))bucket.byKind[job.kind]++;
  state.reservations[id]={jobId,kind:job.kind,date,state:'uncertain',createdAt:now()};save();return id;
 }
 function maintenanceReason(kind=null,{ignoreQuietHours=false,ignoreActiveCall=false}={}){
  const s=state.settings;
  if(!startupStatus(options).backgroundAllowed)return 'startup-initializing';
  if(backgroundPressure())return 'memory-pressure';
  if(s.paused)return 'paused';
  if(!ignoreActiveCall&&activeCall(options))return 'active-call';
  if(!ignoreQuietHours&&isQuietHours())return 'quiet-hours';
  const blocked=budgetBlocked(kind);
  if(blocked)return blocked;
  return null;
 }
 function callSummaryReason(){
  const s=state.settings;
  if(!startupStatus(options).backgroundAllowed)return 'startup-initializing';
  if(backgroundPressure())return 'memory-pressure';
  if(s.paused)return 'paused';
  if(activeCall(options))return 'active-call';
  return budgetBlocked('call_summary');
 }
 function reserveMaintenance(context){
  assert.ok(context?.kind==='memory'&&typeof context.runId==='string'&&context.allowed(),'Invalid memory maintenance context');
  const blocked=maintenanceReason('memory',{ignoreActiveCall:true});
  assert.equal(blocked,null,'Memory request blocked: '+blocked);
  const date=clock().date,id=randomUUID(),bucket=day(date);bucket.modelRequests++;bucket.byKind.memory++;
  state.reservations[id]={kind:'memory',runId:context.runId,date,state:'uncertain',createdAt:now()};save();return id;
 }
 function reserveSocial(context){
  assert.ok(context?.kind==='qq-social'&&typeof context.runId==='string'&&context.allowed(),'Invalid QQ social context');
  const blocked=maintenanceReason('qq_social',{ignoreActiveCall:true});
  assert.equal(blocked,null,'QQ social request blocked: '+blocked);
  const date=clock().date,id=randomUUID(),bucket=day(date);bucket.modelRequests++;bucket.byKind.qq_social++;
  state.reservations[id]={kind:'qq-social',runId:context.runId,date,state:'uncertain',createdAt:now()};save();return id;
 }
 function reserveNotice({ignoreQuietHours=false}={}){
  const blocked=maintenanceReason('reply_notice',{ignoreQuietHours});
  assert.equal(blocked,null,'Notice model request blocked: '+blocked);
  const date=clock().date,id=randomUUID(),bucket=day(date);bucket.modelRequests++;bucket.byKind.reply_notice++;
  state.reservations[id]={kind:'reply-notice',date,state:'uncertain',createdAt:now()};save();return id;
 }
 function reserveCallSummary(callId=''){
  const blocked=callSummaryReason();
  assert.equal(blocked,null,'Call summary request blocked: '+blocked);
  const date=clock().date,id=randomUUID(),bucket=day(date);bucket.modelRequests++;bucket.byKind.call_summary++;
  state.reservations[id]={kind:'call_summary',callId:String(callId||''),date,state:'uncertain',createdAt:now()};save();return id;
 }
 function settle(id,{complete,usage}={}){const r=state.reservations[id];assert.ok(r,'Unknown budget reservation');if(r.state==='confirmed')return;
  if(complete)r.state='confirmed';
  if(usage&&!r.usage){const count=x=>Number.isFinite(x)&&x>=0?Math.floor(x):0;r.usage={inputTokens:count(usage.inputTokens),outputTokens:count(usage.outputTokens)};day(r.date).inputTokens+=r.usage.inputTokens;day(r.date).outputTokens+=r.usage.outputTokens;}
  save();
 }
 function accept(id,sessionId,inputId){const job=state.jobs[id];assert.ok(job&&['queued','deferred'].includes(job.state)&&!job.cancelRequested,'Job was already accepted');
  const blocked=reason({kind:job.kind,...(job.kind==='contact'?{message:true,silentIcebreak:job.onboarding==='silent-icebreak'}:{})});assert.equal(blocked,null,'Background admission blocked: '+blocked);
  job.sessionId=sessionId;job.inputId=inputId;job.state='running';save();}
 function finish(ids,{text,completed=true,callInvite}={}){const job=jobForInput(ids);if(!job)return null;
  if(job.state==='confirmed')return {...job};
  job.reply=text??'';job.finishedAt=now();const silent=!text||text==='[SKIP]'||parseReply(text).silent;
  job.state=job.cancelRequested?'suppressed':completed&&!silent?'awaiting-delivery':completed?'suppressed':'failed';
  if(job.state==='awaiting-delivery'&&callInvite)job.callInvite=structuredClone(callInvite);
  else delete job.callInvite;
  if(job.onboarding==='silent-icebreak'&&job.state!=='awaiting-delivery'&&state.onboarding.silentIcebreak==='pending'){
   state.onboarding.silentIcebreak=state.onboarding.ownerTurns>0?'skipped-replied':'uncertain';
  }
  save();return {...job};
 }
 function isStaleDelivery(job){
  if(job.deliveryHeld)return false;
  const c=clock();
  if(job.kind==='contact')return (Number.isFinite(job.startedAt)&&(now()-job.startedAt>CONTACT_STALE_MS||state.lastOwnerAt>job.startedAt))||activeCall(options)||(job.onboarding==='silent-icebreak'&&state.onboarding.ownerTurns>0);
  if(job.kind==='diary')return Boolean(job.date&&job.date!==c.date);
  if(job.kind==='browse'){
   const ref=Number.isFinite(job.finishedAt)?job.finishedAt:job.startedAt;
   return Boolean(job.date&&job.date!==c.date)||(Number.isFinite(ref)&&now()-ref>BROWSE_STALE_MS);
  }
  return false;
 }
 function isUncertainBlocking(job){
  if(job.state!=='uncertain')return false;
  const c=clock();
  const ref=job.uncertainAt??job.finishedAt??job.startedAt;
  const jobDate=job.date??(Number.isFinite(ref)?clock(ref).date:null);
  if(jobDate&&jobDate!==c.date)return false;
  if(!Number.isFinite(ref))return false;
  return now()-ref<UNCERTAIN_BLOCK_MS;
 }
 function isBlockingJob(job){
  if(terminal.has(job.state))return false;
  if(job.state==='uncertain')return isUncertainBlocking(job);
  return true;
 }
 function sweepStaleJobs(){
  const c=clock();
  let swept=false;
  for(const j of Object.values(state.jobs)){
   if(j.state==='awaiting-delivery'&&isStaleDelivery(j)){
    j.state='suppressed';
    if(j.onboarding==='silent-icebreak'&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak=state.onboarding.ownerTurns>0?'skipped-replied':'uncertain';
    swept=true;
   }else if(['queued','deferred'].includes(j.state)){
    if(j.cancelRequested){j.state='cancelled';swept=true;}
    else if(j.date&&j.date!==c.date){
     j.state='suppressed';j.reason??='expired-day';
     if(j.onboarding==='silent-icebreak'&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak=state.onboarding.ownerTurns>0?'skipped-replied':'uncertain';
     swept=true;
    }else if(j.kind==='contact'&&isStaleDelivery(j)){
     j.state='suppressed';
     if(j.onboarding==='silent-icebreak'&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak=state.onboarding.ownerTurns>0?'skipped-replied':'uncertain';
     swept=true;
    }else if(j.kind==='browse'&&j.state==='deferred'&&Number.isFinite(j.startedAt)&&now()-j.startedAt>BROWSE_STALE_MS){
     j.state='suppressed';j.reason??='stale-deferred';swept=true;
    }
   }
  }
  if(swept)save();
  return swept;
 }
 function delivery(id,{begin=false,confirmed=false,continuing=false,revert=false}={}){const job=state.jobs[id];assert.ok(job,'Unknown background delivery');
  if(revert){
   if(job.deliveryHeld&&job.state!=='confirmed'&&job.state!=='uncertain'){
    job.deliveryHeld=false;
    const bucket=day(job.deliveryDate??clock().date);
    bucket.automaticMessages=Math.max(0,bucket.automaticMessages-1);
    if(Number.isFinite(job.prevLastAutomaticAt))state.lastAutomaticAt=job.prevLastAutomaticAt;
    delete job.deliveryDate;delete job.prevLastAutomaticAt;save();
   }
   return null;
  }
  if(confirmed){job.state='confirmed';job.messageConfirmedAt=now();delete job.prevLastAutomaticAt;if(job.onboarding==='silent-icebreak')state.onboarding.silentIcebreak='sent';if(job.prologueEcho&&state.onboarding?.prologueStage==='echo_pending')state.onboarding.prologueStage='done';save();return null;}
  if(job.cancelRequested||['cancelled','suppressed','failed'].includes(job.state))return 'suppressed';
  if(job.state==='confirmed'||job.state==='uncertain'||job.deliveryHeld&&!continuing)return 'held';
  if(isStaleDelivery(job)){job.state='suppressed';if(job.onboarding==='silent-icebreak'&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak=state.onboarding.ownerTurns>0?'skipped-replied':'uncertain';save();return 'suppressed';}
  const blocked=reason({message:true,kind:job.kind,continuing:continuing&&job.deliveryHeld,silentIcebreak:job.onboarding==='silent-icebreak'});if(blocked)return blocked;
  if(job.route&&!available(job.route))return 'channel-unavailable';
  if(begin){job.deliveryHeld=true;job.deliveryDate=clock().date;job.prevLastAutomaticAt=state.lastAutomaticAt;day().automaticMessages++;state.lastAutomaticAt=now();save();}return null;
 }
 function noticeDelivery(id,{begin=false,confirmed=false,revert=false}={}){
  assert.match(id,/^whalenest-bili-notice-[a-f0-9]{64}$/,'Invalid Bili notice identity');state.notices??={};const record=state.notices[id];
  if(revert){
   if(record?.state==='held'){
    const bucket=day(record.date??clock().date);
    bucket.automaticMessages=Math.max(0,bucket.automaticMessages-1);
    if(Number.isFinite(record.prevLastAutomaticAt))state.lastAutomaticAt=record.prevLastAutomaticAt;
    delete state.notices[id];save();
   }
   return null;
  }
  if(confirmed){assert.ok(record,'Notice was not reserved');record.state='confirmed';record.confirmedAt=now();delete record.prevLastAutomaticAt;save();return null;}
  if(record)return 'held';const blocked=reason({message:true,externalNotice:true});if(blocked)return blocked;
  if(begin){state.notices[id]={state:'held',date:clock().date,at:now(),prevLastAutomaticAt:state.lastAutomaticAt};day().automaticMessages++;state.lastAutomaticAt=now();save();}return null;
 }
 async function tick({dispatch,hasDiarySources=()=>false,diaryExists=()=>false}={}){
  if(ticking)return {state:'busy'};ticking=true;
  try{
   const blocked=reason();if(blocked)return {state:'blocked',reason:blocked};
   if(backgroundPressure())return {state:'blocked',reason:'memory-pressure'};
   sweepStaleJobs();
   const active=Object.values(state.jobs).find(j=>isBlockingJob(j)&&!['queued','deferred'].includes(j.state));if(active)return {state:'waiting',jobId:active.id};
   if(isSilentOwnerLocked())return {state:'blocked',reason:'onboarding-silent-wait'};
   const c=clock(),s=state.settings;
   const today=Object.values(state.jobs).filter(j=>j.date===c.date),offsets=dailyOffsets(c.date);
   const diaryDue=c.minutes>=s.diaryHour*60+offsets.diary&&!diaryExists(c.date)&&hasDiarySources(c.date);
   let job=today.find(j=>j.kind==='diary'&&['queued','deferred'].includes(j.state)&&!j.cancelRequested);
   if(!job&&diaryDue&&!today.some(j=>j.kind==='diary')){
    const index=today.filter(j=>j.kind==='diary').length,id='whalenest-job-'+hash([scope,c.date,'diary',index]);
    job=state.jobs[id]={id,date:c.date,kind:'diary',state:'queued',startedAt:now(),interest:s.interests[index%s.interests.length]??''};save();
   }
   if(!job){
    const pendingBrowse=today.find(j=>j.kind==='browse'&&['queued','deferred'].includes(j.state)&&!j.cancelRequested);
    if(pendingBrowse){
     const targetReady=pendingBrowse.route?available(pendingBrowse.route):target().ok;
     if(targetReady)job=pendingBrowse;
    }else if(c.minutes>=s.awakeFrom*60+offsets.browse&&!reason({message:true})&&target().ok&&s.interests.length&&today.filter(j=>j.kind==='browse'&&(j.inputId||!['queued','deferred','cancelled'].includes(j.state))).length<s.maxBrowsePerDay){
     const index=today.filter(j=>j.kind==='browse').length,id='whalenest-job-'+hash([scope,c.date,'browse',index]);
     job=state.jobs[id]={id,date:c.date,kind:'browse',state:'queued',startedAt:now(),interest:s.interests[index%s.interests.length]??''};save();
    }
   }
   if(!job)return {state:'idle'};
   assert.equal(typeof dispatch,'function','Native background dispatcher unavailable');
   try{const accepted=await dispatch({...job});if(!accepted&&job.state==='queued')job.state='deferred';save();return {state:job.state,jobId:job.id};}
   catch{job.state=job.inputId?'uncertain':'failed';if(job.state==='uncertain')job.uncertainAt??=now();save();return {state:job.state,jobId:job.id};}
  }finally{ticking=false;}
 }
 function cancelJob(id){const job=state.jobs[id];assert.ok(job,'Unknown background job');assert.ok(job.state!=='confirmed','Confirmed delivery cannot be cancelled');job.cancelRequested=true;job.state='cancelled';save();return status();}
 function assignTarget(id,{allowUnavailable=false}={}){const job=state.jobs[id];assert.ok(job,'Unknown background task');
  if(job.route)return {...structuredClone(job),available:available(job.route)};
  const resolved=target();if(!resolved.ok&&!(allowUnavailable&&resolved.reason==='channel-unavailable'&&resolved.route))return {...structuredClone(job),available:false,blockedReason:resolved.reason};
  job.route=resolved.route;job.targetBasis=resolved.basis;save();return {...structuredClone(job),available:resolved.ok};
 }
 function bindSystemInput(id,sessionId,inputId){const job=state.jobs[id];assert.ok(['browse','diary'].includes(job?.kind),'Only original content tasks use this system input');
  job.engine=job.kind==='diary'?'aurabot-diary':'aurabot-bili';
  if(['queued','deferred'].includes(job.state))accept(id,String(sessionId),String(inputId));
  else assert.ok(job.state==='running'&&job.sessionId===String(sessionId)&&!job.cancelRequested,'Original content system job is not active');
  job.inputIds??=[job.inputId];if(!job.inputIds.includes(String(inputId)))job.inputIds.push(String(inputId));save();
 }
 function contactReason(){
  sweepStaleJobs();
  if(isSilentOwnerLocked())return 'onboarding-silent-wait';
  if(activeCall(options))return 'active-call';
  if(backgroundPressure())return 'memory-pressure';
  const blocked=reason({kind:'contact',message:true})??reason({kind:'contact'});if(blocked)return blocked;
  if(Object.values(state.jobs).some(isBlockingJob))return 'background-job-active';
  const resolved=target();return resolved.ok?null:resolved.reason;
 }
 function silentIcebreakTarget(){
  const primary=target();
  if(primary.ok)return primary;
  if(state.settings.proactivePlatform==='qq'&&primary.reason==='channel-unavailable'&&options.clawchat?.route){
   const fallback=resolveDeliveryTarget(options,{automatic:true,preferred:'clawchat',available});
   if(fallback.ok)return {...fallback,fallbackFrom:'qq'};
  }
  return primary;
 }
 function silentIcebreakReason(){
  refreshOnboarding();
  sweepStaleJobs();
  const o=state.onboarding;
  if(!o?.eligible)return 'onboarding-ineligible';
  if(o.ownerTurns>0)return 'owner-already-replied';
  if(o.silentIcebreak!=='pending')return 'silent-icebreak-'+o.silentIcebreak;
  const elapsed=now()-o.boundAt;
  if(elapsed<SILENT_ICEBREAK_MIN_MS)return 'silent-icebreak-too-early';
  if(elapsed>SILENT_ICEBREAK_MAX_MS){o.silentIcebreak='expired';save();return 'silent-icebreak-expired';}
  if(activeCall(options))return 'active-call';
  if(backgroundPressure())return 'memory-pressure';
  const blocked=reason({kind:'contact',message:true,silentIcebreak:true})??reason({kind:'contact',silentIcebreak:true});
  if(blocked)return blocked;
  if(Object.values(state.jobs).some(isBlockingJob))return 'background-job-active';
  const resolved=silentIcebreakTarget();
  return resolved.ok?null:resolved.reason;
 }
 function queueSilentIcebreak(prompt){
  const blocked=silentIcebreakReason();
  assert.equal(blocked,null,'Silent icebreak blocked: '+blocked);
  const resolved=silentIcebreakTarget(),date=clock().date,index=state.contact.sequence++,id='whalenest-job-'+hash([scope,date,'silent-icebreak',index]);
  const job=state.jobs[id]={id,date,kind:'contact',onboarding:'silent-icebreak',state:'queued',startedAt:now(),prompt,route:resolved.route,targetBasis:resolved.basis};
  save();return structuredClone(job);
 }
 function shouldGuaranteeFirstVoice(){
  if(!refreshOnboarding())return false;
  const o=state.onboarding;
  return o.ownerTurns>=1&&o.ownerTurns<=FIRST_VOICE_MAX_TURNS&&!o.firstVoiceDone;
 }
 function markFirstVoiceDone(){
  if(!state.onboarding||state.onboarding.firstVoiceDone)return false;
  state.onboarding.firstVoiceDone=true;save();return true;
 }
 function prologueHintStage({ownerName=''}={}){
  if(!refreshOnboarding())return null;
  const o=state.onboarding;
  const hasOwnerName=typeof ownerName==='string'&&Boolean(ownerName.trim());
  if(o.prologueStage==='naming'){
   if(hasOwnerName)return null;
   return o.ownerTurns>=1&&o.ownerTurns<=2?'naming':null;
  }
  if(o.prologueStage==='settling'){
   return o.ownerTurns>=CALL_HINT_MIN_TURNS&&o.ownerTurns<=SETTLING_MAX_TURNS&&!o.callHintDone?'settling':null;
  }
  return null;
 }
 function markOwnerNamed(){
  if(!refreshOnboarding())return false;
  const o=state.onboarding;
  if(o.prologueStage==='opening'||o.prologueStage==='naming'){
   o.prologueStage='settling';save();return true;
  }
  return false;
 }
 function completePrologueTurn({stage=null,completed=true}={}){
  if(!completed||!refreshOnboarding())return false;
  const o=state.onboarding;
  let dirty=false;
  if(stage==='settling'&&o.prologueStage==='settling'&&!o.callHintDone){
   o.callHintDone=true;o.prologueStage='echo_pending';dirty=true;
  }else if(o.prologueStage==='naming'&&o.ownerTurns>=2){
   o.prologueStage='settling';dirty=true;
  }else if(o.prologueStage==='settling'&&o.ownerTurns>=SETTLING_MAX_TURNS){
   o.prologueStage='echo_pending';dirty=true;
  }
  if(dirty)save();
  return dirty;
 }
 function shouldInjectCallHint(){
  return prologueHintStage({ownerName:''})==='settling';
 }
 function markCallHintDone(){
  if(!state.onboarding||state.onboarding.callHintDone)return false;
  state.onboarding.callHintDone=true;
  if(state.onboarding.eligible&&state.onboarding.graduatedAt===null&&['opening','naming','settling'].includes(state.onboarding.prologueStage)){
   state.onboarding.prologueStage='echo_pending';
  }
  save();return true;
 }
 function shouldInjectPrologueEcho(){
  if(!refreshOnboarding())return false;
  return state.onboarding.prologueStage==='echo_pending';
 }
 function contactState(){return {...state.contact,day:clock().date,count:day().automaticMessages};}
 function saveContact(value){for(const key of ['nextAt','last','nudgedFor'])if(Number.isFinite(value[key]))state.contact[key]=value[key];save();}
 function queueContact(prompt,{cueEventId=null,prologueEcho=false}={}){assert.equal(contactReason(),null,'Contact blocked: '+contactReason());
  const resolved=target(),date=clock().date,index=state.contact.sequence++,id='whalenest-job-'+hash([scope,date,'contact',index]);
  const job=state.jobs[id]={id,date,kind:'contact',state:'queued',startedAt:now(),prompt,...(cueEventId?{cueEventId:String(cueEventId)}:{}),...(prologueEcho?{prologueEcho:true}:{}),route:resolved.route,targetBasis:resolved.basis};save();return structuredClone(job);
 }
 async function dispatchJob(id,dispatch){const job=state.jobs[id];assert.ok(job&&['queued','deferred'].includes(job.state),'Job cannot dispatch');
  const isIcebreak=job.onboarding==='silent-icebreak';
  if(job.kind==='contact'){
   const stale=Number.isFinite(job.startedAt)&&(now()-job.startedAt>CONTACT_STALE_MS||state.lastOwnerAt>job.startedAt)||(isIcebreak&&state.onboarding.ownerTurns>0);
   if(stale||activeCall(options)){
    job.state='suppressed';
    if(isIcebreak&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak=state.onboarding.ownerTurns>0?'skipped-replied':'uncertain';
    save();return {state:'suppressed',reason:activeCall(options)?'active-call':'stale-contact'};
   }
  }
  if(backgroundPressure())return {state:'blocked',reason:'memory-pressure'};
  const blocked=reason({kind:job.kind,silentIcebreak:isIcebreak})??(job.kind==='contact'?reason({kind:'contact',message:true,silentIcebreak:isIcebreak}):null);if(blocked||job.cancelRequested)return {state:'blocked',reason:blocked??'cancelled'};
  if(job.route&&!available(job.route))return {state:'blocked',reason:'channel-unavailable'};
  try{const accepted=await dispatch(structuredClone(job));if(!accepted&&job.state==='queued')job.state='deferred';save();return {state:job.state,jobId:id};}
  catch(error){job.state=job.inputId?'uncertain':'failed';if(job.state==='uncertain')job.uncertainAt??=now();if(isIcebreak&&job.state==='uncertain'&&state.onboarding.silentIcebreak==='pending')state.onboarding.silentIcebreak='uncertain';save();throw error;}
 }
 function qqOnboarding(){if(state.qqOnboarding)return null;state.qqOnboarding={id:'whalenest-qq-guide-'+hash(scope),at:now(),state:'offered'};save();return {...state.qqOnboarding};}
 function qqOnboardingPending(){if(state.qqOnboarding)return null;if(state.settings.proactivePlatform==='qq'||state.qqPlatformChosen)return null;return {id:'whalenest-qq-guide-'+hash(scope),state:'pending'};}
 function skipQQOnboarding(reason='skipped'){if(state.qqOnboarding)return null;state.qqOnboarding={id:'whalenest-qq-guide-'+hash(scope),at:now(),state:'skipped',reason};save();return {...state.qqOnboarding};}
 function completeQQOnboarding(){if(state.qqOnboarding)return null;state.qqOnboarding={id:'whalenest-qq-guide-'+hash(scope),at:now(),state:'offered',completedAt:now()};save();return {...state.qqOnboarding};}
 function qqPlatformChosen(){return state.settings.proactivePlatform==='qq'||Boolean(state.qqPlatformChosen);}
 function nativeReceipt(id,{messageId,error,attempt=false,done=false,incomplete=false}={}){
  const job=state.jobs[id];assert.ok(job,'Unknown native delivery');job.nativeReceipts??=[];
  if(attempt)job.nativeAttempts=(job.nativeAttempts??0)+1;
  if(messageId!==undefined&&!job.nativeReceipts.includes(String(messageId)))job.nativeReceipts.push(String(messageId));
  if(error)job.nativeUncertain=true;
  if(incomplete)job.nativeIncomplete=true;
  if(done&&job.deliveryHeld){
   job.state=job.nativeUncertain?'uncertain':job.nativeIncomplete?'suppressed':job.nativeReceipts.length===(job.nativeAttempts??0)&&job.nativeReceipts.length?'confirmed':'uncertain';
   if(job.state==='uncertain')job.uncertainAt??=now();
   if(job.nativeIncomplete)job.deliveryOutcome='partial';
   if(job.onboarding==='silent-icebreak')state.onboarding.silentIcebreak=job.state==='confirmed'?'sent':'uncertain';
   if(job.prologueEcho&&job.state==='confirmed'&&state.onboarding?.prologueStage==='echo_pending')state.onboarding.prologueStage='done';
  }
  save();return structuredClone(job);
 }
 return {startupPending:()=>!startupStatus(options).backgroundAllowed,proactiveGeneration:()=>state.proactiveGeneration??0,isQuietHours,status,configure,input,backgroundPressure,requestJob,nativeJob,reserve,maintenanceReason,callSummaryReason,reserveMaintenance,reserveSocial,reserveNotice,reserveCallSummary,settle,accept,finish,delivery,noticeDelivery,tick,jobForInput,cancelJob,target,assignTarget,bindSystemInput,contactReason,silentIcebreakReason,queueSilentIcebreak,shouldGuaranteeFirstVoice,markFirstVoiceDone,prologueHintStage,markOwnerNamed,completePrologueTurn,shouldInjectCallHint,markCallHintDone,shouldInjectPrologueEcho,contactState,saveContact,queueContact,dispatchJob,qqOnboarding,qqOnboardingPending,skipQQOnboarding,completeQQOnboarding,qqPlatformChosen,nativeReceipt,pendingDiaries:()=>structuredClone(Object.values(state.jobs).filter(j=>j.kind==='diary'&&isBlockingJob(j))),pendingBrowses:()=>structuredClone(Object.values(state.jobs).filter(j=>j.kind==='browse'&&isBlockingJob(j))),pendingContacts:()=>structuredClone(Object.values(state.jobs).filter(j=>j.kind==='contact'&&isBlockingJob(j))),getJob:id=>state.jobs[id]?structuredClone(state.jobs[id]):null};
}

export async function* budgetedStream(policy,request,next,maintenance,background){
 const job=maintenance?null:policy.requestJob(request)??(background?policy.getJob(background.jobId):null);if(!job&&!maintenance){yield* next();return;}
 const social=maintenance?.kind==='qq-social';
 const id=social?policy.reserveSocial(maintenance):maintenance?policy.reserveMaintenance(maintenance):policy.reserve(job.id);let usage,complete=false;
 if(social)maintenance.requests++;
 try{for await(const chunk of next()){if(chunk.type==='usage')usage=chunk.usage;if(chunk.type==='finish')complete=true;yield chunk;}}
 finally{policy.settle(id,{complete,usage});if(social&&!complete)maintenance.uncertain=true;}
}
