import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {runForeground} from '../src/process-handoff.mjs';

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
