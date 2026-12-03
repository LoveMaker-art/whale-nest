import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {inspectSourceCandidate} from '../src/source-candidate.mjs';
import {ownRoot} from '../src/platform-client.mjs';

const [instance,...flags]=process.argv.slice(2);
assert.ok(instance,'Usage: node scripts/call-timings.mjs INSTANCE [--limit 10] [--visit UUID] [--call vs_ID] [--raw]');
const options=JSON.parse(readFileSync(resolve(instance),'utf8'));
for(let n=0;n<flags.length;n++){
 const flag=flags[n];if(flag==='--raw')continue;
 assert.ok(['--limit','--visit','--call'].includes(flag)&&flags[n+1]&&!flags[n+1].startsWith('--'),'Unknown timing query option');n++;
}
const source=inspectSourceCandidate(options)?.root??ownRoot(options);
process.stdout.write(execFileSync(options.realtime?.python??'python3',['-B','-m','clawnest_voice.telemetry',
 '--database',join(options.dataDir,'realtime/platform/telemetry.sqlite3'),...flags],{
 cwd:join(source,'vendor/platform-liveware'),encoding:'utf8',timeout:15000,maxBuffer:16*1024*1024,
}));
