import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {defineTool, str} from '../vendor/aurabot/src/tools/tools.js';
import {humanMessageText} from './memory-adapter.mjs';
import {nativeOperationId, requireManualOwnerTurn} from './native-tool.mjs';
import {hash, resolveDeliveryTarget} from './routing.mjs';
import {connectUpdateHost, readPolicyQuietState, resolveUpdateNoticeRoute, updateFiles, updateProgress, updateResultId, updateResultNotice} from './plugin-update-worker.mjs';
import {discoverPluginRelease, releaseRepository, updateInterval} from './plugin-release.mjs';
import {readState, writeState} from './state.mjs';
import {createOfficialConnectorInspector} from './official-connector-update.mjs';
import {resolvePluginUpdatePlan} from './plugin-update-path.mjs';
import {inspectPlatformMinimum,platformRequirement,platformScope} from './platform-minimum-update.mjs';

export const OFFPEAK_IDLE_MS = 30 * 60 * 1000;
export const OFFPEAK_TTL_MS = 48 * 60 * 60 * 1000;
const running = new Set(['queued','platform-updating','awaiting-platform-confirmation','connector-submitting','connector-updating','connector-rolling-back','switching','rolling-back','uncertain','step-running','handoff-pending']);
const finished = new Set(['completed','rolled-back','failed','cancelled','uncertain']);
const settled=new Set(['completed','rolled-back','failed','cancelled']);
const updateInterruptionHint='预计约 1–2 分钟，期间发消息可能会短暂延迟或重连，无需反复发送，等我更新完回来告诉你就好。';

function ownerMessage(session) {
  for (let index=session.seq; index>=0; index--) {
    const event=session.eventAt(index);
    if (event?.type!=='user/message') continue;
    const message=event.data.message??event.data, source=message.source;
    if (source?.kind==='aurabot') return source.humanText?.trim() ?? '';
    if (source?.kind==='user') return humanMessageText(message.content.filter(part=>part.type==='text').map(part=>part.text).join('\n'));
  }
  return '';
}

