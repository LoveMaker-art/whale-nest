import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWhaleRuntimeEntry,RuntimeThreadMissingError} from '../src/runtime-provider.mjs';
import {runtimeSerial} from '../src/runtime-serial.mjs';
import {nativeTurnSource,requireManualOwnerTurn} from '../src/native-tool.mjs';

async function fixture(t){
 const root=await realpath(await mkdtemp(join(tmpdir(),'whalenest-public-runtime-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const state={calls:[],starts:[],privateReads:[],closed:0,threads:new Map(),startEntered:Promise.withResolvers(),
  bridgeEntered:Promise.withResolvers(),createEntered:Promise.withResolvers(),resumeEntered:Promise.withResolvers(),promptEntered:Promise.withResolvers()};
 const client={hello:{},async request(method,params){
  state.calls.push({method,params});
  if(method==='create'){state.createEntered.resolve();await state.createGate?.promise;if(state.createError)throw state.createError;state.threads.set(params.sessionId,{cwd:params.cwd});return {sessionId:params.sessionId,header:{cwd:params.cwd}};}
  if(method==='resume'){state.resumeEntered.resolve();await state.resumeGate?.promise;if(state.resumeError)throw state.resumeError;return {sessionId:params.sessionId,header:state.threads.get(params.sessionId)??{cwd:root}};}
  if(method==='archive')throw Object.assign(Error('fixture archive rejected'),{name:'DshBridgeRemoteError',code:state.archiveCode});
  if(method==='history'){if(state.historyError)throw state.historyError;return {events:state.history??[]};}
  return {recorded:true};
 },onEvent:()=>()=>{},onInteraction:()=>()=>{},onFailure:()=>()=>{},close:async()=>{}};
 const factory=options=>({activate(context){
  context.hostCapabilities.get('runtime-provider').register({create(){
   let preparing,bridge;
   const prepare=async()=>{await(preparing??=options.runtimeAdapter.createBridge({home:root}).then(value=>{bridge=value;}));};
   return {prepare,
    async start(start){
     await prepare();state.starts.push(start);state.startEntered.resolve();if(state.startGate)await state.startGate.promise;
     let thread=start.runtimeThreadId;
     const session={
      async *prompt(input){
       if(!thread){
        const created=await bridge.request('create',{sessionId:'native-public-'+state.starts.length,cwd:root});
        thread=created.sessionId;await start.onRuntimeThreadId(thread);
       }else await bridge.request('resume',{sessionId:thread});
       await bridge.request('prompt',{sessionId:thread,inputId:input.turnId,text:input.prompt});
       await input.onAccepted?.();state.promptEntered.resolve();await state.activeGate?.promise;
       if(state.cancelled){yield {kind:'turn',state:'cancelled',source:'live'};return;}
       yield {kind:'assistant',text:input.prompt,source:'live'};
      },async cancel(){state.cancelled=true;state.activeGate?.resolve();return true;},async close(){state.closed++;},
     };
     return new Proxy(session,{get(target,key){
      if(['client','ensureThread','runtimeThreadId'].includes(key)){
       state.privateReads.push(key);throw Error('Forbidden private official Session access: '+key);
      }
      return Reflect.get(target,key);
     }});
    },
    async readActivity(id){await prepare();return await bridge.request('history',{sessionId:id});},
    async reconcileInput(id,candidate){
     state.reconcileCalls??=[];state.reconcileCalls.push({id,candidate});
     if(state.reconcileError)throw state.reconcileError;
     if(state.reconcileResult)return state.reconcileResult;
     await prepare();await bridge.request('history',{sessionId:id});
     return {outcome:'absent',receipts:{identities:[],complete:true}};
    },
    async archiveThread(id){await prepare();return await bridge.request('archive',{sessionId:id});},
    close:async()=>{},
   };
  }});
 }});
 let provider;
 createWhaleRuntimeEntry(factory,{runtimeAdapter:{createBridge:async()=>{state.bridgeEntered.resolve();await state.bridgeGate?.promise;return client;}}}).activate({
  hostCapabilities:{get:id=>({register:value=>{if(id==='runtime-provider')provider=value;}})},
 });
 const adapter=provider.create({homePath:root},{activationGeneration:1});
 const context=(chatId='private-a',runtimeThreadId=null)=>({chatId,bindingId:'agent',sessionId:'session-'+chatId,runtimeThreadId,
  async onRuntimeThreadId(id){state.callbacks??=[];state.callbacks.push({chatId,id});}});
 const input={workspace:{workingDirectory:root},prompt:'运维自测：公开运行接口',turnId:'fixture-input',model:{provider:'fixture',model:'model'}};
 return {root,state,adapter,context,input};
}

test('an older own package pins its registered business bridge when the official factory moves',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'whalenest-bridge-location-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'companion/aurabot-v1'),{recursive:true});
 const entryPath=join(root,'own-package/linux-x64.mjs');
 await writeFile(join(root,'companion/aurabot-v1/installation.json'),JSON.stringify({pluginId:'whalenest.runtime.deepseek-harness',entryPath}));
 let provider,observed;
 const factory=options=>({activate(context){context.hostCapabilities.get('runtime-provider').register({create(){return {
  prepare:()=>options.runtimeAdapter.createBridge({home:root,bridgePath:join(root,'vendor-026/deepseek-harness-bridge.mjs')})};}});}});
 const entry=createWhaleRuntimeEntry(factory,{runtimeAdapter:{createBridge:async config=>{observed=config;return {hello:{}};}}});
 entry.activate({hostCapabilities:{get:()=>({register:value=>{provider=value;}})}});
 await provider.create({homePath:root},{}).prepare();
 assert.equal(observed.bridgePath,join(root,'own-package/deepseek-harness-bridge.mjs'));
});

test('voice preparation creates one native thread and lazily starts the public Session on that same thread',async t=>{
 const f=await fixture(t),session=await f.adapter.start(f.context());
 const thread=await session.prepareVoice(f.input);
 assert.equal(f.state.starts.length,0,'Preparing voice must not read or create a private official Session');
 assert.deepEqual(f.state.callbacks,[{chatId:'private-a',id:thread}]);
 assert.equal(await session.prepareVoice(f.input),thread);
 const resumesBefore=f.state.calls.filter(call=>call.method==='resume').length;
 assert.equal(await session.prepareVoice(f.input,{reuse:true}),thread);
 assert.equal(f.state.calls.filter(call=>call.method==='resume').length,resumesBefore,'reuse skips redundant resume RPC');
 const playback={played:'已经听到的前缀',interrupted:true};
 await session.voiceMode(true,playback);
 assert.deepEqual(f.state.calls.findLast(call=>call.method==='companionVoiceMode').params,{sessionId:thread,enabled:true,playback});
 await session.voicePlayback(playback);
 await session.voiceSpeech({text:'测试语音',requestId:'fixture-tts'});
 await session.expressReply({inputId:'fixture-input',afterReply:true});
 assert.deepEqual(await Array.fromAsync(session.prompt(f.input)),[{kind:'assistant',text:f.input.prompt,source:'live'}]);
 assert.equal(f.state.starts.length,1);assert.equal(f.state.starts[0].runtimeThreadId,thread);
 assert.equal(f.state.calls.filter(call=>call.method==='create').length,1);
 assert.ok(f.state.calls.filter(call=>['create','resume'].includes(call.method)).every(call=>call.params.whalenestChatId==='private-a'));
 assert.deepEqual(f.state.calls.find(call=>call.method==='companionVoicePlayback').params,{sessionId:thread,playback});
 assert.equal(f.state.calls.find(call=>call.method==='companionVoiceSpeech').params.sessionId,thread);
 assert.deepEqual(f.state.privateReads,[]);await session.close();await session.close();assert.equal(f.state.closed,1);
});

test('an existing public thread is resumed with its trusted chat and no duplicate thread callback',async t=>{
 const f=await fixture(t),thread='existing-native-thread';
 f.state.threads.set(thread,{cwd:f.root});
 const session=await f.adapter.start(f.context('private-existing',thread));
 assert.equal(await session.prepareVoice(f.input),thread);await Array.fromAsync(session.prompt(f.input));
 assert.equal(f.state.calls.filter(call=>call.method==='create').length,0);
 assert.equal(f.state.callbacks,undefined);
 assert.ok(f.state.calls.filter(call=>call.method==='resume').every(call=>call.params.whalenestChatId==='private-existing'));
 await session.close();
});

test('concurrent public Sessions carry their own chat and call metadata across iterator awaits',async t=>{
 const f=await fixture(t),a=await f.adapter.start(f.context('private-a')),b=await f.adapter.start(f.context('private-b'));
 await a.prepareVoice(f.input);await b.prepareVoice(f.input);
 await Promise.all([Array.fromAsync(a.prompt({...f.input,turnId:'voice-a',metadata:{whalenestSource:'realtime-call'}})),
  Array.fromAsync(b.prompt({...f.input,turnId:'chat-b'}))]);
 const voice=f.state.calls.find(call=>call.method==='prompt'&&call.params.inputId==='voice-a');
 const chat=f.state.calls.find(call=>call.method==='prompt'&&call.params.inputId==='chat-b');
 assert.notEqual(voice.params.sessionId,chat.params.sessionId);assert.equal(voice.params.whalenestSource,'realtime-call');
 assert.equal(chat.params.whalenestSource,undefined);assert.deepEqual(f.state.privateReads,[]);
 await a.close();await b.close();
});

test('an aborted voice turn never submits a native prompt',async t=>{
 const f=await fixture(t),session=await f.adapter.start(f.context()),controller=new AbortController();
 await session.prepareVoice(f.input);controller.abort();
 await assert.rejects(Array.fromAsync(session.prompt({...f.input,voiceSignal:controller.signal})),{name:'AbortError'});
 assert.equal(f.state.calls.filter(call=>call.method==='prompt').length,0);await session.close();
});

test('closing during public start releases the eventual Session and cannot submit after close',async t=>{
 const f=await fixture(t);f.state.startGate=Promise.withResolvers();
 const session=await f.adapter.start(f.context()),running=Array.fromAsync(session.prompt(f.input)).catch(error=>error);
 await f.state.startEntered.promise;
 const closed=session.close();f.state.startGate.resolve();await closed;await running;
 assert.equal(f.state.closed,1,'A Session returned after close must still be disposed exactly once');
 assert.equal(f.state.calls.filter(call=>call.method==='prompt').length,0,'No prompt may be submitted after Session close');
 await assert.rejects(session.prepareVoice(f.input),/closed/);
});

test('cancelling during public start blocks that prompt and the next explicit turn uses the same Session once',async t=>{
 const f=await fixture(t);f.state.startGate=Promise.withResolvers();
 const session=await f.adapter.start(f.context());let admissions=0;
 const cancelled=Array.fromAsync(session.prompt({...f.input,onAccepted:async()=>{admissions++;}})).catch(error=>error);
 await f.state.startEntered.promise;
 assert.equal(await session.cancel(),true);
 f.state.startGate.resolve();
 assert.equal((await cancelled).name,'AbortError');
 assert.equal(f.state.calls.filter(call=>call.method==='prompt').length,0);
 assert.equal(admissions,0);
 await Array.fromAsync(session.prompt({...f.input,turnId:'next-explicit-turn',onAccepted:async()=>{admissions++;}}));
 assert.deepEqual(f.state.calls.filter(call=>call.method==='prompt').map(call=>call.params.inputId),['next-explicit-turn']);
 assert.equal(f.state.starts.length,1);assert.equal(admissions,1);
 await session.close();assert.equal(f.state.closed,1);
});

test('closing during voice preparation cannot submit later RPCs or publish a late native identity',async t=>{
 for(const phase of ['bridge','create','resume']) {
  const f=await fixture(t),gate=Promise.withResolvers();
  f.state[phase+'Gate']=gate;
  const session=await f.adapter.start(f.context('private-a',phase==='resume'?'existing-thread':null));
  const preparing=session.prepareVoice(f.input).catch(error=>error);
  await f.state[phase+'Entered'].promise;
  await session.close();gate.resolve();
  assert.match((await preparing).message,/closed/);
  assert.equal(f.state.callbacks,undefined);
  assert.equal(f.state.calls.filter(call=>call.method==='create').length,phase==='create'?1:0);
  assert.equal(f.state.calls.filter(call=>call.method==='prompt').length,0);
  const requests=f.state.calls.length;
  await assert.rejects(session.voiceSpeech({text:'must not send'}),/closed/);
  assert.equal(f.state.calls.length,requests);
 }
});

test('cancelling an admitted turn retains its native terminal cancellation acknowledgement without replay',async t=>{
 const f=await fixture(t);f.state.activeGate=Promise.withResolvers();
 const session=await f.adapter.start(f.context());let admissions=0;
 const running=Array.fromAsync(session.prompt({...f.input,onAccepted:async()=>{admissions++;}}));
 await f.state.promptEntered.promise;
 assert.equal(await session.cancel(),true);
 const output=await running;
 assert.equal(output.at(-1)?.state,'cancelled');
 assert.equal(admissions,1);assert.equal(f.state.calls.filter(call=>call.method==='prompt').length,1);
 await session.close();
});

test('archive protocol errors retain the public lifecycle classifications with an independent Bridge client',async t=>{
 const f=await fixture(t);
 for(const [wireCode,publicCode]of [['conflict','conflict'],['session-not-owned','conflict'],['session-not-found','not-found']]){
  f.state.archiveCode=wireCode;
  await assert.rejects(f.adapter.archiveThread('archived-native'),error=>error.name==='RuntimeLifecycleError'&&error.code===publicCode);
 }
});

test('prepare converts DshBridgeRemoteError(session-not-found) on resume into RuntimeThreadMissingError',async t=>{
 const f=await fixture(t),thread='clawchat-ghost-thread';
 const remoteError=Object.assign(new Error(`DSH Session ${thread} does not exist`),{name:'DshBridgeRemoteError',code:'session-not-found'});
 f.state.resumeError=remoteError;
 const session=await f.adapter.start(f.context('private-ghost',thread));
 let accepted=0;
 const isExpectedMissing=error=>
  error instanceof RuntimeThreadMissingError&&
  error.name==='RuntimeThreadMissingError'&&
  error.code==='CLAWCHAT_RUNTIME_THREAD_MISSING_BEFORE_ACCEPTANCE'&&
  error.runtimeThreadId===thread&&
  error.cause===remoteError&&
  error.message===`Runtime Thread ${thread} has no persisted session; start a new Session to continue.`;
 await assert.rejects(Array.fromAsync(session.prompt({...f.input,onAccepted:async()=>{accepted++;}})),isExpectedMissing);
 await assert.rejects(session.prepareVoice(f.input),isExpectedMissing);
 assert.equal(f.state.starts.length,0,'Official session must not start when persisted thread is missing');
 assert.equal(accepted,0,'Turn must not be accepted before missing thread failure');
 assert.equal(f.state.calls.filter(call=>call.method==='prompt').length,0);
 await session.close();
});

test('prepare passes through non-missing resume errors and leaves create path untouched',async t=>{
 const f=await fixture(t),thread='clawchat-other-err';
 const session=await f.adapter.start(f.context('private-err',thread));
 for(const error of [
  Object.assign(new Error('not owned'),{name:'DshBridgeRemoteError',code:'session-not-owned'}),
  Object.assign(new Error('internal boom'),{name:'DshBridgeRemoteError',code:'internal-error'}),
  Object.assign(new Error('local not found'),{name:'Error',code:'session-not-found'}),
 ]){
  f.state.resumeError=error;
  await assert.rejects(session.prepareVoice(f.input),caught=>caught===error&&caught.name!=='RuntimeThreadMissingError');
 }
 await session.close();

 const fCreate=await fixture(t);
 const createErr=Object.assign(new Error('unexpected'),{name:'DshBridgeRemoteError',code:'session-not-found'});
 fCreate.state.createError=createErr;
 const fresh=await fCreate.adapter.start(fCreate.context('private-fresh',null));
 await assert.rejects(fresh.prepareVoice(fCreate.input),caught=>caught===createErr&&caught.name!=='RuntimeThreadMissingError');
 await fresh.close();
});

test('reconcileInput maps DshBridgeRemoteError(session-not-found) to missing receipt and preserves normal outcomes',async t=>{
 const f=await fixture(t),candidate={messageId:'msg-1'};
 f.state.reconcileResult={outcome:'accepted',identity:{messageId:'msg-1'},receipts:{identities:[{messageId:'msg-1'}],complete:true}};
 assert.deepEqual(await f.adapter.reconcileInput('clawchat-ok',candidate),f.state.reconcileResult);
 assert.deepEqual(f.state.reconcileCalls.at(-1),{id:'clawchat-ok',candidate});

 f.state.reconcileResult={outcome:'absent',receipts:{identities:[],complete:true}};
 assert.deepEqual(await f.adapter.reconcileInput('clawchat-absent',candidate),f.state.reconcileResult);

 f.state.reconcileResult=undefined;
 f.state.historyError=Object.assign(new Error('DSH Session clawchat-gone does not exist'),{name:'DshBridgeRemoteError',code:'session-not-found'});
 assert.deepEqual(
  await f.adapter.reconcileInput('clawchat-gone',candidate),
  {outcome:'unknown',receipts:{identities:[],complete:false,missing:true}},
 );
});

test('reconcileInput passes through non-missing errors and remains undefined when official adapter omits it',async t=>{
 const f=await fixture(t),candidate={messageId:'msg-2'};
 for(const error of [
  Object.assign(new Error('not owned'),{name:'DshBridgeRemoteError',code:'session-not-owned'}),
  Object.assign(new Error('internal boom'),{name:'DshBridgeRemoteError',code:'internal-error'}),
  Object.assign(new Error('local not found'),{name:'Error',code:'session-not-found'}),
  new Error('plain failure'),
 ]){
  f.state.reconcileError=error;
  await assert.rejects(f.adapter.reconcileInput('clawchat-err',candidate),caught=>caught===error);
 }

 let provider;
 const minimalFactory=()=>({activate(context){
  context.hostCapabilities.get('runtime-provider').register({create(){return {start:async()=>({}),close:async()=>{}};}});
 }});
 createWhaleRuntimeEntry(minimalFactory).activate({
  hostCapabilities:{get:id=>({register:value=>{if(id==='runtime-provider')provider=value;}})},
 });
 const minimalAdapter=provider.create({homePath:f.root},{activationGeneration:1});
 assert.equal(minimalAdapter.reconcileInput,undefined);
});

test('chat and voice share a reentrant writer gate; cancelling queued work cannot cancel its successor',async()=>{
 const serial=runtimeSerial(),first=await serial.acquire(),cancel=new AbortController();
 const waiting=serial.acquire(cancel.signal);cancel.abort();await assert.rejects(waiting);
 let ready=false;const next=serial.acquire().then(v=>{ready=true;return v;});await Promise.resolve();assert.equal(ready,false);
 first.release();const lease=await next;await lease.run(async()=>{const nested=await serial.acquire();nested.release();});lease.release();
 const final=await serial.acquire();final.release();
});

const session=sources=>({seq:sources.length-1,eventAt:n=>({type:'user/message',data:{source:sources[n]}})});
test('native actor lookup ignores generated time/runtime context and preserves the authenticated source',()=>{
 const owner={kind:'aurabot',speaker:{role:'owner',chat:'private'}},s=session([owner,{kind:'time-context'},{kind:'runtime-context'}]);assert.equal(nativeTurnSource(s),owner);assert.doesNotThrow(()=>requireManualOwnerTurn({agent:{session:s}}));
 assert.equal(nativeTurnSource(session([{kind:'runtime-context'}])),null);
});
test('generated context after a background source never restores an earlier manual owner authorization',()=>{
 const background={kind:'aurabot',speaker:{role:'none'},taskId:'whalenest-job-test'},s=session([{kind:'user'},background,{kind:'runtime-context'}]);assert.equal(nativeTurnSource(s),background);assert.throws(()=>requireManualOwnerTurn({agent:{session:s}}),/后台/);
});
