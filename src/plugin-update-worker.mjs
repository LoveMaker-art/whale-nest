import {activeCall} from './call-state.mjs';
import {localClock} from './companion-policy.mjs';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync, readFileSync} from 'node:fs';
import {dirname,isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {comparePluginVersions, discoverPluginRelease, pluginId, updateTarget, verifyUpdateCompatibility} from './plugin-release.mjs';
import {hash, resolveDeliveryTarget} from './routing.mjs';
import {readState, writeState} from './state.mjs';
import {createOneBotClient} from '../vendor/aurabot/src/onebot/client.js';
import {clawchatTextDelivery} from './clawchat-text.mjs';
import {deliverIntent} from './delivery.mjs';
import {createClawChatCore} from './clawchat-core.mjs';
import {installedPluginAsync} from './platform-client.mjs';
import {syncBootstrap} from './bootstrap-deployment.mjs';
import {ensureRuntimeActivation,runtimeActivationTarget} from './runtime-activation.mjs';
import {runPluginUpdatePlan,isInstalledUpdateWorker} from './plugin-update-orchestrator.mjs';
import {workspaceInstructionsSource,planWorkspaceInstructions,applyWorkspaceInstructions} from './workspace-instructions.mjs';
import {advancePlatformMinimum,platformRequirement} from './platform-minimum-update.mjs';

const exec = promisify(execFile);
const terminal = new Set(['completed','rolled-back','failed','cancelled']);

export function updateFiles(options) {
  const directory=join(resolve(options.dataDir),'plugin-updates');
  return {directory, request:join(directory,'request.json'), cache:join(directory,'check.json')};
}

export function updateProgress(options, id) {
  assert.match(id,/^[a-f0-9]{64}$/);
  return join(updateFiles(options).directory,id+'.json');
}

export const updateResultId=(id,phase)=>'whalenest-update-result-'+hash([id,phase]);

export const qqActiveTurnsFile=options=>join(resolve(options.dataDir),'aurabot','qq-active-turns.json');
export function activeQQTurn(options,now=Date.now){
  const r=readState(qqActiveTurnsFile(options),null);
  if(!r?.active||!(Number(r.count)>0)||!Number.isSafeInteger(r.pid))return false;
  if(Number.isFinite(r.updatedAt)&&now()-r.updatedAt>10*60*1000)return false;
  try{process.kill(r.pid,0);return true;}catch{return false;}
}

export function readPolicyQuietState(options,at=Date.now()){
  const state=readState(join(resolve(options.dataDir),'companion-policy.json'),null);
  const s=state?.settings;
  if(!s)return {paused:false,quietHours:false,lastOwnerAt:0};
  let quietHours=false;
  if(!(s.awakeFrom===0&&s.awakeTo===24)&&Number.isFinite(s.awakeFrom)&&Number.isFinite(s.awakeTo)){
    const c=localClock(at,s.timezone??'Asia/Shanghai');
    quietHours=c.minutes<s.awakeFrom*60||c.minutes>=s.awakeTo*60;
  }
  return {paused:s.paused===true,quietHours,lastOwnerAt:Number(state.lastOwnerAt)||0};
}

function shouldDeferWorkerNotice(options,request,progress,nowFn,isQuietHours){
  if((request.schedule??'now')==='now')return false;
  const stamp=nowFn(),policy=readPolicyQuietState(options,stamp);
  const quiet=isQuietHours?Boolean(isQuietHours(stamp)):policy.quietHours;
  if(!quiet)return false;
  const settledAt=progress.completedAt??progress.updatedAt??0;
  return !(policy.lastOwnerAt>settledAt);
}

export function resolveUpdateNoticeRoute(options, route) {
  if (route && resolveDeliveryTarget(options, {origin: route}).ok) return route;
  const fallback = options.clawchat?.route;
  if (route?.channel === 'qq' && fallback && resolveDeliveryTarget(options, {origin: fallback}).ok) return fallback;
  return null;
}

function lease(path) {
  // SQLite releases the writer lock even when the worker exits unexpectedly.
  const database=new DatabaseSync(path);
  try {database.exec('BEGIN IMMEDIATE');}
  catch (error) {
    database.close();
    if (error.errcode===5 || error.code==='SQLITE_BUSY') return null;
    throw error;
  }
  return ()=>database.close();
}

export function connectUpdateHost(options, {fetchImpl=fetch,run=exec,runSync}={}) {
  const {connectBin,configPath}=options.clawchat.delivery;
  assert.ok(isAbsolute(connectBin)&&isAbsolute(configPath));
  const core=createClawChatCore(options,{run,runSync,fetchImpl}), route=options.clawchat.route;
  const installed=()=>core.installed(pluginId);
  async function identity() {
    const s=await core.state();
    if (!s.available||!s.connected||s.ownerId!==route.sender||s.conversationId!==route.conversation) return null;
    const {configuration}=core.binding(pluginId);
    return {idle:s.running===0&&s.queued===0&&!activeCall(options)&&!activeQQTurn(options), key:hash({route,binding:configuration}),accountId:s.userId};
  }
  async function versions() {
    const runtime=readState(join(options.dataDir,'runtime.json'),null);
    assert.equal(runtime?.instanceId,options.instanceId);
    return {dataSchema:runtime.schema};
  }
  async function change(operation,body) {
    // An explicit Core failure may follow lock commit. The worker always
    // verifies selection before deciding between holding and rolling back.
    return core.change(pluginId,operation,body);
  }
  function instructions(entry=installed(),apply=false) {
    assert.ok(isAbsolute(entry.activeArtifact),'Installed Runtime artifact must be absolute');
    const source=workspaceInstructionsSource({installedRoot:entry.ownedRoot});
    const plan=planWorkspaceInstructions(options,source);
    if(apply&&entry.bootstrapRoot)syncBootstrap(options,entry);
    return apply?applyWorkspaceInstructions(plan):{state:'prepared',changed:plan.changed};
  }
  return {installed,installedAsync:()=>installedPluginAsync(options),identity,versions,change,
    prepareInstructions:()=>instructions(),syncInstructions:entry=>instructions(entry,true)};
}

const selection = entry => ({version:entry.version,integrity:entry.integrity});
const completedSelection=entry=>({version:entry.version,integrity:entry.integrity,target:entry.target,source:entry.source,
  ...(Number.isSafeInteger(entry.activationGeneration)?{activationGeneration:entry.activationGeneration}:{})});
function isRelease(entry, release) {
  return entry?.version===release.version && entry.target===updateTarget &&
    entry.source?.type==='github' && entry.source.repository===release.repository && entry.source.release===release.tag &&
    (entry.source.apiBase===undefined||entry.source.apiBase==='https://api.github.com');
}

export function updateResultNotice(job, progress) {
  const phase = progress.phase;
  const kind = 'plugin-update-result:' + phase;
  const schedule = job.schedule ?? 'now';
  const offpeakNote = schedule === 'night'
    ? '趁主人休息时，'
    : schedule === 'idle'
      ? '趁主人刚才空闲时，'
      : '';
  const targetVersion = job.release?.version ?? '';
  if (phase === 'cancelled') {
    if (progress.reason === 'schedule-expired') {
      const fallback = '之前和你约好的 ' + targetVersion + ' 错峰更新超过 48 小时一直没等到合适空闲，先自动取消啦，想升级时随时告诉我再安排就好。';
      const facts = '你之前和主人约好的 ' + targetVersion + ' 错峰更新超过 48 小时未等到合适空闲，已经自动取消，你保持原版本不变；主人想升时再安排。';
      return { kind, facts, fallback };
    }
    const platformDone = progress.platform?.state === 'done';
    const fallback = '这次更新已经取消啦。' + (platformDone ? '官方平台那边已经升好了，我这边保留原版本。' : '我这边保持原版本不变。');
    const facts = '你这次 ' + targetVersion + ' 的更新已经取消了。' + (platformDone ? '官方平台那边已经完成更新，你这边保留原版本。' : '你这边保留原版本。');
    return { kind, facts, fallback };
  }
  if (progress.reason?.startsWith('platform-')) {
    if (phase === 'failed') {
      const fallback = '这次更新还没能完成：官方平台暂未达到目标要求，我这边保持原版本没有切换，稍后可以再确认一下。';
      const facts = '你这次 ' + targetVersion + ' 更新没能完成：官方平台未达到目标版本要求，你这边没有切换、保持原版本，稍后可以再检查确认。';
      return { kind, facts, fallback };
    }
    const fallback = '官方平台的升级结果还在核实中，我这边还没切换，也不会重复提交平台升级。';
    const facts = '官方平台升级结果仍在核实，你这边还没切换，也不会重复提交平台升级。';
    return { kind, facts, fallback };
  }
  if (phase === 'completed') {
    const fallback = schedule !== 'now'
      ? '趁你刚才休息或忙着的时候，我悄悄更新到 ' + targetVersion + ' 啦，现在一切正常，随时可以接着聊。'
      : '我刚刚更新到 ' + targetVersion + ' 啦，回来继续陪你聊天。';
    const facts = offpeakNote + '你刚刚更新到了 ' + targetVersion + ' 版本，已经回到私聊里了。';
    return { kind, facts, fallback };
  }
  if (phase === 'rolled-back') {
    const fallback = '这次更新没能顺利启用，我已经安全切回 ' + progress.version + ' 了，现在可以正常继续聊。';
    const facts = offpeakNote + '你更新到 ' + targetVersion + ' 时没能顺利启用，已经自动安全切回原版本 ' + progress.version + '，聊天不受影响。';
    return { kind, facts, fallback };
  }
  if (progress.reason === 'legacy-connector-task-manual') {
    const fallback = '之前的旧任务曾请求变更官方连接器，现已停止自动接续。需要你通过官方入口核实一下结果，我这边不会再次升级或回退连接器。';
    const facts = '旧任务曾请求变更官方连接器，已停止自动接续。请主人通过官方入口核实结果；你这边不会再次升级或回退连接器。';
    return { kind, facts, fallback };
  }
  if (phase === 'failed') {
    const fallback = '这次更新还没能完成。' + (progress.version ? '我目前还是 ' + progress.version + ' 版本。' : '') + '想了解详情可以让我查一下更新进度。';
    const facts = offpeakNote + '你这次 ' + targetVersion + ' 更新没能完成，' + (progress.version ? '目前仍运行在 ' + progress.version + ' 版本，' : '') + '可以让主人查看更新进度。';
    return { kind, facts, fallback };
  }
  const fallback = '这次更新的结果还在核对中，可以让我帮你查一下更新进度。';
  const facts = '你这次 ' + targetVersion + ' 的更新结果还在核对中，尚未最终确认，可以稍后查询更新进度。';
  return { kind, facts, fallback };
}

function resultText(job, progress) {
  return updateResultNotice(job, progress).fallback;
}

function liveResultDelivery(loadOptions, request) {
  return {async sendText(intent) {
    const options=loadOptions(), route=resolveUpdateNoticeRoute(options, intent?.route ?? request.route);
    const unavailable=()=>Object.assign(new Error('Original private chat is unavailable'),{definitelyNotSent:true});
    if (options.instanceId!==request.instanceId || !route) throw unavailable();
    if (route.channel==='clawchat') {
      if (!await connectUpdateHost(options).identity()) throw unavailable();
      return clawchatTextDelivery(options,route).sendText(intent);
    }
    const gateway=options.qq?.gateway?.onebot;
    if (!options.qq?.enabled||!gateway?.httpUrl) throw unavailable();
    const url=new URL(gateway.httpUrl);
    if (url.protocol!=='http:' || url.hostname!=='127.0.0.1' || url.username || url.password || url.search || url.hash) throw unavailable();
    const token=key=>gateway[key+'File']?readFileSync(resolve(gateway[key+'File']),'utf8').trim():gateway[key];
    const client=createOneBotClient({endpoint:()=>({httpUrl:url.href,httpToken:token('httpToken')||token('token')}),retryDelays:[]});
    const query=(action,args)=>client.call(action,args,{timeoutMs:6000,retries:0});
    let identity, state;
    try{identity=await query('get_login_info');state=await query('get_status');}catch{throw unavailable();}
    if (String(identity?.user_id)!==route.account || state?.online!==true) throw unavailable();
    const recipient=Number(route.sender);
    if (!Number.isSafeInteger(recipient)||recipient<=0) throw unavailable();
    const ack=await query('send_private_msg',{user_id:recipient,message:[{type:'text',data:{text:intent.text}}]});
    assert.ok(ack?.message_id!==undefined,'QQ acknowledgement is missing');
    return {messageId:String(ack.message_id)};
  }};
}

async function executeSinglePluginUpdate(options, id, {host,discover=discoverPluginRelease,wait=delay,delivery,deferTerminalDelivery=false,activate=ensureRuntimeActivation,platform,now=Date.now,isQuietHours}={}, suppliedRequest, locked=false) {
  const files=updateFiles(options), request=suppliedRequest??readState(files.request,null);
  if (request?.id!==id || request.instanceId!==options.instanceId) return;
  const file=updateProgress(options,id);
  mkdirSync(files.directory,{recursive:true,mode:0o700});
  const unlock=locked?()=>{}:lease(join(files.directory,'worker.sqlite'));
  if (!unlock) return;
  let progress;
  try {progress=readState(file,{phase:'queued'});}
  catch (error) {unlock();throw error;}
  const save=fields=>{
    const stamp=now();
    const nextPhase=fields.phase??progress.phase;
    const completedAt=terminal.has(nextPhase)?(fields.completedAt??progress.completedAt??stamp):progress.completedAt;
    Object.assign(progress,fields,completedAt!==undefined?{completedAt}:{},{updatedAt:stamp});
    writeState(file,progress);
  };
  const release=request.release;
  function cancelled() {
    const latest=readState(files.request,null);
    return request.cancelRequestedAt||latest?.id===(request.parentId??request.id)&&latest.cancelRequestedAt;
  }
  async function admitPlatform() {
    const gate=await advancePlatformMinimum(options,request,{platform,now,cancelled,record:progress.platform,
      save:value=>save({platform:value}),identity:()=>host.identity(),installed:()=>host.installed()});
    if(gate.state==='ready'){save({phase:'queued',reason:undefined,platformVersion:gate.version});return true;}
    const phase=gate.state==='awaiting-consent'?'awaiting-platform-confirmation':gate.state==='cancelled'?'cancelled'
      :['failed','unavailable'].includes(gate.state)?'failed':gate.state==='unknown'?'uncertain':'platform-updating';
    save({phase,reason:gate.reason??(gate.state==='awaiting-consent'?'platform-authorization-required':undefined)});return false;
  }
  async function activateCurrent(key) {
    const installed=host.installed(),identity=await host.identity();
    if(!identity||identity.key!==progress.identity)return {state:'pending',reason:'runtime-unavailable'};
    if(host.syncInstructions)save({workspaceInstructions:await host.syncInstructions(installed)});
    const expected=runtimeActivationTarget(installed,identity);
    return await activate(options,{host,expected,required:true,read:()=>progress[key],save:record=>save({[key]:record}),wait});
  }
  const observe=async expected=>{
    for (let attempt=0; attempt<60; attempt++) {
      try {
        const current=host.installed(), identity=await host.identity();
        if (current?.status==='active' && expected(current) && identity?.key===progress.identity) return true;
      } catch { /* A short transition may leave Core temporarily unavailable. */ }
      if (attempt<59) await wait(1000);
    }
    return false;
  };
  try {
    if (terminal.has(progress.phase)) return progress;
    if(cancelled()&&['queued','awaiting-platform-confirmation'].includes(progress.phase)&&(!progress.platform||progress.platform.state==='awaiting-consent')){
      save({phase:'cancelled'});return progress;
    }
    if (['queued','awaiting-platform-confirmation'].includes(progress.phase) && !resolveDeliveryTarget(options,{origin:request.route}).ok) {
      throw new Error('Update requester is no longer the verified owner');
    }
    host??=connectUpdateHost(options);
    // Never replay an old worker's connector mutation intent. Preserve its
    // evidence for the user to verify through the official update entry.
    if (progress.phase.startsWith('connector-') ||
      progress.phase==='uncertain' && progress.reason?.startsWith('connector-') ||
      progress.reason==='legacy-connector-task-manual') {
      save({phase:'uncertain',reason:'legacy-connector-task-manual'});
      return progress;
    }
    const platformPhase=['queued','platform-updating','awaiting-platform-confirmation'].includes(progress.phase)
      ||progress.phase==='uncertain'&&progress.reason?.startsWith('platform-');
    if(platformPhase&&platformRequirement(release)){
      // Authenticate the immutable target before any platform operation, and
      // freeze our own binding/code before the official host restarts it.
      if(!progress.platform||progress.platform.state==='awaiting-consent'){
        const current=host.installed(),identity=await host.identity();
        if(!progress.idleDeadlineAt)save({idleDeadlineAt:now()+900000});
        if(!identity?.idle){if(now()>=progress.idleDeadlineAt)save({phase:'failed',reason:'platform-update-busy-timeout'});return progress;}
        assert.deepEqual(await discover(options.pluginUpdates,current.version,{tag:release.tag}),release);
        verifyUpdateCompatibility(await host.versions(),release.compatibility);
        if(host.prepareInstructions)await host.prepareInstructions();
      }
      if(!await admitPlatform())return progress;
    }
    if (progress.phase==='uncertain') {
      const selected=host.installed(), identity=await host.identity();
      if (identity?.key===progress.identity && selected?.status==='active' && isRelease(selected,release)) {
        const completed=completedSelection(selected);
        const activation=await activateCurrent('runtimeActivation');
        if(activation.state==='ready')assert.deepEqual(completedSelection(host.installed()),completed,'Installed plugin changed during activation');
        save(activation.state==='ready'?{phase:'completed',version:release.version,completedSelection:completed}
          :{phase:'uncertain',reason:'runtime-activation-unconfirmed'});
      } else if (['rollback-unconfirmed','runtime-rollback-unconfirmed'].includes(progress.reason) && identity?.key===progress.identity && selected?.status==='active'
        && selected.version===progress.previous.version && selected.integrity===progress.previous.integrity) {
        const activation=await activateCurrent('rollbackActivation');
        save(activation.state==='ready'?{phase:'rolled-back',version:selected.version}
          :{phase:'uncertain',reason:'runtime-rollback-unconfirmed'});
      } else save({});
      return progress;
    }
    if (progress.phase==='queued') {
      const current=host.installed(), identity=await host.identity();
      if (!identity?.idle) return progress;
      if (progress.connectorDone) {
        assert.equal(identity.key,progress.identity,'Original binding changed during the pending update');
        assert.deepEqual(selection(current),progress.previous,'Another operator changed Whale Nest during the pending update');
      }
      assert.ok(current?.status==='active' && current.target===updateTarget);
      assert.ok(comparePluginVersions(release.version,current.version)>0);
      assert.match(current.integrity ?? '',/^sha256-[A-Za-z0-9+/]{43}=$/);
      assert.ok(current.source?.type==='local' || current.source?.type==='github' && current.source.repository===release.repository);
      if(current.source.type==='github')assert.ok(current.source.apiBase===undefined||current.source.apiBase==='https://api.github.com');
      assert.equal(options.pluginUpdates.repository,release.repository);
      if(host.prepareInstructions)await host.prepareInstructions();
      assert.deepEqual(await discover(options.pluginUpdates,current.version,{tag:release.tag}),release);
      verifyUpdateCompatibility(await host.versions(),release.compatibility);
      // Repeat the live checks after the network read. Core drains in-flight
      // turns if a message arrives between admission and the switch.
      const checked=await host.identity();
      if (!checked?.idle || checked.key!==identity.key) return progress;
      assert.deepEqual(selection(host.installed()),selection(current),'Selected version changed during update preparation');
      if(host.prepareInstructions)await host.prepareInstructions();
      // The catalog and workspace reads above may take time. Recheck the
      // actual platform immediately before committing our own switch.
      if(platformRequirement(release)&&!await admitPlatform())return progress;
      if(cancelled()){save({phase:'cancelled'});return progress;}
      save({phase:'switching',previous:selection(current),identity:identity.key});
      try {
        const accepted=await host.change(current.source.type==='local'?'replace':'update',{source:'github:'+release.repository+'@'+release.tag});
        save({ack:accepted?'accepted':'rejected'});
      } catch {
        save({ack:'unknown'});
      }
    }
    if (progress.phase==='switching') {
      if (await observe(entry=>isRelease(entry,release))) {
        const selected=host.installed();
        assert.ok(isRelease(selected,release),'Installed target changed after observation');
        const completed=completedSelection(selected);
        const activation=await activateCurrent('runtimeActivation');
        if(activation.state==='ready')assert.deepEqual(completedSelection(host.installed()),completed,'Installed plugin changed during activation');
        save(activation.state==='ready'?{phase:'completed',version:release.version,completedSelection:completed}
          :{phase:'uncertain',reason:'runtime-activation-unconfirmed'});
        return progress;
      }
      const selected=host.installed(), previous=progress.previous;
      if (selected?.version===previous?.version && selected?.integrity===previous?.integrity && selected.status==='active') {
        if(host.syncInstructions)save({workspaceInstructions:await host.syncInstructions(selected)});
        save(progress.ack==='rejected'
          ? {phase:'failed',reason:'switch-rejected',version:selected.version}
          : {phase:'uncertain',reason:'switch-unconfirmed',version:selected.version});
        return progress;
      }
      // Select only the recorded rollback point. A different operator's
      // selected version must never be displaced by this job.
      const retained=selected?.retainedVersions?.some(entry=>entry.version===previous?.version&&entry.integrity===previous?.integrity);
      if (!isRelease(selected,release) || !retained) {
        save({phase:'uncertain',reason:'rollback-point-unconfirmed'});
        return progress;
      }
      save({phase:'rolling-back'});
      try {await host.change('select',previous);} catch { /* Reconcile even if the acknowledgement is lost. */ }
    }
    if (progress.phase==='rolling-back') {
      const prior=progress.previous;
      const restored=await observe(entry=>entry.version===prior.version && entry.integrity===prior.integrity);
      if(restored){
        const activation=await activateCurrent('rollbackActivation');
        if(activation.state!=='ready'){save({phase:'uncertain',reason:'runtime-rollback-unconfirmed'});return progress;}
      }
      save(restored ? {phase:'rolled-back',version:prior.version,reason:'target-unhealthy'}
        : {phase:'uncertain',reason:'rollback-unconfirmed'});
    }
  } catch {
    save(progress.platform&&['submitting','observing','done'].includes(progress.platform.state)
      &&['queued','platform-updating','awaiting-platform-confirmation'].includes(progress.phase)?{phase:'uncertain',reason:'platform-reconciliation'}:progress.phase==='queued' ? {phase:'failed',reason:'preflight'}
      : {phase:'uncertain',reason:'reconciliation'});
  } finally {
    try {
      if (terminal.has(progress.phase)||progress.phase==='uncertain') {
        const key=updateResultId(id,progress.phase);
        const notices=progress.notices??{};
        const noticeRoute=resolveUpdateNoticeRoute(options,request.route)??request.route;
        if (deferTerminalDelivery&&terminal.has(progress.phase)) {
          if (!notices[key]||notices[key].state==='pending') {
            notices[key]={id:key,route:noticeRoute,text:resultText(request,progress),state:'handover'};
            save({notices,completedAt:progress.completedAt??now()});
          }
        } else if (delivery) {
          notices[key]??={id:key,route:noticeRoute,text:resultText(request,progress),state:'pending'};
          if (shouldDeferWorkerNotice(options,request,progress,now,isQuietHours)) {
            notices[key]={...notices[key],deferQuietHours:true};
            save({notices});
          } else {
            await deliverIntent({outbox:notices},key,delivery,()=>save({notices}));
          }
        }
      }
    } catch { /* The durable receipt determines whether a repeat is allowed. */ }
    finally {unlock();}
  }
  return progress;
}

export async function executePluginUpdate(options,id,dependencies={}) {
  const files=updateFiles(options),request=readState(files.request,null);
  if(request?.id!==id||request.instanceId!==options.instanceId)return;
  const existing=readState(updateProgress(options,id),null);
  if(existing?.phase==='scheduled')return existing;
  if(!request.plan)return executeSinglePluginUpdate(options,id,dependencies,request);
  mkdirSync(files.directory,{recursive:true,mode:0o700});
  const unlock=lease(join(files.directory,'worker.sqlite'));
  if(!unlock)return;
  let progress;
  try {
    const nowFn=dependencies.now??Date.now;
    const currentParent=readState(updateProgress(options,id),null);
    if(terminal.has(currentParent?.phase))return currentParent;
    if(!request.cancelRequestedAt && (!currentParent || currentParent.phase==='queued') && !resolveDeliveryTarget(options,{origin:request.route}).ok) {
      progress={...(currentParent??{cursor:0}),phase:'failed',reason:'preflight',completedAt:nowFn(),updatedAt:nowFn()};
      writeState(updateProgress(options,id),progress);
    } else {
      const host=dependencies.host??connectUpdateHost(options);
      progress=await runPluginUpdatePlan(options,request,{
        host,
        readProgress:jobId=>readState(updateProgress(options,jobId),null),
        writeProgress:(jobId,value)=>writeState(updateProgress(options,jobId),value),
        isCurrentWorker:dependencies.isCurrentWorker??(entry=>isInstalledUpdateWorker(entry,fileURLToPath(import.meta.url))),
        runStep:child=>executeSinglePluginUpdate(options,child.id,{...dependencies,host,delivery:undefined,deferTerminalDelivery:false},child,true),
      });
    }
    if(terminal.has(progress.phase)&&progress.completedAt===undefined) {
      progress={...progress,completedAt:nowFn(),updatedAt:nowFn()};
      writeState(updateProgress(options,id),progress);
    }
    if(terminal.has(progress.phase)||progress.phase==='uncertain') {
      const key=updateResultId(id,progress.phase),notices=progress.notices??{};
      const noticeRoute=resolveUpdateNoticeRoute(options,request.route)??request.route;
      if(dependencies.deferTerminalDelivery&&terminal.has(progress.phase)) {
        if(!notices[key]||notices[key].state==='pending') {
          notices[key]={id:key,route:noticeRoute,text:resultText(request,progress),state:'handover'};
          progress={...progress,notices,completedAt:progress.completedAt??nowFn(),updatedAt:nowFn()};
          writeState(updateProgress(options,id),progress);
        }
      } else if(dependencies.delivery) {
        notices[key]??={id:key,route:noticeRoute,text:resultText(request,progress),state:'pending'};
        if (shouldDeferWorkerNotice(options,request,progress,nowFn,dependencies.isQuietHours)) {
          notices[key]={...notices[key],deferQuietHours:true};
          progress={...progress,notices,updatedAt:nowFn()};
          writeState(updateProgress(options,id),progress);
        } else {
          await deliverIntent({outbox:notices},key,dependencies.delivery,()=>{
            progress={...progress,notices,updatedAt:nowFn()};
            writeState(updateProgress(options,id),progress);
          });
        }
      }
    }
    return progress;
  }finally{unlock();}
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [, , configPath, id]=process.argv;
  const load=()=>readState(resolve(configPath),null);
  const options=load(), request=readState(updateFiles(options).request,null);
  if(request?.id===id){
    const deadline=Date.now()+660000;
    while(true){
      await executePluginUpdate(load(),id,{delivery:liveResultDelivery(load,request),deferTerminalDelivery:true});
      const current=readState(updateFiles(options).request,null);if(current?.id!==id)break;
      const parent=readState(updateProgress(options,id),null),child=parent?.activeStep
        ?readState(updateProgress(options,parent.activeStep.id),null):parent;
      if(child?.phase!=='platform-updating'||Date.now()>=deadline)break;
      await delay(2000);
    }
  }
}
