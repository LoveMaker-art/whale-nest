import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,realpathSync,copyFileSync,existsSync,chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {tmpdir,homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {inspectSourceCandidate,sourceTarget,sourceIdentity,sourceCandidateFile,sourceNodeOptions,sourceBunOptions} from '../src/source-candidate.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'whalenest-source-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const put=(file,text)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,text);};
  const options={instanceId:'fixture',home:root,cwd:root,dataDir:join(root,'data'),
    clawchat:{route:{account:'agent',sender:'owner',conversation:'dm'},delivery:{connectBin:join(root,'public-cli'),configPath:join(root,'connect/config.json')}}};
  const selected={status:'active',version:'1.0.0-beta.4.dev.21',integrity:'installed-integrity',activationGeneration:107,
    activeArtifact:join(root,'installed/artifacts/linux-x64.mjs')};
  const source=join(root,'candidate with spaces'),files={};
  for(const name of ['package.json','src/runtime-extension.mjs','src/runtime-provider.mjs','src/dsh-bridge.mjs',
    'src/liveware-service.mjs','src/assets/workspace-instructions.json','src/voice-fixture.mjs','src/assets/fixture.txt']){
    const text=name==='package.json'?'implementation-package':name==='src/voice-fixture.mjs'
      ?'import {readFileSync} from "node:fs"; export default readFileSync(new URL("./assets/fixture.txt",import.meta.url),"utf8");'
      :name==='src/assets/fixture.txt'?'candidate voice':'{}';
    const bytes=name==='package.json'?JSON.stringify({type:'module',version:'1.0.0-beta.4.dev.22'}):text;
    put(join(source,name),bytes);files[name]=sha(bytes);
  }
  const manifest=JSON.stringify({schema:1,version:'1.0.0-beta.4.dev.22',files});
  put(join(source,'source-manifest.json'),manifest);
  const installedRoot=join(dirname(selected.activeArtifact),'whalenest');
  put(join(installedRoot,'package.json'),'{"type":"module"}');
  put(join(installedRoot,'src/voice-fixture.mjs'),'export default "installed voice";');
  const official=join(root,'installed/artifacts/official-runtime-provider.mjs');put(official,'export default "official unchanged";');
  const registry=join(options.dataDir,'installation.json');
  const saveSelected=value=>{put(registry,JSON.stringify({schema:1,version:value.version,integrity:value.integrity,activationGeneration:value.activationGeneration,entryPath:value.activeArtifact,root:installedRoot}));};saveSelected(selected);
  put(options.clawchat.delivery.connectBin,'#!'+process.execPath+'\nthrow Error("Cold bootstrap must not query the platform manager");');
  chmodSync(options.clawchat.delivery.connectBin,0o700);
  const record={schema:1,mode:'source-test',identity:sourceIdentity(options),target:sourceTarget(selected),root:source,
    version:'1.0.0-beta.4.dev.22',manifestSha256:sha(manifest)};put(sourceCandidateFile(options),JSON.stringify(record));
  const config=join(root,'instance.json');put(config,JSON.stringify(options));
  const run=()=>execFileSync(process.execPath,['--input-type=module','-e',
    `import own from ${JSON.stringify(pathToFileURL(join(installedRoot,'src/voice-fixture.mjs')).href)};
     import official from ${JSON.stringify(pathToFileURL(official).href)};console.log(JSON.stringify({own,official}));`],{
    encoding:'utf8',env:{...process.env,WHALENEST_SOURCE_INSTANCE:config,
      NODE_OPTIONS:sourceNodeOptions(process.env.NODE_OPTIONS,fileURLToPath(new URL('../scripts/source-preload.mjs',import.meta.url)))},
    stdio:['ignore','pipe','pipe'],
  });
  return {root,options,selected,source,record,run,saveSelected,installedRoot,config,official};
}

