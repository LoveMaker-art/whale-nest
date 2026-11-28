import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPluginUpdates} from '../src/plugin-updates.mjs';
import {executePluginUpdate,updateFiles,updateProgress} from '../src/plugin-update-worker.mjs';
import {writeState,readState} from '../src/state.mjs';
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
 const f=await fixture(t);const offer=await f.check();assert.equal(offer.confirmationRequired,'确认联合更新 1.0.1');
 assert.equal((await f.confirm()).state,'confirmation-required');assert.equal(readState(updateFiles(f.options).request,null),null);
 await assert.rejects(f.service.perform(f.route,{action:'confirm_joint',version:'1.0.1'},'确认更新 1.0.1'),/完整确认/);
 const job=await f.confirm(true);assert.equal((await f.invoke()).phase,'platform-updating');assert.deepEqual(f.effects.filter(x=>x.includes(':')),['platform:upgrade']);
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
 const f=await fixture(t);f.platform.prepare=async()=>{throw Error('No 0.2.27');};const result=await f.check();assert.equal(result.updateReady,false);assert.equal(result.confirmationRequired,null);
 await assert.rejects(f.confirm(true),/unavailable/);assert.equal(readState(updateFiles(f.options).request,null),null);assert.deepEqual(f.effects,[]);
});
test('a legacy Whale-only task pauses and a later owner joint confirmation resumes it',async t=>{
 const f=await fixture(t);const id='a'.repeat(64);writeState(updateFiles(f.options).request,{id,instanceId:f.options.instanceId,route:f.route,release:f.release,confirmedAt:0});
 assert.equal((await f.invoke()).phase,'awaiting-platform-confirmation');assert.equal(f.effects.includes('platform:upgrade'),false);
 assert.equal((await f.service.perform(f.route,{action:'status'},'查看更新进度')).confirmationRequired,'确认联合更新 1.0.1');
 await f.confirm(true);assert.equal((await f.invoke()).phase,'platform-updating');f.complete();assert.equal((await f.invoke()).phase,'completed');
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
