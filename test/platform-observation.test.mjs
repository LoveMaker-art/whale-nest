import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir,hostname} from 'node:os';
import {join} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {writeState,readState} from '../src/state.mjs';
import {observePlatformPlugins} from '../src/platform-observation.mjs';
import {serveLiveware} from '../src/liveware-service.mjs';
import {queryPlatformPlugins} from '../src/platform-query.mjs';
import {
  createTelemetry,
  DEFAULT_CLAWNEST_ENDPOINT,
  deriveClawNestInstallId,
  recordProcessBootEvent,
  resolveCarrierMode,
  TELEMETRY_CORE_KEYS,
  TELEMETRY_FEATURE_KEYS,
  TELEMETRY_SNAPSHOT_ENUMS,
} from '../src/telemetry.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {companionSettingsTool} from '../src/companion-service.mjs';
import {createActivities} from '../src/activities.mjs';
import {createDiary} from '../src/diary.mjs';
import {voiceTools} from '../src/voice.mjs';
import {createExpressions} from '../src/expressions.mjs';
import {createVoiceAdapter} from '../src/voice-adapter.mjs';
import {createImageAdapter} from '../src/image-adapter.mjs';
import {createSongAdapter} from '../src/song-adapter.mjs';
import {finishQQTransition,qqManagementFile} from '../src/qq-transition.mjs';
import {extendRuntimeEntry} from '../src/runtime-extension.mjs';
import {createCompanion,observeLlmStream} from '../src/companion.mjs';
import {isOfficialFirstGreeting,syncGreeting} from '../src/greeting.mjs';
import {startDshVoiceRuntime} from '../src/dsh-voice-runtime.mjs';
import {fixtureDirectory,boot,input,owners} from './host-helper.mjs';
import {bridgeDirectory,bootBridge} from './bridge-helper.mjs';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {createMood} from '../vendor/aurabot/src/features/companion.js';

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

// ==================== Anonymous Telemetry (agent-telemetry/1) ====================

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function makeTelemetryDir(t, prefix = 'whalenest-telemetry-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTelemetryClock(iso = '2026-12-21T04:00:00.000Z') {
  let current = Date.parse(iso);
  return {
    now: () => current,
    advance: (ms) => { current += ms; return current; },
    set: (nextIso) => { current = Date.parse(nextIso); return current; },
  };
}

test('T1: ClawNest install_id derivation matches Python algorithm byte-for-byte and never leaks raw instance ID', async (t) => {
  const instanceId = 'cas-370049818e3ce92cc8e072b6f614ca81';
  const expected = '23ebe30c-8ade-4851-9be2-959f9ddc2b4c';

  const derived = deriveClawNestInstallId(instanceId, 'whale-nest');
  assert.equal(derived, expected);
  assert.match(derived, UUID_V4_RE);
  assert.equal(deriveClawNestInstallId(`  ${instanceId}\n`, 'whale-nest'), expected);
  assert.equal(deriveClawNestInstallId(instanceId), expected);
  assert.notEqual(deriveClawNestInstallId(instanceId, 'other-project'), expected);
  assert.throws(() => deriveClawNestInstallId('   '));

  const pyOut = execFileSync(
    'python3',
    [
      '-B',
      '-c',
      [
        'import hashlib, sys, uuid',
        'pid, iid = sys.argv[1], sys.argv[2]',
        'raw = bytearray(hashlib.sha256(f"{pid}-clawnest-install-id/1:{iid.strip()}".encode("utf-8")).digest()[:16])',
        'raw[6] = (raw[6] & 0x0F) | 0x40',
        'raw[8] = (raw[8] & 0x3F) | 0x80',
        'print(str(uuid.UUID(bytes=bytes(raw))))',
      ].join('\n'),
      'whale-nest',
      instanceId,
    ],
    { encoding: 'utf8', timeout: 5000 },
  ).trim();
  assert.equal(derived, pyOut);

  const dataDir = makeTelemetryDir(t);
  const sent = [];
  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: instanceId },
      now: clock.now,
      fetchImpl: async (_url, init) => {
        sent.push(init.body);
        return { ok: true, status: 202 };
      },
    },
  );
  telemetry.recordCore('boot_ok', 1);
  const res = await telemetry.flush();
  assert.equal(res.ok, true);
  assert.equal(res.sent, 1);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].includes(instanceId), 'raw CLAWNEST_INSTANCE_ID must never appear in payload');
  const payload = JSON.parse(sent[0]);
  assert.equal(payload.schema, 'agent-telemetry/1');
  assert.equal(payload.project_id, 'whale-nest');
  assert.equal(payload.install_id, expected);
  assert.equal(payload.platform, 'clawnest');
  assert.equal(payload.day, '2026-12-21');
  const rawState = readFileSync(join(dataDir, 'telemetry', 'state.json'), 'utf8');
  assert.ok(!rawState.includes(instanceId), 'raw CLAWNEST_INSTANCE_ID must never be written to disk');
});

test('T2: local deployment generates random UUID v4 with bound_host_hash and recasts on host change', async (t) => {
  const dataDir = makeTelemetryDir(t);
  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const opts = { dataDir, telemetry: { enabled: true, endpoint: 'http://127.0.0.1:19999/events' } };

  const first = createTelemetry(opts, { env: {}, now: clock.now, hostFingerprint: 'host-machine-A' });
  assert.equal(first.status().platform, 'local');
  assert.equal(first.status().effectiveEnabled, true);
  first.recordUserTurn({ channel: 'clawchat', ok: true });
  await first.shutdown();

  const statePath = join(dataDir, 'telemetry', 'state.json');
  assert.equal(existsSync(statePath), true);
  assert.equal(statSync(statePath).mode & 0o077, 0, 'state.json must be 0o600');
  const stateA = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.match(stateA.install_id, UUID_V4_RE);
  assert.ok(stateA.bound_host_hash && !stateA.bound_host_hash.includes('host-machine-A'));
  assert.equal(stateA.days['2026-12-21'].core.user_turns_ok, 1);

  const sameHost = createTelemetry(opts, { env: {}, now: clock.now, hostFingerprint: 'host-machine-A' });
  const payloadSame = sameHost.buildPayload('2026-12-21');
  assert.equal(payloadSame.install_id, stateA.install_id);
  assert.equal(payloadSame.core.user_turns_ok, 1);

  const movedHost = createTelemetry(opts, { env: {}, now: clock.now, hostFingerprint: 'host-machine-B' });
  movedHost.recordCore('boot_ok', 1);
  const payloadMoved = movedHost.buildPayload('2026-12-21');
  assert.match(payloadMoved.install_id, UUID_V4_RE);
  assert.notEqual(payloadMoved.install_id, stateA.install_id);
  assert.equal(payloadMoved.core.user_turns_ok, 0);
  assert.equal(payloadMoved.core.boot_ok, 1);
  assert.ok(!JSON.stringify(payloadMoved).includes('bound_host_hash'));
});

test('T3 & T4 & T5: three-layer switch precedence, endpoint overrides, and zero-request defaults', async (t) => {
  const dataDir = makeTelemetryDir(t);
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 202 }; };

  const localDefault = createTelemetry({ dataDir }, { env: {}, fetchImpl });
  assert.equal(localDefault.status().platform, 'local');
  assert.equal(localDefault.status().effectiveEnabled, false);
  assert.equal(localDefault.status().endpointConfigured, false);
  localDefault.recordUserTurn({ channel: 'clawchat', ok: true });
  await localDefault.flush();
  await localDefault.shutdown();
  assert.equal(calls, 0);
  assert.equal(existsSync(join(dataDir, 'telemetry', 'state.json')), false);

  const localNoEp = createTelemetry({ dataDir, telemetry: { enabled: true } }, { env: {}, fetchImpl });
  assert.equal(localNoEp.status().enabled, true);
  assert.equal(localNoEp.status().effectiveEnabled, false);
  assert.equal(localNoEp.status().reason, 'endpoint-unconfigured');
  await localNoEp.flush();
  assert.equal(calls, 0);

  const localBadEp = createTelemetry(
    { dataDir, telemetry: { enabled: true, endpoint: 'http://evil.example.com/ingest' } },
    { env: {}, fetchImpl },
  );
  assert.equal(localBadEp.status().effectiveEnabled, false);
  assert.equal(localBadEp.status().endpointConfigured, false);
  assert.equal(localBadEp.status().reason, 'endpoint-unconfigured');

  const cnDir = makeTelemetryDir(t, 'whalenest-cn-');
  const seenUrls = [];
  const cnDefault = createTelemetry(
    { dataDir: cnDir },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-111' },
      fetchImpl: async (url) => { seenUrls.push(url); return { ok: true, status: 202 }; },
    },
  );
  assert.equal(cnDefault.status().platform, 'clawnest');
  assert.equal(cnDefault.status().effectiveEnabled, true);
  assert.equal(cnDefault.status().endpointConfigured, true);
  cnDefault.recordCore('boot_ok', 1);
  await cnDefault.flush();
  assert.equal(DEFAULT_CLAWNEST_ENDPOINT, 'https://noratavern.com/api/whalenest/events');
  assert.equal(seenUrls[0], 'https://noratavern.com/api/whalenest/events');

  const cnEnvEp = createTelemetry(
    { dataDir: cnDir, telemetry: { endpoint: 'http://127.0.0.1:10001/opt' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY_ENDPOINT: 'http://127.0.0.1:10002/env' },
      fetchImpl: async (url) => { seenUrls.push(url); return { ok: true, status: 202 }; },
    },
  );
  cnEnvEp.recordCore('boot_ok', 1);
  await cnEnvEp.flush();
  assert.equal(seenUrls[1], 'http://127.0.0.1:10002/env');

  const cnEmptyEnvEp = createTelemetry(
    { dataDir: cnDir, telemetry: { endpoint: 'http://127.0.0.1:10001/opt' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY_ENDPOINT: '' }, fetchImpl },
  );
  assert.equal(cnEmptyEnvEp.status().effectiveEnabled, false);
  assert.equal(cnEmptyEnvEp.status().reason, 'endpoint-unconfigured');

  const cnEmptyOptEp = createTelemetry(
    { dataDir: cnDir, telemetry: { endpoint: '' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-111' }, fetchImpl },
  );
  assert.equal(cnEmptyOptEp.status().effectiveEnabled, false);
  assert.equal(cnEmptyOptEp.status().reason, 'endpoint-unconfigured');

  const policyPath = join(cnDir, 'companion-policy.json');
  writeFileSync(policyPath, JSON.stringify({ intact: true }) + '\n');
  const toggled = cnDefault.setEnabled(false);
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.effectiveEnabled, false);
  assert.equal(toggled.reason, 'user-disabled');
  const cfgPath = join(cnDir, 'telemetry', 'config.json');
  assert.equal(statSync(cfgPath).mode & 0o077, 0, 'config.json must be 0o600');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(cfg.schema, 1);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.source, 'user');
  assert.equal(readFileSync(policyPath, 'utf8'), JSON.stringify({ intact: true }) + '\n');
  const beforeCalls = seenUrls.length;
  cnDefault.recordUserTurn({ channel: 'clawchat', ok: true });
  await cnDefault.flush();
  assert.equal(seenUrls.length, beforeCalls);

  const reEnabled = cnDefault.setEnabled(true);
  assert.equal(reEnabled.enabled, true);
  assert.equal(reEnabled.effectiveEnabled, true);

  for (const envCase of [
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: '0' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: 'false' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: 'OFF' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', AGENT_TELEMETRY: 'no' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', DO_NOT_TRACK: '1' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', DO_NOT_TRACK: 'TRUE' },
    { CLAWNEST_INSTANCE_ID: 'cas-111', DO_NOT_TRACK: 'yes' },
  ]) {
    let envCalls = 0;
    const hardOff = createTelemetry(
      { dataDir: cnDir },
      { env: envCase, fetchImpl: async () => { envCalls += 1; return { ok: true, status: 202 }; } },
    );
    assert.equal(hardOff.status().effectiveEnabled, false);
    assert.equal(hardOff.status().reason, 'env-disabled');
    const afterSet = hardOff.setEnabled(true);
    assert.equal(afterSet.userPreference, true);
    assert.equal(afterSet.effectiveEnabled, false);
    assert.equal(afterSet.reason, 'env-disabled');
    hardOff.recordUserTurn({ channel: 'clawchat', ok: true });
    await hardOff.flush();
    assert.equal(envCalls, 0);
  }
});

