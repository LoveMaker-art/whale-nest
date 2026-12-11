import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,copyFileSync,appendFileSync,chmodSync} from 'node:fs';
import {tmpdir,hostname} from 'node:os';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {inspectNativeInstall,launcherFiles,installNativePlugin,supervisordHasService} from '../src/native-install.mjs';
import {fileURLToPath} from 'node:url';
import {programFiles} from '../src/bootstrap-deployment.mjs';

test('native installation plans use public platform state and immutable approved bundle; busy and foreign owners block before stopping',t=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-native-install-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');mkdirSync(dataDir);const configPath=join(root,'config.json');writeFileSync(configPath,'not a private configuration');
 const options={instanceId:'fixture',cwd:root,dataDir,clawchat:{route:{account:'dsh',sender:'owner',conversation:'dm'},delivery:{configPath,connectBin:'/public/cli'}}};
 const files={};for(const name of [...launcherFiles,'package.json','src/assets/workspace-instructions.json','src/assets/capabilities.md'])files['artifacts/whalenest/'+name]={encoding:'base64',content:readFileSync(new URL('../'+name,import.meta.url)).toString('base64')};
 files['artifacts/entry.mjs']={encoding:'utf8',content:'export default {}'};const digest=x=>createHash('sha256').update(x);
 const version='1.0.0-test',bundle={format:'clawchat-connect-plugin-bundle-v1',manifest:{pluginId:'whalenest.runtime.deepseek-harness',version,artifacts:[{target:'linux-x64',entry:'artifacts/entry.mjs',integrity:'sha256-'+digest(files['artifacts/entry.mjs'].content).digest('base64')}]},files};
 const file=join(root,'approved.connect-plugin');writeFileSync(file,JSON.stringify(bundle));writeFileSync(join(root,'distribution.json'),JSON.stringify({version,target:'linux-x64',sha256:digest(readFileSync(file)).digest('hex')}));
 let status={available:true,connected:true,running:0,queued:0,ownerId:'owner',conversationId:'dm'};const calls=[];
 const previous=join(root,'previous.connect-plugin');writeFileSync(previous,JSON.stringify({...bundle,manifest:{...bundle.manifest,version:'1.0.0-old'}}));
 const run=(_bin,args)=>{calls.push(args);if(args[0]==='__clawnest-state')return JSON.stringify(status);if(args[0]==='config')return JSON.stringify({agents:{dsh:{runtime:{pluginId:'whalenest.runtime.deepseek-harness'}}}});assert.ok(args[0].endsWith('/platform-query.mjs'));return JSON.stringify([{pluginId:'whalenest.runtime.deepseek-harness',version:'1.0.0-old',status:'active',source:{type:'local',path:previous},target:'linux-x64',integrity:bundle.manifest.artifacts[0].integrity}]);};
 assert.equal(inspectNativeInstall(options,file,root,{run}).version,version);assert.ok(calls.every(args=>['config','__clawnest-state'].includes(args[0])||args[0].endsWith('/platform-query.mjs')));
 writeFileSync(previous,JSON.stringify({...bundle,manifest:{...bundle.manifest,version:'1.0.0-foreign'}}));assert.throws(()=>inspectNativeInstall(options,file,root,{run}),/Previous bundle does not match/);writeFileSync(previous,JSON.stringify({...bundle,manifest:{...bundle.manifest,version:'1.0.0-old'}}));
 status={...status,running:1};assert.throws(()=>inspectNativeInstall(options,file,root,{run}),/healthy, owned and idle/);
 status={...status,running:0,ownerId:'other'};assert.throws(()=>inspectNativeInstall(options,file,root,{run}),/healthy, owned and idle/);
});