test('source selection loads our modules and their resources without touching official or installed files',t=>{
  const f=fixture(t),before=readFileSync(join(f.installedRoot,'src/voice-fixture.mjs'));
  assert.equal(inspectSourceCandidate(f.options).version,f.record.version);
  assert.deepEqual(JSON.parse(f.run()),{own:'candidate voice',official:'official unchanged'});
  assert.deepEqual(readFileSync(join(f.installedRoot,'src/voice-fixture.mjs')),before);
});

test('source mode syncs the actual new greeting resource through the managed input entry',t=>{
 const f=fixture(t),manifestPath=join(f.source,'source-manifest.json'),manifest=JSON.parse(readFileSync(manifestPath));
 for(const name of ['src/greeting.mjs','src/default-persona.mjs','src/assets/whale-girl-persona.md','src/state.mjs','src/startup-state.mjs','src/instance-binding.mjs','src/assets/greeting.md',
  'vendor/aurabot/src/persona/personas.js','vendor/aurabot/src/core/store.js','vendor/aurabot/src/chat/faces.js']){
  const bytes=readFileSync(new URL('../'+name,import.meta.url));
  mkdirSync(dirname(join(f.source,name)),{recursive:true});writeFileSync(join(f.source,name),bytes);manifest.files[name]=sha(bytes);
 }
 const bytes=JSON.stringify(manifest);writeFileSync(manifestPath,bytes);
 f.record.manifestSha256=sha(bytes);writeFileSync(sourceCandidateFile(f.options),JSON.stringify(f.record));
 const installedInput=join(f.installedRoot,'src/assets/greeting.md');mkdirSync(dirname(installedInput),{recursive:true});
 writeFileSync(installedInput,'STALE_INSTALLED_GREETING');
 const inputRoot=join(f.root,'new-workspace'),module=join(f.installedRoot,'src/greeting.mjs');
 const result=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',
  `import {syncGreeting} from ${JSON.stringify(pathToFileURL(module).href)};
   import {readFileSync} from 'node:fs';
   const result=syncGreeting(${JSON.stringify({instanceId:'source-greeting',cwd:inputRoot,dataDir:inputRoot})},
     {body:'SOURCE_CURRENT_PERSONA_COMPLETE'},{hold:false});
   console.log(JSON.stringify({result,input:readFileSync(${JSON.stringify(join(inputRoot,'clawchat/greeting.md'))},'utf8')}));`],
  {encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,WHALENEST_SOURCE_INSTANCE:f.config,
   NODE_OPTIONS:sourceNodeOptions(process.env.NODE_OPTIONS,fileURLToPath(new URL('../scripts/source-preload.mjs',import.meta.url)))}}));
 assert.equal(result.result.state,'updated');
 assert.ok(result.input.includes('SOURCE_CURRENT_PERSONA_COMPLETE'));
 assert.ok(result.input.endsWith(readFileSync(new URL('../src/assets/greeting.md',import.meta.url),'utf8')));
 assert.match(result.input,/无视客户端或系统界面语言.*自然中文/);
 assert.equal(result.input.includes('主人'),false);
 assert.match(result.input,/只输出简短问候/);
 assert.equal(readFileSync(installedInput,'utf8'),'STALE_INSTALLED_GREETING');
});

test('cold startup selects own modules while the manager is offline and CLI formatting changes',t=>{
 const f=fixture(t);
 writeFileSync(f.options.clawchat.delivery.connectBin,'#!'+process.execPath+'\nthrow Error("Manager offline; human output changed");');
 assert.deepEqual(JSON.parse(f.run()),{own:'candidate voice',official:'official unchanged'});
 assert.equal(inspectSourceCandidate(f.options).manifestSha256,f.record.manifestSha256);
});

