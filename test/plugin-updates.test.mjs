import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir,hostname} from 'node:os';
import {comparePluginVersions,discoverPluginRelease,pluginId,updateCompatibility,updatePrerequisites,verifyUpdateCompatibility,validateUpdatePrerequisites} from '../src/plugin-release.mjs';
import {queryPlatformPlugins} from '../src/platform-query.mjs';
import {installedPlugin} from '../src/platform-client.mjs';
import {createOfficialConnectorInspector} from '../src/official-connector-update.mjs';
import {createPluginUpdates} from '../src/plugin-updates.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {createReplyNarrator} from '../src/reply-notice.mjs';
import {checkUpdateDeliveryGate} from '../src/companion.mjs';
import {connectUpdateHost,executePluginUpdate,updateFiles,updateProgress,updateResultId,updateResultNotice} from '../src/plugin-update-worker.mjs';
import {readState,writeState} from '../src/state.mjs';
import {ensureRuntimeActivation} from '../src/runtime-activation.mjs';
import {planWorkspaceInstructions,applyWorkspaceInstructions} from '../src/workspace-instructions.mjs';

const repository='whalenest-fixture/releases';
const current='0.3.0-whalenest.m4.1-dev.22', next='0.3.0-whalenest.m4.1-dev.23';
const digest='a'.repeat(64);
const release={repository,tag:'v'+next,version:next,sha256:digest,compatibility:updateCompatibility,notes:'修复重启后的更新回执恢复'};
const integrity='sha256-'+Buffer.alloc(32,3).toString('base64');
const old={status:'active',version:current,target:'linux-x64',source:{type:'local'},integrity};
const qq={channel:'qq',kind:'private',account:'1000',conversation:'1001',sender:'1001'};
const clawchat={channel:'clawchat',kind:'private',account:'agent',conversation:'claw-chat',sender:'owner'};

test('update admission ignores Core and DSH versions and historical custom capability requirements',()=>{
  const actual={...updateCompatibility,core:'a-new-official-build'};
  assert.doesNotThrow(()=>verifyUpdateCompatibility(actual,updateCompatibility));
  for (const dsh of ['0.2.2-rc.5','0.2.2-rc.6','future-build',undefined]) {
    assert.doesNotThrow(()=>verifyUpdateCompatibility({...actual,dsh},updateCompatibility));
  }
  assert.doesNotThrow(()=>verifyUpdateCompatibility({dataSchema:1},updateCompatibility));
  assert.deepEqual(updateCompatibility,{dataSchema:1,updaterFeatures:['platform-minimum-v1']});
  const legacy={dsh:'0.2.2-rc.1',dshVersions:['0.2.2-rc.1'],core:updateCompatibility.core,dataSchema:1};
  assert.doesNotThrow(()=>verifyUpdateCompatibility(updateCompatibility,legacy));
  assert.doesNotThrow(()=>verifyUpdateCompatibility({...updateCompatibility,dsh:'future-build'},legacy));
  assert.doesNotThrow(()=>verifyUpdateCompatibility(actual,legacy));
  assert.doesNotThrow(()=>verifyUpdateCompatibility({dataSchema:1},{...legacy,coreCapabilities:['unavailable_custom_interface']}));
  assert.throws(()=>verifyUpdateCompatibility({...actual,dataSchema:2},updateCompatibility),/data schema/);
});

function gitRelease(version, {changed=false,immutable=true,prerelease=version.includes('-'),compatibility=updateCompatibility,prerequisites}={}) {
  const tag='v'+version;
  const root='https://github.com/'+repository+'/releases/download/'+tag+'/';
  const name='whalenest-companion-'+version+'-linux-x64.connect-plugin';
  const body=JSON.stringify({schema:1,pluginId,target:'linux-x64',version,sha256:digest,compatibility,notes:release.notes,...(prerequisites?{prerequisites}:{})});
  const meta='sha256:'+createHash('sha256').update(body).digest('hex');
  return {manifestBody:body, row:{tag_name:tag,immutable,draft:false,prerelease,assets:[
    {name,browser_download_url:root+name,digest:'sha256:'+(changed?'b'.repeat(64):digest)},
    {name:'distribution.json',browser_download_url:root+'distribution.json',digest:meta},
  ]}};
}

test('release metadata needs only the instance schema and ignores historical environment restrictions',async()=>{
  assert.equal(Object.hasOwn(updateCompatibility,'dsh'),false);
  assert.equal(Object.hasOwn(updateCompatibility,'dshVersions'),false);
  for (const compatibility of [{dataSchema:1},{dataSchema:1,dsh:'historical-version',dshVersions:'unused',core:'older-core',coreCapabilities:['missing_custom_tool']}]) {
    const git=gitRelease(next,{compatibility});
    const fetchImpl=async value=>new URL(value).hostname==='api.github.com'
      ?Response.json(git.row):new Response(git.manifestBody);
    const found=await discoverPluginRelease({repository},current,{fetchImpl,tag:'v'+next});
    assert.deepEqual(found.compatibility,compatibility);
    verifyUpdateCompatibility({...updateCompatibility,core:'current-core'},found.compatibility);
  }
});

test('the next public beta sorts after the deployed development candidate',async()=>{
  const candidate='1.0.0-beta.4.dev.14',publicBeta='1.0.0-beta.5';
  assert.ok(comparePluginVersions(candidate,'1.0.0-beta.4.dev.13')>0);
  assert.ok(comparePluginVersions(publicBeta,candidate)>0);
  const earlier=gitRelease('1.0.0-beta.4'),nextBeta=gitRelease(publicBeta);
  const found=await discoverPluginRelease({repository,channel:'beta'},candidate,{
    fetchImpl:async url=>new URL(url).hostname==='api.github.com'
      ?Response.json([earlier.row,nextBeta.row]):new Response(nextBeta.manifestBody),
  });
  assert.equal(found.version,publicBeta);
});

test('manual update checks bypass the six-hour cache while automatic checks reuse it',async t=>{
  const f=await fixture(t);let calls=0,offered=null;
  const service=createPluginUpdates(f.options,join(f.options.dataDir,'instance.json'),{
    host:f.host,connector:f.connector,discover:async()=>{calls++;return offered;},
  });
  await service.tick();assert.equal(calls,1);
  offered=release;
  await service.tick();assert.equal(calls,1,'Background checks retain their interval');
  assert.equal((await service.perform(clawchat,{action:'check'},'检查更新')).target,next);
  assert.equal(calls,2,'Manual check fetches fresh release data');
  offered=null;
  assert.equal((await service.perform(clawchat,{action:'check'},'检查更新')).state,'current');
  assert.equal(calls,3,'A second explicit check also bypasses the refreshed cache');
});

test('manual checks recover immediately after an automatic check failed',async t=>{
  const f=await fixture(t);let calls=0,fail=true;
  const service=createPluginUpdates(f.options,join(f.options.dataDir,'instance.json'),{
    host:f.host,connector:f.connector,discover:async()=>{calls++;if(fail)throw Error('Temporary release outage');return release;},
  });
  await service.tick();assert.equal(calls,1);
  await service.tick();assert.equal(calls,1);
  fail=false;
  assert.equal((await service.perform(clawchat,{action:'check'},'检查更新')).target,next);
  assert.equal(calls,2);
  assert.equal(readState(updateFiles(f.options).cache,null).failedUntil,undefined);
});

test('a failed installed-state read still discovers the release without repeating the failure or permitting confirmation',async t=>{
 const f=await fixture(t);let calls=0;
 f.host.installedAsync=async()=>{calls++;throw Error('Management read timed out');};
 const service=createPluginUpdates(f.options,join(f.options.dataDir,'instance.json'),{host:f.host,connector:f.connector,discover:async()=>release});
 const result=await service.perform(clawchat,{action:'check'},'检查更新');
 assert.equal(result.state,'check-failed');assert.equal(result.target,next);assert.equal(result.currentVerified,false);assert.equal(calls,1);
 await service.perform(clawchat,{action:'status'},'查看更新进度');assert.equal(calls,1,'Progress must not repeat the failed read');
 await assert.rejects(service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next));
 assert.equal(readState(updateFiles(f.options).request,null),null);
});

test('background read failures retry with a bounded delay while successful checks avoid repeated installed-state reads',async t=>{
 const f=await fixture(t);let clock=100000,calls=0,offline=true;
 f.host.installedAsync=async()=>{calls++;if(offline)throw Error('offline');return f.state.installed;};
 const service=createPluginUpdates(f.options,join(f.options.dataDir,'instance.json'),{now:()=>clock,host:f.host,connector:f.connector,discover:async()=>release});
 await service.tick();const cached=readState(updateFiles(f.options).cache,null);assert.ok(cached.failedUntil-clock>=60000&&cached.failedUntil-clock<70000);
 await service.tick();assert.equal(calls,1);clock=cached.failedUntil+1;offline=false;
 await service.tick();assert.equal(calls,2);await service.tick();assert.equal(calls,2);
 assert.equal(readState(updateFiles(f.options).cache,null).failedUntil,undefined);
});