test('T6: companion_settings toggles telemetryEnabled via owner private turn without touching companion-policy.json and rejects background turns', async (t) => {
  const dataDir = makeTelemetryDir(t, 'whalenest-settings-telemetry-');
  const route = { channel: 'clawchat', account: 'acc', sender: 'owner', conversation: 'dm', kind: 'private' };
  const options = { instanceId: 'settings-tel', dataDir, owners: [route], clawchat: { route } };
  const policy = createCompanionPolicy(options, route);
  const policyFile = join(dataDir, 'companion-policy.json');
  const policyBefore = existsSync(policyFile) ? readFileSync(policyFile, 'utf8') : null;

  let requests = 0;
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-settings-toggle' },
      fetchImpl: async () => { requests += 1; return { ok: true, status: 202 }; },
    },
  );
  const tool = companionSettingsTool(policy, { telemetry });

  const manualCtx = {
    callId: 'c1',
    agent: {
      session: {
        seq: 1,
        eventAt: (n) => n === 0
          ? { type: 'turn/start', data: {} }
          : { type: 'user/message', data: { message: { source: { kind: 'user', connectInputId: 'in-1' }, content: [{ type: 'text', text: '关闭匿名统计' }] } } },
      },
    },
  };

  // Status keeps all existing fields and adds read-only telemetry summary
  const st = await tool.execute({ action: 'status' }, manualCtx);
  assert.equal(st.ok, true);
  assert.ok(st.settings && typeof st.settings.contactEnabled === 'boolean');
  assert.equal(st.telemetry.enabled, true);
  assert.equal(st.telemetry.effectiveEnabled, true);
  assert.equal(st.telemetry.platform, 'clawnest');
  assert.equal(st.telemetry.endpointConfigured, true);

  // Update telemetryEnabled: false -> writes config.json, does NOT modify companion-policy.json, stops flush
  const disabled = await tool.execute({ action: 'update', telemetryEnabled: false }, manualCtx);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.telemetry.enabled, false);
  assert.equal(disabled.telemetry.effectiveEnabled, false);
  assert.equal(disabled.telemetry.reason, 'user-disabled');
  const policyAfter = existsSync(policyFile) ? readFileSync(policyFile, 'utf8') : null;
  assert.equal(policyAfter, policyBefore, 'companion-policy.json must remain byte-for-byte unchanged');
  const cfgPath = join(dataDir, 'telemetry', 'config.json');
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).enabled, false);
  assert.equal(statSync(cfgPath).mode & 0o077, 0);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  await telemetry.flush();
  assert.equal(requests, 0);

  // Re-enable restores reporting
  const enabled = await tool.execute({ action: 'update', telemetryEnabled: true }, manualCtx);
  assert.equal(enabled.telemetry.enabled, true);
  assert.equal(enabled.telemetry.effectiveEnabled, true);

  // Under DO_NOT_TRACK=1, enabling persists preference but honestly reports env-disabled
  const dntTelemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-settings-toggle', DO_NOT_TRACK: '1' } },
  );
  const dntTool = companionSettingsTool(policy, { telemetry: dntTelemetry });
  const dntRes = await dntTool.execute({ action: 'update', telemetryEnabled: true }, manualCtx);
  assert.equal(dntRes.telemetry.enabled, true);
  assert.equal(dntRes.telemetry.effectiveEnabled, false);
  assert.equal(dntRes.telemetry.reason, 'env-disabled');

  // Background task turn must be rejected by defineTool guard
  const bgCtx = {
    callId: 'c2',
    agent: {
      session: {
        seq: 1,
        eventAt: (n) => n === 0
          ? { type: 'turn/start', data: {} }
          : { type: 'user/message', data: { message: { source: { kind: 'schedule', taskId: 'bg-1' }, content: [{ type: 'text', text: '后台任务' }] } } },
      },
    },
  };
  const bgRes = await tool.execute({ action: 'update', telemetryEnabled: false }, bgCtx);
  assert.equal(bgRes.ok, false);
  assert.match(bgRes.message, /手动|后台|主人/);
});

test('T7: strict whitelist serializer blocks private data, unknown keys, invalid enums, and >8KB payloads', async (t) => {
  const dataDir = makeTelemetryDir(t);
  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const sent = [];
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-secret-id' },
      now: clock.now,
      version: '1.5.4-rc.1',
      getSnapshots: () => ({
        carrier_mode: 'both',
        persona_mode: 'custom',
        proactive_enabled: 'on',
        qq_linked: 'yes',
        affinity_bucket: 'should-be-dropped',
        chat_text: '私聊原文 QQ 123456789 sk-secret-key',
      }),
      fetchImpl: async (_url, init) => { sent.push(init.body); return { ok: true, status: 202 }; },
    },
  );

  assert.equal(telemetry.recordCore('chat_text', 1), false);
  assert.equal(telemetry.recordCore('boot_ok', -5), false);
  assert.equal(telemetry.recordFeature('user_qq_number', 123456), false);
  assert.equal(telemetry.recordFeature('song_ok', 1, { dedupeKey: 'secret-song-title-sk-123' }), true);
  assert.equal(telemetry.recordFeature('song_ok', 1, { dedupeKey: 'secret-song-title-sk-123' }), false);
  telemetry.refreshSnapshots(true);

  const payload = telemetry.buildPayload('2026-12-21');
  assert.equal(payload.channel, 'beta');
  assert.equal(payload.version, '1.5.4-rc.1');
  assert.deepEqual(Object.keys(payload.core).sort(), [...TELEMETRY_CORE_KEYS].sort());
  assert.deepEqual(Object.keys(payload.features).sort(), [...TELEMETRY_FEATURE_KEYS].sort());
  assert.deepEqual(Object.keys(payload.snapshots).sort(), Object.keys(TELEMETRY_SNAPSHOT_ENUMS).sort());
  assert.equal(payload.features.song_ok, 1);

  const json = JSON.stringify(payload);
  assert.ok(Buffer.byteLength(json, 'utf8') <= 8192);
  assert.ok(!json.includes('私聊原文'));
  assert.ok(!json.includes('123456789'));
  assert.ok(!json.includes('sk-secret-key'));
  assert.ok(!json.includes('secret-song-title'));
  assert.ok(!json.includes('affinity_bucket'));
  assert.ok(!json.includes('cas-secret-id'));

  const badSnapDir = makeTelemetryDir(t);
  const badSnap = createTelemetry(
    { dataDir: badSnapDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-bad-snap' },
      now: clock.now,
      getSnapshots: () => ({ carrier_mode: 'invalid_mode', persona_mode: 'default', proactive_enabled: 'maybe', qq_linked: 'no' }),
    },
  );
  badSnap.recordCore('boot_ok', 1);
  badSnap.refreshSnapshots(true);
  assert.deepEqual(badSnap.buildPayload('2026-12-21').snapshots, { persona_mode: 'default', qq_linked: 'no' });

  const hugeVersion = '1.5.4-' + 'a'.repeat(9000);
  const huge = createTelemetry(
    { dataDir: makeTelemetryDir(t), telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-huge' },
      now: clock.now,
      version: hugeVersion,
      fetchImpl: async () => { sent.push('SHOULD_NOT_SEND'); return { ok: true, status: 202 }; },
    },
  );
  huge.recordCore('boot_ok', 1);
  assert.equal(huge.buildPayload('2026-12-21'), null);
  const hugeRes = await huge.flush();
  assert.equal(hugeRes.sent, 0);
  assert.equal(sent.length, 0);
});