test('compiled Bun Core redirects only our external modules, including assets, and drops stale selections',t=>{
  const bun=process.env.WHALENEST_TEST_BUN??join(homedir(),'.bun/bin/bun');
  if(!existsSync(bun)){t.skip('Bun compile fixture runs on the developer machine; actual Core is checked on Linux');return;}
  const f=fixture(t),preload=join(f.root,'scripts/source-preload.mjs');
  mkdirSync(dirname(preload),{recursive:true});mkdirSync(join(f.root,'src'));
  copyFileSync(fileURLToPath(new URL('../scripts/source-preload.mjs',import.meta.url)),preload);
  for(const file of ['source-candidate.mjs','platform-client.mjs','platform-query.mjs','platform-observation.mjs','routing.mjs','state.mjs'])copyFileSync(fileURLToPath(new URL('../src/'+file,import.meta.url)),join(f.root,'src',file));
  const entry=join(f.root,'entry.mjs'),binary=join(f.root,'clawchat-connect');
  writeFileSync(entry,'const own=(await import(process.env.TEST_OWN)).default;const official=(await import(process.env.TEST_OFFICIAL)).default;console.log(JSON.stringify({own,official}));');
  execFileSync(bun,['build',entry,'--compile','--outfile',binary],{stdio:'pipe',timeout:20000});
  const run=()=>JSON.parse(execFileSync(binary,[],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,
    env:{...process.env,WHALENEST_SOURCE_INSTANCE:f.config,BUN_OPTIONS:sourceBunOptions('',preload),
      TEST_OWN:join(f.installedRoot,'src/voice-fixture.mjs'),TEST_OFFICIAL:f.official}}));
  assert.deepEqual(run(),{own:'candidate voice',official:'official unchanged'});
  assert.match(readFileSync(join(f.installedRoot,'src/voice-fixture.mjs'),'utf8'),/installed voice/);
  f.saveSelected({...f.selected,activationGeneration:108});
  assert.deepEqual(run(),{own:'installed voice',official:'official unchanged'});
  assert.throws(()=>sourceBunOptions('','/path with spaces/preload.mjs'),/plain absolute/);
});

test('a later package activation or owner change makes the old source selection dormant without blocking updates',t=>{
  const f=fixture(t);
  assert.equal(inspectSourceCandidate({...f.options,clawchat:{...f.options.clawchat,route:{...f.options.clawchat.route,sender:'other'}}}),null);
  f.saveSelected({...f.selected,activationGeneration:108});rmSync(f.source,{recursive:true});
  assert.equal(inspectSourceCandidate(f.options),null);
  assert.deepEqual(JSON.parse(f.run()),{own:'installed voice',official:'official unchanged'});
});

test('changed source inputs are rejected before a source process can use them',t=>{
  const f=fixture(t);writeFileSync(join(f.source,'src/assets/fixture.txt'),'changed');
  assert.throws(()=>inspectSourceCandidate(f.options),/Development source changed/);
  assert.throws(f.run);
});

