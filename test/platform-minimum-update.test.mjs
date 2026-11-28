import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlatformUpdater,inspectPlatformMinimum,advancePlatformMinimum,platformScope,runningPlatform} from '../src/platform-minimum-update.mjs';
import {hash} from '../src/routing.mjs';
const requirement={minimumVersion:'0.2.27',upgradeVersion:'0.2.27',officialOnly:true};
const release={version:'1.0.2',sha256:'b'.repeat(64),prerequisites:{clawchatIntegration:requirement}};
const id=v=>v+'-'+'a'.repeat(64);
function status(v='0.2.26'){return {status:'running',selected:{id:id(v),version:v},running:{id:id(v),version:v,health:{ready:true,connected:true,draining:false,identity:'bot'}}};}
function fixture(){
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
  const f=fixture();f.state=status(v);assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'satisfied');assert.deepEqual(f.calls,[]);
 }
 assert.equal(runningPlatform(status('0.2.27-rc.1')).version,'0.2.27-rc.1');
 const f=fixture();f.state=status('0.2.27-rc.1');assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'upgrade-required');
});
test('a selected new version or active update is not proof of actual readiness',async()=>{
 const f=fixture();f.state={...status(),selected:{id:id('0.2.27'),version:'0.2.27'}};
 assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'unavailable');
 f.state={...status('0.2.27'),job:{status:'running'}};assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'unavailable');
 f.state={...status('0.2.27'),job:{status:'pending_start'}};assert.equal((await inspectPlatformMinimum(release,{platform:f.platform})).state,'satisfied');
});
test('missing consent holds the original plan without submitting',async()=>{
 const f=fixture();assert.equal((await f.advance()).state,'awaiting-consent');assert.equal(f.record.state,'awaiting-consent');assert.equal(f.calls.includes('submit'),false);
 await f.authorize();assert.equal((await f.advance()).state,'pending');assert.equal(f.calls.filter(x=>x==='submit').length,1);
 assert.equal((await f.advance()).state,'pending');assert.equal(f.calls.filter(x=>x==='submit').length,1);
 f.complete();assert.equal((await f.advance()).state,'ready');assert.equal(f.record.state,'done');
});
test('official CLI uses only the exact signed target and deferred public upgrade',async()=>{
 const f=fixture(),calls=[];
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
 const f=fixture();f.platform.prepare=async()=>{throw Error('No compatible release');};
 assert.equal((await f.advance()).state,'unavailable');assert.equal(f.calls.includes('submit'),false);
});
test('lost submission acknowledgement and restart never submit twice',async()=>{
 const f=fixture();await f.authorize();f.platform.submit=async p=>{f.calls.push('submit');f.state={...status('0.2.27'),job:{id:'unattributed',target:p.targetId,status:'succeeded'}};throw Error('ACK lost');};
 assert.equal((await f.advance()).state,'unknown');assert.equal((await f.advance()).state,'unknown');assert.equal(f.calls.filter(x=>x==='submit').length,1);
});
test('official failure does not call a platform rollback or switch Whale',async()=>{
 const f=fixture();await f.authorize();await f.advance();f.state.job.status='failed';f.state.job.restoredPrevious=true;
 assert.equal((await f.advance()).state,'failed');assert.equal(f.calls.filter(x=>x==='submit').length,1);
});
test('foreign jobs and identity changes are not adopted',async()=>{
 const f=fixture();await f.authorize();await f.advance();f.state.job.id='foreign';assert.equal((await f.advance()).reason,'platform-operation-changed');
 const g=fixture();await g.authorize();await g.advance();g.complete();g.state.running.health.identity='another-bot';assert.equal((await g.advance()).reason,'platform-identity-changed');
});
test('catalog changes require new consent before mutation',async()=>{
 const f=fixture();await f.authorize();const prepare=f.platform.prepare;let calls=0;
 f.platform.prepare=async(...a)=>{const p=await prepare(...a);return ++calls===2?{...p,sha256:'c'.repeat(64),targetId:'0.2.27-'+'c'.repeat(64)}:p;};
 assert.equal((await f.advance()).state,'awaiting-consent');assert.equal(f.record.plan.sha256,'c'.repeat(64));assert.equal(f.calls.includes('submit'),false);
});
test('timeouts remain observational and cancellation waits for the accepted operation',async()=>{
 const f=fixture();await f.authorize();await f.advance();f.clock=700000;assert.equal((await f.advance()).state,'unknown');assert.equal(f.calls.filter(x=>x==='submit').length,1);
 f.request.cancelRequestedAt=700000;f.complete();assert.equal((await f.advance()).state,'cancelled');assert.equal(f.record.state,'done');
});
test('another Whale source cannot be overwritten after a platform restart',async()=>{
 const f=fixture();await f.authorize();await f.advance();f.complete();f.selected={version:'9.0.0',integrity:'foreign',source:{type:'local'}};
 await assert.rejects(f.advance(),/Another operator changed/);assert.equal(f.calls.filter(x=>x==='submit').length,1);
});

test('direct installation enforces only the target minimum before stopping and never upgrades implicitly',async()=>{
 const {assertPlatformMinimumSync}=await import('../src/platform-minimum-update.mjs');let calls=0;
 const run=(_bin,args)=>{calls++;assert.deepEqual(args,['plugin','status']);return JSON.stringify(status('0.2.26'));};
 assertPlatformMinimumSync({}, {},{run});assert.equal(calls,0);
 assert.throws(()=>assertPlatformMinimumSync({cwd:'/tmp'},release,{run}),/at least 0.2.27/);assert.equal(calls,1);
 assertPlatformMinimumSync({cwd:'/tmp'},release,{run:()=>JSON.stringify(status('0.2.99'))});
});