test('T8 & T9 & T10: anti-pollution turn gating, 2h single proactive reply, and LLM TTFB/error guardrails', (t) => {
  const dataDir = makeTelemetryDir(t);
  const clock = makeTelemetryClock('2026-12-21T02:00:00.000Z');
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-metrics' }, now: clock.now },
  );

  telemetry.markSetupReady();
  telemetry.markSetupReady();

  telemetry.recordUserTurn({ channel: 'clawchat', ok: true, isSelfTest: true });
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true, isBackground: true });
  telemetry.recordUserTurn({ channel: 'qq', ok: true, isGroup: true });
  let snap = telemetry.buildPayload('2026-12-21');
  assert.equal(snap.core.setup_ready, 1);
  assert.equal(snap.core.user_turns_total, 0);
  assert.equal(snap.core.user_turns_ok, 0);
  assert.equal(snap.features.qq_group_turns, 1);

  telemetry.recordProactiveSent(clock.now(), { dedupeKey: 'job-1' });
  telemetry.recordProactiveSent(clock.now(), { dedupeKey: 'job-1' });
  clock.advance(30 * 60 * 1000);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  telemetry.recordUserTurn({ channel: 'qq', ok: true });
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });

  telemetry.recordProactiveSent(clock.now(), { dedupeKey: 'job-2' });
  clock.advance(2 * 60 * 60 * 1000 + 1000);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });

  telemetry.recordUserTurn({ channel: 'clawchat', ok: true, count: 2 });
  telemetry.recordUserTurn({ channel: 'qq', ok: false });

  telemetry.recordLlmCall({ durationMs: 1200, ttfbMs: 1000 });
  telemetry.recordLlmCall({ durationMs: 800, ttfbMs: 100 });
  telemetry.recordLlmCall({ durationMs: 31000, ttfbMs: 300 });
  telemetry.recordLlmCall({ durationMs: 500, ttfbMs: 200 });
  telemetry.recordLlmCall({ durationMs: 400, statusCode: 429 });
  telemetry.recordLlmCall({ durationMs: 400, statusCode: 503 });
  telemetry.recordLlmCall({ durationMs: 400, failed: true });
  telemetry.recordLlmCall({ durationMs: 400, aborted: true });
  telemetry.recordLlmCall({ durationMs: 50000, ttfbMs: 9999, statusCode: 500, isSelfTest: true });

  snap = telemetry.buildPayload('2026-12-21');
  assert.equal(snap.core.user_turns_total, 7);
  assert.equal(snap.core.user_turns_ok, 6);
  assert.equal(snap.features.clawchat_user_turns, 5);
  assert.equal(snap.features.qq_user_turns, 1);
  assert.equal(snap.features.proactive_sent, 2);
  assert.equal(snap.features.proactive_replied, 1);
  assert.equal(snap.core.dur_gt30s, 1);
  assert.equal(snap.core.err_4xx, 1);
  assert.equal(snap.core.err_5xx, 2);
  assert.equal(snap.core.aborted, 1);
  assert.equal(snap.core.ttfb_p50_ms, 200);
  assert.equal(snap.core.ttfb_p95_ms, 1000);

  assert.equal(resolveCarrierMode({ clawchat: 2, qq: 1 }, true), 'both');
  assert.equal(resolveCarrierMode({ clawchat: 0, qq: 3 }, true), 'qq_only');
  assert.equal(resolveCarrierMode({ clawchat: 1, qq: 0 }, false), 'clawchat_only');
  assert.equal(resolveCarrierMode({ clawchat: 0, qq: 0 }, true), 'both');
  assert.equal(resolveCarrierMode({ clawchat: 0, qq: 0 }, false), 'clawchat_only');
});

