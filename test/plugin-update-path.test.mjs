import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {discoverPluginRelease,pluginId,updateProtocol,updateTarget,validateUpdatePath} from '../src/plugin-release.mjs';
import {resolvePluginUpdatePlan,validatePluginUpdatePlan} from '../src/plugin-update-path.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPluginUpdates} from '../src/plugin-updates.mjs';
import {updateFiles,updateProgress} from '../src/plugin-update-worker.mjs';
import {readState} from '../src/state.mjs';
import {hash} from '../src/routing.mjs';
import {planPublicationRequirements} from '../src/publication-requirements.mjs';
import {editPublicationMinimum} from '../scripts/set-platform-minimum.mjs';

const repository='whalenest-fixture/releases';
const current='1.0.0-beta.4',first='1.0.0-beta.5',second='1.0.0-beta.6',target='1.0.0-beta.7';
const digest=value=>createHash('sha256').update(value).digest('hex');
const reference=version=>({version,sha256:digest(version)});
const path=versions=>({schema:1,steps:versions.map(reference)});

function fixtureRelease(version,metadataFields={}) {
  const tag='v'+version,root='https://github.com/'+repository+'/releases/download/'+tag+'/';
  const metadata={schema:1,pluginId,target:updateTarget,version,sha256:digest(version),
    compatibility:{dataSchema:1},notes:'Immutable fixture release',...metadataFields};
  const body=JSON.stringify(metadata);
  return {body,row:{tag_name:tag,immutable:true,draft:false,prerelease:version.includes('-'),assets:[
    {name:'whalenest-companion-'+version+'-'+updateTarget+'.connect-plugin',
      browser_download_url:root+'whalenest-companion-'+version+'-'+updateTarget+'.connect-plugin',digest:'sha256:'+metadata.sha256},
    {name:'distribution.json',browser_download_url:root+'distribution.json',digest:'sha256:'+digest(body)},
  ]}};
}

function fixture(rows,{listed=[target]}={}) {
  const releases=new Map(rows.map(([version,fields])=>[version,fixtureRelease(version,fields)])),requests=[];
  const config={repository,channel:'beta'};
  const fetchImpl=async value=>{
    const url=new URL(value);requests.push(url.href);
    if (url.origin==='https://api.github.com') {
      const prefix='/repos/'+repository+'/releases';
      if (url.pathname===prefix) return Response.json(listed.map(version=>releases.get(version)?.row).filter(Boolean));
      const tagPrefix=prefix+'/tags/';
      assert.ok(url.pathname.startsWith(tagPrefix),'Unexpected API request');
      const tag=decodeURIComponent(url.pathname.slice(tagPrefix.length));
      const release=releases.get(tag.replace(/^v/,''));
      return release?Response.json(release.row):new Response('',{status:404});
    }
    for (const release of releases.values()) {
      if (url.href===release.row.assets[1].browser_download_url) return new Response(release.body);
    }
    throw Error('Unexpected fixture network request: '+url.href);
  };
  const discover=(options,active,extra={})=>discoverPluginRelease(options,active,{...extra,fetchImpl});
  return {config,discover,requests,releases,final:()=>discover(config,current,{tag:'v'+target})};
}

test('authenticated metadata preserves optional updater protocol and strict pinned route',async()=>{
  const f=fixture([[target,{updateProtocol,updatePath:path([first,second])}]]);
  const release=await f.final();
  assert.equal(release.updateProtocol,1);
  assert.deepEqual(release.updatePath,path([first,second]));
  assert.equal(release.repository,repository);
  const legacy=fixture([[target,{}]]);
  const old=await legacy.final();
  assert.equal(Object.hasOwn(old,'updateProtocol'),false);
  assert.equal(Object.hasOwn(old,'updatePath'),false);
  const plan=await resolvePluginUpdatePlan(legacy.config,current,old,{discover:legacy.discover});
  assert.deepEqual(plan,{schema:1,steps:[old]});
});

