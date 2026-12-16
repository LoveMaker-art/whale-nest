import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir,hostname} from 'node:os';
import {spawnSync} from 'node:child_process';
import {nativeSdkProfile,inspectConnectorStartup,prepareConnectorStartup,restoreConnectorStartup} from '../src/connector-startup.mjs';
import {createCompanion} from '../src/companion.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';

const historical='- id: sandbox-policy\n  config:\n    mode: danger-full-access\n    workspaceRoot: !!js process.cwd()\n- id: system-prompt\n  config:\n    personaSuffix: |\n      fixture persona\n- id: sdk-jsonrpc-server\n  disabled: true\n';
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'whalenest-startup-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={instanceId:'fixture-whale',home:join(root,'.dsh'),dataDir:join(root,'.dsh/companion/aurabot-v1')};
  const profileFile=join(options.home,'profiles/sdk/cordis.patch.yml'),processRoot=join(root,'proc');
  mkdirSync(dirname(profileFile),{recursive:true});mkdirSync(options.dataDir,{recursive:true});mkdirSync(processRoot);
  writeFileSync(profileFile,historical);
  return {root,options,profileFile,processRoot,ports:{processRoot},lease:join(options.dataDir,'runtime.lock')};
}

test('startup restores native SDK service while retaining permissions and persona; repeat and profile rollback preserve new data',t=>{
  const f=fixture(t),backup=join(f.root,'before-profile.yml');writeFileSync(backup,historical);
  const inspected=inspectConnectorStartup(f.options);
  const prepared=prepareConnectorStartup(f.options,{...f.ports,expectedProfileSha256:inspected.beforeSha256});
  const expected=historical.replace('- id: sdk-jsonrpc-server\n  disabled: true\n','');
  assert.equal(readFileSync(f.profileFile,'utf8'),expected);
  assert.equal(prepared.profile.changed,true);
  assert.equal(prepareConnectorStartup(f.options,f.ports).profile.changed,false);
  const session=join(f.options.dataDir,'new-session.json');writeFileSync(session,'new user data');
  assert.equal(restoreConnectorStartup(f.options,prepared,backup,f.ports).restored,true);
  assert.equal(readFileSync(f.profileFile,'utf8'),historical);
  assert.equal(readFileSync(session,'utf8'),'new user data');
});

test('startup recovers only a proven dead lease and retains the original lease metadata',t=>{
  const f=fixture(t),child=spawnSync(process.execPath,['-e',''],{stdio:'ignore'});
  assert.equal(child.status,0);assert.ok(child.pid);
  const lease={pid:child.pid,hostname:hostname(),instanceId:f.options.instanceId,startedAt:'fixture'};
  writeFileSync(f.lease,JSON.stringify(lease));
  const result=prepareConnectorStartup(f.options,f.ports);
  assert.equal(result.lease.recovered,true);assert.equal(existsSync(f.lease),false);
  assert.deepEqual(JSON.parse(readFileSync(result.lease.archive)),lease);
});

test('active or foreign lease prevents migration before the profile can change',t=>{
  const f=fixture(t);
  for(const lease of [
    {pid:process.pid,hostname:hostname(),instanceId:f.options.instanceId},
    {pid:process.pid,hostname:'another-host',instanceId:f.options.instanceId},
    {pid:process.pid,hostname:hostname(),instanceId:'another-instance'},
  ]) {
    writeFileSync(f.lease,JSON.stringify(lease));
    assert.throws(()=>prepareConnectorStartup(f.options,f.ports),/still running|another host|different instance/);
    assert.deepEqual(JSON.parse(readFileSync(f.lease)),lease);
    assert.equal(readFileSync(f.profileFile,'utf8'),historical);
  }
});

test('an SDK that has not acquired the companion lease still prevents profile migration',t=>{
  const f=fixture(t),proc=join(f.processRoot,'314');mkdirSync(proc);
  writeFileSync(join(proc,'cmdline'),['node','dsh','--profile','sdk',''].join('\0'));
  writeFileSync(join(proc,'environ'),'DSH_HOME='+f.options.home+'\0');
  assert.throws(()=>prepareConnectorStartup(f.options,f.ports),/Previous DSH SDK/);
  assert.equal(readFileSync(f.profileFile,'utf8'),historical);assert.equal(existsSync(f.lease),false);
});

test('rollback rejects profile edits and stale preflight instead of overwriting current settings',t=>{
  const f=fixture(t),backup=join(f.root,'before.yml');writeFileSync(backup,historical);
  const before=inspectConnectorStartup(f.options);
  const prepared=prepareConnectorStartup(f.options,f.ports);
  assert.throws(()=>prepareConnectorStartup(f.options,{...f.ports,expectedProfileSha256:before.beforeSha256}),/changed after preflight/);
  writeFileSync(f.profileFile,readFileSync(f.profileFile,'utf8')+'# a newer user edit\n');
  assert.throws(()=>restoreConnectorStartup(f.options,prepared,backup,f.ports),/profile changed/);
  assert.match(readFileSync(f.profileFile,'utf8'),/newer user edit/);
});