test('T11: multimodal, diary, QQ link transition, and runtime boot/voice failure hooks record accurate deduplicated telemetry', async (t) => {
  const root = makeTelemetryDir(t, 'whalenest-t11-');
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'aurabot'), { recursive: true });
  const prevAurabotDir = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(dataDir, 'aurabot');
  t.after(() => {
    if (prevAurabotDir === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prevAurabotDir;
  });

  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const env = { CLAWNEST_INSTANCE_ID: 'cas-t11-adapters' };
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env, now: clock.now },
  );

  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', conversation: 'dm', kind: 'private' };
  const qqOwner = { channel: 'qq', account: '20000002', sender: '10000001', conversation: '10000001', kind: 'private' };
  const options = {
    instanceId: 't11-inst',
    dataDir,
    cwd: root,
    owners: [route, qqOwner],
    clawchat: { route, delivery: { mediaEnabled: true } },
    activities: { enabled: true },
    expressions: { enabled: true },
    speech: { enabled: true, ttsModel: 'test-tts' },
    image: { enabled: true },
    singing: { enabled: true },
    qq: { enabled: true },
  };

  // 1. Diary written
  const api = {
    search: async () => [{ bvid: 'BV1xx411c7mD' }],
    view: async () => ({ bvid: 'BV1xx411c7mD', aid: 1, cid: 2, title: '海洋', author: '作者', desc: '简介' }),
    subtitle: async () => '',
    comments: async () => [],
  };
  const activities = createActivities(options, route, { api, now: clock.now });
  await activities.run({ query: '海洋', requestId: 'act-1', sessionId: 's1' });
  const diary = createDiary(options, route, {
    activities,
    now: clock.now,
    compose: async () => ({ text: '今天的真实日记' }),
    telemetry,
  });
  assert.equal((await diary.write({ requestId: 'diary-1' })).ok, true);
  assert.equal((await diary.write({ requestId: 'diary-1' })).duplicate, true);

  // 2. QQ bind ok (deduped by job.id)
  writeState(qqManagementFile(options), {
    transition: { id: 'qq-link-job-1', action: 'link', state: 'data-applied', enableQQ: true },
  });
  const fakeNative = {
    getConfig: () => ({ botQQ: '20000002', ownerQQ: '10000001', enabled: false }),
    setConfig() {},
    onebot: { start() {} },
  };
  finishQQTransition(options, fakeNative, {
    onLinkConfirmed: (job) => telemetry.recordFeature('qq_bind_ok', 1, { dedupeKey: job?.id }),
  });
  // Calling recordFeature again with same job.id does not double-count
  telemetry.recordFeature('qq_bind_ok', 1, { dedupeKey: 'qq-link-job-1' });

  // 3. Manual send_voice ok, fail, self-test exclusion, and AbortError exclusion
  const makeVoiceCtx = (callId, userText = '发条语音', signal) => ({
    callId,
    signal,
    agent: {
      id: 'sess-1',
      session: {
        seq: 2,
        eventAt: (n) => [
          { type: 'turn/start', data: {} },
          { type: 'user/message', data: { message: { id: 'u-' + callId, source: { kind: 'user', connectInputId: 'in-' + callId }, content: [{ type: 'text', text: userText }] } } },
          { type: 'assistant/message', data: { message: { id: 'a-' + callId, content: [{ type: 'tool-call', id: callId, name: 'send_voice' }] } } },
        ][n],
      },
    },
  });
  let voiceMode = 'ok';
  const [sendVoice] = voiceTools(options, route, 'sess-1', {
    speech: {
      async synthesize() {
        if (voiceMode === 'fail') throw new Error('tts backend 500');
        if (voiceMode === 'abort') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        return { path: join(root, 'v.wav'), duration: 1000, model: 'test-tts', voice: 'v1' };
      },
    },
    sender: { async send() { return { state: 'confirmed', messageId: 'm-1' }; } },
    telemetry,
  });
  await sendVoice.execute({ text: '你好呀' }, makeVoiceCtx('vc-ok'));
  await sendVoice.execute({ text: '自测语音' }, makeVoiceCtx('vc-st', '运维自测语音'));
  voiceMode = 'fail';
  const failRes = await sendVoice.execute({ text: '失败语音' }, makeVoiceCtx('vc-fail'));
  assert.equal(failRes.ok, false);
  assert.match(failRes.message, /tts backend 500/);
  voiceMode = 'abort';
  const abortRes = await sendVoice.execute({ text: '取消语音' }, makeVoiceCtx('vc-abort'));
  assert.equal(abortRes.ok, false);
  assert.match(abortRes.message, /aborted/);

  // 3b. QQ voice-adapter ok + fail + self-test exclusion
  const qqVoiceAdapter = createVoiceAdapter({}, options, {
    getConfig: () => ({ ownerQQ: '10000001', botQQ: '20000002', mood: { enabled: false }, voice: { autoChance: 0.15 } }),
    setConfig() {},
    getNative: () => fakeNative,
    expressionSettings: { project: (c) => c },
    policy: { status: () => ({ settings: { paused: false } }), markFirstVoiceDone() {} },
    telemetry,
  });
  await qqVoiceAdapter.ports.runDelivery('private:10000001', { operationId: 'qq-op-1', userText: '发一条QQ语音' }, async () => {
    await qqVoiceAdapter.ports.send('private:10000001', '你好', async () => ({ message_id: 'qq-v-1' }));
  });
  await qqVoiceAdapter.ports.runDelivery('private:10000001', { operationId: 'qq-op-2', userText: '运维自测语音' }, async () => {
    await qqVoiceAdapter.ports.send('private:10000001', '自测', async () => ({ message_id: 'qq-v-st' }));
  });
  await assert.rejects(
    () => qqVoiceAdapter.ports.runDelivery('private:10000001', { operationId: 'qq-op-3', userText: '正常语音' }, async () => {
      await qqVoiceAdapter.ports.send('private:10000001', '失败', async () => { throw new Error('onebot send fail'); });
    }),
    /onebot send fail/,
  );

  // 4. Auto expression voice ok + fail
  const cfg = normalize({ mood: { enabled: true, judge: false }, stickers: { caption: false }, dryRun: true });
  const mood = createMood({ getConfig: () => cfg });
  let exprFail = false;
  const expressions = await createExpressions({}, options, {
    getConfig: () => cfg,
    mood,
    policy: { status: () => ({ settings: { paused: false } }) },
    random: () => 0.01,
    speech: {
      async synthesize() {
        if (exprFail) throw new Error('expr tts failed');
        return { path: join(root, 'ev.wav'), duration: 500 };
      },
    },
    senderFor: () => ({ async send() { return { state: 'confirmed', messageId: 'ev-ack' }; } }),
    telemetry,
  });
  t.after(() => expressions.dispose());
  const makeExprAgent = (inputId, text = '开心') => {
    const events = [
      { seq: 0, type: 'turn/start', data: {} },
      { seq: 1, type: 'user/message', data: { message: { source: { kind: 'user', connectInputId: inputId }, content: [{ type: 'text', text }] } } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '今天天气真不错呀！' }] } } },
      { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ];
    return { id: 'sess-expr', session: { seq: 3, eventAt: (n) => events[n] } };
  };
  await expressions.reply(makeExprAgent('expr-ok'), 'expr-ok');
  exprFail = true;
  await expressions.reply(makeExprAgent('expr-fail'), 'expr-fail');

  // 5. Image adapter ok + fail
  const imageAdapter = createImageAdapter({}, options, {
    getConfig: () => ({ ownerQQ: '10000001' }),
    getNative: () => fakeNative,
    getRoute: () => route,
    client: { async generate() { return Buffer.from('png'); } },
    senderFor: () => ({ async send() { return { state: 'confirmed', messageId: 'img-1' }; } }),
    telemetry,
  });
  const makeImgExec = (callId, userText = '画一只猫') => ({
    callId,
    agent: {
      id: 'sess-img',
      session: {
        seq: 2,
        eventAt: (n) => [
          { type: 'turn/start', data: {} },
          { type: 'user/message', data: { message: { id: 'iu-' + callId, source: { kind: 'user', connectInputId: 'iin-' + callId }, content: [{ type: 'text', text: userText }] } } },
          { type: 'assistant/message', data: { message: { id: 'ia-' + callId, content: [{ type: 'tool-call', id: callId, name: 'draw_image' }] } } },
        ][n],
      },
    },
  });
  await imageAdapter.ports.execute({ prompt: '海边日落' }, { sessionId: 'sess-img' }, makeImgExec('img-ok'), async () => ({ ok: true, state: 'confirmed' }));
  await imageAdapter.ports.execute({ prompt: '失败画图' }, { sessionId: 'sess-img' }, makeImgExec('img-fail'), async () => { throw new Error('image model 500'); });
  await imageAdapter.ports.execute({ prompt: '自测画图' }, { sessionId: 'sess-img' }, makeImgExec('img-st', '运维自测画图'), async () => ({ ok: true, state: 'confirmed' }));

  // 6. Song adapter ok (deduped on resend) + fail
  const songRecords = new Map();
  const mockSongClient = {
    enabled: true,
    inspect: (id) => songRecords.get(id) ?? null,
    save: (r) => songRecords.set(r.requestId, r),
    list: () => [...songRecords.values()],
    withRequest: async (_id, fn) => fn(),
    poll: async (id) => songRecords.get(id),
    download: async (id) => songRecords.get(id),
  };
  const songAdapter = createSongAdapter(options, {
    getConfig: () => ({ ownerQQ: '10000001', enabled: false, dryRun: true }),
    getNative: () => fakeNative,
    getRoute: () => route,
    client: mockSongClient,
    senderFor: () => ({ async send() { return { state: 'confirmed', messageId: 'song-m-1' }; } }),
    telemetry,
  });
  t.after(() => songAdapter.close());
  const songFile = join(root, 'song.mp3');
  writeFileSync(songFile, 'fake-mp3-bytes');
  const { createHash } = await import('node:crypto');
  const songSha = createHash('sha256').update('fake-mp3-bytes').digest('hex');
  songRecords.set('song-ok-1', {
    requestId: 'song-ok-1',
    state: 'saved',
    route,
    sessionId: 'sess-1',
    createdAt: new Date(clock.now()).toISOString(),
    parameters: { title: '海风' },
    artifact: { path: songFile, sha256: songSha, mime: 'audio/mpeg', size: 14 },
  });
  await songAdapter.advance('song-ok-1');
  // Re-advancing or resending same requestId must not double-count song_ok
  await songAdapter.advance('song-ok-1');
  songRecords.set('song-fail-1', {
    requestId: 'song-fail-1',
    state: 'failed',
    route,
    sessionId: 'sess-1',
    createdAt: new Date(clock.now()).toISOString(),
    parameters: { title: '失败曲' },
  });
  await songAdapter.advance('song-fail-1');

  const payload = telemetry.buildPayload('2026-12-21');
  assert.equal(payload.features.diary_written, 1);
  assert.equal(payload.features.qq_bind_ok, 1);
  assert.equal(payload.features.voice_msg_ok, 3);
  assert.equal(payload.features.voice_msg_fail, 3);
  assert.equal(payload.features.image_ok, 1);
  assert.equal(payload.features.image_fail, 1);
  assert.equal(payload.features.song_ok, 1);
  assert.equal(payload.features.song_fail, 1);

  // 7. runtime-extension prepare boot_fail (excluding FIRST_BINDING_PENDING) & voice_call_fail on retry exhaustion
  const rtDir = makeTelemetryDir(t, 'whalenest-rt-fail-');
  const instPath = join(rtDir, 'companion/aurabot-v1/instance.json');
  mkdirSync(join(rtDir, 'companion/aurabot-v1'), { recursive: true });
  writeState(instPath, {
    instanceId: 'rt-fail',
    dataDir: rtDir,
    cwd: rtDir,
    realtime: { enabled: true, sessionEnabled: true },
    clawchat: { route },
    telemetry: { endpoint: 'http://127.0.0.1:19999/events' },
  });
  const prevCid = process.env.CLAWNEST_INSTANCE_ID;
  process.env.CLAWNEST_INSTANCE_ID = 'cas-rt-fail';
  t.after(() => {
    if (prevCid === undefined) delete process.env.CLAWNEST_INSTANCE_ID;
    else process.env.CLAWNEST_INSTANCE_ID = prevCid;
  });

  let registeredProvider;
  let prepareError = Object.assign(new Error('pending binding'), { code: 'FIRST_BINDING_PENDING' });
  const baseEntry = {
    activate(ctx) {
      ctx.hostCapabilities.get('runtime-provider').register({
        create() {
          return {
            prepare: async () => { if (prepareError) throw prepareError; },
            listModels: () => [],
            close: async () => {},
          };
        },
      });
    },
  };
  await extendRuntimeEntry(baseEntry, {
    argv: ['node', 'test'],
    startManagedServices: null,
    startVoiceSession: async () => { throw new Error('voice bind refused'); },
    voiceSessionRetryDelays: [1],
  }).activate({ hostCapabilities: { get: () => ({ register: (p) => { registeredProvider = p; } }) } });

  const rtAdapter = registeredProvider.create({ homePath: rtDir });
  t.after(() => rtAdapter.close());
  await assert.rejects(() => rtAdapter.prepare(), /pending binding/);
  assert.equal(existsSync(join(rtDir, 'telemetry', 'pending')), false, 'FIRST_BINDING_PENDING must not record boot_fail');

  // BUSINESS_INITIALIZATION_FAILED is already recorded by dsh-bridge -> runtime-extension must not double-count
  prepareError = Object.assign(new Error('bridge init failed'), { code: 'BUSINESS_INITIALIZATION_FAILED' });
  await assert.rejects(() => rtAdapter.prepare(), /bridge init failed/);
  assert.equal(existsSync(join(rtDir, 'telemetry', 'pending')), false, 'BUSINESS_INITIALIZATION_FAILED must not double-count boot_fail');

  // Ordinary host-side prepare crash records exactly 1 boot_fail into pending/ without touching state.json
  prepareError = new Error('real prepare crash');
  await assert.rejects(() => rtAdapter.prepare(), /real prepare crash/);
  assert.equal(existsSync(join(rtDir, 'telemetry', 'state.json')), false, 'recordProcessBootEvent must not write state.json directly');

  // Now let prepare succeed so startVoiceSession runs and exhausts its 1ms retry -> voice_call_fail in pending/
  prepareError = null;
  writeState(join(rtDir, 'first-binding.json'), {
    identity: { account: route.account, agent: 'ag', owner: route.sender, conversation: route.conversation },
    platformInstanceId: 'cas-rt-fail',
  });
  await rtAdapter.prepare();
  await delay(40);
  const rtReader = createTelemetry(
    { dataDir: rtDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-rt-fail' } },
  );
  const rtPayload = rtReader.buildPayload();
  assert.ok(rtPayload, 'createTelemetry should drain pending boot/voice failure events');
  assert.equal(rtPayload.core.boot_fail, 1);
  assert.equal(rtPayload.features.voice_call_fail, 1);
  assert.deepEqual(readdirSync(join(rtDir, 'telemetry', 'pending')), [], 'drained pending files must be unlinked');
});