test('an exact-tag bridge is found even when absent from the latest release page',async()=>{
  const f=fixture([[first,{updateProtocol}],[second,{updateProtocol,updatePath:path([first])}],
    [target,{updateProtocol,updatePath:path([first,second])}]],{listed:[target]});
  const final=await f.discover(f.config,current);
  const plan=await resolvePluginUpdatePlan(f.config,current,final,{discover:f.discover});
  assert.deepEqual(plan.steps.map(step=>step.version),[first,second,target]);
  assert.ok(f.requests.some(url=>url.endsWith('/releases?per_page=30')));
  assert.ok(f.requests.some(url=>url.endsWith('/releases/tags/v'+first)));
  assert.equal(f.requests.filter(url=>url.endsWith('/releases?per_page=30')).length,1);
  assert.deepEqual(validatePluginUpdatePlan(plan,final),plan);
});

test('the installed prefix is skipped without bridge downgrade or another list scan',async()=>{
  const f=fixture([[second,{updateProtocol,updatePath:path([first])}],
    [target,{updateProtocol,updatePath:path([first,second])}]]);
  const final=await f.final();
  const plan=await resolvePluginUpdatePlan(f.config,first,final,{discover:f.discover});
  assert.deepEqual(plan.steps.map(step=>step.version),[second,target]);
  assert.equal(f.requests.some(url=>url.endsWith('/tags/v'+first)),false);
  const completedPrefix=await resolvePluginUpdatePlan(f.config,second,final,{discover:f.discover});
  assert.deepEqual(completedPrefix.steps.map(step=>step.version),[target]);
  await assert.rejects(resolvePluginUpdatePlan(f.config,target,final,{discover:f.discover}),/newer/);
});

test('a bridge may refer to already installed history, not undeclared future work',async()=>{
  const historical='0.9.0';
  const good=fixture([[first,{updateProtocol,updatePath:path([historical])}],
    [target,{updateProtocol,updatePath:path([first])}]]);
  assert.equal((await resolvePluginUpdatePlan(good.config,current,await good.final(),{discover:good.discover})).steps.length,2);
  const missing='1.0.0-beta.4.1';
  const bad=fixture([[first,{updateProtocol,updatePath:path([missing])}],
    [target,{updateProtocol,updatePath:path([first])}]]);
  await assert.rejects(resolvePluginUpdatePlan(bad.config,current,await bad.final(),{discover:bad.discover}),/undeclared intermediate/);
});

test('nested paths must retain outer-prefix hashes and cannot add a cycle',async()=>{
  const changed=path([first]);changed.steps[0].sha256='0'.repeat(64);
  const f=fixture([[first,{updateProtocol}],[second,{updateProtocol,updatePath:changed}],
    [target,{updateProtocol,updatePath:path([first,second])}]]);
  await assert.rejects(resolvePluginUpdatePlan(f.config,current,await f.final(),{discover:f.discover}),/checksum disagrees/);
  const loop=fixture([[first,{updateProtocol,updatePath:path([target])}],
    [target,{updateProtocol,updatePath:path([first])}]]);
  await assert.rejects(resolvePluginUpdatePlan(loop.config,current,await loop.final(),{discover:loop.discover}),/must precede/);
});

test('unsupported protocol and a legacy bridge cannot silently lose continuation',async()=>{
  const unsupported=fixture([[target,{updateProtocol:2}]]);
  await assert.rejects(unsupported.final(),/Unsupported update protocol/);
  const absent=fixture([[target,{updatePath:path([first])}]]);
  await assert.rejects(absent.final(),/requires a supported update protocol/);
  const bridge=fixture([[first,{}],[target,{updateProtocol,updatePath:path([first])}]]);
  await assert.rejects(resolvePluginUpdatePlan(bridge.config,current,await bridge.final(),{discover:bridge.discover}),/does not support update continuation/);
});