const buildRoot=fileURLToPath(new URL('../',import.meta.url));
const put=(file,value)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));};
const read=file=>JSON.parse(readFileSync(file));
for(const mode of ['success','startup-metadata-unavailable','lost-replace-ack','target-unhealthy'])test('native installer '+mode+' preserves user data and recovers through the offline public API',{skip:process.platform!=='linux'},async()=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-release-installer-'));
 try{
  const artifact=join(root,'target.connect-plugin'),files={};
  for(const name of [...programFiles(buildRoot),'package.json'])files['artifacts/whalenest/'+name]={encoding:'base64',content:readFileSync(join(buildRoot,name)).toString('base64')};
  files['artifacts/entry.mjs']={encoding:'utf8',content:'export default {}'};
  const target={target:'linux-x64',entry:'artifacts/entry.mjs',integrity:'sha256-'+createHash('sha256').update(files['artifacts/entry.mjs'].content).digest('base64')};
  const bundle={format:'clawchat-connect-plugin-bundle-v1',manifest:{pluginId:'whalenest.runtime.deepseek-harness',version:'1.0.0',artifacts:[target]},files};put(artifact,bundle);
  put(join(root,'distribution.json'),{version:'1.0.0',target:'linux-x64',sha256:createHash('sha256').update(readFileSync(artifact)).digest('hex')});
  const data=join(root,'home/companion/aurabot-v1'),project=join(root,'project'),oldRoot=join(root,'old/whalenest'),instance=join(data,'instance.json'),cli=join(root,'public-cli');
  const route={channel:'clawchat',kind:'private',account:'dsh',sender:'owner',conversation:'dm'};
  const options={instanceId:'release-fixture',home:join(root,'home'),dataDir:data,cwd:join(root,'workspace'),owners:[route],clawchat:{route,officialHost:true,delivery:{connectBin:cli,configPath:join(root,'connect.json')}},realtime:{enabled:false}};
  mkdirSync(options.cwd,{recursive:true});put(instance,options);
  put(options.clawchat.delivery.configPath,{agents:{dsh:{runtime:{pluginId:bundle.manifest.pluginId},runtimeConfig:{instancePath:instance}}}});
  const entry=join(root,'old/entry.mjs');put(entry,'export default {};');
  let selected={pluginId:bundle.manifest.pluginId,status:'active',version:'1.0.0-beta.4.dev.22',target:'linux-x64',integrity:'sha256-'+createHash('sha256').update(readFileSync(entry)).digest('base64'),activeArtifact:entry,activationGeneration:1,source:{type:'local',path:join(root,'old-approved.connect-plugin')}};
  put(selected.source.path,{format:bundle.format,manifest:{pluginId:bundle.manifest.pluginId,version:selected.version,artifacts:[{target:'linux-x64',entry:'artifacts/entry.mjs',integrity:selected.integrity}]},files:{'artifacts/entry.mjs':{encoding:'utf8',content:readFileSync(entry,'utf8')}}});
  const previous=structuredClone(selected),registration={schema:1,pluginId:bundle.manifest.pluginId,version:selected.version,root:oldRoot,entryPath:entry,integrity:selected.integrity,activationGeneration:1,projectRoot:project};
  put(join(data,'installation.json'),registration);put(join(data,'runtime.json'),{instanceId:options.instanceId,schema:1});
  put(join(oldRoot,'package.json'),{version:previous.version});
  for(const name of ['src/assets/capabilities.md','src/assets/workspace-instructions.json']){mkdirSync(dirname(join(oldRoot,name)),{recursive:true});copyFileSync(join(buildRoot,name),join(oldRoot,name));}
  for(const name of programFiles(buildRoot)){const file=join(project,name);mkdirSync(dirname(file),{recursive:true});copyFileSync(join(buildRoot,name),file);}
  const userData=join(data,'user-memory.json');put(userData,{text:'original'});put(join(options.cwd,'AGENTS.md'),'User notes before upgrade.\n');
  const state={userId:'agent',ownerId:'owner',conversationId:'dm',available:true,connected:true,running:0,queued:0};
  put(cli,'#!'+process.execPath+'\nconsole.log('+JSON.stringify(JSON.stringify(state))+');');
  // The real Core state adapter invokes this public fixture executable.
  chmodSync(cli,0o700);
  const calls=[];let managerReads=0;
  const run=(bin,args)=>{
   calls.push([bin,args]);
   if(args[0]?.endsWith('/platform-query.mjs')){if(mode==='startup-metadata-unavailable'&&selected.version==='1.0.0'&&managerReads++===0)throw Error('Manager still starting');return JSON.stringify([selected]);}
   if(bin===cli){
    if(args[0]==='__clawnest-state')return JSON.stringify(state);
    if(args[0]==='config')return readFileSync(options.clawchat.delivery.configPath,'utf8');
    assert.equal(args[0],'plugin');
    if(args[1]==='replace'){
     assert.ok(args.includes('--offline'));
     if(args[3]!==artifact){assert.equal(read(args[3]).manifest.version,previous.version);selected={...previous,activationGeneration:3};return '{}';}
     selected={...selected,version:'1.0.0',integrity:mode==='target-unhealthy'?'sha256-unconfirmed':target.integrity,activationGeneration:2};
     put(userData,{text:'original plus new data'});
     if(mode==='lost-replace-ack'){appendFileSync(join(options.cwd,'AGENTS.md'),'\nUser notes added during upgrade.\n');throw Error('Lost acknowledgement after selection');}
    }else if(args[1]==='select')throw Error('The running Connect Plugin manager is unavailable');
    else throw Error('Unexpected public operation');
    return '{}';
   }
   if(bin==='/opt/clawnest/bin/supervisord'&&args[1]==='start'&&args[2]==='dsh-agent'){
    put(join(data,'runtime.lock'),{pid:process.pid,hostname:hostname(),instanceId:options.instanceId});
    if(!readFileSync(join(options.cwd,'AGENTS.md'),'utf8').includes('User notes added during upgrade.'))appendFileSync(join(options.cwd,'AGENTS.md'),'\nUser notes added during upgrade.\n');
   }
   return '';
  };
  let result,error;try{result=await installNativePlugin(instance,artifact,project,{run});}catch(e){error=e;}
  if(['success','startup-metadata-unavailable'].includes(mode)){if(error)throw error;assert.equal(result?.state,'active');assert.equal(selected.version,'1.0.0');}
  else{assert.ok(error);assert.equal(selected.version,previous.version);assert.deepEqual(read(join(data,'installation.json')),registration);assert.equal(calls.filter(([bin,args])=>bin===cli&&args[1]==='replace'&&args[3]!==artifact).length,1);assert.ok(!calls.some(([bin,args])=>bin===cli&&args[1]==='select'));assert.ok(error.message.includes(mode==='lost-replace-ack'?'Lost acknowledgement':'exact target'));}
  assert.equal(read(userData).text,'original plus new data');
  assert.ok(readFileSync(join(options.cwd,'AGENTS.md'),'utf8').includes('User notes added during upgrade.'));
  assert.ok(calls.every(([bin])=>bin!=='/usr/local/bin/clawchat-dsh'),'The installer must not update the official integration');

 }finally{rmSync(root,{recursive:true,force:true});}
});