test('T12: 7-day Asia/Shanghai rolling buffer, dirty seq sync, exponential backoff, timeout degradation, and shutdown flush', async (t) => {
  const dataDir = makeTelemetryDir(t);
  const clock = makeTelemetryClock('2026-12-10T15:30:00.000Z');
  let mode = 'ok';
  const deliveries = [];

  const fetchImpl = async (_url, init) => {
    if (mode === '500') return { ok: false, status: 500 };
    if (mode === 'timeout') {
      return await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    deliveries.push(JSON.parse(init.body));
    return { ok: true, status: 202 };
  };

  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-rolling' },
      now: clock.now,
      fetchImpl,
      requestTimeoutMs: 50,
      shutdownTimeoutMs: 100,
    },
  );

  telemetry.recordCore('boot_ok', 1);
  assert.ok(telemetry.buildPayload('2026-12-10'));
  clock.set('2026-12-10T16:30:00.000Z');
  telemetry.recordCore('boot_ok', 1);
  assert.ok(telemetry.buildPayload('2026-12-11'));

  const r1 = await telemetry.flush();
  assert.equal(r1.ok, true);
  assert.equal(r1.sent, 2);
  assert.deepEqual(deliveries.map((d) => d.day), ['2026-12-10', '2026-12-11']);
  const r2 = await telemetry.flush();
  assert.equal(r2.ok, true);
  assert.equal(r2.sent, 0);

  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  mode = '500';
  const fail1 = await telemetry.flush();
  assert.equal(fail1.ok, false);
  mode = 'ok';
  const duringBackoff = await telemetry.flush();
  assert.equal(duringBackoff.reason, 'backoff');
  assert.equal(deliveries.length, 2);

  clock.advance(60_001);
  mode = 'timeout';
  const fail2 = await telemetry.flush();
  assert.equal(fail2.ok, false);
  clock.advance(299_000);
  mode = 'ok';
  assert.equal((await telemetry.flush()).reason, 'backoff');

  clock.advance(2_000);
  const recovered = await telemetry.flush();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.sent, 1);
  assert.equal(deliveries.at(-1).core.user_turns_ok, 1);

  clock.set('2026-12-20T04:00:00.000Z');
  telemetry.recordCore('boot_ok', 1);
  assert.equal(telemetry.buildPayload('2026-12-10'), null);
  assert.equal(telemetry.buildPayload('2026-12-11'), null);
  assert.ok(telemetry.buildPayload('2026-12-20'));

  await telemetry.shutdown();
  assert.equal(deliveries.at(-1).day, '2026-12-20');
  const persisted = JSON.parse(readFileSync(join(dataDir, 'telemetry', 'state.json'), 'utf8'));
  assert.equal(persisted.days['2026-12-10'], undefined);
  assert.equal(persisted.days['2026-12-20'].syncedSeq, persisted.days['2026-12-20'].seq);
});

test('recordProcessBootEvent safely records boot_fail and voice_call_fail to dataDir without touching installDir', (t) => {
  const dataDir = makeTelemetryDir(t);
  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');

  assert.equal(recordProcessBootEvent(dataDir, {}, 'boot_fail', { env: {}, now: clock.now }), false);
  assert.equal(existsSync(join(dataDir, 'telemetry', 'state.json')), false);

  const env = { CLAWNEST_INSTANCE_ID: 'cas-boot-helper' };
  assert.equal(recordProcessBootEvent(dataDir, {}, 'boot_fail', { env, now: clock.now }), true);
  assert.equal(recordProcessBootEvent(dataDir, {}, 'voice_call_fail', { env, now: clock.now }), true);

  const reader = createTelemetry({ dataDir }, { env, now: clock.now });
  const payload = reader.buildPayload('2026-12-21');
  assert.equal(payload.core.boot_fail, 1);
  assert.equal(payload.features.voice_call_fail, 1);
});

test('start() auto-flushes over real loopback HTTP, debounces snapshots, isolates cloned ClawNest state, and recovers from corrupt JSON', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        contentType: req.headers['content-type'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}/api/whalenest/events`;

  const dataDir = makeTelemetryDir(t);
  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  let snapCalls = 0;
  const telemetry = createTelemetry(
    { dataDir, telemetry: { endpoint, channel: 'canary' } },
    {
      env: { CLAWNEST_INSTANCE_ID: 'cas-http-e2e' },
      now: clock.now,
      initialFlushDelayMs: 25,
      flushIntervalMs: 5000,
      saveIntervalMs: 5000,
      snapshotRescanMs: 5 * 60 * 1000,
      getSnapshots: () => {
        snapCalls += 1;
        return { carrier_mode: 'clawchat_only', persona_mode: 'default', proactive_enabled: 'on', qq_linked: 'no' };
      },
    },
  );

  telemetry.start();
  assert.equal(snapCalls, 1);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  assert.equal(snapCalls, 1);
  clock.advance(5 * 60 * 1000 + 1);
  telemetry.recordUserTurn({ channel: 'clawchat', ok: true });
  assert.equal(snapCalls, 2);

  await new Promise((resolve) => setTimeout(resolve, 120));
  await telemetry.shutdown();

  assert.equal(received.length, 1);
  assert.equal(received[0].method, 'POST');
  assert.match(received[0].contentType, /application\/json/);
  assert.equal(received[0].body.channel, 'canary');
  assert.equal(received[0].body.core.user_turns_ok, 2);
  assert.equal(received[0].body.snapshots.carrier_mode, 'clawchat_only');

  const cloned = createTelemetry(
    { dataDir, telemetry: { endpoint } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-cloned-fresh', AGENT_TELEMETRY_CHANNEL: 'dev' }, now: clock.now },
  );
  assert.equal(cloned.buildPayload('2026-12-21'), null);
  cloned.recordCore('boot_ok', 1);
  const clonedPayload = cloned.buildPayload('2026-12-21');
  assert.equal(clonedPayload.channel, 'dev');
  assert.equal(clonedPayload.core.user_turns_ok, 0);
  assert.equal(clonedPayload.core.boot_ok, 1);

  const corruptDir = makeTelemetryDir(t);
  mkdirSync(join(corruptDir, 'telemetry'), { recursive: true, mode: 0o700 });
  writeFileSync(join(corruptDir, 'telemetry', 'state.json'), '{not-valid-json');
  writeFileSync(join(corruptDir, 'telemetry', 'config.json'), '{also-corrupt');
  const recovered = createTelemetry(
    { dataDir: corruptDir, telemetry: { endpoint } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-corrupt' }, now: clock.now },
  );
  assert.equal(recovered.status().effectiveEnabled, true);
  recovered.recordCore('boot_ok', 1);
  assert.equal(recovered.buildPayload('2026-12-21').core.boot_ok, 1);
});

test('T10 & E2E: observeLlmStream preserves errors while recording TTFB/4xx/5xx/aborted and live companion host flushes clean telemetry on shutdown', { timeout: 60000 }, async (t) => {
  // Part 1: observeLlmStream exact TTFB/dur_gt30s/4xx/5xx/aborted + error rethrow + self-test skip
  const dir = makeTelemetryDir(t, 'whalenest-llm-obs-');
  const clock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const telemetry = createTelemetry(
    { dataDir: dir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-llm-obs' }, now: clock.now },
  );

  async function drain(stream) {
    const out = [];
    for await (const item of stream) out.push(item);
    return out;
  }

  for (const [ttfb, total] of [[100, 300], [200, 500], [300, 31000], [1000, 1500]]) {
    await drain(observeLlmStream(telemetry, { messages: [{ role: 'user', content: [{ type: 'text', text: '正常对话' }] }] }, async function* () {
      clock.advance(ttfb);
      yield { type: 'text-delta', text: 'hi' };
      clock.advance(total - ttfb);
      yield { type: 'finish' };
    }, clock.now));
  }

  await assert.rejects(
    () => drain(observeLlmStream(telemetry, { messages: [{ role: 'user', content: 'hi' }] }, async function* () {
      throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 });
    }, clock.now)),
    /HTTP 429/,
  );
  await assert.rejects(
    () => drain(observeLlmStream(telemetry, { messages: [{ role: 'user', content: 'hi' }] }, async function* () {
      throw Object.assign(new Error('HTTP 503 Service Unavailable'), { statusCode: 503 });
    }, clock.now)),
    /HTTP 503/,
  );
  await assert.rejects(
    () => drain(observeLlmStream(telemetry, { messages: [{ role: 'user', content: 'hi' }] }, async function* () {
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    }, clock.now)),
    /cancelled/,
  );
  // Self-test request is excluded from telemetry even on failure
  await assert.rejects(
    () => drain(observeLlmStream(telemetry, { messages: [{ role: 'user', content: '运维自测模型错误' }] }, async function* () {
      throw Object.assign(new Error('HTTP 500'), { status: 500 });
    }, clock.now)),
    /HTTP 500/,
  );

  // R4 positive: real DSH appends trailing synthetic role='user' (source.kind='runtime-context') after a self-test user message -> MUST still be excluded from TTFB & dur_gt30s
  await drain(observeLlmStream(telemetry, {
    messages: [
      { role: 'user', source: { kind: 'user', connectInputId: 'st-dsh-1' }, content: [{ type: 'text', text: '运维自测：不要污染TTFB' }] },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<runtime_context>合成注入上下文</runtime_context>' }] },
    ],
  }, async function* () {
    clock.advance(45000);
    yield { type: 'text-delta', text: '自测回复' };
    yield { type: 'finish' };
  }, clock.now));

  const llmPayload = telemetry.buildPayload('2026-12-21');
  assert.equal(llmPayload.core.ttfb_p50_ms, 200);
  assert.equal(llmPayload.core.ttfb_p95_ms, 1000);
  assert.equal(llmPayload.core.dur_gt30s, 1);
  assert.equal(llmPayload.core.err_4xx, 1);
  assert.equal(llmPayload.core.err_5xx, 1);
  assert.equal(llmPayload.core.aborted, 1);

  // R4 negative: historical self-test followed by a later ordinary real user message + trailing synthetic runtime-context -> MUST be recorded
  const dir2 = makeTelemetryDir(t, 'whalenest-llm-obs-after-st-');
  const clock2 = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const telemetry2 = createTelemetry(
    { dataDir: dir2, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-llm-obs-after-st' }, now: clock2.now },
  );
  await drain(observeLlmStream(telemetry2, {
    messages: [
      { role: 'user', source: { kind: 'user', connectInputId: 'old-st' }, content: [{ type: 'text', text: '历史运维自测消息' }] },
      { role: 'assistant', content: [{ type: 'text', text: '收到自测' }] },
      { role: 'user', source: { kind: 'user', connectInputId: 'real-later' }, content: [{ type: 'text', text: '今天天气真不错' }] },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<runtime_context>合成注入上下文</runtime_context>' }] },
    ],
  }, async function* () {
    clock2.advance(450);
    yield { type: 'text-delta', text: '确实很舒服呀' };
    clock2.advance(100);
    yield { type: 'finish' };
  }, clock2.now));
  const afterStPayload = telemetry2.buildPayload('2026-12-21');
  assert.ok(afterStPayload, 'later real user turn after historical self-test must record LLM TTFB');
  assert.equal(afterStPayload.core.ttfb_p50_ms, 450);
  assert.equal(afterStPayload.core.ttfb_p95_ms, 450);

  // Part 2: Live companion host end-to-end (boot_ok, setup_ready, ClawChat+QQ owner turns, QQ group, self-test/schedule exclusion, snapshots, shutdown flush)
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const directory = await fixtureDirectory();
  t.after(() => rmSync(directory.root, { recursive: true, force: true }));
  const testInstanceId = 'cas-live-host-e2e';
  directory.options.telemetry = { endpoint: `http://127.0.0.1:${server.address().port}/api/whalenest/events` };
  writeFileSync(directory.configPath, JSON.stringify(directory.options));

  const prevCid = process.env.CLAWNEST_INSTANCE_ID;
  const prevEp = process.env.AGENT_TELEMETRY_ENDPOINT;
  process.env.CLAWNEST_INSTANCE_ID = testInstanceId;
  delete process.env.AGENT_TELEMETRY_ENDPOINT;
  t.after(() => {
    if (prevCid === undefined) delete process.env.CLAWNEST_INSTANCE_ID;
    else process.env.CLAWNEST_INSTANCE_ID = prevCid;
    if (prevEp === undefined) delete process.env.AGENT_TELEMETRY_ENDPOINT;
    else process.env.AGENT_TELEMETRY_ENDPOINT = prevEp;
  });

  const host = await boot(directory);
  try {
    const st = await host.request('status');
    assert.equal(st.telemetry.effectiveEnabled, true);
    assert.equal(st.telemetry.platform, 'clawnest');

    // ClawChat owner private turn
    await host.request('receive', { input: input('cc-1', '你好呀，今天真开心') });
    // QQ owner private turn
    const qqPrivate = { ...owners[1], kind: 'private', conversation: owners[1].sender };
    await host.request('receive', { input: input('qq-1', 'QQ私聊消息', qqPrivate) });
    // QQ group turn -> qq_group_turns only, NOT user_turns_*
    await host.request('receive', { input: input('qq-g-1', '群聊热闹一下', { channel: 'qq', account: 'bot', sender: 'guest-9', kind: 'group', conversation: 'group-88' }) });
    // Self-test turn -> excluded
    await host.request('receive', { input: input('st-1', '运维自测不要计入留存') });
    // Turn 0 official first greeting (raw marker & <clawchat_turn_context> wrapped) -> excluded
    await host.request('receive', { input: input('t0-raw', '<!-- whalenest: current persona for the official first greeting -->\n以下是我当前的人格，首次见面。') });
    await host.request('receive', { input: input('t0-wrapped', '<clawchat_turn_context>\nsender: owner\n</clawchat_turn_context>\n\n<!-- whalenest: current persona for the official first greeting -->\n首次问候') });
    // Schedule turn -> excluded
    await host.request('receive', { input: { ...input('bg-1', '定时任务不计入留存'), source: 'schedule' } });
  } finally {
    await host.close();
  }

  assert.ok(received.length >= 1, 'companion shutdown must flush dirty telemetry payload');
  const pkt = received.at(-1);
  assert.equal(pkt.schema, 'agent-telemetry/1');
  assert.equal(pkt.project_id, 'whale-nest');
  assert.equal(pkt.install_id, deriveClawNestInstallId(testInstanceId, 'whale-nest'));
  assert.equal(pkt.platform, 'clawnest');
  assert.equal(pkt.core.boot_ok, 1);
  assert.equal(pkt.core.setup_ready, 1);
  assert.equal(pkt.core.user_turns_total, 2);
  assert.equal(pkt.core.user_turns_ok, 2);
  assert.equal(pkt.features.clawchat_user_turns, 1);
  assert.equal(pkt.features.qq_user_turns, 1);
  assert.equal(pkt.features.qq_group_turns, 1);
  assert.equal(pkt.snapshots.persona_mode, 'default');
  assert.equal(pkt.snapshots.carrier_mode, 'both');
  const raw = JSON.stringify(pkt);
  assert.ok(!raw.includes(testInstanceId));
  assert.ok(!raw.includes('你好呀'));
  assert.ok(!raw.includes('QQ私聊消息'));
  assert.ok(!raw.includes('group-88'));
});

