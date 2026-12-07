import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,copyFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';

function runnerFixture(t){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'whalenest-test-runner-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const dir of ['src', 'scripts', 'test', 'deploy', 'integration', 'vendor/aurabot', 'vendor/qrcode-generator', 'vendor/platform-liveware']) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(new URL('../scripts/test.mjs', import.meta.url), join(root, 'scripts/test.mjs'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'vendor/aurabot.provenance.json'), '{}');
  writeFileSync(join(root, 'persona.txt'), 'fixture persona');
  writeFileSync(join(root, 'upstream.lock.json'), JSON.stringify({ personaReference: { localFile: 'persona.txt' } }));
 return root;
}

test('test reuse ignores generated metadata and invalidates when vendored code changes', t => {
  const root = runnerFixture(t);
  const dependency = join(root, 'vendor/aurabot/feature.js');
  writeFileSync(dependency, 'export const value=1;');
  const qrDependency = join(root, 'vendor/qrcode-generator/qrcode.cjs');
  writeFileSync(qrDependency, 'module.exports=1;');
  const voiceDependency = join(root, 'vendor/platform-liveware/gateway.py');
  writeFileSync(voiceDependency, 'port = 8897');
  writeFileSync(join(root, 'test/example.test.mjs'), [
    "import test from 'node:test'; import {appendFileSync} from 'node:fs';",
    "test('fixture',()=>appendFileSync('executions.txt','executed\\n'));",
  ].join('\n'));
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT; // The child exercises a separate CLI, not this node:test worker.
  const run = () => execFileSync(process.execPath, ['scripts/test.mjs', '--reuse', 'test/example.test.mjs'], { cwd: root, encoding: 'utf8', env: childEnv });
  run();
  writeFileSync(join(root, 'vendor/platform-liveware/._gateway.py'), 'generated metadata');
  assert.match(run(), /Reused passing verification/);
  assert.equal(readFileSync(join(root, 'executions.txt'), 'utf8').trim().split('\n').length, 1);
  writeFileSync(dependency, 'export const value=2;');
  assert.doesNotMatch(run(), /Reused passing verification/);
  assert.equal(readFileSync(join(root, 'executions.txt'), 'utf8').trim().split('\n').length, 2);
  writeFileSync(qrDependency, 'module.exports=2;');
  assert.doesNotMatch(run(), /Reused passing verification/);
  assert.equal(readFileSync(join(root, 'executions.txt'), 'utf8').trim().split('\n').length, 3);
  writeFileSync(voiceDependency, 'port = 8899');
  assert.doesNotMatch(run(), /Reused passing verification/);
  assert.equal(readFileSync(join(root, 'executions.txt'), 'utf8').trim().split('\n').length, 4);
});

test('default source checks cannot build a distribution; packaging and upstream suites require separate explicit selection',t=>{
 const root=runnerFixture(t),env={...process.env};delete env.NODE_TEST_CONTEXT;
 const unit="import test from 'node:test';import {appendFileSync} from 'node:fs';test('source',()=>appendFileSync('source.txt','ran\\n'));";
 const packaged="import test from 'node:test';import {appendFileSync} from 'node:fs';test('package fixture',()=>appendFileSync('package.txt','ran\\n'));";
 writeFileSync(join(root,'test/source.test.mjs'),unit);writeFileSync(join(root,'test/distribution.test.mjs'),packaged);
 const invoke=args=>spawnSync(process.execPath,['scripts/test.mjs',...args],{cwd:root,env,encoding:'utf8',timeout:10000});
 assert.equal(invoke([]).status,0);assert.equal(readFileSync(join(root,'source.txt'),'utf8'),'ran\n');
 assert.throws(()=>readFileSync(join(root,'package.txt')),/ENOENT/);
 assert.equal(JSON.parse(readFileSync(join(root,'.whale-nest/verification/core-latest.json'))).suite,'source');
 const blocked=invoke(['test/distribution.test.mjs']);assert.notEqual(blocked.status,0);assert.match(blocked.stderr,/require --distribution/);
 assert.throws(()=>readFileSync(join(root,'package.txt')),/ENOENT/);
 assert.equal(invoke(['--distribution']).status,0);assert.equal(readFileSync(join(root,'package.txt'),'utf8'),'ran\n');
 assert.deepEqual(JSON.parse(readFileSync(join(root,'.whale-nest/verification/distribution-latest.json'))).selectedFiles,['test/distribution.test.mjs']);
 assert.notEqual(invoke(['--distribution','test/source.test.mjs']).status,0);
 assert.notEqual(invoke(['--distribution','--upstream']).status,0);
});

function invokeRunner(root,args=[],extraEnv={}){
 const env={...process.env,...extraEnv};delete env.NODE_TEST_CONTEXT;
 return spawnSync(process.execPath,['scripts/test.mjs',...args],{cwd:root,env,encoding:'utf8',timeout:15000});
}

test('Python dependency discovery follows selected file contents rather than filenames and excludes upstream',t=>{
 const root=runnerFixture(t),file=join(root,'test/renamed-domain.test.mjs');
 const env={WHALENEST_TEST_PYTHON:join(root,'missing-python')};
 const unit="import test from 'node:test'; test('plain Node fixture',()=>{});";
 for(const marker of ['WHALENEST_TEST_PYTHON','startPlatformVoiceLiveware','clawnest_voice']){
  writeFileSync(file,unit+"\nconst dependency="+JSON.stringify(marker)+";\n");
  const result=invokeRunner(root,['test/renamed-domain.test.mjs'],env);
  assert.notEqual(result.status,0);assert.match(result.stderr,/require Python 3\.11 or newer with sqlite3/);
 }
 writeFileSync(join(root,'test/plain.test.mjs'),unit);
 assert.equal(invokeRunner(root,['test/plain.test.mjs'],env).status,0,'Unselected Python dependencies do not affect a pure Node suite');
 mkdirSync(join(root,'vendor/aurabot/test'));
 writeFileSync(join(root,'vendor/aurabot/test/plain.test.js'),unit+"\nconst dependency='clawnest_voice';\n");
 assert.equal(invokeRunner(root,['--upstream'],env).status,0,'The upstream suite retains its own runtime contract');
});

