import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { prepareRuntimeInput, mediaLimits } from './media.mjs';
import { createSpeechClient } from './speech.mjs';
import {qqManagementFallback} from './qq-management-message.mjs';
import {withRequiredCommands} from './reply-notice.mjs';
import { startRuntimeVoiceSession } from './platform-voice-liveware.mjs';
import {beginStartup,observeCoreBinding,startupFile} from './startup-state.mjs';
import {requireCurrentInstanceBinding} from './instance-binding.mjs';
import { fastVoiceModel } from './voice-model.mjs';
import {createReplyDelivery} from './reply-delivery.mjs';
import {registerInstallation} from './platform-client.mjs';
import {recoverBindingTransition} from './binding-transition.mjs';
import {prepareFirstBinding} from './first-binding.mjs';
import {syncGreeting} from './greeting.mjs';
import {readState} from './state.mjs';
import {workspaceInstructionsSource,planWorkspaceInstructions,applyWorkspaceInstructions} from './workspace-instructions.mjs';
import {startManagedServicesWorker} from './managed-services-worker.mjs';
import {prepareConnectorStartup} from './connector-startup.mjs';
import {recoverLease,sdkProcesses} from './recovery.mjs';
import {recordProcessBootEvent} from './telemetry.mjs';

const DEFAULT_VOICE_RETRY_DELAYS = [1000, 2000, 4000];
const COLD_START_MANAGED_SERVICES_DELAY_MS = 5000;

const managedWorkerHandles = new Set();
let managedWorkerHooksRegistered = false;

function releaseManagedWorkers() {
  const handles = [...managedWorkerHandles];
  managedWorkerHandles.clear();
  for (const handle of handles) {
    void Promise.resolve(handle.release?.()).catch(() => {});
  }
}

function trackManagedWorker(handle) {
  if (!handle?.release) return;
  managedWorkerHandles.add(handle);
  handle.stopped?.then?.(() => managedWorkerHandles.delete(handle), () => managedWorkerHandles.delete(handle));
  if (!managedWorkerHooksRegistered) {
    managedWorkerHooksRegistered = true;
    process.once('beforeExit', releaseManagedWorkers);
    process.once('SIGTERM', releaseManagedWorkers);
    process.once('SIGINT', releaseManagedWorkers);
  }
}

/** Idempotent in-Core bootstrap replacing the legacy serve-media.mjs wrapper.
 * Runs only under official Connect Core service exec when instance.json exists. */