test('path data cannot supply URLs, commands, hidden fields or unbounded/nonforward hops',()=>{
  assert.throws(()=>validateUpdatePath({...path([first]),command:'sh'},target),/Unsupported update path field/);
  assert.throws(()=>validateUpdatePath({schema:1,steps:[{...reference(first),url:'https://other.invalid'}]},target),/Unsupported update path step field/);
  assert.throws(()=>validateUpdatePath(path([second,first]),target),/strictly increasing/);
  assert.throws(()=>validateUpdatePath(path([first,first]),target),/strictly increasing/);
  assert.throws(()=>validateUpdatePath(path([target]),target),/must precede/);
  assert.throws(()=>validateUpdatePath({schema:2,steps:[]},target),/schema/);
  assert.throws(()=>validateUpdatePath({schema:1,steps:[{version:first,sha256:'SHA256:'+digest(first)}]},target),/checksum/);
  assert.throws(()=>validateUpdatePath(path(Array.from({length:9},(_,i)=>'0.9.'+i)),target),/too many/);
  assert.throws(()=>validateUpdatePath(path(['https://other.invalid/release']),target),/release version/);
});

test('bridge references are checked against authenticated release and distribution digests',async()=>{
  const badPath=path([first]);badPath.steps[0].sha256='b'.repeat(64);
  const f=fixture([[first,{updateProtocol}],[target,{updateProtocol,updatePath:badPath}]]);
  await assert.rejects(resolvePluginUpdatePlan(f.config,current,await f.final(),{discover:f.discover}),/checksum changed/);
  const changed=fixture([[first,{updateProtocol}],[target,{updateProtocol,updatePath:path([first])}]]);
  const final=await changed.final();
  changed.releases.get(first).body+=' ';
  await assert.rejects(resolvePluginUpdatePlan(changed.config,current,final,{discover:changed.discover}),/metadata checksum mismatch/);
});

test('bridge plugin identity, target and instance schema must stay in the supported lineage',async()=>{
  for (const fields of [{pluginId:'another.plugin'},{target:'darwin-arm64'},{compatibility:{dataSchema:2}}]) {
    const f=fixture([[first,{updateProtocol,...fields}],[target,{updateProtocol,updatePath:path([first])}]]);
    await assert.rejects(resolvePluginUpdatePlan(f.config,current,await f.final(),{discover:f.discover}));
  }
  const f=fixture([[first,{updateProtocol}],[target,{updateProtocol,updatePath:path([first])}]]);
  const final=await f.final(),bridge=await f.discover(f.config,current,{tag:'v'+first});
  await assert.rejects(resolvePluginUpdatePlan(f.config,current,final,{discover:async()=>({...bridge,repository:'other/repository'})}),/repository/);
});

test('persisted plans reject extra execution fields, missing hops and modified final metadata',async()=>{
  const f=fixture([[first,{updateProtocol}],[second,{updateProtocol}],
    [target,{updateProtocol,updatePath:path([first,second])}]]);
  const final=await f.final(),plan=await resolvePluginUpdatePlan(f.config,current,final,{discover:f.discover});
  assert.throws(()=>validatePluginUpdatePlan({...plan,command:'sh'},final),/Unsupported plugin update plan field/);
  assert.throws(()=>validatePluginUpdatePlan({schema:1,steps:[]},final),/length/);
  const added=structuredClone(plan);added.steps[0].url='https://other.invalid';
  assert.throws(()=>validatePluginUpdatePlan(added,final),/Unsupported update plan release field/);
  const missing=structuredClone(plan);missing.steps.splice(1,1);
  assert.throws(()=>validatePluginUpdatePlan(missing,final),/omits a declared intermediate/);
  const modified=structuredClone(plan);modified.steps.at(-1).notes='Changed final offer';
  assert.throws(()=>validatePluginUpdatePlan(modified,final),/final release changed/);
  const reversed=structuredClone(plan);reversed.steps.reverse();
  assert.throws(()=>validatePluginUpdatePlan(reversed,final));
});

test('an explicit stable channel never installs a prerelease bridge',async()=>{
  const base='1.0.0',bridge='1.0.1-beta.1',end='1.0.2';
  const f=fixture([[bridge,{updateProtocol}],[end,{updateProtocol,updatePath:path([bridge])}]]);
  const config={repository,channel:'stable'},final=await f.discover(config,base,{tag:'v'+end});
  await assert.rejects(resolvePluginUpdatePlan(config,base,final,{discover:f.discover}),/release channel/);
});