test('release rate limits are respected by automatic and manual reads',async t=>{
 const f=await fixture(t);let clock=100000,calls=0;
 const service=createPluginUpdates(f.options,join(f.options.dataDir,'instance.json'),{now:()=>clock,host:f.host,connector:f.connector,
  discover:async()=>{calls++;throw Object.assign(Error('limited'),{retryAt:clock+900000});}});
 await service.tick();assert.equal(calls,1);await service.perform(clawchat,{action:'check'},'检查更新');assert.equal(calls,1);
 const cached=readState(updateFiles(f.options).cache,null);assert.ok(cached.failedUntil>=cached.rateLimitUntil);
});

test('legacy failure backoff and a previous Core epoch cannot suppress the repaired background checker',async t=>{
 const f=await fixture(t);let calls=0,clock=100000;
 writeState(updateFiles(f.options).cache,{current:current,release:null,failedUntil:clock+21600000});
 const service=createPluginUpdates(f.options,join(f.options.dataDir,'instance.json'),{now:()=>clock,host:f.host,connector:f.connector,discover:async()=>{calls++;throw Error('offline');}});
 await service.tick();assert.equal(calls,1,'Legacy six-hour backoff must be invalidated');
 await service.tick();assert.equal(calls,1,'Same-epoch failures still back off');
 writeState(join(f.options.dataDir,'binding-core.json'),{coreEpoch:'new-Core'});
 await service.tick();assert.equal(calls,2,'A fresh Core observation must not inherit the old failure');
});

test('release discovery checks the pinned digest and immutable source, and orders numeric development releases',async()=>{
  assert.ok(comparePluginVersions('0.3.0-whalenest.m4.1-dev.20','0.3.0-whalenest.m4.1-dev.9')>0);
  assert.ok(comparePluginVersions('0.3.0','0.3.0-whalenest.m4.1-dev.99')>0);
  const git=gitRelease(next),older=gitRelease('0.3.0-whalenest.m4.1-dev.9'),mutable=gitRelease('0.3.1',{immutable:false});
  let changed=false;
  const fetchImpl=async u=>{
    const url=new URL(u);
    if (url.hostname==='api.github.com') {
      if (url.pathname.includes('/tags/')) return Response.json(changed?gitRelease(next,{changed}).row:git.row);
      return Response.json([older.row,mutable.row,git.row]);
    }
    assert.equal(url.href,git.row.assets[1].browser_download_url);
    return new Response(git.manifestBody);
  };
  assert.deepEqual(await discoverPluginRelease({repository},current,{fetchImpl}),release);
  assert.equal(await discoverPluginRelease({repository,channel:'stable'},current,{fetchImpl}),null);
  changed=true;
  await assert.rejects(discoverPluginRelease({repository},current,{fetchImpl,tag:release.tag}),/checksum disagrees/);
});

async function fixture(t, mode='ok') {
  const dir=await mkdtemp(join(tmpdir(),'whalenest-update-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const options={instanceId:'test-instance',dataDir:dir,cwd:dir,owners:[clawchat,qq],clawchat:{route:clawchat,delivery:{connectBin:'/bin/false',configPath:join(dir,'config.json')}},pluginUpdates:{repository}};
  const calls=[], notices=new Map(), state={installed:old,active:true,idle:true}, userState=join(dir,'conversation.json');
  await writeFile(userState,'first entry');
  const host={
    installed:()=>state.installed,
    identity:async()=>state.active?{key:'original-private-binding',idle:state.idle}:null,
    versions:async()=>updateCompatibility,
    async change(action,body) {
      calls.push([action,body]);
      if(action==='select'){
        state.installed=old;state.active=true;return true;
      }
      if(mode==='rejected')return false;
      if(mode==='unknown')throw Error('Management connection interrupted');
      state.installed={...old,version:next,source:{type:'github',repository,release:release.tag},retainedVersions:[old]};
      if(mode==='unhealthy'){
        state.active=false;
        await writeFile(userState,'first entry and newly added entry');
        return false;
      }
      return true;
    },
  };
  const discover=async()=>release;
  const connector={check:async()=>({state:'current',current:'0.2.26',latest:'0.2.26',automaticUpdate:false,managedBy:'user'})};
  const service=createPluginUpdates(options,join(dir,'instance.json'),{
    host,connector,discover,target:()=>({ok:true,route:qq}),notify:intent=>notices.set(intent.id,notices.get(intent.id)??intent),
  });
  const delivery={async sendText(intent){notices.set(intent.id,{...intent,source:'plugin-update-result'});return {messageId:'private-result-receipt'};}};
  return {options,service,host,state,connector,discover,calls,notices,userState,delivery,wait:async()=>{},activate:async()=>({state:'ready'})};
}

function toolContext(content, source={kind:'user'}) {
  const events=[
    {type:'user/message',data:{source,content:[{type:'text',text:content}]}},
    {type:'assistant/message',data:{message:{id:'assistant',content:[{type:'tool-call',id:'call'}]}}},
  ];
  return {callId:'call',agent:{session:{seq:events.length-1,eventAt:index=>events[index]}}};
}

test('managed instructions conflicts stop an update before installation, while success synchronizes the selected version',async t=>{
  const blocked=await fixture(t);
  await blocked.service.perform(clawchat,{action:'check'},'检查更新');
  const held=await blocked.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  blocked.host.prepareInstructions=()=>{throw Error('managed instructions were edited');};
  assert.equal((await executePluginUpdate(blocked.options,held.jobId,blocked)).phase,'failed');
  assert.equal(blocked.calls.length,0);
  const f=await fixture(t),events=[];
  f.host.prepareInstructions=()=>events.push('preflight');
  f.host.syncInstructions=entry=>{events.push('sync');assert.equal(entry.version,next);return {state:'managed',version:entry.version};};
  const change=f.host.change;f.host.change=async(...args)=>{events.push('switch');return change(...args);};
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  const result=await executePluginUpdate(f.options,job.jobId,f);
  assert.equal(result.phase,'completed');assert.equal(result.workspaceInstructions.version,next);
  assert.ok(events.indexOf('preflight')<events.indexOf('switch')&&events.indexOf('sync')>events.indexOf('switch'));
});

test('the update worker restores the old managed overview while retaining notes added by a failed new version',async t=>{
  const f=await fixture(t,'unhealthy');
  const source=version=>{const template=version===current?'原版能力。\n':'新版能力。\n';return {version,template,sha256:createHash('sha256').update(template).digest('hex')};};
  const apply=entry=>applyWorkspaceInstructions(planWorkspaceInstructions(f.options,source(entry.version)));
  apply(f.state.installed);
  f.host.prepareInstructions=()=>planWorkspaceInstructions(f.options,source(f.state.installed.version));
  f.host.syncInstructions=apply;
  const change=f.host.change;
  f.host.change=async(...args)=>{
    const accepted=await change(...args);
    if(args[0]!=='select'){
      apply(f.state.installed);
      const path=join(f.options.cwd,'AGENTS.md');await writeFile(path,(await readFile(path,'utf8'))+'\n切换后新增的用户规则。\n');
    }
    return accepted;
  };
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'rolled-back');
  const text=await readFile(join(f.options.cwd,'AGENTS.md'),'utf8');
  assert.match(text,/原版能力/);assert.doesNotMatch(text,/新版能力/);assert.match(text,/切换后新增的用户规则/);
});

test('a shared owner job requires an exact current message and delivers one result to the asking private chat', async t=>{
  const f=await fixture(t);
  await f.service.tick();
  await f.service.tick();
  assert.equal(f.notices.size,1);
  assert.equal([...f.notices.values()][0].route.channel,'qq');
  const tool=f.service.tool(clawchat);
  const pending=await tool.execute({action:'check'},toolContext('检查更新'));
  assert.equal(pending.needsConfirmation,true);
  assert.equal(pending.confirmAction,'confirm');
  const blank=await tool.execute({action:'confirm',version:next},toolContext('   '));
  assert.equal(blank.ok,false);assert.match(blank.message,/确认/);
  const scheduled=await tool.execute({action:'confirm',version:next},toolContext('升级',{kind:'schedule'}));
  assert.equal(scheduled.ok,false);assert.match(scheduled.message,/后台任务/);
  const group=await f.service.tool({...clawchat,kind:'group'}).execute({action:'check'},toolContext('检查更新'));
  assert.equal(group.ok,false);assert.match(group.message,/主人私聊/);
  const job=await tool.execute({action:'confirm',version:next},toolContext('<clawchat_turn_context>\ntrusted metadata\n</clawchat_turn_context>\n\n升级'));
  const duplicate=await f.service.tool(qq).execute({action:'confirm',version:next},toolContext('',{
    kind:'aurabot',speaker:{role:'owner',chat:'private'},humanText:'好的，帮我更新吧',
  }));
  assert.equal(duplicate.jobId,job.jobId);
  f.state.idle=false;
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'queued');
  assert.equal(f.calls.length,0);
  f.state.idle=true;
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'completed');
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'completed');
  assert.deepEqual(f.calls,[['replace',{source:'github:'+repository+'@'+release.tag}]]);
  const restarted=createPluginUpdates(f.options,'fixture',{host:f.host,connector:f.connector,discover:f.discover,notify:intent=>f.notices.set(intent.id,f.notices.get(intent.id)??intent)});
  await restarted.tick({notices:false});
  await restarted.tick({notices:false});
  const result=[...f.notices.values()].filter(n=>n.source==='plugin-update-result');
  assert.equal(result.length,1);
  assert.deepEqual(result[0].route,clawchat);
});