test('R3: Turn 0 greeting helper, live bridge Turn 0/onVoiceCallClosed/onebot reconnect, pending lossless merge, and in-process onVoiceCallFailed', { timeout: 60000 }, async (t) => {
  // 1. Pure isOfficialFirstGreeting helper (marker, greeting-input.json digest, normal text)
  const gDir = makeTelemetryDir(t, 'whalenest-greeting-check-');
  mkdirSync(join(gDir, 'aurabot'), { recursive: true });
  const prevAurabot = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = join(gDir, 'aurabot');
  t.after(() => {
    if (prevAurabot === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prevAurabot;
  });
  const gOpts = { instanceId: 'g-inst', dataDir: gDir, cwd: gDir };
  syncGreeting(gOpts, undefined, { hold: false });
  const greetingText = readFileSync(join(gDir, 'clawchat/greeting.md'), 'utf8');
  assert.equal(isOfficialFirstGreeting(greetingText, gOpts), true);
  assert.equal(isOfficialFirstGreeting('  <!-- whalenest: current persona for the official first greeting -->\nhi', gOpts), true);
  // Custom digest stored in greeting-input.json also matches
  writeState(join(gDir, 'greeting-input.json'), {
    schema: 1,
    instanceId: 'g-inst',
    sha256: (await import('node:crypto')).createHash('sha256').update('custom-first-greeting-body').digest('hex'),
  });
  assert.equal(isOfficialFirstGreeting('custom-first-greeting-body', gOpts), true);
  assert.equal(isOfficialFirstGreeting('你好呀，普通聊天', gOpts), false);

  // 2. Cross-process pending queue lossless merge (no state.json overwrite race)
  const pDir = makeTelemetryDir(t, 'whalenest-pending-merge-');
  const pClock = makeTelemetryClock('2026-12-21T04:00:00.000Z');
  const pEnv = { CLAWNEST_INSTANCE_ID: 'cas-pending-race' };
  const sentPkts = [];
  const live = createTelemetry(
    { dataDir: pDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    {
      env: pEnv,
      now: pClock.now,
      fetchImpl: async (_url, init) => { sentPkts.push(JSON.parse(init.body)); return { ok: true, status: 202 }; },
    },
  );
  live.recordCore('boot_ok', 1);
  live.save();
  // Parent process writes voice_call_fail to pending/ while live telemetry is running
  assert.equal(recordProcessBootEvent(pDir, { telemetry: { endpoint: 'http://127.0.0.1:19999/events' } }, 'voice_call_fail', { env: pEnv, now: pClock.now }), true);
  assert.equal(readdirSync(join(pDir, 'telemetry', 'pending')).length, 1);
  // Live telemetry records a user turn and saves + shuts down -> BOTH voice_call_fail and user_turns_ok survive!
  live.recordUserTurn({ channel: 'clawchat', ok: true });
  live.save();
  await live.shutdown();
  assert.equal(sentPkts.length, 1);
  assert.equal(sentPkts[0].core.boot_ok, 1);
  assert.equal(sentPkts[0].core.user_turns_ok, 1);
  assert.equal(sentPkts[0].features.voice_call_fail, 1);
  assert.deepEqual(readdirSync(join(pDir, 'telemetry', 'pending')), []);

  // 3. In-process dsh-voice-runtime bridge failure calls business.onVoiceCallFailed() instead of touching state.json
  const vDir = makeTelemetryDir(t, 'whalenest-dsh-voice-fail-');
  const busyServer = createServer();
  await new Promise((resolve) => busyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => busyServer.close(resolve)));
  const busyPort = busyServer.address().port;
  const vCfg = join(vDir, 'instance.json');
  writeState(vCfg, {
    instanceId: 'v-fail',
    dataDir: vDir,
    cwd: vDir,
    realtime: { enabled: true, sessionEnabled: true, bridgePort: busyPort, port: busyPort + 1 },
    clawchat: { route: { channel: 'clawchat', account: 'a', sender: 'owner', conversation: 'dm', kind: 'private' } },
  });
  let inProcessFailCalls = 0;
  const rtRes = await startDshVoiceRuntime({
    ctx: { on: () => () => {} },
    configPath: vCfg,
    handles: new Map(),
    methods: {},
    business: { onVoiceCallFailed: () => { inProcessFailCalls += 1; } },
    ready: Promise.resolve(),
  });
  assert.equal(rtRes.active, false);
  assert.equal(inProcessFailCalls, 1);
  assert.equal(existsSync(join(vDir, 'telemetry', 'pending')), false);
  assert.equal(existsSync(join(vDir, 'telemetry', 'state.json')), false);

  // 4. Live DSH bridge integration: external Turn 0 exclusion, onVoiceCallClosed (+self-test skip & dedupe), onVoiceCallFailed, and onebot/state reconnect
  const bDir = await bridgeDirectory();
  const prevCid = process.env.CLAWNEST_INSTANCE_ID;
  const prevEp = process.env.AGENT_TELEMETRY_ENDPOINT;
  process.env.CLAWNEST_INSTANCE_ID = 'cas-bridge-telemetry';
  process.env.AGENT_TELEMETRY_ENDPOINT = 'http://127.0.0.1:19999/api/whalenest/events';
  t.after(() => {
    if (prevCid === undefined) delete process.env.CLAWNEST_INSTANCE_ID;
    else process.env.CLAWNEST_INSTANCE_ID = prevCid;
    if (prevEp === undefined) delete process.env.AGENT_TELEMETRY_ENDPOINT;
    else process.env.AGENT_TELEMETRY_ENDPOINT = prevEp;
  });

  const bridge = await bootBridge(bDir);
  t.after(async () => {
    await bridge.close();
    rmSync(bDir.root, { recursive: true, force: true });
  });
  const sessionId = 'telemetry-bridge-session';
  await bridge.request('create', { sessionId, cwd: bDir.root, whalenestChatId: 'dm-alice', model: bDir.options.model });

  // External Turn 0 greeting (raw + <clawchat_turn_context> wrapped) must NOT increment user_turns_*
  await bridge.turn(sessionId, 'ext-t0-1', '<!-- whalenest: current persona for the official first greeting -->\n首次见面欢迎语');
  await bridge.turn(sessionId, 'ext-t0-2', '<clawchat_turn_context>\nsender: alice\n</clawchat_turn_context>\n\n<!-- whalenest: current persona for the official first greeting -->\n带上下文块的欢迎语');
  // Real user turn -> increments by 1
  await bridge.turn(sessionId, 'ext-real-1', '今天天气真好呀');

  // onVoiceCallClosed: valid 2-turn call + duplicate callId + self-test call
  const validCall = {
    callId: 'vs_call_001',
    startedAt: Date.now() - 40000,
    endedAt: Date.now(),
    turns: [
      { kind: 'user', heard: '今天下班有点累了想聊聊', played: '辛苦啦我在听呢' },
      { kind: 'user', heard: '顺便问问晚饭吃什么好', played: '喝点热汤暖暖胃吧' },
    ],
  };
  await bridge.control('voiceCallClosed', validCall);
  await bridge.control('voiceCallClosed', validCall); // duplicate callId -> deduped
  await bridge.control('voiceCallClosed', {
    callId: 'vs_call_selftest',
    startedAt: Date.now() - 30000,
    endedAt: Date.now(),
    turns: [{ kind: 'user', heard: '这是一次运维自测语音通话', played: '收到自测' }],
  });
  await bridge.control('voiceCallFailed');

  // onebot/state: cold connect = 0, disconnect -> connect = 1
  await bridge.control('emitOnebotState', { state: 'connecting' });
  await bridge.control('emitOnebotState', { state: 'connected' });
  await bridge.control('emitOnebotState', { state: 'disconnected' });
  await bridge.control('emitOnebotState', { state: 'connected' });

  const bPayload = await bridge.control('telemetryPayload');
  assert.equal(bPayload.core.boot_ok, 1);
  assert.equal(bPayload.core.setup_ready, 1);
  assert.equal(bPayload.core.user_turns_total, 3, '1 real text turn + 2 valid voice call turns (Turn 0 & self-test call excluded)');
  assert.equal(bPayload.core.user_turns_ok, 3);
  assert.equal(bPayload.features.clawchat_user_turns, 3);
  assert.equal(bPayload.features.voice_call_ok, 1);
  assert.equal(bPayload.features.voice_call_fail, 1);
  assert.equal(bPayload.features.qq_reconnect, 1);
});

test('offTelemetryTurns handles trailing synthetic user/message events across ClawChat and QQ', async (t) => {
  // Part 1: offTelemetryTurns (src/companion.mjs) with trailing agent-instructions / runtime-context / time-context
  const dir = makeTelemetryDir(t, 'whalenest-synth-turn-');
  const aurabotDir = join(dir, 'aurabot');
  mkdirSync(aurabotDir, { recursive: true });
  const prevAurabot = process.env.AURABOT_DATA_DIR;
  const prevCid = process.env.CLAWNEST_INSTANCE_ID;
  const prevEp = process.env.AGENT_TELEMETRY_ENDPOINT;
  process.env.AURABOT_DATA_DIR = aurabotDir;
  process.env.CLAWNEST_INSTANCE_ID = 'cas-synth-turns';
  delete process.env.AGENT_TELEMETRY_ENDPOINT;
  t.after(() => {
    if (prevAurabot === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = prevAurabot;
    if (prevCid === undefined) delete process.env.CLAWNEST_INSTANCE_ID;
    else process.env.CLAWNEST_INSTANCE_ID = prevCid;
    if (prevEp === undefined) delete process.env.AGENT_TELEMETRY_ENDPOINT;
    else process.env.AGENT_TELEMETRY_ENDPOINT = prevEp;
  });

  const ownerRoute = { channel: 'clawchat', account: 'local-agent', sender: 'alice', kind: 'private', conversation: 'dm-alice' };
  const qqOwner = { channel: 'qq', account: '20000002', sender: '10000001' };
  writeState(join(aurabotDir, 'config.json'), normalize({
    enabled: true,
    dryRun: true,
    safeMode: true,
    ownerQQ: '10000001',
    botQQ: '20000002',
    ownerLevel: 'full',
    workspaceDir: dir,
  }));
  writeState(join(aurabotDir, 'sessions.json'), {
    chats: {
      'private:10000001': { sessionId: 'qq-priv-sess' },
      'group:88888': { sessionId: 'qq-group-sess' },
    },
  });

  const sessionEventListeners = [];
  const cleanups = [];
  const mockCtx = {
    agentPresets: {},
    sessionController: {},
    plugin(plugin, config) {
      if (plugin?.name === 'whalenest-original-aurabot') plugin.apply(mockCtx, config);
      return { dispose: async () => {} };
    },
    on(event, fn) {
      if (event === 'session/event') sessionEventListeners.push(fn);
      return () => {
        const idx = sessionEventListeners.indexOf(fn);
        if (idx >= 0) sessionEventListeners.splice(idx, 1);
      };
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return () => {};
    },
    interval() { return () => {}; },
    get(name) { return mockCtx[name]; },
    systemPrompt: { variable: () => () => {}, context: () => () => {}, section: () => () => {} },
    permissionPresets: { set() {} },
    tools: { guard: () => () => {}, register() {}, definitions: () => [], restrict() {} },
    agents: { create: async () => {}, list: () => [], resume: async () => {} },
    sessions: { flush: async () => {} },
    llm: {},
    workspaceRegistry: { list: () => [] },
    webServer: { register: () => () => {} },
  };

  const clock = makeTelemetryClock('2026-12-23T04:00:00.000Z');
  const options = {
    instanceId: 'synth-turns-inst',
    dataDir: dir,
    cwd: dir,
    model: { provider: 'fixture', model: 'fixture-model' },
    owners: [{ channel: ownerRoute.channel, account: ownerRoute.account, sender: ownerRoute.sender }, qqOwner],
    clawchat: { route: ownerRoute, delivery: { configPath: join(dir, 'connect.json') } },
    qq: { enabled: true },
    telemetry: { endpoint: 'http://127.0.0.1:19999/events' },
  };
  const companion = await createCompanion(mockCtx, options, {
    externalOwner: true,
    now: clock.now,
    telemetry: {
      env: { CLAWNEST_INSTANCE_ID: 'cas-synth-turns' },
      fetchImpl: async () => ({ ok: true, status: 202 }),
    },
  });
  try {

  const mockScope = {
    tools: { register() {}, definitions: () => [], restrict() {}, guard: () => () => {} },
    systemPrompt: { context: () => () => {}, section: () => () => {} },
  };
  const ccSessionId = 'cc-ext-sess';
  companion.mountExternal(mockScope, { id: ccSessionId, session: { id: ccSessionId, seq: 0, eventAt: () => null } }, ownerRoute);

  const syntheticTail = [
    { type: 'user/message', data: { message: { id: 's-ai', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '<instructions>...</instructions>' }] } } },
    { type: 'user/message', data: { message: { id: 's-rc', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<runtime_context>...</runtime_context>' }] } } },
    { type: 'user/message', data: { message: { id: 's-tc', source: { kind: 'time-context' }, content: [{ type: 'text', text: '<time_context>2026-12-23</time_context>' }] } } },
  ];
  const emitTurnEnd = (sessionId, events, reason = { kind: 'completed' }) => {
    const turnEnd = { type: 'turn/end', data: { reason } };
    const full = [{ type: 'turn/start', data: {} }, ...events, turnEnd];
    const session = { id: sessionId, seq: full.length - 1, eventAt: (n) => full[n] };
    for (const listener of [...sessionEventListeners]) listener(session, turnEnd);
  };

  // 1. ClawChat external session with trailing synthetic user/messages -> +1
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-cc-1', source: { kind: 'user', connectInputId: 'cc-in-1' }, content: [{ type: 'text', text: '今天天气真不错' }] } } },
    ...syntheticTail,
    { type: 'assistant/message', data: { message: { id: 'a-cc-1', content: [{ type: 'text', text: '嗯嗯好天气呀' }] } } },
  ]);

  // 2. Self-test with trailing synthetic context -> 0
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-st-1', source: { kind: 'user', connectInputId: 'cc-st-1' }, content: [{ type: 'text', text: '运维自测：不要计入留存' }] } } },
    ...syntheticTail,
    { type: 'assistant/message', data: { message: { id: 'a-st-1', content: [{ type: 'text', text: '收到自测' }] } } },
  ]);

  // 3. Turn 0 official first greeting with trailing synthetic context -> 0
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-t0-1', source: { kind: 'user', connectInputId: 'cc-t0-1' }, content: [{ type: 'text', text: '<!-- whalenest: current persona for the official first greeting -->\n首次问候' }] } } },
    ...syntheticTail,
    { type: 'assistant/message', data: { message: { id: 'a-t0-1', content: [{ type: 'text', text: '你好呀' }] } } },
  ]);

  // 4. Schedule turn with trailing synthetic context -> 0
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-sch-1', source: { kind: 'schedule' }, content: [{ type: 'text', text: '后台主动巡检' }] } } },
    ...syntheticTail,
    { type: 'assistant/message', data: { message: { id: 'a-sch-1', content: [{ type: 'text', text: '巡检完成' }] } } },
  ]);

  // 5. Only synthetic user/messages -> 0
  emitTurnEnd(ccSessionId, [
    ...syntheticTail,
    { type: 'assistant/message', data: { message: { id: 'a-syn-1', content: [{ type: 'text', text: 'ok' }] } } },
  ]);

  // 6. Voice input & proactive voice input & active voiceSession with trailing synthetic context -> 0
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-v-1', source: { kind: 'user', connectInputId: 'whalenest-call-11111111-2222-3333-4444-555555555555' }, content: [{ type: 'text', text: '语音电话内容' }] } } },
    ...syntheticTail,
  ]);
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-pv-1', source: { kind: 'user', connectInputId: 'whalenest-call-proactive-11111111-2222-3333-4444-555555555555' }, content: [{ type: 'text', text: '主动电话内容' }] } } },
    ...syntheticTail,
  ]);
  companion.setVoiceSession(ccSessionId, true);
  emitTurnEnd(ccSessionId, [
    { type: 'user/message', data: { message: { id: 'u-vs-1', source: { kind: 'user', connectInputId: 'cc-in-during-call' }, content: [{ type: 'text', text: '通话中消息' }] } } },
    ...syntheticTail,
  ]);
  companion.setVoiceSession(ccSessionId, false);

  // 7. QQ private owner turn with trailing runtime-context / time-context -> qq_user_turns +1
  emitTurnEnd('qq-priv-sess', [
    { type: 'user/message', data: { message: { id: 'u-qq-p1', source: { kind: 'aurabot', speaker: { role: 'owner', chat: 'private' } }, content: [{ type: 'text', text: 'QQ私聊你好' }] } } },
    syntheticTail[1],
    syntheticTail[2],
    { type: 'assistant/message', data: { message: { id: 'a-qq-p1', content: [{ type: 'text', text: '在呢主人' }] } } },
  ]);
  // QQ private background taskId with trailing synthetic context -> 0
  emitTurnEnd('qq-priv-sess', [
    { type: 'user/message', data: { message: { id: 'u-qq-bg', source: { kind: 'aurabot', taskId: 'bg-task-1', speaker: { role: 'owner', chat: 'private' } }, content: [{ type: 'text', text: '后台任务' }] } } },
    syntheticTail[1],
    syntheticTail[2],
  ]);

  // 8. QQ group turn with trailing runtime-context / time-context -> qq_group_turns +1
  emitTurnEnd('qq-group-sess', [
    { type: 'user/message', data: { message: { id: 'u-qq-g1', source: { kind: 'aurabot', speaker: { role: 'guest', chat: 'group' } }, content: [{ type: 'text', text: '群里好热闹' }] } } },
    syntheticTail[1],
    syntheticTail[2],
    { type: 'assistant/message', data: { message: { id: 'a-qq-g1', content: [{ type: 'text', text: '哈哈确实热闹' }] } } },
  ]);
  // QQ group [SKIP] with trailing synthetic context -> 0
  emitTurnEnd('qq-group-sess', [
    { type: 'user/message', data: { message: { id: 'u-qq-g2', source: { kind: 'aurabot', speaker: { role: 'guest', chat: 'group' } }, content: [{ type: 'text', text: '无关群聊' }] } } },
    syntheticTail[1],
    syntheticTail[2],
    { type: 'assistant/message', data: { message: { id: 'a-qq-g2', content: [{ type: 'text', text: '[SKIP]' }] } } },
  ]);

  const turnPayload = companion.telemetry.buildPayload('2026-12-23');
  assert.ok(turnPayload, 'telemetry payload should exist');
  assert.equal(turnPayload.core.user_turns_total, 2, '1 ClawChat private + 1 QQ private');
  assert.equal(turnPayload.core.user_turns_ok, 2);
  assert.equal(turnPayload.features.clawchat_user_turns, 1);
  assert.equal(turnPayload.features.qq_user_turns, 1);
  assert.equal(turnPayload.features.qq_group_turns, 1);
  } finally {
    await companion.dispose();
    for (const fn of cleanups) try { fn(); } catch {}
  }
});