test('a release declaring a minimum-update bootstrap must pin a helper with that capability',async()=>{
 const fields={updateProtocol,compatibility:{dataSchema:1,minimumUpdateBootstrap:reference(first)},prerequisites:{clawchatIntegration:{minimumVersion:'0.2.27'}}};
 const missing=fixture([[target,fields]]);await assert.rejects(resolvePluginUpdatePlan(missing.config,current,await missing.final(),{discover:missing.discover}),/pinned updater/);
 const unsupported=fixture([[first,{updateProtocol}],[target,{...fields,updatePath:path([first])}]]);
 await assert.rejects(resolvePluginUpdatePlan(unsupported.config,current,await unsupported.final(),{discover:unsupported.discover}),/does not support platform/);
 const supported=fixture([[first,{updateProtocol,compatibility:{dataSchema:1,updaterFeatures:['platform-minimum-v1']}}],[target,{...fields,updatePath:path([first])}]]);
 assert.deepEqual((await resolvePluginUpdatePlan(supported.config,current,await supported.final(),{discover:supported.discover})).steps.map(r=>r.version),[first,target]);
});

test('one exact owner confirmation pins the final target and every stage without applying its final prerequisite to the bridge',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'whalenest-path-offer-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const repository='offer-fixture/releases',current='1.0.0-beta.4',bridgeVersion='1.0.0-beta.5',finalVersion='1.0.0-beta.6';
  const route={channel:'clawchat',kind:'private',account:'dsh',conversation:'private',sender:'owner'};
  const options={instanceId:'offer-instance',cwd:dir,dataDir:dir,owners:[route],clawchat:{route,delivery:{connectBin:"/bin/false",configPath:join(dir,"connect.json")}},
    pluginUpdates:{repository,channel:'beta'}};
  const release=version=>({repository,version,tag:'v'+version,sha256:hash(version),
    compatibility:{dataSchema:1},notes:'',updateProtocol:1});
  const bridge=release(bridgeVersion),final={...release(finalVersion),
    prerequisites:{clawchatIntegration:{minimumVersion:'0.2.24',upgradeVersion:'0.2.24',officialOnly:true}},
    updatePath:{schema:1,steps:[{version:bridge.version,sha256:bridge.sha256}]}};
  const fetched=[],launches=[];
  const host={installed:()=>({version:current}),change:()=>{throw Error('Checking is read-only');}};
  const discover=async(_options,_current,{tag}={})=>{
    fetched.push(tag??'latest');
    return structuredClone(tag===bridge.tag?bridge:final);
  };
  const connector={check:async()=>({state:'available',current:'0.2.23',latest:'0.2.26',automaticUpdate:false,managedBy:'user'})};
  const service=createPluginUpdates(options,join(dir,'instance.json'),{
    host,connector,platform:{status:async()=>({selected:{id:'platform'},running:{id:'platform',version:'0.2.26',health:{ready:true,connected:true,identity:'bot'}}})},discover,launch:id=>{launches.push(id);},
  });
  const offer=await service.perform(route,{action:'check'},'检查更新');
  assert.equal(offer.target,finalVersion);
  assert.equal(offer.connector.state,'available');
  assert.equal(offer.connector.automaticUpdate,false);
  assert.deepEqual(offer.steps,[bridgeVersion,finalVersion]);
  assert.deepEqual(offer.stages,[{version:bridgeVersion},{version:finalVersion}]);
  assert.match(offer.interruption,/1[-–]2\s*分钟/);
  assert.match(offer.interruption,/更新完.*告诉/);
  assert.deepEqual(fetched,['latest',bridge.tag]);
  const confirmed=await service.perform(route,{action:'confirm',version:finalVersion},'确认更新 '+finalVersion);
  const request=readState(updateFiles(options).request);
  assert.equal(request.release.version,finalVersion);
  assert.deepEqual(request.plan.steps,[bridge,final]);
  assert.equal(request.planDigest,hash(request.plan));
  assert.equal((await service.perform(route,{action:'confirm',version:finalVersion},'确认更新 '+finalVersion)).jobId,confirmed.jobId);
  await service.tick({notices:false});
  assert.deepEqual(launches,[confirmed.jobId]);
  assert.equal(readState(updateProgress(options,confirmed.jobId),{phase:'queued'}).phase,'queued');
});