test('a failed switch selects the recorded version and leaves forward data in the original directory',async t=>{
  const f=await fixture(t,'unhealthy');
  await f.service.perform(qq,{action:'check'},'检查更新');
  const job=await f.service.perform(qq,{action:'confirm',version:next},'确认更新 '+next);
  const result=await executePluginUpdate(f.options,job.jobId,f);
  assert.equal(result.phase,'rolled-back');
  assert.deepEqual(f.calls[1],['select',{version:current,integrity}]);
  assert.equal(await readFile(f.userState,'utf8'),'first entry and newly added entry');
  assert.equal((await f.service.perform(clawchat,{action:'status'},'进度')).state,'rolled-back');
});

test('an acknowledged rejection is terminal; a lost ACK reconciles without another switch',async t=>{
  const rejected=await fixture(t,'rejected');
  await rejected.service.perform(qq,{action:'check'},'检查更新');
  const first=await rejected.service.perform(qq,{action:'confirm',version:next},'确认更新 '+next);
  assert.equal((await executePluginUpdate(rejected.options,first.jobId,rejected)).phase,'failed');
  assert.equal(rejected.calls.length,1);
  const f=await fixture(t,'unknown');
  await f.service.perform(qq,{action:'check'},'检查更新');
  const job=await f.service.perform(qq,{action:'confirm',version:next},'确认更新 '+next);
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'uncertain');
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'uncertain');
  f.state.installed={...old,version:next,source:{type:'github',repository,release:release.tag}};
  assert.equal((await executePluginUpdate(f.options,job.jobId,f)).phase,'completed');
  assert.equal(f.calls.length,1);
});

test('the same-source managed update is pinned; concurrent workers admit only one switch',async t=>{
  const f=await fixture(t);
  f.state.installed={...old,source:{type:'github',repository,release:'v'+current}};
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  await Promise.all([executePluginUpdate(f.options,job.jobId,f),executePluginUpdate(f.options,job.jobId,f)]);
  assert.deepEqual(f.calls,[['update',{source:'github:'+repository+'@'+release.tag}]]);
  assert.equal(readState(updateProgress(f.options,job.jobId),null).phase,'completed');
  assert.equal(readState(updateFiles(f.options).request,null).release.sha256,digest);
});

test('a selected release waits for authenticated Runtime activation and an unknown restart is not repeated',async t=>{
  const f=await fixture(t);f.options.realtime={enabled:true};let ready=false,restarts=0;
  const activate=(options,ports)=>ensureRuntimeActivation(options,{...ports,attempts:2,wait:async()=>{},probe:async()=>ready,
    restart:async()=>{restarts++;throw Error('supervisor ACK lost');}});
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  assert.equal((await executePluginUpdate(f.options,job.jobId,{...f,activate})).phase,'uncertain');
  assert.equal(readState(updateProgress(f.options,job.jobId)).runtimeActivation.ack,'unknown');
  assert.equal(f.calls.length,1);assert.equal(restarts,1);
  ready=true;
  assert.equal((await executePluginUpdate(f.options,job.jobId,{...f,activate})).phase,'completed');
  assert.equal(f.calls.length,1);assert.equal(restarts,1);
});

test('rollback has its own Runtime activation intent and preserves new user data',async t=>{
  const f=await fixture(t,'unhealthy');f.options.realtime={enabled:true};let ready=false,restarts=0;
  const activate=(options,ports)=>ensureRuntimeActivation(options,{...ports,attempts:2,wait:async()=>{},probe:async()=>ready,
    restart:async()=>{restarts++;ready=true;}});
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  const result=await executePluginUpdate(f.options,job.jobId,{...f,activate});
  assert.equal(result.phase,'rolled-back');assert.equal(result.rollbackActivation.target.version,current);
  assert.equal(result.runtimeActivation,undefined);assert.equal(restarts,1);
  assert.equal(await readFile(f.userState,'utf8'),'first entry and newly added entry');
});

test('updates also activate the native writer for QQ and background work when voice is disabled',async t=>{
  const f=await fixture(t);f.options.realtime={enabled:false};f.options.qq={enabled:true};f.options.activities={enabled:true};let restarts=0;
  const activate=(options,ports)=>{
    assert.equal(ports.required,true);
    return ensureRuntimeActivation(options,{...ports,attempts:2,wait:async()=>{},restart:async()=>{
      restarts++;writeState(join(options.dataDir,'runtime.lock'),{instanceId:options.instanceId,hostname:hostname(),pid:process.pid});
    }});
  };
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  const result=await executePluginUpdate(f.options,job.jobId,{...f,activate});
  assert.equal(result.phase,'completed');assert.equal(result.runtimeActivation.state,'ready');assert.equal(restarts,1);
});

test('the production updater reads instance schema without version commands or custom connector records',async t=>{
  const f=await fixture(t);
  const {configPath}=f.options.clawchat.delivery;
  writeState(configPath,{agents:{agent:{runtime:{pluginId,capabilityId:'deepseek-harness'}}},stateDbPath:'/tmp/state.db'});
  writeState(join(f.options.dataDir,'runtime.json'),{instanceId:f.options.instanceId,schema:1});
  writeState(join(f.options.dataDir,'plugins.lock.json'),{plugins:{[pluginId]:old}});
  const directory=join(f.options.dataDir,'connector'),binary=Buffer.from('verified-core-fixture');
  await mkdir(directory);
  await writeFile(join(directory,'clawchat-connect-core'),binary);
  f.options.clawchat.delivery.connectBin=join(directory,'clawchat-connect');
  f.options.pluginUpdates.dshExecutable='/unavailable/dsh';
  writeState(join(f.options.dataDir,'connector-override.json'),{directory,
    binarySha256:createHash('sha256').update(binary).digest('hex'),coreCapabilities:updateCompatibility.coreCapabilities});
  const host=connectUpdateHost(f.options,{
    runSync:(_bin,args)=>args[0].endsWith('/platform-query.mjs')?JSON.stringify([{pluginId,version:current,status:'active',source:{type:'local',path:'/fixture'},target:'linux-x64',integrity:'sha256-fixture'}]):JSON.stringify({agents:{agent:{runtime:{pluginId,capabilityId:'deepseek-harness'}}}}),
    run:async (bin,args)=>{
      assert.equal(bin,f.options.clawchat.delivery.connectBin);
      assert.equal(args[0],'__clawnest-state','Neither Core nor DSH --version may gate updates');
      return {stdout:JSON.stringify({ownerId:clawchat.sender,conversationId:clawchat.conversation,available:true,connected:true,running:0,queued:0})};
    },
    fetchImpl:async (url,request)=>{
      assert.equal(url,'http://127.0.0.1:47822/core/v1/plugins/'+pluginId+'/update');
      assert.equal(request.headers['X-ClawChat-Connect-Core-Config-Path'],configPath);
      assert.equal(request.method,'POST');
      assert.deepEqual(JSON.parse(request.body),{source:'github:'+repository+'@'+release.tag});
      return Response.json({active:true});
    },
  });
  assert.equal(host.installed().version,current);
  assert.equal((await host.identity()).idle,true);
  assert.deepEqual(await host.versions(),{dataSchema:updateCompatibility.dataSchema});
  verifyUpdateCompatibility(await host.versions(),updateCompatibility);
  assert.equal(await host.change('update',{source:'github:'+repository+'@'+release.tag}),true);
  await writeFile(join(directory,'clawchat-connect-core'),'changed-core');
  await writeFile(join(f.options.dataDir,'connector-override.json'),'unreadable legacy record');
  assert.deepEqual(await host.versions(),{dataSchema:updateCompatibility.dataSchema});
});

const requirement={minimumVersion:'0.2.22',upgradeVersion:'0.2.22'};
const prerequisites={clawchatIntegration:requirement};
function nativeStatus(version='0.2.20') {
  return {status:'running',selected:{id:version+'-package',version},
    running:{id:version+'-package',version,health:{version,identity:'agent-identity',ready:true,connected:true,draining:false}}};
}

async function connectorFixture(t,mode='ok') {
  const f=await fixture(t,mode),candidate={...release,prerequisites};
  f.discover=async()=>candidate;
  f.connectorCalls=[];
  f.connector={
    async check(){return {state:'available',current:'0.2.20',latest:'0.2.99',automaticUpdate:false,managedBy:'user'};},
    async prepare(){f.connectorCalls.push('prepare');throw Error('No automatic preparation');},
    async upgrade(){f.connectorCalls.push('upgrade');throw Error('No automatic upgrade');},
    async rollback(){f.connectorCalls.push('rollback');throw Error('No automatic rollback');},
  };
  f.platform={status:async()=>nativeStatus('0.2.26'),prepare:async()=>{throw Error('Satisfied minimum must not query the catalog');},submit:async()=>{throw Error('Satisfied minimum must not update platform');}};
  f.service=createPluginUpdates(f.options,'fixture',{host:f.host,connector:f.connector,platform:f.platform,discover:f.discover});
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  f.job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  return f;
}

