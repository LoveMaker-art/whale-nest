import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir,hostname} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {writeState,readState} from '../src/state.mjs';
import {observePlatformPlugins} from '../src/platform-observation.mjs';
import {serveLiveware} from '../src/liveware-service.mjs';
import {queryPlatformPlugins} from '../src/platform-query.mjs';

async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'whalenest-observation-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const options={instanceId:'observer',home:dir,dataDir:dir,cwd:dir,clawchat:{route:{channel:'clawchat',kind:'private',sender:'owner',account:'dsh',conversation:'private'},delivery:{configPath:join(dir,'connect.json')}}};
 writeState(join(dir,'binding-core.json'),{coreEpoch:'epoch-1',pid:process.pid,platformInstanceId:process.env.CLAWNEST_INSTANCE_ID});
 writeState(join(dir,'installation.json'),{version:'1.1.0',entryPath:join(dir,'entry.mjs'),activationGeneration:1});
 return {options,dir};
}

test('background observations are shared, expire, and fresh admission never trusts the cached selection',async t=>{
 const {options,dir}=await fixture(t);let now=100000,calls=0;
 const read=async()=>{calls++;await delay(20);return [{pluginId:'whale',version:String(calls)}];};
 const run=fresh=>observePlatformPlugins(options,{read,now:()=>now,fresh});
 const results=await Promise.all([run(false),run(false)]);assert.equal(calls,1);assert.deepEqual(results[0],results[1]);
 assert.equal((await run(false))[0].version,'1');assert.equal(calls,1);
 assert.equal((await run(true))[0].version,'2');assert.equal(calls,2);
 now+=30001;await run(false);assert.equal(calls,3);
 writeState(join(dir,'binding-core.json'),{coreEpoch:'epoch-2',pid:process.pid,platformInstanceId:process.env.CLAWNEST_INSTANCE_ID});
 await run(false);assert.equal(calls,4);
});

test('late results from a previous Core cannot overwrite current observations and failures do not become success',async t=>{
 const {options,dir}=await fixture(t);let finish;
 const pending=observePlatformPlugins(options,{read:()=>new Promise(resolve=>{finish=resolve;})});
 while(!finish)await delay(2);
 writeState(join(dir,'binding-core.json'),{coreEpoch:'new-epoch',pid:process.pid,platformInstanceId:process.env.CLAWNEST_INSTANCE_ID});
 finish([{pluginId:'old'}]);await assert.rejects(pending,{code:'PLATFORM_OBSERVATION_CHANGED'});
 let calls=0;const offline=async()=>{calls++;throw Error('offline');};
 await assert.rejects(observePlatformPlugins(options,{read:offline}),/offline/);
 await assert.rejects(observePlatformPlugins(options,{read:offline}),{code:'PLATFORM_OBSERVATION_BACKOFF'});assert.equal(calls,1);
 const actual=await observePlatformPlugins(options,{fresh:true,read:async()=>[{pluginId:'actual'}]});assert.equal(actual[0].pluginId,'actual');
 assert.equal(readState(join(dir,'platform-observation/observation.json')).rows[0].pluginId,'actual');
});

test('legacy SDK leases scope observations when the installation predates Core epoch records',async t=>{
 const {options,dir}=await fixture(t);await rm(join(dir,'binding-core.json'));
 writeState(join(dir,'runtime.lock'),{pid:process.pid,hostname:hostname(),instanceId:options.instanceId});let calls=0;
 const read=async()=>{calls++;return [{pluginId:'legacy'}];};
 await observePlatformPlugins(options,{read});await observePlatformPlugins(options,{read});assert.equal(calls,1);
 writeState(join(dir,'runtime.lock'),{pid:process.pid,hostname:'another-host',instanceId:options.instanceId});
 await assert.rejects(observePlatformPlugins(options,{read:async()=>{throw Error('offline');}}),/offline/);
 await assert.rejects(observePlatformPlugins(options,{read}),{code:'PLATFORM_OBSERVATION_BACKOFF'});assert.equal(calls,1);
});