test('old connector startup leaves its global profile unchanged and richer overrides require review',t=>{
  const f=fixture(t);
  assert.equal(prepareConnectorStartup(f.options,{...f.ports,migrateProfile:false}).profile.changed,false);
  assert.equal(readFileSync(f.profileFile,'utf8'),historical);
  assert.throws(()=>nativeSdkProfile(historical+'  config:\n    enabled: false\n'),/additional settings/);
  assert.equal(nativeSdkProfile(historical.replaceAll('\n','\r\n')),historical.replace('- id: sdk-jsonrpc-server\n  disabled: true\n','').replaceAll('\n','\r\n'));
});

test('createCompanion init failure surfaces original error without ReferenceError and releases runtime.lock', async t => {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-companion-init-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const aurabotDir = join(dataDir, 'aurabot');
  const cwd = join(root, 'workspace');
  mkdirSync(aurabotDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // Trigger initialization failure inside createCompanion try block (empty ownerQQ fails /^\d+$/)
  writeFileSync(join(aurabotDir, 'config.json'), JSON.stringify({ enabled: false, ownerQQ: '' }));

  const savedAurabotDir = process.env.AURABOT_DATA_DIR;
  t.after(() => {
    if (savedAurabotDir === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = savedAurabotDir;
  });
  process.env.AURABOT_DATA_DIR = aurabotDir;

  const route = { channel: 'clawchat', account: 'agent', sender: 'owner', kind: 'private', conversation: 'dm-owner' };
  const makeOptions = () => ({
    instanceId: 'init-err-test',
    dataDir,
    cwd,
    model: { provider: 'fixture', model: 'fixture-model' },
    owners: [route],
    clawchat: { route },
    expressions: { enabled: false, stickerChance: 0 },
  });
  const leasePath = join(dataDir, 'runtime.lock');

  await assert.rejects(
    createCompanion({}, makeOptions()),
    error => {
      assert.notEqual(error.name, 'ReferenceError', `catch block must not mask original error with ReferenceError: ${error.message}`);
      assert.match(error.message, /owner identity is required/);
      return true;
    },
  );
  assert.equal(existsSync(leasePath), false, 'runtime.lock must be unlinked when createCompanion init throws');

  // Verify active flag was also reset so a second call is not blocked by "Only one companion instance"
  await assert.rejects(
    createCompanion({}, makeOptions()),
    error => {
      assert.notEqual(error.name, 'ReferenceError');
      assert.match(error.message, /owner identity is required/);
      return true;
    },
  );
  assert.equal(existsSync(leasePath), false);
});

function qqPolicyFixture(t, { createAurabotConfig = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-companion-qq-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const aurabotDir = join(dataDir, 'aurabot');
  const cwd = join(root, 'workspace');
  mkdirSync(aurabotDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const savedAurabotDir = process.env.AURABOT_DATA_DIR;
  t.after(() => {
    if (savedAurabotDir === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = savedAurabotDir;
  });
  process.env.AURABOT_DATA_DIR = aurabotDir;

  const at = Date.parse('2026-12-08T04:00:00Z');
  const cc = { channel: 'clawchat', account: 'agent', sender: 'alice', kind: 'private', conversation: 'dm' };
  const qq = { channel: 'qq', account: '20000002', sender: '10000001', kind: 'private', conversation: '10000001' };
  const baseOptions = {
    instanceId: 'qq-guard-test',
    dataDir,
    cwd,
    model: { provider: 'fixture', model: 'fixture-model' },
    owners: [cc, qq],
    clawchat: { route: cc },
    qq: { enabled: true },
    activities: { automatic: true, contactEnabled: true },
    expressions: { enabled: false, stickerChance: 0 },
  };
  const policy = createCompanionPolicy(baseOptions, cc, { now: () => at, available: () => true });
  policy.configure({ proactivePlatform: 'qq', idleMinutes: 0, awakeFrom: 0, awakeTo: 24 });
  const queued = policy.queueContact('待发QQ搭话');
  assert.equal(policy.status().settings.proactivePlatform, 'qq');
  assert.equal(policy.proactiveGeneration(), 1);
  assert.equal(policy.getJob(queued.id).state, 'queued');

  const aurabotConfigPath = join(aurabotDir, 'config.json');
  if (createAurabotConfig) {
    // Deliberately omit modules so any premature saveConfig() would rewrite this file on disk
    writeFileSync(aurabotConfigPath, JSON.stringify({ enabled: true, dryRun: true, ownerQQ: '10000001', botQQ: '20000002' }));
  }

  return {
    dataDir,
    aurabotConfigPath,
    policyPath: join(dataDir, 'companion-policy.json'),
    leasePath: join(dataDir, 'runtime.lock'),
    cc,
    qq,
    queuedId: queued.id,
    baseOptions,
    now: () => at,
  };
}

test('createCompanion fail-closed when aurabot QQ is enabled but options.qq.enabled=false preserves companion-policy.json and aurabot/config.json byte-for-byte', async t => {
  const f = qqPolicyFixture(t);
  const policyBefore = readFileSync(f.policyPath, 'utf8');
  const configBefore = readFileSync(f.aurabotConfigPath, 'utf8');

  await assert.rejects(
    createCompanion({}, { ...f.baseOptions, qq: { enabled: false } }, { now: f.now }),
    error => {
      assert.ok(error instanceof assert.AssertionError);
      assert.match(error.message, /QQ requires explicit channel configuration/);
      return true;
    },
  );

  const policyAfter = readFileSync(f.policyPath, 'utf8');
  assert.equal(policyAfter, policyBefore, 'companion-policy.json must remain byte-for-byte unchanged on startup assertion failure');
  const parsedPolicy = JSON.parse(policyAfter);
  assert.equal(parsedPolicy.settings.proactivePlatform, 'qq');
  assert.equal(parsedPolicy.proactiveGeneration, 1);
  assert.equal(parsedPolicy.jobs[f.queuedId].state, 'queued');
  assert.equal(readFileSync(f.aurabotConfigPath, 'utf8'), configBefore, 'aurabot/config.json must not be rewritten on startup assertion failure');
  assert.equal(existsSync(f.leasePath), false, 'runtime.lock must be cleaned up');
});

test('createCompanion fail-closed when aurabot QQ is enabled but options.owners QQ identity mismatches preserves companion-policy.json and aurabot/config.json', async t => {
  const f = qqPolicyFixture(t);
  const policyBefore = readFileSync(f.policyPath, 'utf8');
  const configBefore = readFileSync(f.aurabotConfigPath, 'utf8');

  const cases = [
    [f.cc, { ...f.qq, sender: '99999999', conversation: '99999999' }],
    [f.cc, { ...f.qq, account: '88888888' }],
    [f.cc],
  ];
  for (const owners of cases) {
    await assert.rejects(
      createCompanion({}, { ...f.baseOptions, owners, qq: { enabled: true } }, { now: f.now }),
      error => {
        assert.ok(error instanceof assert.AssertionError);
        assert.match(error.message, /QQ owner\/bot must match the explicitly linked channel identities/);
        return true;
      },
    );
    const policyAfter = readFileSync(f.policyPath, 'utf8');
    assert.equal(policyAfter, policyBefore, 'companion-policy.json must remain byte-for-byte unchanged on QQ identity mismatch');
    const parsedPolicy = JSON.parse(policyAfter);
    assert.equal(parsedPolicy.settings.proactivePlatform, 'qq');
    assert.equal(parsedPolicy.proactiveGeneration, 1);
    assert.equal(parsedPolicy.jobs[f.queuedId].state, 'queued');
    assert.equal(readFileSync(f.aurabotConfigPath, 'utf8'), configBefore, 'aurabot/config.json must not be rewritten on QQ identity mismatch');
    assert.equal(existsSync(f.leasePath), false, 'runtime.lock must be cleaned up');
  }
});

test('createCompanion fail-closed on sharedMemoryOwnerId mismatch before writing seed aurabot/config.json or mutating companion-policy.json', async t => {
  const f = qqPolicyFixture(t, { createAurabotConfig: false });
  writeFileSync(join(f.dataDir, 'runtime.json'), JSON.stringify({
    schema: 1,
    instanceId: f.baseOptions.instanceId,
    sharedMemoryOwnerId: '10000001',
    sessions: {},
    inputs: {},
    outbox: {},
  }));
  const policyBefore = readFileSync(f.policyPath, 'utf8');

  await assert.rejects(
    createCompanion({}, { ...f.baseOptions, qq: { enabled: false } }, { now: f.now }),
    error => {
      assert.ok(error instanceof assert.AssertionError);
      assert.match(error.message, /Owner identity changed; explicit memory\/data migration required/);
      return true;
    },
  );

  assert.equal(readFileSync(f.policyPath, 'utf8'), policyBefore, 'companion-policy.json must remain byte-for-byte unchanged on sharedMemoryOwnerId mismatch');
  assert.equal(existsSync(f.aurabotConfigPath), false, 'seed aurabot/config.json must not be written when startup validation fails');
  assert.equal(existsSync(f.leasePath), false, 'runtime.lock must be cleaned up');
});
