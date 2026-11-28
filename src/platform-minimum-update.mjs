import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {promisify} from 'node:util';
import {comparePluginVersions,validateUpdatePrerequisites} from './plugin-release.mjs';
import {hash} from './routing.mjs';

const exec=promisify(execFile),active=new Set(['accepted','running','draining','switching','verifying','rolling_back']);
export const minimumUpdateFeature='platform-minimum-v1';
export function platformRequirement(release){return validateUpdatePrerequisites(release.prerequisites)?.clawchatIntegration;}
const validVersion=v=>{try{return typeof v==='string'&&comparePluginVersions(v,v)===0;}catch{return false;}};
export function runningPlatform(status){
 const running=status?.running,health=running?.health;
 if(!validVersion(running?.version)||!running.id||status.selected?.id!==running.id||!health?.ready||!health.connected||health.draining||!health.identity||active.has(status.job?.status))return null;
 return {version:running.version,id:running.id,identity:health.identity};
}
export function platformScope(plan){
 return {minimumVersion:plan.minimumVersion,targetVersion:plan.targetVersion,targetId:plan.targetId,sha256:plan.sha256};
}
export const platformScopeKey=plan=>hash(platformScope(plan));
function commandOptions(options,timeout){return {cwd:options.cwd,encoding:'utf8',timeout,maxBuffer:1024*1024,
 env:{...process.env,WHALENEST_SOURCE_INSTANCE:'',BUN_OPTIONS:''}};}
function executable(options){const bin=options.pluginUpdates?.connectorExecutable??'/usr/local/bin/clawchat-dsh';assert.ok(isAbsolute(bin),'Official update executable must be absolute');return bin;}
function preparePlan(requirement,status,checked){
 const running=runningPlatform(status),release=checked?.release,artifact=release?.artifact;
 assert.ok(running,'Official platform is not ready');
 assert.ok(['current','update_available'].includes(checked?.status)&&release?.runtime==='deepseek-harness'&&release.plugin==='clawchat-connect','No compatible official platform release');
 assert.equal(release.version,requirement.upgradeVersion,'Official upgrade target changed');
 assert.ok(release.platform===undefined||release.platform==='linux-amd64','Unexpected official platform target');
 assert.match(artifact?.sha256??'',/^[a-f0-9]{64}$/,'Official artifact checksum missing');
 assert.ok(Number.isSafeInteger(artifact.bytes)&&artifact.bytes>0,'Official artifact size missing');
 assert.ok(comparePluginVersions(release.version,running.version)>0,'Never downgrade the platform');
 return {schema:1,minimumVersion:requirement.minimumVersion,targetVersion:release.version,targetId:release.version+'-'+artifact.sha256,sha256:artifact.sha256,
  before:{id:running.id,version:running.version,identity:running.identity,jobId:status.job?.id??null}};
}

/** Fixed official CLI, official catalog and official deferred installer only.
 * No access to its store, private database, service scripts or trust keys. */
export function createPlatformUpdater(options,{run=exec}={}){
 const call=async(args,timeout)=>JSON.parse((await run(executable(options),['plugin',...args],commandOptions(options,timeout))).stdout);
 return {status:()=>call(['status'],15000),
  async prepare(requirement,status){return preparePlan(requirement,status,await call(['check','--version',requirement.upgradeVersion],30000));},
  submit:plan=>call(['upgrade','--version',plan.targetVersion,'--defer'],120000),
 };
}

/** Purely reads. Missing requirements never instantiate/call the platform. */
export async function inspectPlatformMinimum(release,{platform,options}={}){
 const requirement=platformRequirement(release);if(!requirement)return {state:'not-required'};
 try{
  platform??=createPlatformUpdater(options);
  const status=await platform.status(),running=runningPlatform(status);
  if(!running)return {state:'unavailable',minimumVersion:requirement.minimumVersion,reason:'platform-not-ready'};
  if(comparePluginVersions(running.version,requirement.minimumVersion)>=0)return {state:'satisfied',minimumVersion:requirement.minimumVersion,current:running.version};
  const plan=await platform.prepare(requirement,status);
  assert.equal(plan.minimumVersion,requirement.minimumVersion);assert.equal(plan.targetVersion,requirement.upgradeVersion);
  return {state:'upgrade-required',current:running.version,minimumVersion:requirement.minimumVersion,plan};
 }catch{return {state:'unavailable',minimumVersion:requirement.minimumVersion,reason:'platform-required-release-unavailable'};}
}

export function assertPlatformMinimumSync(options,release,{run=execFileSync}={}){
 const requirement=platformRequirement(release);if(!requirement)return;
 const status=JSON.parse(run(executable(options),['plugin','status'],commandOptions(options,15000))),running=runningPlatform(status);
 assert.ok(running&&comparePluginVersions(running.version,requirement.minimumVersion)>=0,
  'Official platform must actually run at least '+requirement.minimumVersion+'; use an explicitly confirmed joint update before installation');
}

/** One durable, single-attempt platform operation. The caller owns the update
 * lease and persists save() before every possible external mutation. */