test('separate Liveware processes share one real public-read observation',async t=>{
 const {options}=await fixture(t);let calls=0;
 const server=createServer(async(_req,res)=>{calls++;await delay(150);res.setHeader('Content-Type','application/json');res.end(JSON.stringify([{pluginId:'shared'}]));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const url='http://127.0.0.1:'+server.address().port;
 const script=`import {observePlatformPlugins} from ${JSON.stringify(new URL('../src/platform-observation.mjs',import.meta.url).href)};
 import {setTimeout as delay} from 'node:timers/promises';const o=${JSON.stringify(options)};
 for(let i=0;i<50;i++){try{const r=await observePlatformPlugins(o,{read:async()=>await(await fetch(${JSON.stringify(url)})).json()});console.log(JSON.stringify(r));break;}catch(e){if(e.code!=='PLATFORM_OBSERVATION_PENDING')throw e;await delay(20);}}`;
 const child=()=>new Promise((resolve,reject)=>{const p=spawn(process.execPath,['--input-type=module','-e',script]);let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.once('error',reject);p.once('exit',code=>code?reject(Error(err)):resolve(JSON.parse(out)));});
 const [a,b]=await Promise.all([child(),child()]);assert.deepEqual(a,b);assert.equal(calls,1);
});

test('a crashed observation lease holder does not block the next fresh read',async t=>{
 const {options,dir}=await fixture(t);const db=join(dir,'platform-observation/reader.sqlite');
 const script=`import {DatabaseSync} from 'node:sqlite';import{mkdirSync}from'node:fs';mkdirSync(${JSON.stringify(join(dir,'platform-observation'))},{recursive:true});const db=new DatabaseSync(${JSON.stringify(db)});db.exec('BEGIN IMMEDIATE');console.log('locked');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',script]);t.after(()=>child.kill('SIGKILL'));
 await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);});
 let reads=0;const result=observePlatformPlugins(options,{fresh:true,read:async()=>{reads++;return [{pluginId:'recovered'}];}});
 await delay(30);assert.equal(reads,0);child.kill('SIGKILL');
 assert.equal((await result)[0].pluginId,'recovered');assert.equal(reads,1);
});

test('a cold local song page starts before its management observation can complete',async t=>{
 const {options,dir}=await fixture(t),route=options.clawchat.route;options.owners=[route];
 const allocator=createServer();await new Promise(resolve=>allocator.listen(0,'127.0.0.1',resolve));const port=allocator.address().port;await new Promise(resolve=>allocator.close(resolve));
 options.singing={enabled:true,playback:{enabled:true,port}};const file=join(dir,'instance.json');writeState(file,options);
 const controller=new AbortController();let release,started;
 const waiting=new Promise(resolve=>{release=resolve;}),begun=new Promise(resolve=>{started=resolve;});
 const running=serveLiveware('song',file,controller.signal,20,async()=>{started();return waiting;}).catch(e=>{if(e.name!=='AbortError')throw e;});
 t.after(async()=>{controller.abort();release(null);await running;});
 await begun;const response=await fetch('http://127.0.0.1:'+port+'/healthz',{signal:AbortSignal.timeout(1000)});assert.equal(response.status,200);await response.body?.cancel();
});

test('a healthy management read lasting six seconds is not rejected at five seconds',async()=>{
 const rows=await queryPlatformPlugins('/scope/config.json',{fetchImpl:(_url,{signal})=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>resolve(Response.json([{pluginId:'slow-but-healthy'}])),6000);
  signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
 })});
 assert.equal(rows[0].pluginId,'slow-but-healthy');
});

test('structured plugin metadata is configuration-scoped and independent of CLI formatting',async()=>{
 const row={pluginId:'whalenest.runtime.deepseek-harness',status:'active',version:'1.2.3',target:'linux-x64',integrity:'sha256-test',activeArtifact:'/own/entry.mjs',source:{type:'github',repository:'owner/repo',release:'v1.2.3',secret:'must-not-leave-query'},manifest:{secret:'private'},futureField:'supported'};
 const fetchImpl=async(url,init)=>{
  assert.equal(url,'http://127.0.0.1:47822/core/v1/plugins');assert.equal(init.headers['X-ClawChat-Connect-Core-Config-Path'],'/scope/config.json');assert.equal(init.redirect,'error');
  return Response.json([row,{pluginId:'another-plugin',newFormat:true}]);
 };
 const rows=await queryPlatformPlugins('/scope/config.json',{fetchImpl});
 assert.equal(rows[0].version,'1.2.3');assert.equal(rows[0].source.repository,'owner/repo');assert.ok(!JSON.stringify(rows).includes('secret'));assert.ok(!Object.hasOwn(rows[0],'manifest'));
 assert.equal(rows[1].pluginId,'another-plugin');
});
test('unavailable, foreign and malformed management results never become a cached success',async()=>{
 await assert.rejects(queryPlatformPlugins('/scope/config.json',{fetchImpl:async()=>Response.json({error:'foreign'},{status:403})}),/HTTP 403/);
 await assert.rejects(queryPlatformPlugins('/scope/config.json',{fetchImpl:async()=>Response.json({plugins:[]})}),/array/);
 await assert.rejects(queryPlatformPlugins('/scope/config.json',{fetchImpl:async()=>{throw Error('offline');}}),/offline/);
});

test('retained rollback versions preserve only usable version and integrity, excluding historical configurations',async()=>{
 const integrity='sha256-'+Buffer.alloc(32,3).toString('base64');
 const row={pluginId:'whalenest.runtime.deepseek-harness',retainedVersions:[
  {version:'1.0.0-beta.4.dev.20',integrity,target:'linux-x64',source:{type:'local',path:'/private'},
   installationConfiguration:{secret:'must-not-leave-query'},capabilityConfigurations:{secret:'hidden'},manifest:{secret:'hidden'}},
  null,{},'invalid',{version:'bad',integrity},{version:'1.0.0',integrity:'bad'},
 ]};
 const rows=await queryPlatformPlugins('/scope/config.json',{fetchImpl:async()=>Response.json([row])});
 assert.deepEqual(rows[0].retainedVersions,[{version:'1.0.0-beta.4.dev.20',integrity}]);
 assert.ok(!JSON.stringify(rows).includes('secret'));assert.ok(!JSON.stringify(rows).includes('/private'));
 for(const retainedVersions of [undefined,null,'invalid',{}]){
  const value=await queryPlatformPlugins('/scope/config.json',{fetchImpl:async()=>Response.json([{pluginId:row.pluginId,retainedVersions}])});
  assert.equal(value[0].retainedVersions,undefined);
 }
});