test('a discovered Python interpreter is injected and recorded for a newly named domain suite',t=>{
 const root=runnerFixture(t);
 writeFileSync(join(root,'test/renamed-domain.test.mjs'),[
  "import test from 'node:test'; import assert from 'node:assert/strict';",
  "test('runtime injection',()=>assert.ok(process.env.WHALENEST_TEST_PYTHON));",
 ].join('\n'));
 const result=invokeRunner(root);
 assert.equal(result.status,0,result.stderr);
 const report=JSON.parse(readFileSync(join(root,'.whale-nest/verification/core-latest.json')));
 assert.ok(report.python.executable);assert.match(report.python.version,/^3\.(?:1[1-9]|[2-9]\d)\./);
});

test('focused cases and options are rejected before execution with exact file and line diagnostics',t=>{
 const root=runnerFixture(t),file=join(root,'test/focused.test.mjs');
 const focusedCall=kind=>kind+'.'+'only';
 const focused=[
  focusedCall('test')+"('focused',()=>{});",
  focusedCall('it')+"('focused',()=>{});",
  focusedCall('describe')+"('focused',()=>{});",
  "test /* comment */ . /* comment */ only ('focused',()=>{});",
  "test('focused',{only /* comment */ : true},()=>{});",
  "const active = `${"+focusedCall('test')+"('focused',()=>{})}`;",
 ];
 for(const code of focused){
  writeFileSync(file,"import test, {it,describe} from 'node:test';\n\n"+code+'\n');
  const result=invokeRunner(root,['test/focused.test.mjs']);
  assert.notEqual(result.status,0);assert.match(result.stderr,/Focused test is forbidden: test\/focused\.test\.mjs:3\b/);
  assert.throws(()=>readFileSync(join(root,'.whale-nest/verification/core-latest.json')),/ENOENT/);
 }
 writeFileSync(join(root,'test/distribution.test.mjs'),"import test from 'node:test';\n"+focusedCall('test')+"('package fixture',()=>{});\n");
 const packaged=invokeRunner(root,['--distribution']);assert.notEqual(packaged.status,0);assert.match(packaged.stderr,/Focused test is forbidden/);
});

test('focus checks ignore comments, strings, templates and regex fixtures without altering test execution',t=>{
 const root=runnerFixture(t);
 const focusedCall=kind=>kind+'.'+'only';
 writeFileSync(join(root,'test/literals.test.mjs'),[
  "import test from 'node:test'; import {writeFileSync} from 'node:fs';",
  "// "+focusedCall('test')+"('comment',()=>{});",
  "/* "+focusedCall('describe')+"('comment',()=>{}); only: true */",
  "const single='"+focusedCall('test')+"( only: true';",
  'const double="'+focusedCall('it')+'( only: true";',
  'const template=`'+focusedCall('describe')+'( ${"'+focusedCall('test')+'("} only: true`;',
  "const pattern=/"+focusedCall('test')+"(only:true)/;",
  "test('ordinary case',()=>writeFileSync('executed.txt','yes'));",
 ].join('\n'));
 const result=invokeRunner(root);
 assert.equal(result.status,0,result.stderr);assert.equal(readFileSync(join(root,'executed.txt'),'utf8'),'yes');
});

test('full source runs enforce the 90-file ceiling and micro-fragment threshold without blocking targeted or packaging checks',t=>{
 const root=runnerFixture(t),file=n=>join(root,'test/domain-'+String(n).padStart(3,'0')+'.test.mjs');
 const unit=["import test from 'node:test';","import assert from 'node:assert/strict';",'const rows=[',
  ...Array.from({length:16},(_,n)=>' '+n+','),'];',"test('domain case',()=>assert.equal(rows.length,16));"].join('\n');
 for(let n=0;n<90;n++)writeFileSync(file(n),unit);
 const limit=invokeRunner(root);assert.equal(limit.status,0,limit.stderr);
 writeFileSync(file(90),unit);
 const excess=invokeRunner(root);assert.notEqual(excess.status,0);assert.match(excess.stderr,/file limit exceeded: 91 > 90/);
 assert.equal(invokeRunner(root,['test/domain-000.test.mjs']).status,0,'Targeted checks remain available while domain consolidation is pending');
 rmSync(file(90));
 const micro=join(root,'test/micro.test.mjs');writeFileSync(micro,"import test from 'node:test';\ntest('fragment',()=>{});\n");
 rmSync(file(89));
 const fragment=invokeRunner(root);assert.notEqual(fragment.status,0);assert.match(fragment.stderr,/Test micro-fragment: test\/micro\.test\.mjs/);
 assert.equal(invokeRunner(root,['test/micro.test.mjs']).status,0);
 writeFileSync(micro,"import test from 'node:test';\ntest('one',()=>{});\ntest('two',()=>{});\n");
 assert.equal(invokeRunner(root).status,0,'Multiple cases do not meet the micro-fragment definition');
 writeFileSync(join(root,'test/distribution.test.mjs'),"import test from 'node:test';\ntest('package fixture',()=>{});\n");
 assert.equal(invokeRunner(root,['--distribution']).status,0,'Source size guards do not impose packaging behavior');
});