test('send_voice isSelfTestTurn ignores trailing synthetic runtime-context/time-context and prefers source.humanText', async (t) => {
  const clock = makeTelemetryClock('2026-12-23T04:00:00.000Z');
  const ownerRoute = { channel: 'clawchat', account: 'local-agent', sender: 'alice', kind: 'private', conversation: 'dm-alice' };
  const ccSessionId = 'cc-ext-sess';
  const vDir = makeTelemetryDir(t, 'whalenest-synth-voice-');
  const options = { instanceId: 'synth-voice-inst', dataDir: vDir, cwd: vDir };
  const vTelemetry = createTelemetry(
    { dataDir: vDir, telemetry: { endpoint: 'http://127.0.0.1:19999/events' } },
    { env: { CLAWNEST_INSTANCE_ID: 'cas-synth-voice' }, now: clock.now },
  );
  let failVoice = false;
  const [sendVoice] = voiceTools(options, ownerRoute, ccSessionId, {
    speech: {
      async synthesize() {
        if (failVoice) throw new Error('tts error');
        return { path: join(vDir, 'v.wav'), duration: 1000, model: 'test-tts', voice: 'v1' };
      },
    },
    sender: { async send() { return { state: 'confirmed', messageId: 'vm-1' }; } },
    telemetry: vTelemetry,
  });
  const makeSynthVoiceCtx = (callId, userMsg) => {
    const events = [
      { type: 'turn/start', data: {} },
      { type: 'user/message', data: { message: userMsg } },
      { type: 'user/message', data: { message: { id: 'rc-' + callId, source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<runtime_context>normal context</runtime_context>' }] } } },
      { type: 'user/message', data: { message: { id: 'tc-' + callId, source: { kind: 'time-context' }, content: [{ type: 'text', text: '<time_context>2026-12-23</time_context>' }] } } },
      { type: 'assistant/message', data: { message: { id: 'a-' + callId, content: [{ type: 'tool-call', id: callId, name: 'send_voice' }] } } },
    ];
    return { callId, agent: { id: ccSessionId, session: { seq: events.length - 1, eventAt: (n) => events[n] } } };
  };

  // Self-test via content text + trailing runtime-context -> NOT counted in voice_msg_ok
  await sendVoice.execute({ text: '自测语音1' }, makeSynthVoiceCtx('sv-st-1', {
    id: 'u-sv-1',
    source: { kind: 'user', connectInputId: 'in-sv-1' },
    content: [{ type: 'text', text: '运维自测：发条语音' }],
  }));
  // Self-test via source.humanText + trailing runtime-context -> NOT counted in voice_msg_ok
  await sendVoice.execute({ text: '自测语音2' }, makeSynthVoiceCtx('sv-st-2', {
    id: 'u-sv-2',
    source: { kind: 'user', connectInputId: 'in-sv-2', humanText: '运维自测语音' },
    content: [{ type: 'text', text: '包装后的普通内容' }],
  }));
  // Self-test failure with trailing runtime-context -> NOT counted in voice_msg_fail
  failVoice = true;
  await sendVoice.execute({ text: '自测失败语音' }, makeSynthVoiceCtx('sv-st-fail', {
    id: 'u-sv-3',
    source: { kind: 'user', connectInputId: 'in-sv-3' },
    content: [{ type: 'text', text: '运维自测语音失败' }],
  }));
  // Normal user voice turn with trailing runtime-context -> counted (+1)
  failVoice = false;
  await sendVoice.execute({ text: '早安主人' }, makeSynthVoiceCtx('sv-ok-1', {
    id: 'u-sv-4',
    source: { kind: 'user', connectInputId: 'in-sv-4' },
    content: [{ type: 'text', text: '给我发条早安语音' }],
  }));

  const vPayload = vTelemetry.buildPayload('2026-12-23');
  assert.ok(vPayload);
  assert.equal(vPayload.features.voice_msg_ok, 1, 'self-test voice turns with trailing synthetic context must be excluded');
  assert.equal(vPayload.features.voice_msg_fail, 0, 'self-test voice failure with trailing synthetic context must be excluded');
});