test('launcher preflight rejects an omitted new dependency before touching online services',async t=>{
 const {preflightSourceLaunchers}=await import('../src/source-candidate.mjs');
 const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
 const root=mkdtempSync(join(tmpdir(),'whalenest-launch-overlay-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const source=join(root,'source'),project=join(root,'project');for(const p of [source,project])mkdirSync(join(p,'src'),{recursive:true});
 writeFileSync(join(source,'src/liveware-service.mjs'),"import './startup-state.mjs';");
 writeFileSync(join(source,'src/startup-state.mjs'),'export const ready=true;');
 assert.throws(()=>preflightSourceLaunchers(source,project,['src/liveware-service.mjs']),/missing from planned overlay/);
 preflightSourceLaunchers(source,project,['src/liveware-service.mjs','src/startup-state.mjs']);
});

test('source selection upgrades only our vendored factory while leaving the installed package unchanged',t=>{
 const f=fixture(t),name='integration/clawchat/base/linux-x64.mjs';mkdirSync(dirname(join(f.source,name)),{recursive:true});
 const code='export default "candidate official factory";';writeFileSync(join(f.source,name),code);
 const path=join(f.source,'source-manifest.json'),m=JSON.parse(readFileSync(path));m.files[name]=sha(code);const bytes=JSON.stringify(m);writeFileSync(path,bytes);
 f.record.manifestSha256=sha(bytes);writeFileSync(sourceCandidateFile(f.options),JSON.stringify(f.record));
 assert.equal(JSON.parse(f.run()).official,'candidate official factory');assert.equal(readFileSync(f.official,'utf8'),'export default "official unchanged";');
});

test('source-mode rollback does not call programFiles(sourcePath) or throw ENOENT when backup lacks deploy/serve-media.mjs',t=>{
 const f=fixture(t);
 const backup=join(f.root,'source-backups','2026-12-10-before-source');
 const project=join(f.root,'project');
 mkdirSync(join(backup,'launchers'),{recursive:true});
 mkdirSync(project,{recursive:true});
 // Backup directory intentionally has ONLY switch.json + launchers/, NO deploy/serve-media.mjs
 writeFileSync(join(backup,'switch.json'),JSON.stringify({
  instanceId:f.options.instanceId,
  projectRoot:realpathSync(project),
  activatedPointerHash:'stale-pointer-hash-to-stop-before-supervisord',
  previousSource:null,
  files:[],
 }));
 let stderr='';
 try{
  execFileSync(process.execPath,[
   fileURLToPath(new URL('../scripts/source-mode.mjs',import.meta.url)),
   'rollback',f.config,backup,project,
  ],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  assert.fail('Expected rollback to fail on activatedPointerHash mismatch');
 }catch(error){
  stderr=String(error.stderr||error.message||'');
 }
 assert.doesNotMatch(stderr,/ENOENT|serve-media\.mjs/,'rollback must not call programFiles(sourcePath) on backup directory');
 assert.match(stderr,/A later source selection owns this instance/,'rollback must reach switch.json validation directly');
});

for (const registeredLegacy of [false, true]) {
  test(`Stage 2: scripts/source-mode.mjs ${registeredLegacy ? 'keeps legacy whalenest-* stop/start when registered' : 'skips unregistered whalenest-* and switches only dsh-agent'}`, async t => {
    const f = fixture(t);
    const { hostname } = await import('node:os');
    const backup = join(f.root, 'source-backups', '2026-12-11-before-source');
    const project = join(f.root, 'project');
    mkdirSync(join(backup, 'launchers'), { recursive: true });
    mkdirSync(project, { recursive: true });

    // Prepare valid connect config, state-returning CLI, and workspace-instructions assets in installedRoot
    const state = { userId: 'agent', ownerId: 'owner', conversationId: 'dm', available: true, connected: true, running: 0, queued: 0 };
    mkdirSync(dirname(f.options.clawchat.delivery.configPath), { recursive: true });
    writeFileSync(f.options.clawchat.delivery.configPath, JSON.stringify({
      defaultAgent: 'agent',
      agents: { agent: { runtime: { pluginId: 'whalenest.runtime.deepseek-harness' } } },
    }));
    writeFileSync(f.options.clawchat.delivery.connectBin, '#!' + process.execPath + '\n' + String.raw`
const args = process.argv.slice(2);
if (args[0] === '__clawnest-state') {
  console.log(JSON.stringify(${JSON.stringify(state)}));
  process.exit(0);
}
if (args[0] === 'config') {
  console.log(JSON.stringify({ defaultAgent: 'agent', agents: { agent: { runtime: { pluginId: 'whalenest.runtime.deepseek-harness' } } } }));
  process.exit(0);
}
process.exit(1);
`);
    chmodSync(f.options.clawchat.delivery.connectBin, 0o700);
    for (const asset of ['src/assets/capabilities.md', 'src/assets/workspace-instructions.json']) {
      mkdirSync(dirname(join(f.installedRoot, asset)), { recursive: true });
      copyFileSync(fileURLToPath(new URL('../' + asset, import.meta.url)), join(f.installedRoot, asset));
    }
    writeFileSync(join(f.installedRoot, 'package.json'), JSON.stringify({ type: 'module', version: '1.5.1' }));

    const pointer = sourceCandidateFile(f.options);
    const activatedPointerHash = sha(readFileSync(pointer));
    writeFileSync(join(backup, 'switch.json'), JSON.stringify({
      instanceId: f.options.instanceId,
      projectRoot: realpathSync(project),
      activatedPointerHash,
      previousSource: null,
      files: [],
    }));

    const logFile = join(f.root, 'supervisord-actions.log');
    const fakeSupervisord = join(f.root, 'fake-supervisord');
    const runtimeLockPath = join(f.options.dataDir, 'runtime.lock');
    writeFileSync(fakeSupervisord, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
const [, verb, service] = process.argv.slice(2);
const registeredLegacy = ${JSON.stringify(registeredLegacy)};
if (verb === 'status') {
  if (service === 'dsh-agent' || registeredLegacy) {
    console.log(service + '   Running   pid 100, uptime 0:05:00');
    process.exit(0);
  }
  console.error('fail to get process info: no such process ' + service);
  process.exit(1);
}
if (!registeredLegacy && service !== 'dsh-agent') {
  console.error('unexpected ctl on unregistered service: ' + verb + ' ' + service);
  process.exit(2);
}
fs.appendFileSync(${JSON.stringify(logFile)}, verb + ' ' + service + '\n');
if (verb === 'start' && service === 'dsh-agent') {
  fs.writeFileSync(${JSON.stringify(runtimeLockPath)}, JSON.stringify({
    pid: process.ppid,
    hostname: ${JSON.stringify(hostname())},
    instanceId: ${JSON.stringify(f.options.instanceId)},
  }));
}
process.exit(0);
`);
    chmodSync(fakeSupervisord, 0o700);

    const fakePython = join(f.root, 'fake-python');
    writeFileSync(fakePython, '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs');
if (!${JSON.stringify(registeredLegacy)}) {
  console.error('stop-qq-desktop.py must not be invoked when whalenest-qq is unregistered');
  process.exit(2);
}
if (process.argv[2] !== '-B' || !String(process.argv[3] || '').endsWith('stop-qq-desktop.py')) {
  console.error('stop-qq-desktop.py must be invoked with -B first: ' + JSON.stringify(process.argv.slice(2)));
  process.exit(3);
}
if (process.env.PYTHONDONTWRITEBYTECODE !== '1') {
  console.error('PYTHONDONTWRITEBYTECODE=1 must be set when invoking stop-qq-desktop.py');
  process.exit(4);
}
fs.appendFileSync(${JSON.stringify(logFile)}, 'stop-qq-desktop\n');
console.log(JSON.stringify({ state: 'stopped' }));
process.exit(0);
`);
    chmodSync(fakePython, 0o700);

    const stdout = execFileSync(process.execPath, [
      fileURLToPath(new URL('../scripts/source-mode.mjs', import.meta.url)),
      'rollback', f.config, backup, project,
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WHALENEST_SUPERVISORD_BIN: fakeSupervisord,
        WHALENEST_PYTHON_BIN: fakePython,
      },
    });
    const result = JSON.parse(stdout);
    assert.equal(result.state, 'restored');
    const actions = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
    if (registeredLegacy) {
      assert.deepEqual(actions, [
        'stop-qq-desktop',
        'stop whalenest-call',
        'stop whalenest-song',
        'stop dsh-agent',
        'start dsh-agent',
        'start whalenest-call',
        'start whalenest-song',
        'start whalenest-qq',
      ]);
    } else {
      assert.deepEqual(actions, [
        'stop dsh-agent',
        'start dsh-agent',
      ]);
    }
  });
}

test('Stage 2: deploy/stop-qq-desktop.py degrades cleanly when whalenest-qq is unregistered in supervisord and drains process groups', t => {
  const root = mkdtempSync(join(tmpdir(), 'whalenest-stop-qq-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const snowDir = join(root, '.local/share/whale-nest/qq-gateways/snowluma-v2.4.2');
  mkdirSync(snowDir, { recursive: true });
  const fakeSupervisord = join(root, 'fake-supervisord');
  writeFileSync(fakeSupervisord, '#!/bin/sh\necho "no such process whalenest-qq" >&2\nexit 1\n');
  chmodSync(fakeSupervisord, 0o700);

  const script = fileURLToPath(new URL('../deploy/stop-qq-desktop.py', import.meta.url));
  const out = execFileSync('python3', [script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: root,
      WHALENEST_SUPERVISORD_BIN: fakeSupervisord,
    },
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.state, 'stopped');
  assert.equal(parsed.supervisordManaged, false);

  // Also test stop_qq_desktop() with a simulated guardian + child groups when supervisord ctl returns non-zero
  const deployDir = fileURLToPath(new URL('../deploy', import.meta.url));
  const pyCheck = execFileSync('python3', ['-c', `
import importlib.util, json, subprocess, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(deployDir)})
spec = importlib.util.spec_from_file_location('stop_qq_desktop_mod', ${JSON.stringify(script)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Verify is_gateway_cmdline accepts both legacy and bootstrap/deployment paths
assert mod.is_gateway_cmdline([b'python3', b'/home/node/projects/whale-nest/deploy/serve-qq-gateway.py'])
assert mod.is_gateway_cmdline([b'/usr/bin/python3', b'/home/node/.local/share/whale-nest/qq-gateways/bootstrap-qq-gateway.py'])
assert mod.is_gateway_cmdline([b'/usr/bin/python3', b'/home/node/.dsh/companion/aurabot-v1/deployments/1.5.2/deploy/serve-qq-gateway.py'])
assert mod.is_gateway_cmdline([b'/usr/bin/python3', b'-B', b'/home/node/.dsh/companion/aurabot-v1/deployments/1.5.2/deploy/serve-qq-gateway.py'])
assert not mod.is_gateway_cmdline([b'/bin/sh', b'other.sh'])

# Verify supervisord_stop_succeeded handles non-zero exit & Go supervisord error text on exit 0
assert not mod.supervisord_stop_succeeded(1, b'', b'no such process')
assert not mod.supervisord_stop_succeeded(0, b'whalenest-qq: ERROR (no such process)', b'')
assert mod.supervisord_stop_succeeded(0, b'whalenest-qq: stopped', b'')

# Verify orderly group drain continues even when supervisord ctl stop whalenest-qq fails
events = []
class DummyProc:
    def __init__(self, pid): self.pid = pid
def fake_stop_desktop(named):
    events.append(('stop_desktop', list(named.keys())))
def fake_kill(pid, sig):
    events.append(('kill', pid, sig.name))
alive_state = {'guardian': True}
def fake_leader_alive(pid):
    if pid == 99999:
        if alive_state['guardian']:
            alive_state['guardian'] = False
            return True
        return False
    return False
result = mod.drain_with_guardian(
    guardian=99999,
    named={'qq': DummyProc(1001), 'snowluma': DummyProc(1002), 'dbus': DummyProc(1003), 'xvfb': DummyProc(1004)},
    ctl=[${JSON.stringify(fakeSupervisord)}, 'ctl', 'stop', 'whalenest-qq'],
    stop_desktop_fn=fake_stop_desktop,
    kill_fn=fake_kill,
    group_alive_fn=lambda pid: False,
    leader_alive_fn=fake_leader_alive,
    read_proc_status_fn=lambda pid: '',
)
print(json.dumps({'result': result, 'events': events}))
`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const pyOut = JSON.parse(pyCheck);
  assert.equal(pyOut.result.state, 'stopped');
  assert.equal(pyOut.result.legacyOrderCorrected, true);
  assert.equal(pyOut.result.supervisordManaged, false);
  assert.deepEqual(pyOut.events[0], ['kill', 99999, 'SIGSTOP']);
  assert.deepEqual(pyOut.events[1], ['stop_desktop', ['qq', 'snowluma', 'dbus', 'xvfb']]);
  assert.ok(pyOut.events.some(e => e[0] === 'kill' && e[1] === 99999 && e[2] === 'SIGTERM'), 'must SIGTERM guardian directly when supervisord does not manage whalenest-qq');
});
