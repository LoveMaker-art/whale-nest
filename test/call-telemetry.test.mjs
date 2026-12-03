import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('page/call/turn milestones survive reload and a lost upload receipt without losing or duplicating the trace',async()=>{
 const storage=new Map();const api={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
 let sequence=0,now=100;const timers=[];
 const context={crypto:{randomUUID:()=>('00000000-0000-4000-8000-'+String(++sequence).padStart(12,'0'))},
  Date,AbortController,performance:{now:()=>now,timeOrigin:100000},setTimeout:fn=>{timers.push(fn);return timers.length;},clearTimeout(){},console};
 runInNewContext(readFileSync(new URL('../vendor/platform-liveware/clawnest_voice/recorder.js',import.meta.url),'utf8'),context);
 const Trace=context.VoiceRecorder.Trace;assert.equal(typeof Trace,'function','existing numeric-only recorder cannot persist a call journey');
 const received=new Map();let lose=true;
 const fetcher=async(_url,init)=>{
  const packet=JSON.parse(init.body);assert.equal(packet.version,3);
  for(const e of packet.events)received.set(e.event_id,e);
  if(lose)throw Error('lost receipt');return {ok:true};
 };
 const first=new Trace({storage:api,fetcher,now:()=>100000+now,perf:()=>now,buildId:'abcdef012345'});
 first.mark('navigation_started',{}, {},0);now=200;first.mark('page_loaded');
 const attempt=first.beginAttempt();now=300;first.mark('call_ready',{}, {attempt_id:attempt});
 await first.flush();assert.ok(storage.size,'unknown upload remains recoverable');
 lose=false;const second=new Trace({storage:api,fetcher,now:()=>100000+now,perf:()=>now,buildId:'abcdef012345'});
 await second.flush();assert.equal(received.size,4,'same event ids replay after reload');
 const events=[...received.values()];assert.equal(new Set(events.map(e=>e.event_id)).size,4);
 assert.equal(events.find(e=>e.stage==='call_ready').attempt_id,attempt);
 assert.equal(events.find(e=>e.stage==='navigation_started').ms,0);
 assert.ok(![...storage.values()].some(v=>JSON.parse(v).length),'only acknowledged records leave the durable outbox');
});

test('durable server traces are private, idempotent, restart-safe and calculate durations on one client clock',()=>{
 const root=mkdtempSync(join(tmpdir(),'whalenest-call-traces-'));
 try {
 const code=`
import json, sys, os, logging
from pathlib import Path
from clawnest_voice.telemetry import TelemetryStore, TraceHandler
root=Path(sys.argv[1]); db=root/'telemetry.sqlite3'
store=TelemetryStore(db)
visit='11111111-1111-4111-8111-111111111111'; attempt='22222222-2222-4222-8222-222222222222'; call='vs_'+'a'*32
stages=[('navigation_started',0),('page_loaded',250),('dial_clicked',500),('microphone_ready',700),('call_ready',1200),('voice_ended',1800),('speech_ended',2000),('first_text',2900),('first_audio_played',3500),('turn_completed',4000)]
events=[]
for n,(stage,ms) in enumerate(stages):
 e=dict(event_id=f'00000000-0000-4000-8000-{n:012d}',visit_id=visit,build_id='abcdef012345',stage=stage,utc_ms=1796280000000+ms,ms=ms)
 if n>=2:e.update(attempt_id=attempt,call_id=call)
 if n>=5:e['client_turn_id']='turn-one'
 events.append(e)
store.record_client(dict(version=3,events=events));store.record_client(dict(version=3,events=events))
store.bind(call,dict(visit_id=visit,attempt_id=attempt))
h=TraceHandler(store); h.emit(logging.LogRecord('voice',logging.INFO,'',0,json.dumps(dict(code='latency',session=call,client_turn_id='turn-one',stt_done=100,first_delta=700)),(),None))
store.close();store=TelemetryStore(db)
report=store.report(); v=report['visits'][0];a=v['attempts'][0];t=a['turns'][0]
assert v['page_load_ms']==250 and a['dial_to_ready_ms']==700
assert t['speech_end_to_text_ms']==900 and t['speech_end_to_audio_ms']==1500
assert t['voice_end_to_audio_ms']==1700 and t['silence_detection_ms']==200
assert t['server_timings']['stt_done']==100 and t['server_timings']['first_delta']==700
assert len(store.events(visit))==11
assert os.stat(db).st_mode & 0o077 == 0
bad=dict(events[0],event_id='99999999-9999-4999-8999-999999999999',text='private content')
try:store.record_client(dict(version=3,events=[bad]));raise AssertionError('private payload accepted')
except ValueError:pass
assert len(store.events(visit))==11
bad_batch=[dict(events[0],event_id='88888888-8888-4888-8888-888888888888'),bad]
try:store.record_client(dict(version=3,events=bad_batch));raise AssertionError('invalid batch accepted')
except ValueError:pass
assert len(store.events(visit))==11, 'no acknowledged partial batch'
store.close();print(json.dumps(report))
`;
 const result=execFileSync(process.env.WHALENEST_TEST_PYTHON??'python3',['-B','-c',code,root],{
  cwd:fileURLToPath(new URL('../vendor/platform-liveware/',import.meta.url)),encoding:'utf8',timeout:15000});
 assert.equal(JSON.parse(result).visits.length,1);
 }finally{rmSync(root,{recursive:true,force:true});}
});
