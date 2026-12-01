import {spawn} from 'node:child_process';

/** Finish preparation before this call. The public entry retains lifecycle
 * ownership; replacement drops only our already-finished Node bootstrap. */
export async function runForeground(file,args,{env=process.env,replace=process.platform==='linux'}={}){
 if(replace&&typeof process.execve==='function'){
  await Promise.all([process.stdout,process.stderr].map(stream=>new Promise((resolve,reject)=>
   stream.write('',error=>error?reject(error):resolve()))));
  process.execve(file,[file,...args],env);
  throw Error('Foreground process replacement returned unexpectedly');
 }
 const child=spawn(file,args,{cwd:process.cwd(),stdio:'inherit',env});
 const handlers=new Map(['SIGINT','SIGTERM'].map(signal=>[signal,()=>child.kill(signal)]));
 for(const [signal,handler]of handlers)process.on(signal,handler);
 try{return await new Promise((resolve,reject)=>{
  child.once('error',reject);child.once('exit',(code,signal)=>resolve(code??(signal==='SIGTERM'?0:1)));
 });}finally{for(const [signal,handler]of handlers)process.off(signal,handler);}
}
