import assert from 'node:assert/strict';
import {mkdirSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {hostname} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {hash} from './routing.mjs';
import {readState,writeState} from './state.mjs';

export const observationInterval=30000;
export const observationBudget=35000;
const pending=new Map();
const fault=(code,message)=>Object.assign(Error(message),{code});

/** A disposable observation of public metadata, never installation authority.
 * Each Core epoch and own code selection has a separate scope. */
function scope(options){
 const root=options.dataDir,core=readState(join(root,'binding-core.json'),null);
 const binding=readState(join(root,'first-binding.json'),null),own=readState(join(root,'installation.json'),null);
 const source=readState(join(root,'source-candidate.json'),null);
 const writer=readState(join(root,'runtime.lock'),null);
 const platform=process.env.CLAWNEST_INSTANCE_ID;
 if(platform&&core?.platformInstanceId&&platform!==core.platformInstanceId)
  throw fault('PLATFORM_OBSERVATION_CHANGED','Platform instance changed');
 const key=hash([options.instanceId,options.home,root,options.cwd,options.clawchat?.route,
  options.clawchat?.delivery?.configPath,platform??core?.platformInstanceId??binding?.platformInstanceId,
  core?.coreEpoch,core?.pid,writer?.pid,writer?.hostname,own?.version,own?.integrity,own?.entryPath,own?.activationGeneration,source?.manifestSha256]);
 let alive=false;try{if(Number.isSafeInteger(core?.pid)&&core.pid>0){process.kill(core.pid,0);alive=true;}}catch{}
 let legacyAlive=false;
 try{if(writer?.hostname===hostname()&&writer?.instanceId===options.instanceId&&Number.isSafeInteger(writer.pid)&&writer.pid>0){process.kill(writer.pid,0);legacyAlive=true;}}catch{}
 return {key,reusable:Boolean((core?.coreEpoch&&alive||legacyAlive)&&own?.version)};
}

async function lock(path){
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(path);
 chmodSync(path,0o600);
 try{db.exec('BEGIN IMMEDIATE');return ()=>{try{db.exec('ROLLBACK');}finally{db.close();}};}
 catch(error){db.close();if(error.errcode===5||error.code==='SQLITE_BUSY')return null;throw error;}
}

/** Background readers across processes share one bounded observation. Fresh
 * callers always perform a new public read after admission, under the lease. */
export async function observePlatformPlugins(options,{read,fresh=false,now=Date.now}={}){
 assert.equal(typeof read,'function');
 const initial=scope(options),key=initial.key;
 const directory=join(options.dataDir,'platform-observation'),file=join(directory,'observation.json');
 const cached=()=>{const r=readState(file,null);return r?.schema===1&&r.scope===key?r:null;};
 const reuse=()=>{
  if(fresh)return;
  const r=cached(),age=now()-(r?.observedAt??0);
  if(r?.retryAt>now())throw fault('PLATFORM_OBSERVATION_BACKOFF','Platform observation is waiting to retry');
  if(initial.reusable&&r?.rows&&age>=0&&age<observationInterval)return structuredClone(r.rows);
 };
 const rows=reuse();if(rows)return rows;
 if(!fresh&&pending.has(key))return structuredClone(await pending.get(key));
 mkdirSync(directory,{recursive:true,mode:0o700});
 const operation=(async()=>{
  const deadline=performance.now()+observationBudget;let release;
  while(!(release=await lock(join(directory,'reader.sqlite')))){
   if(scope(options).key!==key)throw fault('PLATFORM_OBSERVATION_CHANGED','Platform selection changed while waiting');
   const rows=reuse();if(rows)return rows;
   if(!fresh)throw fault('PLATFORM_OBSERVATION_PENDING','Another process is observing the platform');
   if(performance.now()>=deadline)throw fault('PLATFORM_OBSERVATION_TIMEOUT','Platform observation admission timed out');
   await delay(100);
  }
  try{
   if(scope(options).key!==key)throw fault('PLATFORM_OBSERVATION_CHANGED','Platform selection changed before observation');
   const reused=reuse();if(reused)return reused;
   try{
    const rows=await read({timeoutMs:Math.min(15000,Math.max(1,deadline-performance.now()))});
    assert.ok(Array.isArray(rows),'Public plugin observation must be an array');
    if(scope(options).key!==key)throw fault('PLATFORM_OBSERVATION_CHANGED','Platform selection changed during observation');
    writeState(file,{schema:1,scope:key,observedAt:now(),rows});return rows;
   }catch(error){
    if(scope(options).key===key&&error.code!=='PLATFORM_OBSERVATION_CHANGED')
     writeState(file,{schema:1,scope:key,failedAt:now(),retryAt:now()+observationInterval});
    throw error;
   }
  }finally{release();}
 })();
 if(!fresh)pending.set(key,operation);
 try{return structuredClone(await operation);}finally{if(pending.get(key)===operation)pending.delete(key);}
}

/** Only fields needed to scope the child's public read; no credentials. */
export function observationOptions(options){
 return {instanceId:options.instanceId,home:options.home,dataDir:options.dataDir,cwd:options.cwd,
  clawchat:{route:options.clawchat?.route,delivery:{configPath:options.clawchat?.delivery?.configPath}}};
}