export async function advancePlatformMinimum(options,request,{platform,record,save,identity,installed,now=Date.now,cancelled=()=>request.cancelRequestedAt}={}){
 const requirement=platformRequirement(request.release);if(!requirement)return {state:'ready',skipped:true};
 platform??=createPlatformUpdater(options);
 const persist=async fields=>{record={...(record??{}),...fields,updatedAt:now()};await save(record);};
 if(record?.state==='done'){
  try{const running=runningPlatform(await platform.status());
   if(running?.identity===record.plan.before.identity&&comparePluginVersions(running.version,requirement.minimumVersion)>=0){
    const binding=await identity();if(!binding?.idle)return {state:'pending',reason:'platform-runtime-restoring'};
    assert.equal(binding.key,record.bindingKey);const selected=installed();
    assert.deepEqual({version:selected.version,integrity:selected.integrity,source:selected.source},record.beforeWhale);
    return cancelled()?{state:'cancelled'}:{state:'ready',version:running.version};
   }
  }catch{}
  return {state:'unavailable',reason:'platform-changed-after-update'};
 }
 if(record?.state==='failed')return {state:'failed',reason:record.reason};
 if(!record||record.state==='awaiting-consent'){
  const inspection=await inspectPlatformMinimum(request.release,{platform,options});
  if(inspection.state==='satisfied')return {state:'ready',skipped:true,version:inspection.current};
  if(inspection.state==='unavailable')return {state:'unavailable',reason:inspection.reason};
  const plan=inspection.plan;
  const authorization=request.authorization;
  const allowed=authorization?.schema===1&&authorization.release===request.release.version&&authorization.sha256===request.release.sha256
   &&authorization.scope===hash([options.instanceId,request.route])&&authorization.accountId===plan.before.identity
   &&authorization.platform?.some(scope=>hash(scope)===platformScopeKey(plan));
  if(!allowed){await persist({state:'awaiting-consent',plan});return {state:'awaiting-consent',plan};}
  if(cancelled())return {state:'cancelled'};
  const binding=await identity();if(!binding?.idle)return {state:'pending',reason:'platform-update-busy'};
  assert.equal(binding.key,authorization.bindingKey,'Original authorized binding changed');
  assert.ok(!binding.accountId||binding.accountId===plan.before.identity,'Original platform account changed');
  const selected=installed();
  const beforeWhale={version:selected.version,integrity:selected.integrity,source:selected.source};
  // Recheck the exact official catalog and original running selection before
  // writing the submission intent. No network read can enlarge consent.
  const status=await platform.status(),running=runningPlatform(status);
  if(!running)return {state:'pending',reason:'platform-not-ready'};
  if(running.identity!==plan.before.identity)return {state:'unavailable',reason:'platform-identity-changed'};
  if(comparePluginVersions(running.version,requirement.minimumVersion)>=0)return {state:'ready',skipped:true,version:running.version};
  if(running.id!==plan.before.id)return {state:'unavailable',reason:'platform-selection-changed'};
  const checked=await platform.prepare(requirement,status);
  if(platformScopeKey(checked)!==platformScopeKey(plan)){await persist({state:'awaiting-consent',plan:checked});return {state:'awaiting-consent',plan:checked};}
  if(cancelled())return {state:'cancelled'};
  await persist({state:'submitting',plan,beforeWhale,bindingKey:binding.key,startedAt:now(),deadlineAt:now()+600000});
  try{
   const ack=await platform.submit(plan);
   if(ack?.status==='current')await persist({state:'observing',ack:'current'});
   else if(ack?.id&&ack.target===plan.targetId&&(!ack.identity||ack.identity===plan.before.identity))await persist({state:'observing',jobId:ack.id,ack:'accepted'});
   else await persist({state:'observing',ack:'unknown'});
  }catch{await persist({state:'observing',ack:'unknown'});}
 }
 // A crash while submitting is also unknown: never submit a second time.
 let status;try{status=await platform.status();}catch{return {state:now()>record.deadlineAt?'unknown':'pending',reason:'platform-status-unavailable'};}
 const plan=record.plan,job=status.job;
 if(!record.jobId&&record.ack!=='current')return {state:'unknown',reason:'platform-submission-unconfirmed'};
 if(record.jobId&&(job?.id!==record.jobId||job.target!==plan.targetId))return {state:'unknown',reason:'platform-operation-changed'};
 if(record.jobId&&['failed','interrupted'].includes(job.status)){
  await persist({state:'failed',reason:job.recoveryRequired?'platform-recovery-required':'platform-update-failed'});
  return {state:'failed',reason:record.reason};
 }
 if(active.has(job?.status)||!runningPlatform(status))return {state:now()>record.deadlineAt?'unknown':'pending',reason:now()>record.deadlineAt?'platform-update-timeout':'platform-updating'};
 const running=runningPlatform(status);
 if(running.identity!==plan.before.identity)return {state:'unknown',reason:'platform-identity-changed'};
 if(running.id!==plan.targetId||comparePluginVersions(running.version,requirement.minimumVersion)<0)return {state:'unknown',reason:'platform-result-unconfirmed'};
 const binding=await identity();if(!binding?.idle)return {state:'pending',reason:'platform-runtime-restoring'};
 assert.equal(binding.key,record.bindingKey,'Original binding changed during platform update');
 const selected=installed();assert.deepEqual({version:selected.version,integrity:selected.integrity,source:selected.source},record.beforeWhale,'Another operator changed Whale Nest');
 await persist({state:'done',version:running.version,completedAt:now()});
 return cancelled()?{state:'cancelled'}:{state:'ready',version:running.version};
}
