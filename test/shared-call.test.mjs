import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sharedCall,currentCallSession} from '../src/shared-call.mjs';
import {runtimeSerial} from '../src/runtime-serial.mjs';
import {startPausedCall} from '../src/paused-call.mjs';

async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'whalenest-shared-call-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const route={account:'dsh',conversation:'private-owner',sender:'owner'};
 const options={instanceId:'own-instance',dataDir:root,clawchat:{route,delivery:{connectBin:'/official/connect',configPath:'/official/config.json'}}};
 const direction={workspace:{workingDirectory:root},model:{provider:'native',model:'selected'},reasoningEffort:'high',sessionOptions:{permissionPreset:'full'}};
 const request={chatId:route.conversation,ownerId:route.sender};
 const contexts=[],events=[],closed=[],serial=runtimeSerial();let selected='a';
 const current=async()=>({chatId:route.conversation,userId:route.sender,sessionId:selected,sessionKey:route.conversation+':'+selected});
 const start=id=>({bindingId:route.account,chatId:route.conversation,sessionId:id,runtimeThreadId:'native-'+id,onRuntimeThreadId:async()=>{}});
 const open=async context=>{contexts.push(context);return {
  async *prompt(input){events.push({thread:context.runtimeThreadId,text:input.prompt});yield {text:input.prompt};},
  async prepareVoice(){return context.runtimeThreadId;},async close(){closed.push(context.runtimeThreadId);},
 }};
 const make=()=>sharedCall(options,{serial,open,readCurrent:current});
 const observe=async(call,id='a')=>{const session=await call.start(start(id));await Array.fromAsync(session.prompt({...direction,prompt:'文字 '+id}));return session;};
 const voice=(call,ref,signal=new AbortController().signal)=>call.run({...request,...(ref?{sessionRef:ref}:{})},signal,async(session,d)=>{
  const thread=await session.prepareVoice(d);await Array.fromAsync(session.prompt({...d,prompt:'语音',metadata:{whalenestSource:'realtime-call'}}));return {thread,d};
 });
 return {options,root,serial,request,direction,contexts,events,closed,make,observe,voice,start,select:id=>{selected=id;}};
}

test('voice resumes the exact text thread and public workspace/model without creating a second Session',async t=>{
 const f=await fixture(t),call=f.make(),text=await f.observe(call);
 const result=await f.voice(call);assert.equal(result.thread,'native-a');assert.deepEqual(result.d,{...f.direction,sessionRef:'private-owner:a'});
 assert.equal(f.contexts.length,1);assert.deepEqual(f.events.map(x=>x.thread),['native-a','native-a']);
 await call.close();assert.deepEqual(f.closed,[],'Runtime owns live text handles');await text.close();
});

test('restart recovers only our public mapping; text later replaces the temporary voice handle after it is idle',async t=>{
 const f=await fixture(t),first=f.make(),text=await f.observe(first);await text.close();await first.close();
 const restored=f.make();assert.equal((await f.voice(restored)).thread,'native-a');
 assert.equal(f.contexts.length,2);assert.equal(f.contexts[1].sessionId,'a');
 let entered,release;const busy=new Promise(r=>{entered=r;}),gate=new Promise(r=>{release=r;});
 const running=restored.run(f.request,new AbortController().signal,async()=>{entered();await gate;});await busy;
 let started=false;const replacement=f.observe(restored).then(()=>{started=true;});
 await new Promise(r=>setImmediate(r));assert.equal(started,false);release();await running;await replacement;
 assert.deepEqual(f.closed,['native-a','native-a']);assert.equal((await f.voice(restored)).thread,'native-a');
});

test('switching text sessions rejects an existing call and uses the selected thread for a new call',async t=>{
 const f=await fixture(t),call=f.make();await f.observe(call,'a');await f.observe(call,'b');
 assert.equal((await f.voice(call)).thread,'native-a');f.select('b');
 await assert.rejects(f.voice(call,'private-owner:a'),{code:'session_changed'});
 assert.equal((await f.voice(call)).thread,'native-b');f.select('a');assert.equal((await f.voice(call)).thread,'native-a');
});