test('publisher defaults follow policy while each release uses only its authenticated requirements',async()=>{
  const policy=JSON.parse(await readFile(new URL('../src/assets/update-requirements.json',import.meta.url),'utf8'));
  assert.deepEqual(updatePrerequisites,validateUpdatePrerequisites(policy.prerequisites??undefined));
  const plain=gitRelease(next);
  const withoutMinimum=await discoverPluginRelease({repository},current,{tag:'v'+next,fetchImpl:async u=>
    new URL(u).hostname==='api.github.com'?Response.json(plain.row):new Response(plain.manifestBody)});
  assert.equal(withoutMinimum.prerequisites,undefined,'Target releases do not inherit this installation’s publisher minimum');
  const git=gitRelease(next,{prerequisites});
  const found=await discoverPluginRelease({repository},current,{tag:'v'+next,fetchImpl:async u=>
    new URL(u).hostname==='api.github.com'?Response.json(git.row):new Response(git.manifestBody)});
  assert.deepEqual(found.prerequisites,prerequisites);
  for(const bad of [null,{}, {clawchatIntegration:{...requirement,executable:'/bin/false'}},
    {clawchatIntegration:{...requirement,minimumVersion:'future'}},
    {clawchatIntegration:{...requirement,upgradeVersion:'0.2.21'}},
    {clawchatIntegration:{...requirement,officialOnly:'yes'}}])assert.throws(()=>validateUpdatePrerequisites(bad));
});

test('a satisfied declared minimum skips platform catalog and mutations independently of latest-version advice',async t=>{
  const f=await connectorFixture(t);
  const offer=await f.service.perform(clawchat,{action:'check'},'检查更新');
  assert.deepEqual(offer.connector,{state:'available',current:'0.2.20',latest:'0.2.99',automaticUpdate:false,managedBy:'user'});
  assert.match(offer.interruption,/只更新鲸栖/);
  assert.equal(offer.platformRequirements[0].state,'satisfied');
  assert.equal((await executePluginUpdate(f.options,f.job.jobId,f)).phase,'completed');
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.connectorCalls,[]);
  assert.equal(await readFile(f.userState,'utf8'),'first entry');
});

test('connector check outages and newer versions neither block nor mutate the connector during Whale Nest updates',async t=>{
  for(const mode of ['unavailable','newer']) {
    const f=await connectorFixture(t);
    f.connector.check=async()=>{
      if(mode==='unavailable')throw Error('Official version service unavailable');
      return {state:'current',current:'0.2.99',latest:'0.2.99',automaticUpdate:false,managedBy:'user'};
    };
    const offer=await f.service.perform(clawchat,{action:'check'},'检查更新');
    assert.equal(offer.state,'available');
    assert.equal(offer.connector.state,mode==='unavailable'?'unavailable':'current');
    assert.equal((await executePluginUpdate(f.options,f.job.jobId,f)).phase,'completed',mode);
    assert.deepEqual(f.connectorCalls,[],mode);
  }
});

test('connector checks remain visible when Whale Nest has no release or its release service fails',async t=>{
  for(const failed of [false,true]) {
    const f=await connectorFixture(t);
    const service=createPluginUpdates(f.options,'fixture',{host:f.host,connector:f.connector,discover:async()=>{
      if(failed)throw Error('Release service unavailable');
      return null;
    }});
    const result=await service.perform(clawchat,{action:'check'},'检查更新');
    assert.equal(result.state,failed?'check-failed':'current');
    assert.equal(result.connector.state,'available');
    assert.equal(result.connector.current,'0.2.20');
  }
});

test('automatic checks do not push independent connector updates while retaining the six-hour cache and check visibility',async t=>{
  const f=await fixture(t);let checks=0;
  const notices=new Map();
  const service=createPluginUpdates(f.options,'fixture',{host:f.host,discover:async()=>null,
    connector:{check:async()=>{checks++;return {state:'available',current:'0.2.26',latest:'0.2.27'};}},
    target:()=>({ok:true,route:clawchat}),notify:intent=>notices.set(intent.id,intent)});
  await service.tick();await service.tick();
  assert.equal(checks,1);
  assert.equal(notices.size,0,'Background tick must not push independent connector reminders');
  const checked=await service.perform(clawchat,{action:'check'},'检查更新');
  assert.equal(checked.state,'current');
  assert.equal(checked.connector.state,'available');
  assert.equal(checked.connector.latest,'0.2.27');
});

test('Whale Nest rejection and rollback never roll back the independently managed connector',async t=>{
  for(const mode of ['rejected','unhealthy']) {
    const f=await connectorFixture(t,mode);
    const result=await executePluginUpdate(f.options,f.job.jobId,f);
    assert.equal(result.phase,mode==='rejected'?'failed':'rolled-back');
    assert.deepEqual(f.connectorCalls,[]);
    assert.equal(f.calls.some(([op])=>op==='select'),mode==='unhealthy');
    if(mode==='unhealthy')assert.equal(await readFile(f.userState,'utf8'),'first entry and newly added entry');
  }
});

test('legacy pending connector intents stop for manual verification without replay or rollback',async t=>{
  for(const phase of ['connector-submitting','connector-updating','connector-rolling-back','uncertain']) {
    const f=await connectorFixture(t),file=updateProgress(f.options,f.job.jobId);
    const change={before:{selectedId:'old',identity:'agent'},target:'new',jobId:'old-job'};
    writeState(file,{phase,reason:'connector-ack-unknown',connector:change,identity:'original-private-binding'});
    for(let attempt=0;attempt<2;attempt++) {
      const result=await executePluginUpdate(f.options,f.job.jobId,f);
      assert.equal(result.phase,'uncertain');assert.equal(result.reason,'legacy-connector-task-manual');
      assert.deepEqual(result.connector,change);
    }
    assert.deepEqual(f.connectorCalls,[]);assert.deepEqual(f.calls,[]);
  }
});

test('the official version adapter only issues status and check, reports actual running version and filters unrelated data',async t=>{
  const f=await fixture(t),calls=[];
  f.options.clawchat.delivery.connectBin='/retired/custom/clawchat-connect';
  writeState(join(f.options.dataDir,'connector-override.json'),{baseVersion:'0.2.20'});
  const adapter=createOfficialConnectorInspector(f.options,{run:async(bin,args,settings)=>{
    assert.equal(bin,'/usr/local/bin/clawchat-dsh');assert.equal(settings.cwd,f.options.cwd);calls.push(args);
    return {stdout:JSON.stringify(args[1]==='status'?{...nativeStatus('0.2.26'),selected:{version:'0.2.28'}}:
      {status:'update_available',secret:'never expose',release:{version:'0.2.27',runtime:'deepseek-harness',plugin:'clawchat-connect'}})};
  }});
  const checked=await adapter.check();
  assert.equal(checked.current,'0.2.26');assert.equal(checked.latest,'0.2.27');assert.equal(checked.state,'available');
  assert.equal(checked.automaticUpdate,false);assert.equal(checked.managedBy,'user');assert.equal(checked.secret,undefined);
  assert.deepEqual(Object.keys(adapter),['check']);
  assert.deepEqual(calls.sort((a,b)=>a[1].localeCompare(b[1])),[['plugin','check'],['plugin','status']]);
});

test('version checks preserve the running version on release lookup failure and never recommend a downgrade',async t=>{
  const f=await fixture(t);
  for(const mode of ['offline','foreign','older','malformed','missing-running']) {
    const adapter=createOfficialConnectorInspector(f.options,{run:async(_bin,args)=>{
      if(args[1]==='status')return {stdout:JSON.stringify(mode==='missing-running'?{selected:{version:'0.2.28'}}:nativeStatus('0.2.26'))};
      if(mode==='offline')throw Error('Offline');
      return {stdout:JSON.stringify({status:'update_available',release:{version:mode==='older'?'0.2.25':mode==='malformed'?'bad':'0.2.27',
        runtime:'deepseek-harness',plugin:mode==='foreign'?'other':'clawchat-connect'}})};
    }});
    const checked=await adapter.check();
    assert.equal(checked.current,mode==='missing-running'?undefined:'0.2.26',mode);
    assert.equal(checked.state,mode==='older'?'current':'unavailable',mode);
    assert.equal(checked.automaticUpdate,false);
  }
});

test('failed Whale Nest jobs require a fresh explicit confirmation and retry gets its own receipt',async t=>{
  const f=await connectorFixture(t,'rejected');
  assert.equal((await executePluginUpdate(f.options,f.job.jobId,f)).phase,'failed');
  const retried=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  assert.notEqual(retried.jobId,f.job.jobId);assert.equal(retried.state,'queued');
  assert.equal(readState(updateProgress(f.options,f.job.jobId),null).phase,'failed');
});

