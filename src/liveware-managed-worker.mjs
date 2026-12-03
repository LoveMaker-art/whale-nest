import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {startManagedLiveware} from './liveware-managed.mjs';

/** Keep the existing Node HTTP/upgrade proxy independent of the host's Bun shim.
 * The stdin lease closes on parent exit, so no proxy outlives its provider. */
export async function startManagedLivewareWorker(instance,bindingId){
  const node=process.env.WHALENEST_NODE_EXECUTABLE??'/usr/local/bin/node';
  const env={...process.env};
  for(const key of ['BUN_OPTIONS','NODE_OPTIONS','BUN_BE_BUN','WHALENEST_SOURCE_INSTANCE'])delete env[key];
  env.NODE_OPTIONS='--max-old-space-size=384';
  const child=spawn(node,[fileURLToPath(import.meta.url),'--serve',instance,bindingId],{
    env,stdio:['pipe','pipe','inherit'],
  });
  const stopped=new Promise(resolve=>child.once('close',resolve));
  let health='starting',closing;
  const healthListeners=new Set(),exitListeners=new Set();
  const setHealth=value=>{health=value;for(const listener of healthListeners)listener(value);};
  const release=()=>closing??=(async()=>{
    child.stdin.end();
    const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
    try{await stopped;}finally{clearTimeout(timer);setHealth('stopped');}
  })();
  child.stdin.on('error',()=>{});
  child.once('close',()=>{
    if(!closing){setHealth('error');for(const listener of exitListeners)listener(Error('Managed Liveware proxy exited'));}
  });
  try{
    const upstream=await new Promise((resolve,reject)=>{
      let pending='';
      const timer=setTimeout(()=>reject(Error('Managed Liveware Node proxy did not start')),8000);
      const done=(error,value)=>{clearTimeout(timer);error?reject(error):resolve(value);};
      child.once('error',error=>done(error));
      child.once('close',()=>done(Error('Managed Liveware Node proxy exited during startup')));
      child.stdout.on('data',chunk=>{
        pending+=chunk;
        if(pending.length>4096)return done(Error('Invalid managed proxy receipt'));
        while(pending.includes('\n')){
          const end=pending.indexOf('\n'),line=pending.slice(0,end);pending=pending.slice(end+1);
          try{
            const message=JSON.parse(line);
            if(message.event==='ready'){
              assert.match(message.upstream,/^http:\/\/127\.0\.0\.1:\d+$/);
              setHealth('ready');done(null,message.upstream);
            }else if(message.event==='health'&&['ready','error','stopped'].includes(message.health))setHealth(message.health);
            else throw Error('Invalid managed proxy receipt');
          }catch(error){done(error);}
        }
      });
    });
    return {upstream,health:()=>health,release,
      async waitUntilReady(){assert.equal(health,'ready','Managed Liveware Node proxy is not ready');},
      onHealthChange(listener){healthListeners.add(listener);return()=>healthListeners.delete(listener);},
      onExit(listener){exitListeners.add(listener);return()=>exitListeners.delete(listener);},
    };
  }catch(error){await release();throw error;}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [mode,instance,bindingId]=process.argv.slice(2);
  assert.equal(mode,'--serve');assert.ok(!process.versions.bun,'The proxy worker requires Node');
  const service=await startManagedLiveware(()=>JSON.parse(readFileSync(instance,'utf8')),{bindingId});
  const notify=value=>process.stdout.write(JSON.stringify(value)+'\n');
  notify({event:'ready',upstream:service.upstream});
  service.onHealthChange(health=>notify({event:'health',health}));
  let stopping;
  const stop=()=>stopping??=service.release().then(()=>{process.stdin.pause();});
  process.stdin.resume();process.stdin.once('end',()=>void stop());
  process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
}
