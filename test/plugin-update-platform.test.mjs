import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPluginUpdates} from '../src/plugin-updates.mjs';
import {executePluginUpdate,updateFiles,updateProgress} from '../src/plugin-update-worker.mjs';
import {writeState,readState} from '../src/state.mjs';
import {createPlatformUpdater,inspectPlatformMinimum,advancePlatformMinimum,platformScope,runningPlatform} from '../src/platform-minimum-update.mjs';
import {hash} from '../src/routing.mjs';

const repo='platform-fixture/releases',integrity='sha256-'+Buffer.alloc(32).toString('base64');
const native=v=>({selected:{id:v+'-'+'a'.repeat(64),version:v},running:{id:v+'-'+'a'.repeat(64),version:v,health:{ready:true,connected:true,identity:'bot'}}});
async function fixture(t,{minimum=true,version='0.2.26',mode='ok'}={}){
 const dir=await mkdtemp(join(tmpdir(),'whalenest-joint-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const route={channel:'clawchat',kind:'private',account:'dsh',conversation:'private',sender:'owner'},options={instanceId:'fixture',dataDir:dir,cwd:dir,owners:[route],clawchat:{route,delivery:{connectBin:'/bin/false',configPath:join(dir,'config.json')}},pluginUpdates:{repository:repo}};
 const release={repository:repo,version:'1.0.1',tag:'v1.0.1',sha256:'b'.repeat(64),compatibility:{dataSchema:1},notes:'',...(minimum?{prerequisites:{clawchatIntegration:{minimumVersion:'0.2.27',upgradeVersion:'0.2.27'}}}:{})};
 const old={status:'active',version:'1.0.0',target:'linux-x64',integrity,source:{type:'local',path:'/old'},activationGeneration:1};
 const state={installed:old,native:native(version),available:true,data:'old user data'},effects=[];
 const host={installed:()=>state.installed,identity:async()=>state.available?{key:'binding',accountId:'bot',idle:true}:null,versions:async()=>({dataSchema:1}),
 async change(action){effects.push('whale:'+action);if(action==='select'){state.installed={...old,activationGeneration:4};state.available=true;return true;}
 state.installed={...old,version:release.version,source:{type:'github',repository:repo,release:release.tag},activationGeneration:3,retainedVersions:[old]};
 if(mode==='unhealthy'){state.available=false;state.installed.status='error';state.data+=' plus new data';return false;}return true;}};
 const platform={status:async()=>structuredClone(state.native),prepare:async(r,s)=>{effects.push('catalog');return {schema:1,minimumVersion:r.minimumVersion,targetVersion:r.upgradeVersion,targetId:r.upgradeVersion+'-'+'a'.repeat(64),sha256:'a'.repeat(64),before:{id:s.running.id,version:s.running.version,identity:'bot',jobId:s.job?.id??null}};},
 async submit(p){effects.push('platform:upgrade');state.native.job={id:'official',target:p.targetId,status:'running'};return {...state.native.job,identity:'bot'};}};
 const discover=async()=>release,service=createPluginUpdates(options,'fixture',{host,platform,discover,connector:{check:async()=>({state:'current'})}});
 const invoke=()=>executePluginUpdate(options,readState(updateFiles(options).request).id,{host,platform,discover,wait:async()=>{},activate:async()=>({state:'ready'})});
 const complete=()=>{state.native={...native('0.2.27'),job:{id:'official',target:'0.2.27-'+'a'.repeat(64),status:'succeeded'}};state.installed={...old,activationGeneration:2};};
 const check=()=>service.perform(route,{action:'check'},'检查更新');
 const confirm=(joint=false)=>service.perform(route,{action:joint?'confirm_joint':'confirm',version:release.version},(joint?'确认联合更新 ':'确认更新 ')+release.version);
 return {dir,route,options,release,service,state,effects,host,platform,check,confirm,invoke,complete};
}
test('insufficient platform requires explicit joint consent and actually running target before the Whale switch',async t=>{
 const f=await fixture(t);const offer=await f.check();assert.equal(offer.needsConfirmation,true);assert.equal(offer.confirmAction,'confirm_joint');
 assert.match(offer.interruption,/1[-–]2\s*分钟/);assert.match(offer.interruption,/短暂延迟|重连/);assert.match(offer.interruption,/更新完.*告诉/);assert.doesNotMatch(offer.interruption,/切换中报错/);
 const rejected=await f.confirm();assert.equal(rejected.state,'confirmation-required');assert.equal(rejected.confirmAction,'confirm_joint');assert.equal(readState(updateFiles(f.options).request,null),null);
 const job=await f.service.perform(f.route,{action:'confirm_joint',version:'1.0.1'},'好的，一起升吧');
 assert.match(job.interruption,/1[-–]2\s*分钟/);assert.match(job.interruption,/更新完.*告诉/);
 assert.equal((await f.invoke()).phase,'platform-updating');assert.deepEqual(f.effects.filter(x=>x.includes(':')),['platform:upgrade']);
 await f.confirm(true);await f.invoke();assert.equal(f.effects.filter(x=>x==='platform:upgrade').length,1);
 f.complete();assert.equal((await f.invoke()).phase,'completed');assert.deepEqual(f.effects.filter(x=>x.includes(':')),['platform:upgrade','whale:replace']);
 assert.equal(readState(updateProgress(f.options,job.jobId)).platform.state,'done');
});
test('a higher platform or missing requirement skips platform catalog and upgrades',async t=>{
 for(const settings of [{version:'0.2.99'},{minimum:false}]){
  const f=await fixture(t,settings);await f.check();await f.confirm();assert.equal((await f.invoke()).phase,'completed');assert.deepEqual(f.effects,['whale:replace']);
 }
});
test('unavailable required release never stops or changes either installation',async t=>{
 const f=await fixture(t);f.platform.prepare=async()=>{throw Error('No 0.2.27');};const result=await f.check();assert.equal(result.updateReady,false);assert.equal(result.confirmAction,null);assert.equal(result.needsConfirmation,false);
 await assert.rejects(f.confirm(true),/unavailable/);assert.equal(readState(updateFiles(f.options).request,null),null);assert.deepEqual(f.effects,[]);
});
test('a legacy Whale-only task pauses and a later owner joint confirmation resumes it',async t=>{
 const f=await fixture(t);const id='a'.repeat(64);writeState(updateFiles(f.options).request,{id,instanceId:f.options.instanceId,route:f.route,release:f.release,confirmedAt:0});
 assert.equal((await f.invoke()).phase,'awaiting-platform-confirmation');assert.equal(f.effects.includes('platform:upgrade'),false);
 assert.equal((await f.service.perform(f.route,{action:'status'},'查看更新进度')).confirmAction,'confirm_joint');
 const resumed=await f.confirm(true);assert.match(resumed.interruption,/1[-–]2\s*分钟/);assert.match(resumed.interruption,/更新完.*告诉/);assert.equal((await f.invoke()).phase,'platform-updating');f.complete();assert.equal((await f.invoke()).phase,'completed');
});
test('cancellation before submission releases the task and accepted platform cancellation only stops the Whale step',async t=>{
 const a=await fixture(t);await a.check();const first=await a.confirm(true);
 assert.equal((await a.service.perform(a.route,{action:'cancel',version:'1.0.1'},'取消更新 1.0.1')).state,'cancel-requested');assert.equal((await a.invoke()).phase,'cancelled');assert.ok(!a.effects.includes('platform:upgrade'));
 const retry=await a.confirm(true);assert.notEqual(retry.jobId,first.jobId);
 const f=await fixture(t);await f.check();await f.confirm(true);await f.invoke();await f.service.perform(f.route,{action:'cancel',version:'1.0.1'},'取消更新 1.0.1');
 f.complete();assert.equal((await f.invoke()).phase,'cancelled');assert.equal(f.state.native.running.version,'0.2.27');assert.equal(f.effects.some(x=>x.startsWith('whale:')),false);
});
test('Whale failure after successful platform upgrade only rolls Whale back and retains new data',async t=>{
 const f=await fixture(t,{mode:'unhealthy'});await f.check();await f.confirm(true);await f.invoke();f.complete();
 assert.equal((await f.invoke()).phase,'rolled-back');assert.equal(f.state.native.running.version,'0.2.27');assert.equal(f.state.installed.version,'1.0.0');assert.equal(f.state.data,'old user data plus new data');
 assert.deepEqual(f.effects.filter(x=>x.includes(':')),['platform:upgrade','whale:replace','whale:select']);
});
test('slow advisory latest checks do not hold an unrelated update offer',async t=>{
 const f=await fixture(t,{minimum:false});let finish;
 const service=createPluginUpdates(f.options,'fixture',{host:f.host,discover:async()=>f.release,connector:{check:()=>new Promise(resolve=>{finish=resolve;})}});
 const start=Date.now();assert.equal((await service.perform(f.route,{action:'check'},'检查更新')).target,'1.0.1');assert.ok(Date.now()-start<2500);
 finish({state:'current',current:'0.2.26'});await new Promise(resolve=>setImmediate(resolve));assert.equal(readState(updateFiles(f.options).cache).connector.current,'0.2.26');
});

test('platform readiness is rechecked after release reads and a busy owner is bounded without mutation',async t=>{
 const f=await fixture(t,{version:'0.2.27'});await f.check();await f.confirm();let calls=0;
 const discover=async()=>{if(++calls===2)f.state.native.selected.id='foreign';return f.release;};
 const result=await executePluginUpdate(f.options,readState(updateFiles(f.options).request).id,{host:f.host,platform:f.platform,discover});
 assert.equal(result.phase,'failed');assert.equal(f.effects.some(x=>x.startsWith('whale:')),false);
 const g=await fixture(t);await g.check();await g.confirm(true);g.host.identity=async()=>({key:'binding',accountId:'bot',idle:false});
 let clock=100;const invoke=()=>executePluginUpdate(g.options,readState(updateFiles(g.options).request).id,{host:g.host,platform:g.platform,now:()=>clock});
 assert.equal((await invoke()).phase,'queued');clock+=900001;assert.equal((await invoke()).reason,'platform-update-busy-timeout');assert.equal(g.effects.includes('platform:upgrade'),false);
});

test('an activation exception after the Whale switch reconciles Whale rather than repeating the platform gate',async t=>{
 const f=await fixture(t);await f.check();await f.confirm(true);await f.invoke();f.complete();
 const deps={host:f.host,platform:f.platform,discover:async()=>f.release,wait:async()=>{},activate:async()=>{throw Error('temporary activation error');}};
 const id=readState(updateFiles(f.options).request).id;
 const first=await executePluginUpdate(f.options,id,deps);assert.equal(first.phase,'uncertain');assert.equal(first.reason,'reconciliation');
 const result=await executePluginUpdate(f.options,id,{...deps,activate:async()=>({state:'ready'})});
 assert.equal(result.phase,'completed');assert.equal(f.effects.filter(x=>x==='platform:upgrade').length,1);assert.equal(f.effects.filter(x=>x.startsWith('whale:')).length,1);
});

test('cancellation during asynchronous preflight cannot be lost or overwrite a submission journal',async t=>{
 const f=await fixture(t);await f.check();await f.confirm(true);let reads=0;
 const prepare=f.platform.prepare;f.platform.prepare=async(...args)=>{const plan=await prepare(...args);if(++reads===2)await f.service.perform(f.route,{action:'cancel',version:'1.0.1'},'取消更新 1.0.1');return plan;};
 assert.equal((await f.invoke()).phase,'cancelled');assert.equal(f.effects.includes('platform:upgrade'),false);assert.equal(f.effects.some(x=>x.startsWith('whale:')),false);
 const g=await fixture(t,{minimum:false});await g.check();await g.confirm();
 const discover=async()=>{await g.service.perform(g.route,{action:'cancel',version:'1.0.1'},'取消更新 1.0.1');return g.release;};
 const result=await executePluginUpdate(g.options,readState(updateFiles(g.options).request).id,{host:g.host,discover});assert.equal(result.phase,'cancelled');assert.equal(g.effects.length,0);
});

const requirement={minimumVersion:'0.2.27',upgradeVersion:'0.2.27',officialOnly:true};
const release={version:'1.0.2',sha256:'b'.repeat(64),prerequisites:{clawchatIntegration:requirement}};
const id=v=>v+'-'+'a'.repeat(64);
function status(v='0.2.26'){return {status:'running',selected:{id:id(v),version:v},running:{id:id(v),version:v,health:{ready:true,connected:true,draining:false,identity:'bot'}}};}
function minimumFixture(){
 const options={instanceId:'fixture',cwd:'/tmp'},route={channel:'clawchat',account:'dsh',conversation:'private',sender:'owner'};
 let state=status(),record,clock=100,selected={version:'1.0.1',integrity:'old-sri',source:{type:'local',path:'/old'},activationGeneration:1};
 const calls=[];const platform={status:async()=>structuredClone(state),prepare:async r=>{
  calls.push('prepare');return {schema:1,minimumVersion:r.minimumVersion,targetVersion:r.upgradeVersion,targetId:id(r.upgradeVersion),sha256:'a'.repeat(64),before:{id:state.running.id,version:state.running.version,identity:'bot',jobId:state.job?.id??null}};},
  submit:async plan=>{calls.push('submit');state.job={id:'official-job',target:plan.targetId,status:'running'};return state.job;}};
 const request={id:'request',instanceId:options.instanceId,release,route};
 const dependencies={platform,now:()=>clock,identity:async()=>({key:'binding',accountId:'bot',idle:true}),installed:()=>selected,
  save:value=>{record=structuredClone(value);}};
 const advance=()=>advancePlatformMinimum(options,request,{...dependencies,record});
 async function authorize(){const p=(await inspectPlatformMinimum(release,{platform})).plan;request.authorization={schema:1,release:release.version,sha256:release.sha256,scope:hash([options.instanceId,route]),accountId:'bot',bindingKey:'binding',platform:[platformScope(p)]};}
 const complete=()=>{state={...status('0.2.27'),job:{id:'official-job',target:id('0.2.27'),status:'succeeded'}};selected={...selected,activationGeneration:2};};
 return {options,request,platform,calls,advance,authorize,complete,dependencies,get record(){return record;},get state(){return state;},set state(v){state=v;},set clock(v){clock=v;},set selected(v){selected=v;}};
}

test('no declared minimum makes no platform status or catalog calls',async()=>{
 const platform=new Proxy({}, {get(){throw Error('Must not call platform');}});
 assert.equal((await inspectPlatformMinimum({},{platform})).state,'not-required');
 assert.equal((await advancePlatformMinimum({}, {release:{}},{platform})).state,'ready');
});
test('equal, greater and future pre-release versions skip installation and catalog reads',async()=>{
 for(const v of ['0.2.27','0.2.100','1.0.0','0.2.28-rc.1']){
  const f=minimumFixture();f.state=status(v);assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'satisfied');assert.deepEqual(f.calls,[]);
 }
 assert.equal(runningPlatform(status('0.2.27-rc.1')).version,'0.2.27-rc.1');
 const f=minimumFixture();f.state=status('0.2.27-rc.1');assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'upgrade-required');
});
test('a selected new version or active update is not proof of actual readiness',async()=>{
 const f=minimumFixture();f.state={...status(),selected:{id:id('0.2.27'),version:'0.2.27'}};
 assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'unavailable');
 f.state={...status('0.2.27'),job:{status:'running'}};assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'unavailable');
 f.state={...status('0.2.27'),job:{status:'pending_start'}};assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'satisfied');
});
test('missing consent holds the original plan without submitting',async()=>{
 const f=minimumFixture();assert.equal((await f.advance()).state,'awaiting-consent');assert.equal(f.record.state,'awaiting-consent');assert.equal(f.calls.includes('submit'),false);
 await f.authorize();assert.equal((await f.advance()).state,'pending');assert.equal(f.calls.filter(x=>x==='submit').length,1);
 assert.equal((await f.advance()).state,'pending');assert.equal(f.calls.filter(x=>x==='submit').length,1);
 f.complete();assert.equal((await f.advance()).state,'ready');assert.equal(f.record.state,'done');
});
test('official CLI uses only the exact signed target and deferred public upgrade',async()=>{
 const f=minimumFixture(),calls=[];
 const adapter=createPlatformUpdater({cwd:'/tmp'},{run:async(bin,args)=>{
  calls.push([bin,args]);return {stdout:JSON.stringify(args[1]==='status'?status():args[1]==='check'
   ?{status:'update_available',release:{runtime:'deepseek-harness',plugin:'clawchat-connect',version:'0.2.27',platform:'linux-amd64',artifact:{sha256:'a'.repeat(64),bytes:1234}}}
   :{id:'job',target:id('0.2.27'),status:'accepted'})};
 }});
 const p=(await inspectPlatformMinimum(release,{platform:adapter})).plan;assert.ok(p);await adapter.submit(p);
 assert.deepEqual(calls.map(c=>c[1]),[['plugin','status'],['plugin','check','--version','0.2.27'],['plugin','upgrade','--version','0.2.27','--defer']]);
 assert.ok(calls.every(([bin])=>bin==='/usr/local/bin/clawchat-dsh'));
});
test('unavailable official catalog reports unavailable without any write',async()=>{
 const f=minimumFixture();f.platform.prepare=async()=>{throw Error('No compatible release');};
 assert.equal((await f.advance()).state,'unavailable');assert.equal(f.calls.includes('submit'),false);
});
test('lost submission acknowledgement and restart never submit twice',async()=>{
 const f=minimumFixture();await f.authorize();f.platform.submit=async p=>{f.calls.push('submit');f.state={...status('0.2.27'),job:{id:'unattributed',target:p.targetId,status:'succeeded'}};throw Error('ACK lost');};
 assert.equal((await f.advance()).state,'unknown');assert.equal((await f.advance()).state,'unknown');assert.equal(f.calls.filter(x=>x==='submit').length,1);
});
test('official failure does not call a platform rollback or switch Whale',async()=>{
 const f=minimumFixture();await f.authorize();await f.advance();f.state.job.status='failed';f.state.job.restoredPrevious=true;
 assert.equal((await f.advance()).state,'failed');assert.equal(f.calls.filter(x=>x==='submit').length,1);
});
test('foreign jobs and identity changes are not adopted',async()=>{
 const f=minimumFixture();await f.authorize();await f.advance();f.state.job.id='foreign';assert.equal((await f.advance()).reason,'platform-operation-changed');
 const g=minimumFixture();await g.authorize();await g.advance();g.complete();g.state.running.health.identity='another-bot';assert.equal((await g.advance()).reason,'platform-identity-changed');
});
test('catalog changes require new consent before mutation',async()=>{
 const f=minimumFixture();await f.authorize();const prepare=f.platform.prepare;let calls=0;
 f.platform.prepare=async(...a)=>{const p=await prepare(...a);return ++calls===2?{...p,sha256:'c'.repeat(64),targetId:'0.2.27-'+'c'.repeat(64)}:p;};
 assert.equal((await f.advance()).state,'awaiting-consent');assert.equal(f.record.plan.sha256,'c'.repeat(64));assert.equal(f.calls.includes('submit'),false);
});
test('timeouts remain observational and cancellation waits for the accepted operation',async()=>{
 const f=minimumFixture();await f.authorize();await f.advance();f.clock=700000;assert.equal((await f.advance()).state,'unknown');assert.equal(f.calls.filter(x=>x==='submit').length,1);
 f.request.cancelRequestedAt=700000;f.complete();assert.equal((await f.advance()).state,'cancelled');assert.equal(f.record.state,'done');
});
test('another Whale source cannot be overwritten after a platform restart',async()=>{
 const f=minimumFixture();await f.authorize();await f.advance();f.complete();f.selected={version:'9.0.0',integrity:'foreign',source:{type:'local'}};
 await assert.rejects(f.advance(),/Another operator changed/);assert.equal(f.calls.filter(x=>x==='submit').length,1);
});