export function createPluginUpdates(options, configPath, {
  now=Date.now, discover=discoverPluginRelease, host, connector, platform, target, proactiveGeneration, notify=()=>{}, launch, busy=()=>false, offpeak,
}={}) {
  const config=options.pluginUpdates, files=updateFiles(options);
  const enabled=Boolean(config?.repository&&configPath&&options.clawchat?.delivery);
  const scheduleContext={
    lastOwnerAt:()=>offpeak?.lastOwnerAt?.()??0,
    isQuietHours:at=>offpeak?.isQuietHours?offpeak.isQuietHours(at):readPolicyQuietState(options,at).quietHours,
    hasQuietHours:()=>offpeak?.hasQuietHours?offpeak.hasQuietHours():Boolean(offpeak?.isQuietHours),
    isPaused:()=>offpeak?.isPaused?offpeak.isPaused():readPolicyQuietState(options,now()).paused,
    activeCall:()=>offpeak?.activeCall?.()??false,
  };
  const effectiveScheduleFor=schedule=>schedule==='night'&&!scheduleContext.hasQuietHours()?'idle':schedule;
  let lastCurrent;
  const current=async()=>{
    const selected=host??=connectUpdateHost(options);
    return lastCurrent=(await (selected.installedAsync?.()??selected.installed()))?.version;
  };
  const job=()=>readState(files.request,null);
  const progress=request=>readState(updateProgress(options,request.id),{phase:'queued'});
  const checkCache=()=>readState(files.cache,{checkedAt:0,release:null});
  const displayCurrent=()=>readState(options.dataDir+'/installation.json',null)?.version??lastCurrent??checkCache().current;
  const checkScope=()=>hash([options.instanceId,options.cwd,options.clawchat?.route,process.env.CLAWNEST_INSTANCE_ID,
    readState(options.dataDir+'/binding-core.json',null)?.coreEpoch,
    readState(options.dataDir+'/first-binding.json',null)?.identity,
    readState(options.dataDir+'/installation.json',null)]);
  function failedCheck(cached,error){
    const failures=(cached.failures??0)+1,base=[60000,300000,900000,1800000][Math.min(failures-1,3)];
    const jitter=parseInt(hash([options.instanceId,failures]).slice(0,4),16)%Math.max(1,Math.floor(base/10));
    const next={...cached,failures,failedUntil:Math.max(now()+base+jitter,error?.retryAt??cached.rateLimitUntil??0)};
    writeState(files.cache,next);return next;
  }
  let checking, working;
  function activeProgress(request){const parent=progress(request);return {parent,value:parent.activeStep
    ?readState(updateProgress(options,parent.activeStep.id),parent):parent};}
  function view(request) {
    if (!request) return {state:'idle',current:displayCurrent(),currentVerified:false};
    const {parent:value,value:child}=activeProgress(request),delivery=value.notices?.[updateResultId(request.id,value.phase)],plan=child.platform?.plan;
    const rawSchedule=request.schedule??value.schedule;
    const effectiveSchedule=value.phase==='scheduled'?effectiveScheduleFor(rawSchedule??'idle'):undefined;
    return {state:value.phase,target:request.release.version,current:displayCurrent(),currentVerified:false,jobId:request.id,
      ...(value.phase==='scheduled'?{
        schedule:rawSchedule??'idle',
        effectiveSchedule,
        idleMinutesRequired:Math.round((request.deferIdleMs??OFFPEAK_IDLE_MS)/60000),
        expiresAt:request.expiresAt??value.expiresAt,
        ...(rawSchedule==='night'&&effectiveSchedule==='idle'?{note:'当前作息设置为全天无静默时段，已自动按空闲 30 分钟后错峰更新安排。'}:{}),
      }:{}),
      ...(plan?{platform:{state:child.platform.state,current:plan.before.version,minimumVersion:plan.minimumVersion,target:plan.targetVersion}}:{}),
      ...(value.phase==='awaiting-platform-confirmation'?{needsJointConfirmation:true,confirmAction:'confirm_joint',
        message:'这一步需要先升级官方平台，原先只更新鲸栖的确认没有包含平台升级；请说明目标平台版本并在主人同意后使用 confirm_joint。'}:{}),
      ...(request.cancelRequestedAt?{cancelRequested:true}:{}),
      ...(value.activeStep?{step:{version:value.activeStep.version,index:value.activeStep.index+1,total:value.activeStep.total}}:{}),
      ...(value.reason?{reason:value.reason}:{}),
      ...(delivery?{notification:delivery.state}:{})};
  }
  async function inspectRequirements(release,plan){
    const steps=plan?.steps??[release],results=[];
    for(const step of steps)if(platformRequirement(step))results.push({version:step.version,...await inspectPlatformMinimum(step,{platform,options})});
    return results;
  }
  async function authorize(request,plans){
    const binding=await(host??=connectUpdateHost(options)).identity();assert.ok(binding?.accountId,'Original platform identity is unavailable');
    return {schema:1,release:request.release.version,sha256:request.release.sha256,
      scope:hash([options.instanceId,request.route]),accountId:binding.accountId,bindingKey:binding.key,
      platform:plans.map(platformScope)};
  }

  function queue(route, id, text, source, facts=text, extra={}) {
    if (route&&resolveDeliveryTarget(options,{origin:route}).ok) {
      notify({id,route,text,source,...extra,replyNotice:{kind:source,facts,fallback:text}});
    }
  }

  function delegateResult(latest, state) {
    const key=updateResultId(latest.id,state.phase);
    const notice=updateResultNotice(latest,state);
    const completedAt=state.completedAt??state.updatedAt??now();
    const deferQuietHours=(latest.schedule??'now')!=='now';
    const targetRoute=resolveUpdateNoticeRoute(options,latest.route);
    if (targetRoute) {
      notify({
        id:key,route:targetRoute,text:notice.fallback,source:'plugin-update-result',
        deferQuietHours,completedAt,replyNotice:{...notice,allowQuietHours:true},
      });
      const notices={...(state.notices??{}),[key]:{id:key,route:targetRoute,state:'delegated',delegatedAt:now()}};
      writeState(updateProgress(options,latest.id),{...state,notices,updatedAt:now()});
    }
  }

  function active() {
    if (!enabled) return false;
    const latest=job();
    if (!latest) return false;
    const state=progress(latest);
    if (state.phase==='awaiting-platform-confirmation'&&!latest.cancelRequestedAt) return false;
    if (running.has(state.phase)) return true;
    const delivery=state.notices?.[updateResultId(latest.id,state.phase)];
    return settled.has(state.phase)&&(!delivery||delivery.state==='pending'||delivery.state==='handover');
  }

  function runWorker(request) {
    if (working || busy()) return;
    if (launch) {
      working=Promise.resolve().then(()=>launch(request.id)).catch(()=>{}).finally(()=>{working=null;});
      return working;
    }
    const child=spawn(process.execPath,[fileURLToPath(new URL('./plugin-update-worker.mjs',import.meta.url)),configPath,request.id],
      {cwd:options.cwd,detached:true,stdio:'ignore'});
    working=new Promise(resolve=>{child.once('error',resolve);child.once('exit',resolve);}).finally(()=>{working=null;});
    child.unref();
  }

  async function check({force=false}={}) {
    if (checking) return await checking;
    const cached=checkCache();
    if(cached.rateLimitUntil>now())return {...cached,releaseCheckFailed:true};
    if (!force && cached.connector && cached.current===displayCurrent() && cached.currentVerified!==false
      && !cached.currentCheckFailed&&!cached.releaseCheckFailed&&cached.scope===checkScope()
      &&cached.repository===config.repository&&cached.channel===config.channel&&now()-cached.checkedAt<updateInterval) return cached;
    checking=(async()=>{
      releaseRepository(config.repository);
      const startedScope=checkScope();
      const hinted=displayCurrent();
      const discoverFrom=version=>Promise.resolve().then(()=>discover(config,version)).then(release=>({release}),error=>({error}));
      const early=hinted?discoverFrom(hinted):null;
      let active,currentError;
      try{active=await current();if(!active)throw Error('Whale Nest is not active');}catch(error){currentError=error;}
      const connectorPromise=Promise.resolve().then(()=>(connector??=createOfficialConnectorInspector(options)).check())
        .catch(()=>({state:'unavailable',automaticUpdate:false,managedBy:'user',message:'暂时没有查到官方连接器版本；不影响没有平台要求的鲸栖更新。'}));
      const discovered=early?await early:await discoverFrom(active??'0.0.0');
      const foundResult=active&&hinted&&active!==hinted?await discoverFrom(active):discovered;
      let releaseResult;
      try{
          if(foundResult.error)throw foundResult.error;
          const found=foundResult.release;
          if(currentError){releaseResult={release:found,currentCheckFailed:true};}
          else{
          const plan=found?.updatePath?await resolvePluginUpdatePlan(config,active,found,{discover}):undefined;
          const platformRequirements=found?await inspectRequirements(found,plan):[];
          releaseResult={release:found,...(plan?{plan}:{}),...(platformRequirements.length?{platformRequirements}:{})};
          }
      }catch(error){releaseResult={release:null,releaseCheckFailed:true,...(currentError?{currentCheckFailed:true}:{}),
        ...(error.retryAt?{rateLimitUntil:error.retryAt}:{})};}
      // Advisory latest checks are not an installation prerequisite. Slow or
      // failed catalog reads must not delay an independent Whale update.
      let timer;const advisory=await Promise.race([connectorPromise,new Promise(resolve=>{timer=setTimeout(()=>resolve(cached.connector??{state:'checking',automaticUpdate:false,managedBy:'user'}),750);})]);clearTimeout(timer);
      let next={current:active??hinted,currentVerified:!currentError,...releaseResult,
        connector:advisory,
        checkedAt:now(),scope:startedScope,repository:config.repository,channel:config.channel,dismissed:cached.dismissed,seenRelease:cached.seenRelease};
      assert.equal(checkScope(),startedScope,'Update check binding changed');
      if(next.currentCheckFailed||next.releaseCheckFailed)next=failedCheck({...next,failures:cached.failures});
      writeState(files.cache,next);
      void connectorPromise.then(value=>{const latest=checkCache();if(latest.scope===next.scope&&latest.checkedAt===next.checkedAt&&latest.current===next.current&&latest.repository===next.repository)writeState(files.cache,{...latest,connector:value});}).catch(()=>{});
      return next;
    })().finally(()=>{checking=null;});
    return await checking;
  }
  const disabled={state:'unconfigured',message:'这台实例还没配置鲸栖的发行源。'};
  async function tick({notices=true}={}) {
    if (!enabled) return;
    const latest=job();
    if (latest) {
      const state=progress(latest);
      if (state.phase==='scheduled') {
        if (latest.cancelRequestedAt) {
          const completedAt=now();
          const nextState={...state,phase:'cancelled',reason:'cancelled-by-owner',completedAt,updatedAt:completedAt};
          writeState(updateProgress(options,latest.id),nextState);
          delegateResult(latest,nextState);
          return;
        }
        const expiresAt=latest.expiresAt??state.expiresAt??((latest.confirmedAt??0)+OFFPEAK_TTL_MS);
        if (now()>=expiresAt) {
          const completedAt=now();
          const nextState={...state,phase:'cancelled',reason:'schedule-expired',completedAt,updatedAt:completedAt};
          writeState(updateProgress(options,latest.id),nextState);
          delegateResult(latest,nextState);
          return;
        }
        const effectiveSchedule=effectiveScheduleFor(latest.schedule??state.schedule??'idle');
        const idleSince=Math.max(scheduleContext.lastOwnerAt(),latest.confirmedAt??0);
        const idleMs=latest.deferIdleMs??OFFPEAK_IDLE_MS;
        const windowOpen=effectiveSchedule!=='night'||scheduleContext.isQuietHours(now());
        if (!busy()&&!scheduleContext.activeCall()&&now()-idleSince>=idleMs&&windowOpen) {
          writeState(updateProgress(options,latest.id),{...state,phase:'queued',effectiveSchedule,triggeredAt:now(),updatedAt:now()});
          runWorker(latest);
        }
        return;
      }
      if(state.phase==='awaiting-platform-confirmation'&&!latest.cancelRequestedAt)return;
      if (running.has(state.phase)) {
        if (state.phase!=='uncertain' || (state.updatedAt??0)+60000<=now()) runWorker(latest);
        return;
      }
      const delivery=state.notices?.[updateResultId(latest.id,state.phase)];
      if (finished.has(state.phase)&&(!delivery||delivery.state==='pending'||delivery.state==='handover')) {
        if (settled.has(state.phase)) delegateResult(latest,state);
        else runWorker(latest);
      }
    }
    if (!notices||busy()||scheduleContext.isPaused()||scheduleContext.isQuietHours(now())) return;
    const previousCheck=checkCache();
    if (previousCheck.scope===checkScope()&&previousCheck.failedUntil>now()) return;
    let cached;
    try {cached=await check();}
    catch {
      failedCheck(checkCache());
      return;
    }
    if(cached.currentCheckFailed||cached.releaseCheckFailed)return;
    const preferred=target?.();
    const candidate=cached.release;
    if (!candidate||cached.dismissed===candidate.version||cached.seenRelease===candidate.sha256) return;
    if (preferred?.ok) {
      const gen=proactiveGeneration?.()??0;
      const updateReleaseKey=hash([options.instanceId,candidate.version,candidate.sha256]);
      const idParts=gen>0?[options.instanceId,candidate.version,candidate.sha256,preferred.route.channel,gen]:[options.instanceId,candidate.version,candidate.sha256];
      queue(preferred.route,'whalenest-update-available-'+hash(idParts),
        '我这边有新版本 '+candidate.version+' 可以更新啦，要看看改了什么，还是直接安排升级？','plugin-update-available',
        '你有新版本 '+candidate.version+' 可以更新了，可以问问主人要不要先看看更新内容，同意后可以立刻升，也可以约空闲或半夜悄悄升。',
        {updateReleaseKey,targetGeneration:gen});
    }
  }

  async function perform(route, args, text) {
    assert.ok(resolveDeliveryTarget(options,{origin:route}).ok,'更新仅限已验证主人私聊');
    const action=args.action??'check';
    if (!enabled) return disabled;
    if (action==='status') return view(job());
    if (action==='check') {
      let cached;
      try {cached=await check({force:true});}
      catch {return {state:'check-failed',current:displayCurrent(),currentVerified:false,message:'这次更新检查没有完成，可以稍后再查。'};}
      const connectorInfo={connector:cached.connector};
      if(cached.currentCheckFailed)return {state:'check-failed',current:cached.current,currentVerified:false,
        ...(cached.release?{target:cached.release.version}:{}),...connectorInfo,
        message:'发行源已单独检查，本机插件状态暂未核实，尚未提交安装。可以重新检查更新。'};
      if (cached.releaseCheckFailed) return {state:'check-failed',current:cached.current,...connectorInfo,
        message:'暂时没有读到鲸栖的发行信息，可以稍后再查。'};
      if (!cached.release) return {state:'current',current:cached.current,...connectorInfo};
      const candidate=cached.release;
      if (cached.seenRelease!==candidate.sha256) writeState(files.cache,{...cached,seenRelease:candidate.sha256});
      const requirements=cached.platformRequirements??[],joint=requirements.some(r=>r.state==='upgrade-required'),unavailable=requirements.some(r=>r.state==='unavailable');
      return {state:'available',current:cached.current,target:candidate.version,notes:candidate.notes,...connectorInfo,
        ...(requirements.length?{platformRequirements:requirements.map(({plan,...r})=>({...r,...(plan?{target:plan.targetVersion}:{})})),updateReady:!unavailable}:{}),
        ...(cached.plan?{steps:cached.plan.steps.map(step=>step.version),stages:cached.plan.steps.map(step=>({version:step.version}))}:{}),
        needsConfirmation:!unavailable,
        confirmAction:unavailable?null:(joint?'confirm_joint':'confirm'),
        ...(unavailable?{message:'这版需要的平台版本或运行状态目前不满足，尚未执行任何安装；当前鲸栖保持不变。'}:{}),
        interruption:joint?`确认后先通过官方入口更新必要的平台版本，核实实际运行及原账号恢复后再更新鲸栖，中途可能短暂重连；${updateInterruptionHint}`:cached.plan?.steps.length>1
          ?`确认后只按已列版本分阶段更新鲸栖，中途可能短暂重连；官方连接器由你自行决定是否更新。${updateInterruptionHint}`
          :`确认后只更新鲸栖，切换期间可能短暂重连；官方连接器由你自行决定是否更新。${updateInterruptionHint}`};
    }
    assert.ok(['confirm','confirm_joint','dismiss','cancel'].includes(action),'Unknown update action');
    const latest=job();
    assert.ok(typeof text==='string'&&text.trim().length>0,'需要主人在当前私聊确认');
    if(action==='cancel'){
      assert.equal(latest?.release.version,args.version,'No matching update task');
      const {parent,value}=activeProgress(latest);if(settled.has(parent.phase))return view(latest);
      if(parent.phase==='scheduled'){
        const completedAt=now();
        const key=updateResultId(latest.id,'cancelled');
        const notices={...(parent.notices??{}),[key]:{id:key,route:latest.route,state:'skipped',reason:'cancelled-by-owner'}};
        writeState(updateProgress(options,latest.id),{...parent,phase:'cancelled',reason:'cancelled-by-owner',completedAt,notices,updatedAt:completedAt});
        return view(latest);
      }
      if((['queued','awaiting-platform-confirmation','handoff-pending'].includes(parent.phase)||parent.phase==='step-running'&&value.phase==='queued')&&(!value.platform||value.platform.state==='awaiting-consent'||value.phase==='completed')){
        // Only the leased worker writes progress. A concurrent cancellation
        // must never overwrite a newly persisted official submission intent.
        writeState(files.request,{...latest,cancelRequestedAt:now()});return {...view({...latest,cancelRequestedAt:now()}),state:'cancel-requested'};
      }
      if(value.phase==='platform-updating'||value.phase==='uncertain'&&value.reason?.startsWith('platform-')){
        writeState(files.request,{...latest,cancelRequestedAt:now()});return view({...latest,cancelRequestedAt:now()});
      }
      return {...view(latest),message:'这一步已经开始切换或正在核实结果，当前不能安全取消；不会重复执行更新。'};
    }
    const schedule=args.schedule??'now';
    if(['confirm','confirm_joint'].includes(action))assert.ok(['now','idle','night'].includes(schedule),'Unsupported update schedule');
    if(['confirm','confirm_joint'].includes(action)&&latest?.release.version===args.version&&!['failed','rolled-back','cancelled'].includes(progress(latest).phase)){
      const {parent,value}=activeProgress(latest);
      if(parent.phase==='scheduled'){
        const canSwitchRoute=!latest.authorization;
        const nextRoute=canSwitchRoute?structuredClone(route):latest.route;
        const routeChanged=canSwitchRoute&&hash(latest.route)!==hash(nextRoute);
        if(schedule==='now'){
          const updated={...latest,route:nextRoute,schedule:'now'};
          delete updated.deferIdleMs;delete updated.expiresAt;
          writeState(files.request,updated);
          writeState(updateProgress(options,latest.id),{...parent,phase:'queued',schedule:'now',effectiveSchedule:undefined,expiresAt:undefined,reason:undefined,updatedAt:now()});
          return {...view(updated),interruption:updateInterruptionHint};
        }
        if(schedule!==(latest.schedule??'idle')){
          const expiresAt=now()+OFFPEAK_TTL_MS,effectiveSchedule=effectiveScheduleFor(schedule);
          const updated={...latest,route:nextRoute,schedule,deferIdleMs:OFFPEAK_IDLE_MS,expiresAt};
          writeState(files.request,updated);
          writeState(updateProgress(options,latest.id),{...parent,phase:'scheduled',schedule,effectiveSchedule,expiresAt,updatedAt:now()});
          return view(updated);
        }
        if(routeChanged){
          const updated={...latest,route:nextRoute};
          writeState(files.request,updated);
          return view(updated);
        }
        return view(latest);
      }
      if(action==='confirm_joint'&&parent.phase==='awaiting-platform-confirmation'){
        assert.ok(value.platform?.state==='awaiting-consent'&&value.platform.plan,'Platform plan must be shown before joint confirmation');
        const cached=checkCache();const plans=cached.release?.sha256===latest.release.sha256
          ?(cached.platformRequirements??[]).flatMap(r=>r.plan?[r.plan]:[]):[];
        if(!plans.length)plans.push(value.platform.plan);
        const authorization=await authorize(latest,plans);
        writeState(files.request,{...latest,authorization});
        writeState(updateProgress(options,latest.id),{...parent,phase:latest.plan?'step-running':'queued',reason:undefined,updatedAt:now()});
        return {...view({...latest,authorization}),interruption:updateInterruptionHint};
      }
      return running.has(parent.phase)&&parent.phase!=='awaiting-platform-confirmation'?{...view(latest),interruption:updateInterruptionHint}:view(latest);
    }
    const offer=checkCache();
    assert.ok(offer.release?.version===args.version && now()-offer.checkedAt<updateInterval &&
      !offer.currentCheckFailed&&offer.currentVerified!==false&&offer.current===await current()
      && offer.repository===config.repository && offer.channel===config.channel,'请重新检查这个版本');
    if (action==='dismiss') {
      writeState(files.cache,{...offer,dismissed:args.version});
      return {state:'dismissed',target:args.version};
    }
    const requirements=offer.platformRequirements??[];
    assert.ok(!requirements.some(r=>r.state==='unavailable'),'Required official platform release is unavailable; check again later');
    if(action==='confirm'&&requirements.some(r=>r.state==='upgrade-required'))return {state:'confirmation-required',target:args.version,
      needsJointConfirmation:true,confirmAction:'confirm_joint',message:'本次还需要升级官方平台，请先向主人说明联合更新范围并在主人同意后使用 confirm_joint。'};
    assert.ok(!latest||!(running.has(progress(latest).phase)||progress(latest).phase==='scheduled'),'已有更新在处理，请先查询它的进度');
    const confirmedAt=now();
    const request={id:hash([options.instanceId,args.version,offer.release.sha256,latest?.id??'',confirmedAt]),instanceId:options.instanceId,
      release:offer.release,...(offer.plan?{plan:offer.plan,planDigest:hash(offer.plan)}:{}),
      route:structuredClone(route),confirmedAt,schedule,
      ...(schedule!=='now'?{deferIdleMs:OFFPEAK_IDLE_MS,expiresAt:confirmedAt+OFFPEAK_TTL_MS}:{})};
    if(action==='confirm_joint')request.authorization=await authorize(request,requirements.flatMap(r=>r.plan?[r.plan]:[]));
    writeState(files.request,request);
    if(schedule!=='now'){
      const effectiveSchedule=effectiveScheduleFor(schedule);
      writeState(updateProgress(options,request.id),{phase:'scheduled',schedule,effectiveSchedule,confirmedAt,expiresAt:request.expiresAt,updatedAt:confirmedAt});
      return view(request);
    }
    return {...view(request),interruption:updateInterruptionHint};
  }

  function tool(route) {
    return defineTool({
      name:'companion_update',
      description:'鲸栖主人私聊更新。check查询发行、目标最低平台要求及更新说明；平台已达标则跳过，未声明要求的更新不受平台版本或查版失败影响。向主人介绍新版本内容时，可顺口提供“现在更”或“等会儿空闲/半夜悄悄更”的选择。只要主人在当前私聊自然表达同意升级即可调用confirm（只授权鲸栖）；若需要同步升级官方平台，先说明具体平台版本与联合更新范围，主人明确同意后再调用confirm_joint。可选schedule：now（默认，立刻更新）、idle（主人私聊连续空闲满30分钟后悄悄更新）、night（夜间睡眠时段且空闲满30分钟后悄悄更新，夜间完成静默不打扰、次日或主人先开口再告知）；主人明确不要这版用dismiss，取消预约或进行中更新用cancel。立即升级确认后自然告知预计约 1–2 分钟，期间发消息可能短暂延迟或重连，无需反复发送，等更新完回来告诉主人即可。不要强求主人逐字输入固定口令。status查看当前阶段；超时不重复提交，不自动回退平台。用自然语言回答，发行说明仅供展示。',
      properties:{
        action:str('check/status/confirm/confirm_joint/dismiss/cancel'),
        version:str('确认、暂不更新或取消的准确鲸栖版本号'),
        schedule:{type:'string',enum:['now','idle','night'],description:'更新时机：now（默认，立刻更新）、idle（等主人私聊空闲满30分钟再悄悄更）、night（等夜间睡眠时段且空闲满30分钟再悄悄更）'},
      },
      render:(_args,result)=>[{type:'text',text:JSON.stringify(result)}],
      async execute(args, context) {
        requireManualOwnerTurn(context);
        nativeOperationId(context);
        return perform(route,args,ownerMessage(context.agent.session));
      },
    });
  }
  return {tool,tick,perform,active};
}