test('a missing or checksum-changed declared bridge never produces an actionable update offer',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'whalenest-path-offer-invalid-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const repository='offer-fixture/releases',route={channel:'clawchat',kind:'private',account:'dsh',conversation:'private',sender:'owner'};
  const options={instanceId:'invalid-offer',cwd:dir,dataDir:dir,owners:[route],clawchat:{route,delivery:{connectBin:"/bin/false",configPath:join(dir,"connect.json")}},pluginUpdates:{repository,channel:'beta'}};
  const bridge={repository,version:'1.0.0-beta.5',tag:'v1.0.0-beta.5',sha256:hash('bridge'),compatibility:{dataSchema:1},notes:'',updateProtocol:1};
  const final={...bridge,version:'1.0.0-beta.6',tag:'v1.0.0-beta.6',sha256:hash('final'),
    updatePath:{schema:1,steps:[{version:bridge.version,sha256:hash('different asset')}]}};
  const service=createPluginUpdates(options,'fixture',{connector:{check:async()=>({state:'unavailable',automaticUpdate:false,managedBy:'user'})},host:{installed:()=>({version:'1.0.0-beta.4'})},
    discover:async(_options,_version,{tag}={})=>tag?bridge:final});
  assert.equal((await service.perform(route,{action:'check'},'检查更新')).state,'check-failed');
  await assert.rejects(service.perform(route,{action:'confirm',version:final.version},'确认更新 '+final.version),/重新检查/);
  assert.equal(readState(updateFiles(options).request,null),null);
});

const bootstrap={version:'1.0.1',sha256:'a'.repeat(64)};
test('publication minimum normalizes a single version, retains defaults and never builds or installs',()=>{
 const old={schema:1,prerequisites:null,bootstrap};
 const next=editPublicationMinimum(old,'0.2.27');
 assert.deepEqual(next.prerequisites.clawchatIntegration,{minimumVersion:'0.2.27',upgradeVersion:'0.2.27',officialOnly:true});
 assert.deepEqual(next.bootstrap,bootstrap);assert.equal(old.prerequisites,null);
 assert.throws(()=>editPublicationMinimum(next,'0.2.26'),/allow-lower/);
 assert.throws(()=>editPublicationMinimum(next,'none'),/allow-lower/);
 assert.equal(editPublicationMinimum(next,'none',{allowLower:true}).prerequisites,null);
});
test('a dependent target cannot omit its compatible updater path, and the path is pinned once',()=>{
 const prerequisites={clawchatIntegration:{minimumVersion:'0.2.27'}};
 assert.throws(()=>planPublicationRequirements({version:'1.0.2',prerequisites}),/bootstrap/);
 const result=planPublicationRequirements({version:'1.0.2',prerequisites,bootstrap});
 assert.deepEqual(result.updatePath,{schema:1,steps:[bootstrap]});assert.equal(result.prerequisites.clawchatIntegration.upgradeVersion,'0.2.27');
 assert.deepEqual(planPublicationRequirements({version:'1.0.2',...result,bootstrap}),result);
 assert.throws(()=>planPublicationRequirements({version:'1.0.2',prerequisites,bootstrap,updatePath:{schema:1,steps:[{...bootstrap,sha256:'b'.repeat(64)}]}}),/checksum conflict/);
 assert.throws(()=>planPublicationRequirements({version:'1.0.1',prerequisites,bootstrap}),/precede/);
 assert.deepEqual(planPublicationRequirements({version:'1.0.1'}),{prerequisites:undefined,updatePath:undefined});
});

test('unchanged minimum retains a previously audited newer exact platform target',()=>{
 const policy=editPublicationMinimum({schema:1},'0.2.27',{target:'0.2.29'});
 assert.equal(editPublicationMinimum(policy,'0.2.27').prerequisites.clawchatIntegration.upgradeVersion,'0.2.29');
 assert.throws(()=>planPublicationRequirements({version:'1.0.2',prerequisites:policy.prerequisites,bootstrap:{...bootstrap,version:'1.0.0'}}),/does not enforce/);
});