test('unhealthy updates use normalized public rollback metadata and preserve new data through lost ACKs and worker recovery',async t=>{
 for(const mode of ['valid','lost-ack','recovery','missing','wrong-version','wrong-integrity']){
  const f=await fixture(t,'unhealthy');
  let rows;
  async function refresh(){
   const selected={...f.state.installed,pluginId};
   if(selected.version===next){
    selected.status='error';
    const retained={...old,installationConfiguration:{token:'never-export'},capabilityConfigurations:{secret:'hidden'}};
    if(mode==='wrong-version')retained.version='0.3.0-other';
    if(mode==='wrong-integrity')retained.integrity='sha256-'+Buffer.alloc(32,7).toString('base64');
    if(mode==='missing')delete selected.retainedVersions;
    else selected.retainedVersions=[retained];
   }
   rows=await queryPlatformPlugins(f.options.clawchat.delivery.configPath,{fetchImpl:async()=>Response.json([selected])});
  }
  await refresh();
  const change=f.host.change;
  f.host.installed=()=>installedPlugin(f.options,pluginId,{run:(_bin,args)=>{
   assert.ok(args[0].endsWith('/platform-query.mjs'));return JSON.stringify(rows);
  }});
  f.host.change=async(action,body)=>{
   if(mode==='recovery'&&action==='select'){f.calls.push([action,body]);throw Error('Selection accepted; completion delayed');}
   const accepted=await change(action,body);await refresh();
   if(mode==='lost-ack'&&action==='select')throw Error('Response lost after selection');
   return accepted;
  };
  await f.service.perform(clawchat,{action:'check'},'检查更新');
  const job=await f.service.perform(clawchat,{action:'confirm',version:next},'确认更新 '+next);
  let result=await executePluginUpdate(f.options,job.jobId,f);
  if(mode==='recovery'){
   assert.equal(result.phase,'uncertain');assert.equal(result.reason,'rollback-unconfirmed');
   assert.equal(f.calls.filter(([op])=>op==='select').length,1);
   f.state.installed=old;f.state.active=true;await refresh();
   result=await executePluginUpdate(f.options,job.jobId,{...f,host:{...f.host}});
  }
  const restored=['valid','lost-ack','recovery'].includes(mode);
  assert.equal(result.phase,restored?'rolled-back':'uncertain',mode);
  if(restored)assert.equal(f.host.installed().version,current,mode);
  else assert.equal(result.reason,'rollback-point-unconfirmed',mode);
  assert.equal(f.calls.filter(([op])=>op==='select').length,restored?1:0,mode);
  assert.equal(await readFile(f.userState,'utf8'),'first entry and newly added entry',mode);
  assert.ok(!JSON.stringify(rows).includes('never-export'),mode);
  await executePluginUpdate(f.options,job.jobId,f);
  assert.equal(f.calls.filter(([op])=>op==='select').length,restored?1:0,mode);
 }
});

test('confirmation accepts natural replies with ClawChat headers and manual check suppresses duplicate push', async t => {
  const f = await fixture(t);
  const tool = f.service.tool(clawchat);
  const checked = await tool.execute({ action: 'check' }, toolContext('有新版本升级么'));
  assert.equal(checked.state, 'available');
  assert.equal(checked.needsConfirmation, true);
  assert.equal(checked.confirmAction, 'confirm');
  // Owner just manually saw this release: background tick must not immediately spam a duplicate push notice.
  await f.service.tick();
  assert.equal(f.notices.size, 0);

  // A message containing ONLY platform headers (empty human text) is still rejected.
  const emptyAfterStrip = await tool.execute({ action: 'confirm', version: next }, toolContext(
    '<clawchat_turn_context>\n{"origin":"clawchat"}\n</clawchat_turn_context>\n\n' +
    '<clawchat_agent_behavior>\nCurrent owner behavior setting:\n确认更新 ' + next + '\n</clawchat_agent_behavior>\n'
  ));
  assert.equal(emptyAfterStrip.ok, false);
  assert.match(emptyAfterStrip.message, /确认/);

  // Natural owner confirmation wrapped with <clawchat_agent_behavior> (even cleared/empty) and <clawchat_recalled_messages> succeeds.
  const confirmed = await tool.execute({ action: 'confirm', version: next }, toolContext(
    '<clawchat_turn_context>\n{"origin":"clawchat"}\n</clawchat_turn_context>\n\n' +
    '<clawchat_recalled_messages>\nThe user recalled msg_1.\n</clawchat_recalled_messages>\n\n' +
    '<clawchat_agent_behavior>\nCurrent owner behavior setting; replaces previous ClawChat behavior settings; empty means cleared:\n\n</clawchat_agent_behavior>\n\n升级'
  ));
  assert.equal(confirmed.state, 'queued');
  assert.equal(confirmed.target, next);
  for (const hint of [checked.interruption, confirmed.interruption]) {
    assert.match(hint, /1[-–]2\s*分钟/);
    assert.match(hint, /短暂延迟|重连/);
    assert.match(hint, /更新完.*告诉/);
    assert.doesNotMatch(hint, /切换中报错/);
  }
  assert.match(tool.description, /1[-–]2\s*分钟/);
  assert.match(tool.description, /schedule|空闲|半夜/);
  assert.doesNotMatch(tool.description, /切换中报错/);
});

test('worker deferTerminalDelivery marks terminal outcomes as handover with completedAt while still delivering uncertain fallback', async t => {
  for (const mode of ['ok', 'unhealthy', 'rejected']) {
    const f = await fixture(t, mode);
    let directCalls = 0;
    const delivery = { async sendText() { directCalls++; return { messageId: 'direct' }; } };
    await f.service.perform(clawchat, { action: 'check' }, '检查更新');
    const job = await f.service.perform(clawchat, { action: 'confirm', version: next }, '升级');
    const result = await executePluginUpdate(f.options, job.jobId, { ...f, delivery, deferTerminalDelivery: true });
    const expectedPhase = mode === 'ok' ? 'completed' : mode === 'unhealthy' ? 'rolled-back' : 'failed';
    assert.equal(result.phase, expectedPhase, mode);
    assert.equal(directCalls, 0, 'Terminal outcome should be handed over to main process');
    assert.ok(Number.isFinite(result.completedAt), 'Terminal outcome must persist completedAt');
    const key = updateResultId(job.jobId, expectedPhase);
    assert.equal(result.notices[key].state, 'handover');
    const notice = updateResultNotice(readState(updateFiles(f.options).request), result);
    assert.equal(notice.kind, 'plugin-update-result:' + expectedPhase);
    assert.ok(notice.facts.length > 0 && notice.fallback.length > 0);
  }
  // Uncertain outcome still sends directly via worker fallback delivery.
  const u = await fixture(t, 'unknown');
  let uncertainCalls = 0;
  const uDelivery = { async sendText() { uncertainCalls++; return { messageId: 'fallback-uncertain' }; } };
  await u.service.perform(clawchat, { action: 'check' }, '检查更新');
  const uJob = await u.service.perform(clawchat, { action: 'confirm', version: next }, '升级');
  const uResult = await executePluginUpdate(u.options, uJob.jobId, { ...u, delivery: uDelivery, deferTerminalDelivery: true });
  assert.equal(uResult.phase, 'uncertain');
  assert.equal(uncertainCalls, 1, 'Uncertain outcome must still use worker direct fallback delivery');
});

test('main process tick hands over worker terminal notices into outbox with replyNotice once', async t => {
  for (const schedule of ['now', 'idle']) {
    const f = await fixture(t);
    let clock = 1_000_000;
    const queued = [];
    const service = createPluginUpdates(f.options, join(f.options.dataDir, 'instance.json'), {
      now: () => clock,
      host: f.host,
      connector: f.connector,
      discover: f.discover,
      target: () => ({ ok: true, route: qq }),
      offpeak: { lastOwnerAt: () => clock - 35 * 60_000, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => false },
      notify: intent => queued.push(intent),
      launch: () => {},
    });
    await service.perform(clawchat, { action: 'check' }, '检查更新');
    const job = await service.perform(clawchat, { action: 'confirm', version: next, schedule }, '升级');
    if (schedule === 'idle') {
      clock += 31 * 60_000;
      await service.tick({ notices: false });
    }
    await executePluginUpdate(f.options, job.jobId, { ...f, now: () => clock, delivery: undefined, deferTerminalDelivery: true });
    await service.tick({ notices: false });
    await service.tick({ notices: false });
    assert.equal(queued.length, 1, schedule);
    assert.equal(queued[0].source, 'plugin-update-result');
    assert.deepEqual(queued[0].route, clawchat);
    assert.equal(queued[0].deferQuietHours, schedule !== 'now');
    assert.equal(queued[0].completedAt, clock);
    assert.equal(queued[0].replyNotice.kind, 'plugin-update-result:completed');
    assert.equal(queued[0].replyNotice.allowQuietHours, true);
    const saved = readState(updateProgress(f.options, job.jobId));
    assert.equal(saved.notices[updateResultId(job.jobId, 'completed')].state, 'delegated');
  }
});

