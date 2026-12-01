import {readFileSync} from 'node:fs';
import {join} from 'node:path';

/** Shared process-local observation, with no service or business-state writer. */
export function createMemoryPressure({root='/sys/fs/cgroup',read=path=>readFileSync(path,'utf8'),
 now=Date.now,interval=5000}={}){
 let checked=-Infinity,deferred=false,clear=0;
 return ()=>{
  const at=now();if(at>=checked&&at-checked<interval)return deferred;
  checked=at;
  try{
   const limit=Number(read(join(root,'memory.max')));
   if(!Number.isFinite(limit)||limit<=0){deferred=false;clear=0;return false;}
   const current=Number(read(join(root,'memory.current')));
   const stats=Object.fromEntries(String(read(join(root,'memory.stat'))).trim().split('\n').map(line=>line.trim().split(/\s+/)));
   if(!Number.isFinite(current)||current<0)return deferred;
   const effective=Math.max(0,current-Number(stats.inactive_file??0));
   if(effective>=.85*limit||current>=.95*limit){deferred=true;clear=0;}
   else if(deferred){clear=effective<.82*limit&&current<.92*limit?clear+1:0;if(clear>=3){deferred=false;clear=0;}}
  }catch{/* Unsupported hosts retain the existing QQ observation as a fallback. */}
  return deferred;
 };
}
export const instanceMemoryPressure=createMemoryPressure();