test('reordering route configuration retains the same mapping while a different instance cannot inherit it',async t=>{
 const f=await fixture(t),call=f.make(),text=await f.observe(call);await text.close();await call.close();
 const route=f.options.clawchat.route;
 const reordered={...f.options,clawchat:{...f.options.clawchat,route:{sender:route.sender,conversation:route.conversation,account:route.account}}};
 const ports={serial:f.serial,open:async context=>({prepareVoice:async()=>context.runtimeThreadId,async *prompt(){},close:async()=>{}}),
  readCurrent:async()=>({chatId:route.conversation,userId:route.sender,sessionId:'a',sessionKey:route.conversation+':a'})};
 assert.equal((await f.voice(sharedCall(reordered,ports))).thread,'native-a');
 await assert.rejects(f.voice(sharedCall({...reordered,instanceId:'another-instance'},ports)),{code:'chat_session_not_observed'});
});

test('unseen or unselected chats never invent or guess a native voice thread',async t=>{
 const f=await fixture(t),call=f.make();await assert.rejects(f.voice(call),{code:'chat_session_not_observed'});assert.equal(f.contexts.length,0);
 await f.observe(call);f.select('unseen');await assert.rejects(f.voice(call),{code:'chat_session_not_observed'});assert.equal(f.contexts.length,1);
 const unavailable=sharedCall(f.options,{serial:f.serial,open:async()=>assert.fail('Must not open a thread'),readCurrent:async()=>{throw Object.assign(Error('not selected'),{code:'chat_session_not_started'});}});
 await assert.rejects(f.voice(unavailable),{code:'chat_session_not_started'});
});

test('queued voice cancellation and foreign owners cannot enter any native Session',async t=>{
 const f=await fixture(t),call=f.make();await f.observe(call);const lease=await f.serial.acquire(),abort=new AbortController();
 const pending=f.voice(call,undefined,abort.signal);abort.abort();await assert.rejects(pending,{name:'AbortError'});lease.release();
 await assert.rejects(call.run({...f.request,ownerId:'stranger'},new AbortController().signal,()=>assert.fail()));
 assert.equal(f.events.length,1);
});

test('closing while a call is queued or its selection is being read prevents late native admission',async t=>{
 const f=await fixture(t),call=f.make();await f.observe(call);const lease=await f.serial.acquire();
 const pending=f.voice(call);await call.close();lease.release();await assert.rejects(pending,/closed/);
 let enter,release;const entered=new Promise(r=>{enter=r;}),gate=new Promise(r=>{release=r;});
 const delayed=sharedCall(f.options,{serial:f.serial,open:async()=>assert.fail('Closed runtime cannot open'),readCurrent:async()=>{enter();await gate;return {};}});
 const late=f.voice(delayed);await entered;await delayed.close();release();await assert.rejects(late,/closed/);
});

test('the official lookup validates the complete owner/session result and propagates explicit unselected state',async t=>{
 const f=await fixture(t);let command;
 const result={source:'connect-local-state',isOwner:true,userId:'owner',chatId:'private-owner',sessionId:'a',sessionRef:'ABCD1234',sessionKey:'private-owner:a'};
 const read=currentCallSession(f.options,{run:async(bin,args)=>{command={bin,args};return {stdout:JSON.stringify({result})};}});
 assert.deepEqual(await read(new AbortController().signal),result);assert.ok(command.args.includes('clawchat_get_session_key'));
 result.sessionKey='private-other:a';await assert.rejects(read(new AbortController().signal),/Unverified/);
 const missing=currentCallSession(f.options,{run:async()=>{throw Object.assign(Error('tool rejected'),{stdout:JSON.stringify({status:'failed',error:'no_current_session'})});}});
 await assert.rejects(missing(new AbortController().signal),{code:'chat_session_not_started'});
});

test('paused call card stays reachable without starting voice services or exposing settings',async t=>{
  const server=await startPausedCall({},{port:0});t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.port;
  assert.deepEqual(await (await fetch(base+'/health')).json(),{ok:true,maintenance:true,available:false});
  const page=await fetch(base+'/');assert.match(await page.text(),/通话暂时维护中/);
  assert.equal((await fetch(base+'/voice/v1/settings')).status,404);
  assert.equal((await fetch(base+'/',{method:'POST'})).status,404);
});
