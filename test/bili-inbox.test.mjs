import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createBiliRules} from '../src/bili-rules.mjs';
import {createBiliInbox} from '../src/bili-inbox.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {callStateFile} from '../src/call-state.mjs';
import {writeState} from '../src/state.mjs';
async function fixture(t){const dataDir=await mkdtemp(join(tmpdir(),'whalenest-bili-inbox-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));const route={channel:'clawchat',account:'a',sender:'owner',conversation:'dm',kind:'private'},options={instanceId:'test',dataDir,owners:[route],clawchat:{route},activities:{automatic:false,maxDailyBackgroundModelCalls:0}};let at=Date.parse('2026-11-15T01:00:00Z'),uid='123',count=0,items=[],error=null;
 const now=()=>at,rules=createBiliRules(options,route,{now}),policy=createCompanionPolicy(options,route,{now});rules.configure({watchOn:true});policy.configure({awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0});
 const account={status:()=>({uid}),getCookie:()=>uid?'TEST_COOKIE':'',generation:()=>1},http={inbox:async()=>{count++;return {streams:{dm:{items,error,partial:!!error,fetched:!error,cursor:{}}}};}};
 const deps={account,http,rules,policy,now},inbox=createBiliInbox(options,route,deps),make=(id,mid='456')=>({kind:'dm',id,mid,text:'合成消息 '+id,createdAt:at,unread:true});
 return {options,route,deps,inbox,rules,policy,make,now,advance:ms=>{at+=ms;},setItems:v=>{items=v;},setError:v=>{error=v;},setUid:v=>{uid=v;},get calls(){return count;},restart:()=>createBiliInbox(options,route,deps)};
}
test('first snapshot is a baseline; later notices persist and only an acknowledgement marks them notified',async t=>{const f=await fixture(t),queued=new Map(),queue=n=>queued.set(n.id,n);f.setItems([f.make('1')]);await f.inbox.tick(queue,{force:true});assert.equal(queued.size,0);
 f.advance(2000);f.setItems([f.make('2'),f.make('1')]);await f.inbox.tick(queue,{force:true});assert.equal(queued.size,1);const notice=[...queued.values()][0];assert.equal(f.inbox.list().find(r=>r.id==='2').notifiedCount,0);await f.inbox.tick(queue,{force:true});assert.equal(queued.size,1);
 assert.equal(f.inbox.delivery(notice.id,{begin:true}),null);assert.equal(f.inbox.status().held,1);f.inbox.delivery(notice.id,{confirmed:true});f.inbox.delivery(notice.id,{confirmed:true});assert.equal(f.inbox.list().find(r=>r.id==='2').notifiedCount,1);
 const restarted=f.restart();await restarted.tick(queue,{force:true});assert.equal(queued.size,1);assert.equal(restarted.status().pending,0);assert.equal(restarted.list().find(r=>r.id==='2').notifiedCount,1);assert.equal(f.policy.status().usage.modelRequests,0);
});
test('lost delivery outcomes hold the original notice across restart and never generate another send identity',async t=>{const f=await fixture(t),queued=new Map(),queue=n=>queued.set(n.id,n);await f.inbox.tick(queue,{force:true});f.advance(2000);f.setItems([f.make('2')]);await f.inbox.tick(queue,{force:true});const notice=[...queued.values()][0];f.inbox.delivery(notice.id,{begin:true});
 const restarted=f.restart();f.advance(900000);await restarted.tick(queue,{force:true});assert.equal(queued.size,1);assert.equal(restarted.status().held,1);assert.equal(restarted.list()[0].notifiedCount,0);assert.equal(restarted.delivery(notice.id),'held');
});
test('failed first reads are not empty baselines; expired login halts automatic polling until explicit recovery',async t=>{const f=await fixture(t);f.setError({code:-101,state:'read-failed'});const result=await f.inbox.scan({force:true});assert.equal(result.state,'partial');assert.equal(f.inbox.status().streams.dm.initialized,false);assert.equal(f.inbox.status().state,'login-expired');const calls=f.calls;await f.inbox.tick(()=>{});assert.equal(f.calls,calls);
 f.setError(null);f.setItems([f.make('1')]);const recovered=await f.inbox.scan({manual:true});assert.equal(recovered.ok,true);assert.equal(f.inbox.status().streams.dm.initialized,true);assert.equal(f.inbox.status().state,'ready');
});
test('whitelists, pause, disabled sources, account switches and local dismissal preserve notification boundaries',async t=>{const f=await fixture(t),queued=new Map(),queue=n=>queued.set(n.id,n);f.rules.configure({inboxUids:'456'});await f.inbox.tick(queue,{force:true});f.advance(2000);f.setItems([f.make('2'),f.make('3','789'),f.make('4','123')]);await f.inbox.tick(queue,{force:true});assert.equal(queued.size,1);assert.equal(f.inbox.list().length,1);const notice=[...queued.values()][0];
 f.policy.configure({paused:true});const before=f.calls;await f.inbox.tick(queue,{force:true});assert.equal(f.calls,before);f.policy.configure({paused:false});f.rules.configure({watchDm:false,watchAt:false});assert.equal(f.inbox.delivery(notice.id),'suppressed');f.rules.configure({watchDm:true});f.inbox.dismiss(f.inbox.list()[0].key);assert.equal(f.inbox.delivery(notice.id),'suppressed');
 f.setUid('999');await f.inbox.tick(queue,{force:true});assert.equal(queued.size,1);assert.equal(f.inbox.status().streams.dm.initialized,true);assert.equal(f.inbox.list().some(r=>r.notifiedCount>0),false);
});
test('manual viewing does not create new proactive notices, and missing credentials never cause a network read',async t=>{const f=await fixture(t),queue=()=>{throw Error('unexpected notice');};await f.inbox.tick(queue,{force:true});f.advance(2000);f.setItems([f.make('2')]);await f.inbox.scan({manual:true});await f.inbox.tick(queue,{force:true});f.setUid(null);const count=f.calls;assert.equal((await f.inbox.scan({manual:true})).state,'login-required');assert.equal(f.calls,count);
});
test('P1-6: suppressing a pending bili-inbox notice on platform switch allows rebuilding a fresh deterministic ID on the new platform while keeping same-platform dedup',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-bili-p16-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const cc={channel:'clawchat',account:'a',sender:'owner',conversation:'dm',kind:'private'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',conversation:'10000001',kind:'private'};
 const options={instanceId:'p16',dataDir,owners:[cc,qq],clawchat:{route:cc},qq:{enabled:true},activities:{automatic:false,maxDailyBackgroundModelCalls:0}};
 let at=Date.parse('2026-11-15T01:00:00Z'),items=[];
 const now=()=>at,rules=createBiliRules(options,cc,{now}),policy=createCompanionPolicy(options,cc,{now,available:()=>true});
 rules.configure({watchOn:true});policy.configure({awakeFrom:0,awakeTo:24,idleMinutes:0,cooldownMinutes:0});
 const account={status:()=>({uid:'123'}),getCookie:()=>'TEST_COOKIE',generation:()=>1};
 const http={inbox:async()=>({streams:{dm:{items,error:null,partial:false,fetched:true,cursor:{}}}})};
 const inbox=createBiliInbox(options,cc,{account,http,rules,policy,now});
 const queued=[];
 // Baseline
 items=[{kind:'dm',id:'1',mid:'456',text:'旧消息',createdAt:at,unread:true}];
 await inbox.tick(n=>queued.push(n),{force:true});
 assert.equal(queued.length,0);
 // New item on clawchat
 at+=2000;
 items=[{kind:'dm',id:'2',mid:'456',text:'新私信',createdAt:at,unread:true},...items];
 await inbox.tick(n=>queued.push(n),{force:true});
 assert.equal(queued.length,1);
 const firstId=queued[0].id;
 assert.match(firstId,/^whalenest-bili-notice-[a-f0-9]{64}$/);
 // Owner switches proactivePlatform to qq; old clawchat notice is suppressed due to preference change
 policy.configure({proactivePlatform:'qq'});
 inbox.suppress(firstId,{reason:'preference-changed'});
 assert.equal(inbox.status().pending,0);
 // Next tick on qq must rebuild a fresh notice ID instead of permanently losing the unread message
 await inbox.tick(n=>queued.push(n),{force:true});
 assert.equal(queued.length,2,'New platform must receive a rebuilt notice for the unsent item');
 const secondId=queued[1].id;
 assert.notEqual(secondId,firstId);
 assert.match(secondId,/^whalenest-bili-notice-[a-f0-9]{64}$/);
 assert.equal(inbox.delivery(secondId,{begin:true}),null);
 assert.equal(inbox.delivery(secondId,{confirmed:true}),null);
 // Same-platform repeat tick must NOT spam duplicates
 const before=queued.length;
 await inbox.tick(n=>queued.push(n),{force:true});
 assert.equal(queued.length,before,'Confirmed item must remain deduplicated on same platform');
});

test('Stage 1 US-005: active realtime call defers automatic bili-inbox polling and delivery without losing messages, then resumes cleanly',async t=>{
 const f=await fixture(t),queued=[];
 f.setItems([f.make('1')]);
 await f.inbox.tick(n=>queued.push(n),{force:true});
 assert.equal(queued.length,0);
 f.advance(2000);
 f.setItems([f.make('2'),f.make('1')]);
 const callsBefore=f.calls;
 writeState(callStateFile(f.options),{active:true,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:f.now()});
 assert.equal(f.inbox.status().state,'active-call');
 assert.deepEqual(await f.inbox.tick(n=>queued.push(n),{force:true}),{state:'active-call'});
 assert.equal(f.calls,callsBefore,'Active call must skip automatic inbox polling');
 assert.equal(queued.length,0);

 // Hang up -> next tick polls and queues notice cleanly
 writeState(callStateFile(f.options),{active:false,pid:process.pid,owner:f.route.sender,chat:f.route.conversation,at:f.now()+1000});
 assert.equal(f.inbox.status().state,'ready');
 const res=await f.inbox.tick(n=>queued.push(n),{force:true});
 assert.equal(res.state,'checked');
 assert.equal(res.queued,1);
 assert.equal(queued.length,1);
});