export async function bootstrapInCore(context, installation, {
  startManagedServices = startManagedServicesWorker,
  argv = process.argv,
  processRoot = '/proc',
} = {}) {
  if (!argv.includes('service') || !argv.includes('exec')) return null;
  const instancePath = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'companion/aurabot-v1/instance.json');
  if (!existsSync(instancePath)) return null;

  process.env.WHALENEST_CORE_EPOCH ||= randomUUID();
  process.env.CLAWCHAT_PRESERVE_PUBLICATIONS_ON_SHUTDOWN ||= '1';
  process.env.WHALENEST_NODE_EXECUTABLE ||= (process.versions.bun ? '/usr/local/bin/node' : process.execPath);

  let instance;
  try {
    instance = recoverBindingTransition(instancePath);
  } catch (error) {
    console.error('[whalenest-init] binding transition recovery failed:', error?.message ?? error);
    instance = JSON.parse(readFileSync(instancePath, 'utf8'));
  }

  if (Number.isSafeInteger(context?.activationGeneration)
    && (installation || existsSync(join(instance.dataDir, 'installation.json')))) {
    registerInstallation(instance, context, installation);
  }

  const existingCore = readState(startupFile(instance, 'binding-core'), null);
  if (!(existingCore?.coreEpoch === process.env.WHALENEST_CORE_EPOCH
    && existingCore?.state === 'prepared'
    && existingCore?.pid === process.pid)) {
    beginStartup(instance);
  }

  try {
    prepareFirstBinding(instance, instancePath);
    console.error('[whalenest-greeting] ' + syncGreeting(instance).state);
  } catch (error) {
    if (error?.code === 'FIRST_BINDING_PENDING') {
      syncGreeting(instance, undefined, { hold: true });
      console.error('[whalenest-init] ' + error.code);
    } else {
      console.error('[whalenest-init] first-binding preparation failed:', error?.message ?? error);
    }
  }

  if (instance?.home && instance?.dataDir) {
    const profileFile = join(instance.home, 'profiles/sdk/cordis.patch.yml');
    let recoveredLease = false;
    if (existsSync(profileFile)) {
      try {
        const prepared = prepareConnectorStartup(instance, { migrateProfile: true, processRoot });
        recoveredLease = Boolean(prepared.lease?.recovered);
        if (recoveredLease) {
          console.error('[whalenest-init] recovered stale runtime.lock');
        }
      } catch (error) {
        console.error('[whalenest-init] connector startup recovery skipped:', error?.message ?? error);
      }
    }
    if (!recoveredLease && existsSync(join(instance.dataDir, 'runtime.lock'))) {
      try {
        if (sdkProcesses(instance.home, processRoot).length === 0) {
          recoverLease(instance);
          console.error('[whalenest-init] recovered stale runtime.lock');
        }
      } catch (error) {
        console.error('[whalenest-init] stale runtime.lock recovery skipped:', error?.message ?? error);
      }
    }
  }

  try {
    const source = workspaceInstructionsSource(installation?.root ? { installedRoot: installation.root } : undefined);
    if (source) {
      const plan = planWorkspaceInstructions(instance, source);
      if (plan.changed) applyWorkspaceInstructions(plan);
    }
  } catch (error) {
    console.error('[whalenest-instructions] sync skipped:', error?.message ?? error);
  }

  if (startManagedServices) {
    try {
      const coldStart = Boolean(instance?.dataDir)
        && (!existsSync(join(instance.dataDir, 'runtime.json'))
          || !existsSync(join(instance.dataDir, 'expressions/seed.json')));
      const handle = coldStart
        ? await startManagedServices(instancePath, { initialReconcileDelayMs: COLD_START_MANAGED_SERVICES_DELAY_MS })
        : await startManagedServices(instancePath);
      trackManagedWorker(handle);
    } catch (error) {
      console.error('[whalenest-managed-services] worker start failed:', error?.message ?? error);
    }
  }

  return { instancePath, coreEpoch: process.env.WHALENEST_CORE_EPOCH };
}

function adaptImages(input, models) {
  if (!input.media?.length) return input;
  const model = input.model ? models.find(m => m.selection?.provider === input.model.provider && m.selection?.model === input.model.model)
    : models.find(m => m.isDefault) ?? (models.length === 1 ? models[0] : undefined);
  const capability = model?.turnSubmissionCapability?.attachments;
  const matches = (mime, pattern) => pattern === '*/*' || mime === pattern || pattern.endsWith('/*') && mime?.startsWith(pattern.slice(0, -1));
  const compatible = model?.inputModalities?.includes('image') && capability?.allowedKinds?.includes('image')
    && (capability.maxCount === undefined || input.media.length <= capability.maxCount)
    && input.media.every(m => capability.allowedMediaTypes.some(pattern => matches(m.mime, pattern))
      && (capability.maxBytesEach === undefined || m.size <= capability.maxBytesEach))
    && (capability.maxBytesTotal === undefined || input.media.reduce((n, m) => n + m.size, 0) <= capability.maxBytesTotal);
  return compatible ? input : { ...input, media: [], prompt: input.prompt + '\n\n当前模型的图片输入能力或格式、大小限制不满足本次附件；图片已接收并保存，但不能判断画面内容。请明确告知用户，不要编造图片内容。' };
}

/** Wrap only the public Runtime Adapter interface. Core continues to own the
 * same transport, account connection, input acknowledgement and session lifecycle.
 */