test('offpeak schedule idle waits for 30m idle (including confirmedAt floor), no busy/call, and supports status/cancel/upgrade/expiry', async t => {
  const f = await fixture(t);
  let clock = 10_000_000, lastOwnerAt = clock - 60 * 60_000, isBusy = false, inCall = false;
  const launches = [], queued = [];
  const service = createPluginUpdates(f.options, join(f.options.dataDir, 'instance.json'), {
    now: () => clock,
    host: f.host,
    connector: f.connector,
    discover: f.discover,
    busy: () => isBusy,
    offpeak: { lastOwnerAt: () => lastOwnerAt, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => inCall },
    launch: id => { launches.push(id); },
    notify: intent => queued.push(intent),
  });
  await service.perform(clawchat, { action: 'check' }, '检查更新');
  const scheduled = await service.perform(clawchat, { action: 'confirm', version: next, schedule: 'idle' }, '等我不聊了再更');
  assert.equal(scheduled.state, 'scheduled');
  assert.equal(scheduled.schedule, 'idle');
  assert.equal(scheduled.effectiveSchedule, 'idle');
  assert.equal(scheduled.idleMinutesRequired, 30);
  assert.equal(scheduled.expiresAt, clock + 48 * 60 * 60_000);
  const status = await service.perform(clawchat, { action: 'status' }, '查看更新进度');
  assert.equal(status.state, 'scheduled');
  assert.equal(status.schedule, 'idle');
  assert.equal(status.idleMinutesRequired, 30);
  assert.equal(status.expiresAt, scheduled.expiresAt);

  // Even when lastOwnerAt was 60m ago, confirmedAt protects against immediate trigger.
  await service.tick({ notices: false });
  assert.equal(launches.length, 0);

  // Owner chats at +10m; at +35m only 25m idle since last message -> still waiting.
  clock += 10 * 60_000;
  lastOwnerAt = clock;
  clock += 25 * 60_000;
  await service.tick({ notices: false });
  assert.equal(launches.length, 0);

  // At +40m (30m idle), active call or busy still blocks.
  clock += 5 * 60_000;
  inCall = true;
  await service.tick({ notices: false });
  assert.equal(launches.length, 0);
  inCall = false;
  isBusy = true;
  await service.tick({ notices: false });
  assert.equal(launches.length, 0);

  // Once idle, not busy, no call -> transitions to queued and launches worker.
  isBusy = false;
  await service.tick({ notices: false });
  assert.deepEqual(launches, [scheduled.jobId]);
  assert.equal(readState(updateProgress(f.options, scheduled.jobId)).phase, 'queued');
  assert.equal(readState(updateFiles(f.options).request).schedule, 'idle');

  // Cancel during scheduled: immediate cancelled without launching worker or async push.
  const c = await fixture(t);
  let cClock = 20_000_000;
  const cLaunches = [], cNotices = [];
  const cService = createPluginUpdates(c.options, join(c.options.dataDir, 'instance.json'), {
    now: () => cClock, host: c.host, connector: c.connector, discover: c.discover,
    offpeak: { lastOwnerAt: () => cClock, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => false },
    launch: id => { cLaunches.push(id); }, notify: intent => cNotices.push(intent),
  });
  await cService.perform(clawchat, { action: 'check' }, '检查更新');
  const cJob = await cService.perform(clawchat, { action: 'confirm', version: next, schedule: 'idle' }, '晚点更');
  const cancelled = await cService.perform(clawchat, { action: 'cancel', version: next }, '取消更新');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.reason, 'cancelled-by-owner');
  await cService.tick({ notices: false });
  assert.equal(cLaunches.length, 0);
  assert.equal(cNotices.length, 0);

  // In-place upgrade from scheduled -> now keeps same jobId and clears expiresAt.
  const uJob = await cService.perform(clawchat, { action: 'confirm', version: next, schedule: 'idle' }, '晚点更');
  const upgraded = await cService.perform(clawchat, { action: 'confirm', version: next, schedule: 'now' }, '算了现在更吧');
  assert.equal(upgraded.jobId, uJob.jobId);
  assert.equal(upgraded.state, 'queued');
  assert.equal(readState(updateFiles(c.options).request).schedule, 'now');
  assert.equal(readState(updateFiles(c.options).request).expiresAt, undefined);
  await cService.tick({ notices: false });
  assert.deepEqual(cLaunches, [uJob.jobId]);

  // 48h expiry closes scheduled job to cancelled with schedule-expired notice.
  const e = await fixture(t);
  let eClock = 30_000_000;
  const eNotices = [], eLaunches = [];
  const eService = createPluginUpdates(e.options, join(e.options.dataDir, 'instance.json'), {
    now: () => eClock, host: e.host, connector: e.connector, discover: e.discover,
    offpeak: { lastOwnerAt: () => eClock, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => false },
    launch: id => { eLaunches.push(id); }, notify: intent => eNotices.push(intent),
  });
  await eService.perform(clawchat, { action: 'check' }, '检查更新');
  const eJob = await eService.perform(clawchat, { action: 'confirm', version: next, schedule: 'idle' }, '晚点更');
  eClock += 48 * 60 * 60_000;
  await eService.tick({ notices: false });
  assert.equal(eLaunches.length, 0);
  const expiredState = readState(updateProgress(e.options, eJob.jobId));
  assert.equal(expiredState.phase, 'cancelled');
  assert.equal(expiredState.reason, 'schedule-expired');
  assert.equal(eNotices.length, 1);
  assert.equal(eNotices[0].source, 'plugin-update-result');
  assert.equal(eNotices[0].deferQuietHours, true);
  assert.equal(eNotices[0].replyNotice.kind, 'plugin-update-result:cancelled');
});

test('offpeak schedule night waits for quiet hours and degrades to idle when no quiet hours exist', async t => {
  const f = await fixture(t);
  let clock = 40_000_000, quiet = false;
  const launches = [];
  const service = createPluginUpdates(f.options, join(f.options.dataDir, 'instance.json'), {
    now: () => clock, host: f.host, connector: f.connector, discover: f.discover,
    offpeak: { lastOwnerAt: () => clock - 60 * 60_000, isQuietHours: () => quiet, hasQuietHours: () => true, activeCall: () => false },
    launch: id => { launches.push(id); },
  });
  await service.perform(clawchat, { action: 'check' }, '检查更新');
  const job = await service.perform(clawchat, { action: 'confirm', version: next, schedule: 'night' }, '半夜自己更');
  assert.equal(job.state, 'scheduled');
  assert.equal(job.schedule, 'night');
  assert.equal(job.effectiveSchedule, 'night');
  clock += 60 * 60_000;
  await service.tick({ notices: false });
  assert.equal(launches.length, 0, 'Daytime must not trigger night schedule even when idle > 30m');
  quiet = true;
  await service.tick({ notices: false });
  assert.deepEqual(launches, [job.jobId]);

  // When awakeFrom=0, awakeTo=24 (hasQuietHours=false), night degrades to idle with explicit note.
  const g = await fixture(t);
  let gClock = 50_000_000;
  const gOwnerAt = gClock;
  const gLaunches = [];
  const gService = createPluginUpdates(g.options, join(g.options.dataDir, 'instance.json'), {
    now: () => gClock, host: g.host, connector: g.connector, discover: g.discover,
    offpeak: { lastOwnerAt: () => gOwnerAt, isQuietHours: () => false, hasQuietHours: () => false, activeCall: () => false },
    launch: id => { gLaunches.push(id); },
  });
  await gService.perform(clawchat, { action: 'check' }, '检查更新');
  const degraded = await gService.perform(clawchat, { action: 'confirm', version: next, schedule: 'night' }, '半夜自己更');
  assert.equal(degraded.state, 'scheduled');
  assert.equal(degraded.schedule, 'night');
  assert.equal(degraded.effectiveSchedule, 'idle');
  assert.match(degraded.note, /30\s*分钟/);
  gClock += 30 * 60_000;
  await gService.tick({ notices: false });
  assert.deepEqual(gLaunches, [degraded.jobId]);
});

