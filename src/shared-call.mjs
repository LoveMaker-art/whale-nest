import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {readState,writeState} from './state.mjs';
import {requireCurrentInstanceBinding} from './instance-binding.mjs';

const exec=promisify(execFile);
const fault=code=>Object.assign(Error(code),{status:409,code});

/** Read the selected private Session through the official, permission-checked tool. */
export function currentCallSession(options,{run=exec}={}){
 return async signal=>{
  const {connectBin,configPath}=options.clawchat.delivery;
  let stdout;
  try {({stdout}=await run(connectBin,['tool','call','clawchat_get_session_key',
   '--agent',options.clawchat.route.account,'--config',configPath,
   '--request-id','whalenest-call-session-'+randomUUID(),'--input-json','{}'],
   {timeout:8500,maxBuffer:128*1024,signal,env:{...process.env,WHALENEST_SOURCE_INSTANCE:'',CLAWCHAT_CONNECT_CONFIG:configPath}}));}
  catch(error){
   if(signal?.aborted)throw signal.reason;
   if((String(error.stderr??'')+String(error.stdout??'')).includes('no_current_session'))throw fault('chat_session_not_started');
   throw fault('chat_session_unavailable');
  }
  const {result}=JSON.parse(stdout),route=options.clawchat.route;
  assert.ok(result?.source==='connect-local-state'&&result.isOwner===true&&result.userId===route.sender
   &&result.chatId===route.conversation&&typeof result.sessionId==='string'&&result.sessionId
   &&typeof result.sessionRef==='string'&&result.sessionRef
   &&result.sessionKey===result.chatId+':'+result.sessionId,'Unverified private Session');
  return result;
 };
}

/** Own mapping recorded exclusively from public Runtime start/prompt callbacks.
 * No Core database, private official Session fields, or guessed native IDs. */
export function sharedCall(options,{serial,open,readCurrent=currentCallSession(options)}){
 const route=options.clawchat.route;
 const scope=createHash('sha256').update(JSON.stringify([options.instanceId,route.channel??'clawchat',route.kind??'private',route.account,route.conversation,route.sender])).digest('hex');
 const file=join(options.dataDir,'realtime/shared-sessions',scope+'.json');
 const state=readState(file,{schema:1,scope,sessions:{}}),handles=new Map();let closed=false;
 assert.ok(state.schema===1&&state.scope===scope&&state.sessions&&typeof state.sessions==='object','Shared call state belongs to another identity');
 const matches=start=>start.bindingId===route.account&&start.chatId===route.conversation;
 const save=(start,updates)=>{
  state.sessions[start.sessionId]={...state.sessions[start.sessionId],...updates};writeState(file,state);
 };
 const wrap=async(start,owned)=>{
  const session=await open({...start,onRuntimeThreadId:async id=>{
   await start.onRuntimeThreadId(id);save(start,{thread:id});
  }});
  if(start.runtimeThreadId)save(start,{thread:start.runtimeThreadId});
  const entry={session,owned};handles.set(start.sessionId,entry);
  return new Proxy(session,{get(target,key){
   if(key==='prompt')return async function*(input){
    if(input.metadata?.whalenestSource!=='realtime-call')save(start,{direction:{workspace:input.workspace,
     ...(input.model?{model:input.model}:{}),...(input.reasoningEffort?{reasoningEffort:input.reasoningEffort}:{}),
     ...(input.sessionOptions?{sessionOptions:input.sessionOptions}:{})}});
    yield* target.prompt(input);
   };
   if(key==='close')return async()=>{if(handles.get(start.sessionId)===entry)handles.delete(start.sessionId);await target.close();};
   const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }});
 };
 return {
  async start(start){
   assert.ok(!closed,'Shared call runtime is closed');
   if(!matches(start))return open(start);
   const lease=await serial.acquire();
   try{return await lease.run(async()=>{
    assert.ok(!closed,'Shared call runtime is closed');const old=handles.get(start.sessionId);
    if(old?.owned){handles.delete(start.sessionId);await old.session.close();}
    return wrap(start,false);
   });}finally{lease.release();}
  },
  async run(request,signal,run){
   requireCurrentInstanceBinding(options);assert.ok(!closed,'Shared call runtime is closed');
   assert.equal(request.chatId,route.conversation);assert.equal(request.ownerId,route.sender);
   const lease=await serial.acquire(signal);
   try{return await lease.run(async()=>{
    signal.throwIfAborted();assert.ok(!closed,'Shared call runtime is closed');
    const current=await readCurrent(signal);signal.throwIfAborted();assert.ok(!closed,'Shared call runtime is closed');
    assert.equal(current.chatId,route.conversation);assert.equal(current.userId,route.sender);
    const ref=current.sessionKey;
    if(request.sessionRef&&request.sessionRef!==ref)throw fault('session_changed');
    const record=state.sessions[current.sessionId];
    if(!record?.thread||!record.direction?.workspace?.workingDirectory)throw fault('chat_session_not_observed');
    let entry=handles.get(current.sessionId);
    if(!entry){
     const session=await wrap({bindingId:route.account,chatId:route.conversation,sessionId:current.sessionId,
      runtimeThreadId:record.thread,onRuntimeThreadId:async id=>assert.equal(id,record.thread),
      cacheMedia:async()=>{throw Error('Call input cannot cache text-chat attachments');}},true);
     entry=handles.get(current.sessionId);entry.session=session;
    }
    return run(entry.session,{...record.direction,sessionRef:ref});
   });}finally{lease.release();}
  },
  async close(){if(closed)return;closed=true;const owned=[...handles.values()].filter(entry=>entry.owned);handles.clear();await Promise.all(owned.map(entry=>entry.session.close()));},
 };
}