export function extendRuntimeEntry(base,{
  replyDeliveryFactory=createReplyDelivery,
  installation,
  startManagedServices=startManagedServicesWorker,
  argv,
  processRoot,
  startVoiceSession:startVoiceSessionImpl=startRuntimeVoiceSession,
  voiceSessionRetryDelays=DEFAULT_VOICE_RETRY_DELAYS,
}={}) {
  return {
    async activate(context) {
      await bootstrapInCore(context,installation,{startManagedServices,argv:argv??process.argv,processRoot});
      const providers = context.hostCapabilities;
      const runtime = providers.get('runtime-provider');
      return await base.activate({ ...context, hostCapabilities: {
        get(id) {
          // The reviewed baseline also offers DSH Web. This plugin exposes only runtime adaptation.
          if (id === 'managed-web-app-provider') return { interfaceVersion: '1', register() {} };
          if (id !== 'runtime-provider') return providers.get(id);
          return { ...runtime, register(provider) {
            runtime.register({ ...provider, create(configuration, instance) {
              const adapter = provider.create(configuration, instance);
              const readOptions = () => {
                const home = configuration.homePath || process.env.DSH_HOME || join(homedir(), '.dsh');
                return JSON.parse(readFileSync(join(home, 'companion/aurabot-v1/instance.json'), 'utf8'));
              };
              const optionalOptions = () => {
                try { return readOptions(); } catch { return {}; }
              };
              let voiceSession, voiceRoute, voiceRetryTimer, voiceGeneration=0, closing=false;
              function clearVoiceRetry() {
                if (voiceRetryTimer) {
                  clearTimeout(voiceRetryTimer);
                  voiceRetryTimer=undefined;
                }
              }
              function startVoiceSession(options = optionalOptions(), attempt = 0) {
                if (closing || voiceSession || adapter.directVoiceBridge?.() || !options.realtime?.enabled || options.realtime?.sessionEnabled===false || !options.clawchat?.route) return;
                if (attempt===0) {
                  clearVoiceRetry();
                  voiceGeneration++;
                }
                const generation=voiceGeneration;
                voiceRoute=JSON.stringify(options.clawchat.route);
                const pending = Promise.resolve().then(() => startVoiceSessionImpl(options, {
                  withCallSession:(...args)=>adapter.withCallSession(...args),
                  listModels:()=>adapter.listModels?.()??[],
                })).then(async session=>{
                  if (closing || generation!==voiceGeneration) {
                    try { await session?.close?.(); } catch {}
                    return null;
                  }
                  return session;
                }).catch(error=>{
                  console.error('[whalenest-call] session endpoint unavailable: '+(error?.message??error));
                  if (voiceSession===pending) voiceSession=undefined;
                  if (!closing && generation===voiceGeneration && attempt<voiceSessionRetryDelays.length) {
                    const delayMs=voiceSessionRetryDelays[attempt];
                    clearVoiceRetry();
                    voiceRetryTimer=setTimeout(()=>{
                      voiceRetryTimer=undefined;
                      if (closing || generation!==voiceGeneration || voiceSession) return;
                      const latest=optionalOptions();
                      startVoiceSession(latest?.realtime ? latest : options, attempt+1);
                    }, delayMs);
                    voiceRetryTimer.unref?.();
                  } else if (!closing && generation===voiceGeneration) {
                    recordProcessBootEvent(options?.dataDir, options, 'voice_call_fail');
                  }
                  return null;
                });
                voiceSession = pending;
              }
              // The adapter's preparation starts and verifies the SDK first.
              // Never capture a copied route before that preparation completes.
              return new Proxy(adapter, { get(target, key) {
                if(key==='close')return async()=>{
                  closing=true;
                  voiceGeneration++;
                  clearVoiceRetry();
                  try { await (await voiceSession)?.close(); }
                  finally { await target.close?.(); }
                };
                if(key==='prepare'&&typeof target.prepare==='function')return async(...args)=>{
                  let result;
                  try{
                    result=await target.prepare(...args);
                    let options;try{options=readOptions();}catch(error){if(error.code==='ENOENT')return result;throw error;}
                    requireCurrentInstanceBinding(options);
                    if(voiceSession&&voiceRoute!==JSON.stringify(options.clawchat?.route)){
                      voiceGeneration++;
                      clearVoiceRetry();
                      await (await voiceSession)?.close();voiceSession=undefined;
                    }
                    startVoiceSession(options);
                    observeCoreBinding(options);
                    return result;
                  }catch(error){
                    if(error?.code!=='FIRST_BINDING_PENDING'&&error?.code!=='BUSINESS_INITIALIZATION_FAILED'){
                      const opts=optionalOptions();
                      recordProcessBootEvent(opts?.dataDir, opts, 'boot_fail');
                    }
                    throw error;
                  }
                };
                if (key === 'listModels' && typeof target.listModels === 'function') return async (...args) => {
                  const models = await target.listModels(...args), limits = mediaLimits(optionalOptions());
                  return models.filter(model=>model.selection?.provider!==fastVoiceModel.provider).map(model => ({ ...model, turnSubmissionCapability: {
                    prompt: { ...model.turnSubmissionCapability?.prompt, allowed: true, required: false },
                    attachments: { allowedKinds: ['image','audio','file','video'], allowedMediaTypes: ['*/*'], ...limits },
                  } }));
                };
                if (key === 'start') return async startContext => {
                  const session = await target.start(startContext);
                  let expressing=false,cancelled=false,inVoiceCall=false,activeInputId,pendingSticker,replyController;
                  const voiceMode=typeof session.voiceMode==='function'
                    ? Object.assign(async(enabled,...rest)=>{const result=await session.voiceMode(enabled,...rest);inVoiceCall=Boolean(enabled);return result;},
                      session.voiceMode.acceptsPlayback?{acceptsPlayback:true}:{})
                    : session.voiceMode;
                  const native = {
                    prepareVoice: session.prepareVoice,
                    voiceMode,
                    voicePlayback: session.voicePlayback,
                    async finishPendingSticker(inputId) {
                      if(!pendingSticker||pendingSticker!==inputId||cancelled)return;
                      pendingSticker=undefined;
                      expressing=true;
                      try { await session.expressReply({inputId,afterReply:true}); }
                      finally { expressing=false; }
                    },
                    async *prompt(input) {
                      cancelled=false;pendingSticker=undefined;
                      activeInputId=input.turnId;
                      const options = readOptions();
                      assert.equal(startContext.bindingId, options.clawchat.route.account, '未经验证的账号来源');
                      assert.equal(startContext.chatId, options.clawchat.route.conversation, '未经验证的会话来源');
                      const prepared = await prepareRuntimeInput(input, startContext, options, createSpeechClient(options));
                      if(prepared.metadata?.whalenestSource==='realtime-call'||prepared.metadata?.origin==='client'){
                        yield* session.prompt(prepared);
                        return;
                      }
                      let models = [];
                      if (prepared.media?.length) {
                        try { models = await target.listModels?.() ?? []; } catch { /* Unverified vision stays disabled. */ }
                      }
                      const enabled=options.expressions?.enabled===true&&Boolean(input.turnId)&&!input.command;
                      const held=new Map();let streamed=false,qqManaged=false,qqResult,qqResultSeq,lastItem=-1;
                      for await(const activity of session.prompt(adaptImages(prepared, models))) {
                        if(activity.kind==='user'){qqManaged=false;qqResult=undefined;qqResultSeq=undefined;lastItem=-1;}
                        const [turn,item]=String(activity.position).split('.').map(Number);
                        if(Number.isInteger(item))lastItem=Math.max(lastItem,item);
                        if(activity.kind==='tool'&&activity.data?.name==='companion_qq') {
                          qqManaged=true;held.clear();
                          if(activity.data.nativeType==='tool/result') {
                            try{qqResult=JSON.parse(activity.text);qqResultSeq=activity.data.nativeSeq;}catch{qqResult=undefined;}
                            // Replay the displayed text of already completed, older turns.
                            if(activity.source!=='live'&&!qqResult?.action&&typeof qqResult?.userMessage!=='string')qqManaged=false;
                          }
                        }
                        if(activity.kind==='assistant'&&qqManaged) {
                          const finalSeq=activity.data?.nativeSeq;
                          const currentAnswer=!Number.isInteger(qqResultSeq)||!Number.isInteger(finalSeq)||finalSeq>qqResultSeq;
                          if(activity.data?.outputKind==='final'&&(!qqResult?.action||activity.text?.trim()&&currentAnswer)) {
                            held.clear();
                            const previousText = activity.source!=='live' && !qqResult?.action
                              ? qqResult?.userMessage : undefined;
                            yield {...activity,text:previousText??withRequiredCommands(activity.text??'',qqResult?.verificationText,qqResult?.confirmationRequired),data:{...activity.data,qqManagement:true}};
                            qqManaged=false;qqResult=undefined;
                          }
                          continue;
                        }
                        if(activity.kind==='turn'&&activity.data?.nativeType==='turn/end') {
                          if(qqManaged&&qqResult?.action&&!cancelled&&activity.state!=='cancelled'&&Number.isInteger(turn)) {
                            const text=withRequiredCommands(qqManagementFallback(qqResult),qqResult.verificationText,qqResult.confirmationRequired);
                            yield {...activity,id:activity.id+':qq-result',position:turn+'.'+(lastItem+1),kind:'assistant',text,state:'complete',
                              data:{...activity.data,outputKind:'final',qqManagement:true,qqFallback:true}};
                          }
                          qqManaged=false;qqResult=undefined;
                        }
                        if(!enabled||activity.kind!=='assistant'||activity.source!=='live'){yield activity;continue;}
                        if(activity.data?.outputKind!=='final') {
                          if(streamed){yield activity;continue;}
                          held.set(activity.id,activity);
                          if(activity.text.length>(options.expressions?.voiceMaxChars??80)) {
                            for(const item of held.values())yield item;held.clear();streamed=true;
                          }
                          continue;
                        }
                        let expression;
                        if(!cancelled&&session.expressReply) {
                          expressing=true;
                          try{expression=await session.expressReply({inputId:input.turnId,allowVoice:!streamed});}catch{ /* Media failure retains the native text. */ }
                          finally{expressing=false;}
                        }
                        if(expression?.stickerPending)pendingSticker=input.turnId;
                        for(const [id,item]of held)if(id!==activity.id)yield item;
                        held.clear();
                        yield {...activity,text:expression?.replacementText??activity.text,
                          data:{...activity.data,...(expression?.voice?{expression:{voice:expression.voice}}:{})}};
                      }
                      for(const item of held.values())yield item;
                    },
                    close: async () => {cancelled=true;replyController?.abort();if(expressing)await session.cancelExpression?.({inputId:activeInputId});return session.close();},
                    ...(session.cancel ? { cancel: async () => {cancelled=true;if(replyController){replyController.abort();return true;}if(expressing){await session.cancelExpression?.({inputId:activeInputId});return true;}return session.cancel();} } : {}),
                  };
                  // The dependent send is coordinated inside our provider,
                  // using public tools. Core receives only public Activity
                  // projections and never needs an after-reply extension.
                  const {finishPendingSticker:finishSticker,...delegated}=native;
                  return {...delegated,async *prompt(input){
                    const visible=new Map();
                    for await(const activity of native.prompt(input)){
                      if(activity.data?.requiredControl!==true)visible.set(activity.id,activity);
                      const isFinalLive=activity.kind==='assistant'&&activity.data?.outputKind==='final'&&activity.source==='live';
                      const wantsStickerDelivery=pendingSticker===input.turnId&&activity.kind==='assistant'&&activity.data?.outputKind==='final';
                      const wantsBubbleSplit=!wantsStickerDelivery&&isFinalLive&&!cancelled&&!inVoiceCall&&Boolean(input.turnId)&&!input.command
                        &&input.metadata?.origin!=='client'&&input.outputPolicy?.mode!=='client-full'&&input.metadata?.whalenestSource!=='realtime-call'
                        &&!activity.data?.expression?.voice&&!activity.data?.qqManagement
                        &&typeof activity.text==='string'&&activity.text.includes('\n');
                      if(wantsStickerDelivery||wantsBubbleSplit){
                        const options=readOptions(),coordinator=replyDeliveryFactory(options,options.clawchat.route);
                        let plan;
                        try{
                          plan=wantsStickerDelivery
                            ? await coordinator.prepare([...visible.values()],input,startContext.sessionId)
                            : await coordinator.prepare([...visible.values()],input,startContext.sessionId,{onlyWhenSplit:true});
                        }catch{/* Keep the ordinary Core reply on a preparation failure. */}
                        if(plan){
                          // Core buffers ordinary outputs until prompt ends.
                          // Updating each original ID to projection-only removes
                          // its buffered external effect while keeping history.
                          for(const original of plan.events)yield {...original,data:{...original.data,deliveryDisposition:'projection-only'}};
                          replyController=new AbortController();let receipt;
                          try{receipt=await coordinator.send(plan,{signal:replyController.signal,isCurrent:()=>!cancelled});}
                          finally{replyController=undefined;}
                          if(wantsStickerDelivery){
                            if(receipt.state==='confirmed'&&receipt.followUpAllowed!==false&&!cancelled)await finishSticker(input.turnId);
                            else pendingSticker=undefined;
                          }
                          continue;
                        }
                        if(wantsStickerDelivery)pendingSticker=undefined;
                      }
                      yield activity;
                    }
                  }};
                };
                const value = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
              } });
            } });
          } };
        },
      } });
    },
  };
}