test('Stage 2: supervisordHasService detects registered vs absent supervisord units accurately', () => {
  assert.equal(supervisordHasService('whalenest-call', () => 'whalenest-call                   Running   pid 123, uptime 1:02:03\n'), true);
  assert.equal(supervisordHasService('whalenest-song', () => 'whalenest-song                   Stopped   \n'), true);
  assert.equal(supervisordHasService('whalenest-qq', () => {
    const err = new Error('exit 3');
    err.stdout = 'whalenest-qq                     STOPPED   Not started\n';
    throw err;
  }), true);
  assert.equal(supervisordHasService('whalenest-call', () => ''), false);
  assert.equal(supervisordHasService('whalenest-call', () => 'whalenest-call: ERROR (no such process)\n'), false);
  assert.equal(supervisordHasService('whalenest-call', () => 'dsh-agent                        Running   pid 42, uptime 0:10:00\n'), false);
  assert.equal(supervisordHasService('whalenest-qq', () => {
    const err = new Error('no such process');
    err.stdout = '';
    err.stderr = 'fail to get process info: no such process';
    throw err;
  }), false);
  assert.equal(supervisordHasService('whalenest-qq', () => 'whalenest-qq-extra               Running   pid 99\n'), false);
});

for (const registeredLegacy of [false, true]) {
  test(`Stage 2: installNativePlugin ${registeredLegacy ? 'keeps legacy whalenest-* stop/start when registered' : 'skips unregistered whalenest-* and switches only dsh-agent'}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'whalenest-native-sup-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const artifact = join(root, 'target.connect-plugin');
    const files = {};
    for (const name of [...programFiles(buildRoot), 'package.json']) {
      files['artifacts/whalenest/' + name] = { encoding: 'base64', content: readFileSync(join(buildRoot, name)).toString('base64') };
    }
    files['artifacts/entry.mjs'] = { encoding: 'utf8', content: 'export default {}' };
    const target = {
      target: 'linux-x64',
      entry: 'artifacts/entry.mjs',
      integrity: 'sha256-' + createHash('sha256').update(files['artifacts/entry.mjs'].content).digest('base64'),
    };
    const bundle = { format: 'clawchat-connect-plugin-bundle-v1', manifest: { pluginId: 'whalenest.runtime.deepseek-harness', version: '1.5.2', artifacts: [target] }, files };
    put(artifact, bundle);
    put(join(root, 'distribution.json'), { version: '1.5.2', target: 'linux-x64', sha256: createHash('sha256').update(readFileSync(artifact)).digest('hex') });

    const data = join(root, 'home/companion/aurabot-v1');
    const project = join(root, 'project');
    const oldRoot = join(root, 'old/whalenest');
    const instance = join(data, 'instance.json');
    const cli = join(root, 'public-cli');
    const route = { channel: 'clawchat', kind: 'private', account: 'dsh', sender: 'owner', conversation: 'dm' };
    const options = {
      instanceId: 'sup-fixture',
      home: join(root, 'home'),
      dataDir: data,
      cwd: join(root, 'workspace'),
      owners: [route],
      clawchat: { route, officialHost: true, delivery: { connectBin: cli, configPath: join(root, 'connect.json') } },
      realtime: { enabled: false },
    };
    mkdirSync(options.cwd, { recursive: true });
    put(instance, options);
    put(options.clawchat.delivery.configPath, { agents: { dsh: { runtime: { pluginId: bundle.manifest.pluginId }, runtimeConfig: { instancePath: instance } } } });
    const entry = join(root, 'old/entry.mjs');
    put(entry, 'export default {};');
    let selected = {
      pluginId: bundle.manifest.pluginId,
      status: 'active',
      version: '1.5.1',
      target: 'linux-x64',
      integrity: 'sha256-' + createHash('sha256').update(readFileSync(entry)).digest('base64'),
      activeArtifact: entry,
      activationGeneration: 1,
      source: { type: 'local', path: join(root, 'old-approved.connect-plugin') },
    };
    put(selected.source.path, {
      format: bundle.format,
      manifest: { pluginId: bundle.manifest.pluginId, version: selected.version, artifacts: [{ target: 'linux-x64', entry: 'artifacts/entry.mjs', integrity: selected.integrity }] },
      files: { 'artifacts/entry.mjs': { encoding: 'utf8', content: readFileSync(entry, 'utf8') } },
    });
    put(join(data, 'installation.json'), {
      schema: 1,
      pluginId: bundle.manifest.pluginId,
      version: selected.version,
      root: oldRoot,
      entryPath: entry,
      integrity: selected.integrity,
      activationGeneration: 1,
      projectRoot: project,
    });
    put(join(data, 'runtime.json'), { instanceId: options.instanceId, schema: 1 });
    put(join(oldRoot, 'package.json'), { version: selected.version });
    for (const name of ['src/assets/capabilities.md', 'src/assets/workspace-instructions.json']) {
      mkdirSync(dirname(join(oldRoot, name)), { recursive: true });
      copyFileSync(join(buildRoot, name), join(oldRoot, name));
    }
    for (const name of programFiles(buildRoot)) {
      const file = join(project, name);
      mkdirSync(dirname(file), { recursive: true });
      copyFileSync(join(buildRoot, name), file);
    }
    const state = { userId: 'agent', ownerId: 'owner', conversationId: 'dm', available: true, connected: true, running: 0, queued: 0 };
    put(cli, '#!' + process.execPath + '\nconsole.log(' + JSON.stringify(JSON.stringify(state)) + ');');
    chmodSync(cli, 0o700);

    const supervisordActions = [];
    const run = (bin, args, opts) => {
      if (args[0]?.endsWith('/platform-query.mjs')) return JSON.stringify([selected]);
      if (bin === cli) {
        if (args[0] === '__clawnest-state') return JSON.stringify(state);
        if (args[0] === 'config') return readFileSync(options.clawchat.delivery.configPath, 'utf8');
        if (args[0] === 'plugin' && args[1] === 'replace') {
          selected = { ...selected, version: '1.5.2', integrity: target.integrity, activationGeneration: 2 };
          return '{}';
        }
        throw new Error('Unexpected cli args: ' + args.join(' '));
      }
      if (bin === '/usr/bin/python3' && args.some(arg => arg.endsWith('stop-qq-desktop.py'))) {
        assert.equal(args[0], '-B');
        assert.equal(args[1]?.endsWith('stop-qq-desktop.py'), true);
        assert.equal(opts?.env?.PYTHONDONTWRITEBYTECODE, '1');
        supervisordActions.push(['stop-qq-desktop']);
        if (!registeredLegacy) throw new Error('stop-qq-desktop.py must not be called when whalenest-qq is unregistered');
        return JSON.stringify({ state: 'stopped' });
      }
      if (bin === '/opt/clawnest/bin/supervisord') {
        const [, verb, service] = args;
        if (verb === 'status') {
          if (service === 'dsh-agent' || registeredLegacy) return `${service}   Running   pid 100, uptime 0:05:00\n`;
          const err = new Error(`no such process ${service}`);
          err.stderr = `no such process ${service}`;
          throw err;
        }
        if (!registeredLegacy && service !== 'dsh-agent') {
          throw new Error(`Must not ctl ${verb} unregistered service ${service}`);
        }
        supervisordActions.push([verb, service]);
        if (verb === 'start' && service === 'dsh-agent') {
          put(join(data, 'runtime.lock'), { pid: process.pid, hostname: hostname(), instanceId: options.instanceId });
        }
        return '';
      }
      return '';
    };

    const result = await installNativePlugin(instance, artifact, project, {
      run,
      waitForSdkExit: async () => {},
    });
    assert.equal(result.state, 'active');
    assert.equal(result.version, '1.5.2');
    if (registeredLegacy) {
      assert.deepEqual(supervisordActions, [
        ['stop-qq-desktop'],
        ['stop', 'whalenest-call'],
        ['stop', 'whalenest-song'],
        ['stop', 'dsh-agent'],
        ['start', 'dsh-agent'],
        ['start', 'whalenest-call'],
        ['start', 'whalenest-song'],
        ['start', 'whalenest-qq'],
      ]);
    } else {
      assert.deepEqual(supervisordActions, [
        ['stop', 'dsh-agent'],
        ['start', 'dsh-agent'],
      ]);
    }
  });
}
