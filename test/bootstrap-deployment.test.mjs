import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,accessSync,constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bootstrapFiles,syncBootstrap} from '../src/bootstrap-deployment.mjs';
import {verifyLiveTools,verifyLiveModules} from '../scripts/lib/live-tools.mjs';
import {distributionInputs} from '../src/distribution-inputs.mjs';
import {launcherFiles} from '../src/native-install.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {runForeground} from '../src/process-handoff.mjs';

test('bootstrap deployment includes startup dependencies, preserves foreign files and is restart-idempotent',t=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const files=bootstrapFiles(root);for(const name of ['src/connector-startup.mjs','src/recovery.mjs','src/platform-operation-worker.mjs','src/first-liveware.mjs','src/managed-services.mjs','src/managed-services-worker.mjs'])assert.ok(files.includes(name),name);
 const fixture=mkdtempSync(join(tmpdir(),'whalenest-bootstrap-'));t.after(()=>rmSync(fixture,{recursive:true,force:true}));
 const project=join(fixture,'project'),dataDir=join(fixture,'data');mkdirSync(project);mkdirSync(dataDir);
 writeFileSync(join(project,'foreign.json'),'preserve');
 const entry={ownedRoot:root,bootstrapRoot:project};assert.equal(syncBootstrap({dataDir},entry).changed,true);
 assert.equal(syncBootstrap({dataDir},entry).changed,false);
 accessSync(join(project,'deploy/native-dsh-bridge.sh'),constants.X_OK);
 assert.equal(readFileSync(join(project,'foreign.json'),'utf8'),'preserve');
 for(const name of files)assert.deepEqual(readFileSync(join(project,name)),readFileSync(join(root,name)));
});

test('the actual deployment gate accepts original speakup and QQ modules while rejecting missing/duplicate shared instances',()=>{
 const modules=['bili','diary','companion-management','memory','mood','speakup','stickers','voice'];
 assert.deepEqual(verifyLiveModules({modules}),{sharedModulesPresent:true});
 assert.doesNotThrow(()=>verifyLiveModules({modules:[...modules,'qq-tools','qq-api']}));
 const qq=['qq-tools','qq-api','profile','contacts','qzone-social'];
 assert.doesNotThrow(()=>verifyLiveModules({modules:[...modules,...qq],qqNative:{configured:true}}));
 assert.throws(()=>verifyLiveModules({modules:[...modules,...qq.filter(n=>n!=='contacts')],qqNative:{configured:true}}),/contacts/);
 assert.throws(()=>verifyLiveModules({modules:modules.filter(id=>id!=='speakup')}),/speakup/);
 assert.throws(()=>verifyLiveModules({modules:[...modules,'memory']}),/Duplicated/);
 assert.throws(()=>verifyLiveModules({modules,singing:{enabled:true}}),/song/);
 assert.doesNotThrow(()=>verifyLiveModules({modules:[...modules,'song'],singing:{enabled:true}}));
});
test('a legacy package or unique memory tool still fails the actual deployment check',()=>{
 assert.throws(()=>verifyLiveTools({tools:[]},{dsh:{profile:{bundles:['dsh-bili-subagent']}}}),/package remains/);
 assert.throws(()=>verifyLiveTools({tools:['mnemon_search']},{}),/exclusive plugin/);
 assert.throws(()=>verifyLiveTools({tools:['bili_watch']},{},{activitiesEnabled:true}),/Missing or duplicated/);
 assert.throws(()=>verifyLiveTools({tools:['sing_song']},{},{songsEnabled:true}),/companion_songs/);
 assert.doesNotThrow(()=>verifyLiveTools({tools:['sing_song','companion_songs']},{},{songsEnabled:true}));
});
test('legacy-compatible Bili names alone never prove the old independent plugin is loaded',()=>{
 const status={tools:['remember','recall_memory','bili_scan','bili_login_start']};assert.equal(verifyLiveTools(status,{dependencies:{'@deepseek-ai/dsh-base':'x'}}).oldPluginPackagesAbsent,true);
});

test('the real distribution input list satisfies installation and bootstrap consumers without building an archive',async()=>{
 const files=await distributionInputs(fileURLToPath(new URL('../',import.meta.url)));
 for(const name of launcherFiles)assert.ok(files.includes(name),'Actual producer omits '+name);
 for(const name of ['deploy/serve-media.mjs','deploy/native-dsh-bridge.sh','scripts/source-preload.mjs','deploy/stop-qq-desktop.py','src/managed-services.mjs','src/managed-services-worker.mjs'])assert.ok(files.includes(name));
 assert.equal(files.length,new Set(files).size);assert.ok(!files.some(name=>name.includes('core-extension')||name.endsWith('connector-extension.mjs')));
});

test('foreground handoff keeps the supervisor PID, cwd, environment and exit code',async()=>{
 const url=new URL('../src/process-handoff.mjs',import.meta.url).href;
 const next="console.log(JSON.stringify({pid:process.pid,cwd:process.cwd(),value:process.env.WHALENEST_HANDOFF_TEST}));process.exitCode=17";
 const code=`import {runForeground} from ${JSON.stringify(url)};await runForeground(process.execPath,['-e',${JSON.stringify(next)}],{replace:true,env:{...process.env,WHALENEST_HANDOFF_TEST:'preserved'}})`;
 const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','pipe']});
 let output='',errors='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>errors+=b);
 const [status]=await once(child,'exit');assert.equal(status,17,errors);
 const row=JSON.parse(output);assert.equal(row.pid,child.pid);assert.equal(row.cwd,process.cwd());assert.equal(row.value,'preserved');
});

test('fallback observes the child exit and removes its signal handlers',async()=>{
 const before=process.listenerCount('SIGTERM');
 const result=await runForeground(process.execPath,['-e','process.exitCode=13'],{replace:false});
 assert.equal(result,13);assert.equal(process.listenerCount('SIGTERM'),before);
});