test('quiet-hours delivery gate holds offpeak results until awake or owner speaks, while immediate results narrate and ignore proactivePlatform', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'whalenest-update-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let at = Date.parse('2026-12-07T16:00:00Z'); // 00:00+08 quiet hours
  const options = {
    instanceId: 'gate-test', dataDir: dir, cwd: dir, owners: [clawchat, qq],
    clawchat: { route: clawchat }, qq: { enabled: true }, activities: { automatic: true, maxDailyBackgroundModelCalls: 10 },
  };
  const policy = createCompanionPolicy(options, clawchat, { now: () => at, available: () => true });
  // Switch proactivePlatform to qq: plugin-update-result must still return to original clawchat route, unlike plugin-update-available.
  policy.configure({ proactivePlatform: 'qq' });
  const availableNotice = { id: 'avail-1', route: clawchat, source: 'plugin-update-available' };
  assert.equal(checkUpdateDeliveryGate(availableNotice, policy, {}, () => at), 'suppressed');

  const immediateResult = {
    id: 'res-now', route: clawchat, source: 'plugin-update-result',
    deferQuietHours: false, completedAt: at,
    replyNotice: { kind: 'plugin-update-result:completed', facts: '鲸栖已更新到 1.4.3', fallback: '我已经更新到 1.4.3 啦。', allowQuietHours: true },
  };
  assert.equal(checkUpdateDeliveryGate(immediateResult, policy, {}, () => at), null, 'Immediate update delivers even during quiet hours and regardless of proactivePlatform');

  // Narrator with allowQuietHours narrates even during quiet hours.
  let llmCalls = 0;
  const narrator = createReplyNarrator({
    get: () => ({
      stream() {
        llmCalls++;
        return (async function* () {
          yield { type: 'text-delta', text: '升级好回来啦，咱们接着聊。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    }),
  }, { policy, getConfig: () => ({ model: { provider: 'fixture', model: 'test' } }), getPersona: () => ({ name: '大肥鱼', body: '温和陪伴人格' }) });
  assert.equal(await narrator(immediateResult.replyNotice), '升级好回来啦，咱们接着聊。');
  assert.equal(llmCalls, 1);

  // Offpeak result during quiet hours is held silently until morning OR owner speaks first.
  const completedAt = at;
  const offpeakResult = {
    id: 'res-offpeak', route: clawchat, source: 'plugin-update-result',
    deferQuietHours: true, completedAt,
    replyNotice: { kind: 'plugin-update-result:completed', facts: '夜间错峰已更新到 1.4.3', fallback: '昨晚趁你休息悄悄升级好啦。', allowQuietHours: true },
  };
  assert.equal(checkUpdateDeliveryGate(offpeakResult, policy, {}, () => at), 'quiet-hours');
  // Morning arrives (09:00+08 = 01:00Z): released!
  at = Date.parse('2026-12-08T01:00:00Z');
  assert.equal(checkUpdateDeliveryGate(offpeakResult, policy, {}, () => at), null);
  // Back to quiet hours (01:00+08 = 17:00Z), still held until owner speaks after completedAt.
  at = Date.parse('2026-12-07T17:00:00Z');
  const nightCompletedAt = at;
  const offpeakNight = { ...offpeakResult, completedAt: nightCompletedAt };
  assert.equal(checkUpdateDeliveryGate(offpeakNight, policy, {}, () => at), 'quiet-hours');
  // Owner speaks at 01:05+08: lastOwnerAt > completedAt -> immediately released!
  at += 5 * 60_000;
  policy.input('睡不着聊会儿', { id: 'owner-msg-1', route: clawchat });
  assert.equal(checkUpdateDeliveryGate(offpeakNight, policy, {}, () => at), null);
});

test('unlinking QQ after scheduling/confirming an update prioritizes cancel and falls back result notice to ClawChat owner without crashing',async t=>{
  // Case 1: QQ-requested update cancelled after QQ unlink
  const f1=await fixture(t);
  await f1.service.perform(qq,{action:'check'},'检查更新');
  const job1=await f1.service.perform(qq,{action:'confirm',version:next},'确认更新 '+next);
  // Unlink QQ from owners
  f1.options.owners=[clawchat];
  // Owner cancels from ClawChat
  const cancelRes=await f1.service.perform(clawchat,{action:'cancel',version:next},'取消更新 '+next);
  assert.equal(cancelRes.state,'cancel-requested');
  const prog1=await executePluginUpdate(f1.options,job1.jobId,{...f1,deferTerminalDelivery:true});
  assert.equal(prog1.phase,'cancelled','Cancelled update must settle cleanly even after QQ unlink');
  await f1.service.tick({notices:false});
  const notice1=f1.notices.get(updateResultId(job1.jobId,'cancelled'));
  assert.ok(notice1,'Cancelled notice must fall back to ClawChat owner route');
  assert.equal(notice1.route.channel,'clawchat');
  assert.equal(f1.service.active(),false,'Delegated fallback notice must not keep update active forever');

  // Case 2: QQ-requested queued update without cancel after QQ unlink fails cleanly (no unhandled throw) and notifies ClawChat
  const f2=await fixture(t);
  await f2.service.perform(qq,{action:'check'},'检查更新');
  const job2=await f2.service.perform(qq,{action:'confirm',version:next},'确认更新 '+next);
  f2.options.owners=[clawchat];
  const prog2=await executePluginUpdate(f2.options,job2.jobId,{...f2,deferTerminalDelivery:true});
  assert.equal(prog2.phase,'failed','Invalid QQ requester route must settle to failed instead of crashing in a loop');
  assert.equal(f2.calls.length,0);
  await f2.service.tick({notices:false});
  const notice2=f2.notices.get(updateResultId(job2.jobId,'failed'));
  assert.ok(notice2,'Failed notice must fall back to ClawChat owner route');
  assert.equal(notice2.route.channel,'clawchat');
  assert.equal(f2.service.active(),false);
});

test('P1-12: plugin-update-available respects quiet hours and paused, uncertain worker direct delivery respects deferQuietHours, and host.identity().idle senses in-flight QQ turns', async t => {
  // 1. plugin-update-available 6h check respects quiet hours & paused (via offpeak and companion-policy.json)
  const f1 = await fixture(t);
  let at = Date.parse('2026-12-07T18:00:00Z'); // 02:00 Asia/Shanghai (quiet hours for 9..23)
  let discoverCalls = 0;
  const notices = [];
  const policyFile = join(f1.options.dataDir, 'companion-policy.json');
  writeState(policyFile, { schema: 2, settings: { paused: false, timezone: 'Asia/Shanghai', awakeFrom: 9, awakeTo: 23 }, lastOwnerAt: at - 60 * 60_000 });
  const service = createPluginUpdates(f1.options, join(f1.options.dataDir, 'instance.json'), {
    now: () => at,
    host: f1.host,
    connector: f1.connector,
    discover: async () => { discoverCalls++; return release; },
    target: () => ({ ok: true, route: clawchat }),
    notify: intent => notices.push(intent),
  });
  // Quiet hours -> suppressed (no discover / no notice)
  await service.tick();
  assert.equal(discoverCalls, 0, 'Quiet hours must suppress plugin-update-available background check');
  assert.equal(notices.length, 0);
  // Daytime (10:00+08 = 02:00Z) but paused -> suppressed
  at = Date.parse('2026-12-08T02:00:00Z');
  writeState(policyFile, { schema: 2, settings: { paused: true, timezone: 'Asia/Shanghai', awakeFrom: 9, awakeTo: 23 }, lastOwnerAt: at - 60 * 60_000 });
  await service.tick();
  assert.equal(discoverCalls, 0, 'Paused policy must suppress plugin-update-available background check');
  assert.equal(notices.length, 0);
  // Daytime + unpaused -> runs and queues notice
  writeState(policyFile, { schema: 2, settings: { paused: false, timezone: 'Asia/Shanghai', awakeFrom: 9, awakeTo: 23 }, lastOwnerAt: at - 60 * 60_000 });
  await service.tick();
  assert.equal(discoverCalls, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].source, 'plugin-update-available');

  // 2. plugin-update-worker uncertain direct path respects deferQuietHours for offpeak schedules
  const f2 = await fixture(t, 'unknown');
  let nightClock = Date.parse('2026-12-07T18:00:00Z'); // 02:00 Asia/Shanghai
  writeState(join(f2.options.dataDir, 'companion-policy.json'), {
    schema: 2,
    settings: { paused: false, timezone: 'Asia/Shanghai', awakeFrom: 9, awakeTo: 23 },
    lastOwnerAt: nightClock - 60 * 60_000,
  });
  await f2.service.perform(clawchat, { action: 'check' }, '检查更新');
  const nightJob = await f2.service.perform(clawchat, { action: 'confirm', version: next, schedule: 'night' }, '半夜悄悄更');
  // Transition scheduled -> queued as if night trigger fired
  writeState(updateProgress(f2.options, nightJob.jobId), { phase: 'queued', schedule: 'night', updatedAt: nightClock });
  let directSends = 0;
  const directDelivery = { async sendText() { directSends++; return { messageId: 'uncertain-night-' + directSends }; } };
  const nightRes = await executePluginUpdate(f2.options, nightJob.jobId, {
    ...f2, now: () => nightClock, delivery: directDelivery, deferTerminalDelivery: true,
  });
  assert.equal(nightRes.phase, 'uncertain');
  assert.equal(directSends, 0, 'Uncertain worker direct delivery must respect quiet hours for offpeak schedules');
  // Morning arrives (10:00+08 = 02:00Z) -> next worker run delivers the pending uncertain notice
  const morningClock = Date.parse('2026-12-08T02:00:00Z');
  await executePluginUpdate(f2.options, nightJob.jobId, {
    ...f2, now: () => morningClock, delivery: directDelivery, deferTerminalDelivery: true,
  });
  assert.equal(directSends, 1, 'Uncertain notice must deliver once quiet hours end');

  // 3. host.identity().idle checks read-only QQ in-flight turn marker before restart
  const f3 = await fixture(t);
  const host = connectUpdateHost(f3.options, {
    runSync: (_bin, args) => args[0].endsWith('/platform-query.mjs')
      ? JSON.stringify([{ pluginId, version: current, status: 'active', source: { type: 'local', path: '/fixture' }, target: 'linux-x64', integrity: 'sha256-fixture' }])
      : JSON.stringify({ agents: { agent: { runtime: { pluginId, capabilityId: 'deepseek-harness' } } } }),
    run: async () => ({ stdout: JSON.stringify({ ownerId: clawchat.sender, conversationId: clawchat.conversation, available: true, connected: true, running: 0, queued: 0 }) }),
  });
  assert.equal((await host.identity()).idle, true);
  const qqTurnsFile = join(f3.options.dataDir, 'aurabot', 'qq-active-turns.json');
  writeState(qqTurnsFile, { active: true, count: 1, pid: process.pid, updatedAt: Date.now() });
  assert.equal((await host.identity()).idle, false, 'Active in-flight QQ turn must mark host.identity().idle as false');
  // Stale dead pid does not block forever
  writeState(qqTurnsFile, { active: true, count: 1, pid: 999999999, updatedAt: Date.now() });
  assert.equal((await host.identity()).idle, true, 'Stale QQ turn marker from dead PID must not block updates');
  // Cleared marker restores idle=true
  writeState(qqTurnsFile, { active: false, count: 0, pid: process.pid, updatedAt: Date.now() });
  assert.equal((await host.identity()).idle, true);
});

test('P1-6: switching proactivePlatform after suppressing pending plugin-update-available rebuilds delivery for new platform without spamming confirmed platform', async t => {
  const f = await fixture(t);
  const options = { ...f.options, owners: [clawchat, qq], qq: { enabled: true } };
  let at = Date.parse('2026-12-08T04:00:00Z'); // 12:00+08 awake
  const policy = createCompanionPolicy(options, clawchat, { now: () => at, available: () => true });
  policy.configure({ awakeFrom: 9, awakeTo: 23 });
  const outbox = {};
  const notify = intent => {
    if (outbox[intent.id]) return;
    if (intent.source === 'plugin-update-available' && intent.updateReleaseKey) {
      for (const existing of Object.values(outbox)) {
        if (existing.source !== 'plugin-update-available' || existing.updateReleaseKey !== intent.updateReleaseKey) continue;
        if (['confirmed', 'uncertain'].includes(existing.state)) return;
        if (existing.state === 'pending' && existing.route?.channel === intent.route?.channel) return;
      }
    }
    outbox[intent.id] = { ...intent, state: 'pending' };
  };
  const service = createPluginUpdates(options, join(f.options.dataDir, 'instance.json'), {
    now: () => at,
    discover: async () => release,
    host: f.host,
    connector: f.connector,
    target: policy.target,
    proactiveGeneration: policy.proactiveGeneration,
    notify,
    offpeak: { lastOwnerAt: () => at - 3600_000, isQuietHours: () => false, hasQuietHours: () => true, isPaused: () => false, activeCall: () => false },
  });

  // 1. Queued on clawchat
  await service.tick();
  const firstEntries = Object.values(outbox);
  assert.equal(firstEntries.length, 1);
  assert.equal(firstEntries[0].route.channel, 'clawchat');
  assert.ok(firstEntries[0].updateReleaseKey);

  // 2. Owner switches to qq -> old clawchat pending item gets suppressed by gate
  policy.configure({ proactivePlatform: 'qq' });
  assert.equal(checkUpdateDeliveryGate(firstEntries[0], policy, {}, () => at), 'suppressed');
  firstEntries[0].state = 'suppressed';

  // 3. Next tick must create a new pending notice for qq (not blocked by old suppressed ID)
  await service.tick();
  const qqEntries = Object.values(outbox).filter(e => e.route.channel === 'qq' && e.state === 'pending');
  assert.equal(qqEntries.length, 1, 'New platform must receive rebuilt update-available notice');
  assert.notEqual(qqEntries[0].id, firstEntries[0].id);

  // 4. Repeat tick on qq while pending or after confirmed must NOT duplicate
  await service.tick();
  assert.equal(Object.values(outbox).filter(e => e.route.channel === 'qq').length, 1);
  qqEntries[0].state = 'confirmed';
  await service.tick();
  assert.equal(Object.values(outbox).length, 2);
});

test('Stage 2 US-006: cross-channel re-confirmation of a scheduled update switches completion route while preserving confirm_joint signature boundary', async t => {
  // 1. Scheduled in QQ (idle) -> re-confirmed in ClawChat (now) switches route to ClawChat
  {
    const f = await fixture(t);
    let clock = 50_000_000;
    const notices = [], launches = [];
    const service = createPluginUpdates(f.options, join(f.options.dataDir, 'instance.json'), {
      now: () => clock, host: f.host, connector: f.connector, discover: f.discover,
      offpeak: { lastOwnerAt: () => clock, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => false },
      launch: id => { launches.push(id); },
      notify: intent => notices.push(intent),
    });
    await service.perform(qq, { action: 'check' }, '检查更新');
    const scheduled = await service.perform(qq, { action: 'confirm', version: next, schedule: 'idle' }, '等空闲了再更');
    assert.equal(scheduled.state, 'scheduled');
    assert.deepEqual(readState(updateFiles(f.options).request).route, qq);

    const switched = await service.perform(clawchat, { action: 'confirm', version: next, schedule: 'now' }, '算了现在就更吧');
    assert.equal(switched.jobId, scheduled.jobId);
    assert.equal(switched.state, 'queued');
    assert.deepEqual(readState(updateFiles(f.options).request).route, clawchat, 'Re-confirming scheduled update in ClawChat must switch request.route to ClawChat');

    const result = await executePluginUpdate(f.options, scheduled.jobId, f);
    assert.equal(result.phase, 'completed');
    const finalNotices = [...f.notices.values()].filter(n => n.source === 'plugin-update-result');
    assert.equal(finalNotices.length, 1);
    assert.deepEqual(finalNotices[0].route, clawchat, 'Completion report must route to latest confirming channel');
  }

  // 2. Scheduled in ClawChat (idle) -> re-confirmed in QQ (same schedule 'idle' AND changed schedule 'night') switches route to QQ
  {
    const f = await fixture(t);
    let clock = 60_000_000;
    const service = createPluginUpdates(f.options, join(f.options.dataDir, 'instance.json'), {
      now: () => clock, host: f.host, connector: f.connector, discover: f.discover,
      offpeak: { lastOwnerAt: () => clock, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => false },
      launch: () => {},
      notify: () => {},
    });
    await service.perform(clawchat, { action: 'check' }, '检查更新');
    const scheduled = await service.perform(clawchat, { action: 'confirm', version: next, schedule: 'idle' }, '空闲更');
    assert.deepEqual(readState(updateFiles(f.options).request).route, clawchat);

    // Same strategy cross-channel re-confirmation switches route to QQ
    const sameStrat = await service.perform(qq, { action: 'confirm', version: next, schedule: 'idle' }, '在QQ再确认一下空闲更');
    assert.equal(sameStrat.jobId, scheduled.jobId);
    assert.equal(sameStrat.state, 'scheduled');
    assert.deepEqual(readState(updateFiles(f.options).request).route, qq, 'Same-strategy cross-channel re-confirm must switch route to QQ');

    // Changing schedule to night from ClawChat switches route back to ClawChat
    const night = await service.perform(clawchat, { action: 'confirm', version: next, schedule: 'night' }, '改成半夜更');
    assert.equal(night.jobId, scheduled.jobId);
    assert.equal(night.schedule, 'night');
    assert.deepEqual(readState(updateFiles(f.options).request).route, clawchat);
  }

  // 3. confirm_joint scheduled job preserves original route signature security boundary
  {
    const f = await fixture(t);
    f.host.identity = async () => ({ accountId: 'acct-1', key: 'original-private-binding', idle: true });
    let clock = 70_000_000;
    const service = createPluginUpdates(f.options, join(f.options.dataDir, 'instance.json'), {
      now: () => clock, host: f.host, connector: f.connector, discover: f.discover,
      offpeak: { lastOwnerAt: () => clock, isQuietHours: () => false, hasQuietHours: () => true, activeCall: () => false },
      launch: () => {},
      notify: () => {},
    });
    await service.perform(clawchat, { action: 'check' }, '检查更新');
    const joint = await service.perform(clawchat, { action: 'confirm_joint', version: next, schedule: 'idle' }, '联合更新空闲升');
    assert.equal(joint.state, 'scheduled');
    const before = readState(updateFiles(f.options).request);
    assert.ok(before.authorization?.scope);

    // Re-confirming from QQ must NOT break authorization.scope === hash([instanceId, request.route])
    await service.perform(qq, { action: 'confirm', version: next, schedule: 'now' }, '现在更吧');
    const after = readState(updateFiles(f.options).request);
    assert.equal(after.schedule, 'now');
    assert.deepEqual(after.route, clawchat, 'confirm_joint request must keep signed original route');
    assert.equal(after.authorization.scope, before.authorization.scope);
  }
});