test('direct installation enforces only the target minimum before stopping and never upgrades implicitly',async()=>{
 const {assertPlatformMinimumSync}=await import('../src/platform-minimum-update.mjs');let calls=0;
 const run=(_bin,args)=>{calls++;assert.deepEqual(args,['plugin','status']);return JSON.stringify(status('0.2.26'));};
 assertPlatformMinimumSync({}, {},{run});assert.equal(calls,0);
 assert.throws(()=>assertPlatformMinimumSync({cwd:'/tmp'},release,{run}),/at least 0.2.27/);assert.equal(calls,1);
 assertPlatformMinimumSync({cwd:'/tmp'},release,{run:()=>JSON.stringify(status('0.2.99'))});
});

test('confirm_joint supports offpeak schedule while pinning platform authorization and release digest',async t=>{
 const f=await fixture(t);await f.check();
 const scheduled=await f.service.perform(f.route,{action:'confirm_joint',version:'1.0.1',schedule:'idle'},'等我不聊了一起升');
 assert.equal(scheduled.state,'scheduled');
 assert.equal(scheduled.schedule,'idle');
 const persisted=readState(updateFiles(f.options).request);
 assert.equal(persisted.schedule,'idle');
 assert.equal(persisted.release.sha256,f.release.sha256);
 assert.ok(persisted.authorization?.platform?.length===1);
});
