import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import originalModule from './aurabot-bili-module.generated.mjs';
import {createBiliApi} from './aurabot-bili-api.generated.mjs';
import {activityTools} from './activities.mjs';
import {nativeOperationId,requireManualOwnerTurn,nativeTurnSource} from './native-tool.mjs';
import {senderKey} from './routing.mjs';
import {localClock} from './companion-policy.mjs';
import {readState,writeState} from './state.mjs';
import {avatarSource} from '../vendor/aurabot/src/modules/profile/index.js';
import {defineTool,str,int} from '../vendor/aurabot/src/tools/tools.js';
import {readBiliVideo,biliReadingGuide} from './bili-subtitles.mjs';
import {isControlledBiliLoginQr} from './bili-account.mjs';
import {isDefiniteFailure} from '../vendor/aurabot/src/onebot/client.js';

export const biliCallContext=new AsyncLocalStorage();
const log={debug(){},info(){},warn(){}};
const validBvid=value=>typeof value==='string'&&/^BV[a-zA-Z0-9]{10}$/.test(value);
const cleanField=(value,max)=>String(value??'').replace(/<[^>]*>/g,'').slice(0,max);
export const isBiliTool=name=>name.startsWith('bili_')||['qq_send_shot','qq_list_shots','companion_experiences'].includes(name);

/** One original module, one vault/ledger; per-call context only selects transport. */
export function createBiliAdapter(ctx,options,{policy,account,http,activities,features,rules,getConfig,getRoute,sendImage,queueDelivery,referenceImage,discovery,now=Date.now}){
 const stateFile=join(options.dataDir,'aurabot','bili.json');let backend,closed=false;
 const raw=createBiliApi({getCookie:account.getCookie,log,fetchImpl:(url,init={})=>{
  const signal=biliCallContext.getStore()?.signal;return fetch(url,{...init,...(signal?{signal:init.signal?AbortSignal.any([signal,init.signal]):signal}:{}),redirect:'error'});
 }});
 activities.importOriginalHistory(readState(stateFile,{history:[]}).history??[]);
 function owner(route){return route?.kind==='private'&&options.owners.some(o=>senderKey(o)===senderKey(route));}
 function contextFor(sessionId,exec,original=false,chat){
  const route=getRoute(sessionId,chat);assert.ok(route,'Unverified Bili caller');
  return {sessionId,route,actor:exec,owner:owner(route),original,requestId:nativeOperationId(exec),signal:exec.signal};
 }
 function config(){const cfg=getConfig(),call=biliCallContext.getStore(),s=policy.status().settings;
  return {...cfg,enabled:true,dryRun:call?.route?.channel==='clawchat'?false:cfg.dryRun,
   bili:{...cfg.bili,cookie:account.getCookie(),minViews:rules.settings().minViews,...(call?.job?{perRun:1,keywords:s.interests,comment:false,reply:false,like:false,autoDanmaku:false,shotChance:0,shareToOwner:true}:{})}};
 }
 async function mutation(kind,input,action){
  const call=biliCallContext.getStore();assert.ok(call?.actor&&!call.job,'自动任务不能写入B站账号');
  const source=nativeTurnSource(call.actor.agent.session);assert.ok(source&&!source.taskId&&!policy.nativeJob(call.actor.agent.session),'后台任务不能写入B站账号');
  if(!call.original)requireManualOwnerTurn(call.actor);
  else assert.ok(source.kind==='user'&&call.owner||source.kind==='aurabot','原工具需要真实用户请求');
  const result=await account.mutate({requestId:call.sessionId+':'+call.requestId,kind,input},action);call.receipt=result;
  if(!result.ok)throw Object.assign(Error(result.message??'B站操作未确认'),{operationResult:result});
  return result.receipt;
 }
 const api=new Proxy(raw,{get(target,key){
  if(key==='view')return input=>readBiliVideo(http,input,{signal:biliCallContext.getStore()?.signal});
  if(key==='subtitle')return async info=>{const call=biliCallContext.getStore(),result=await http.subtitle(info,{signal:call?.signal});
   return call?.job&&result.state==='requires-login'?{...result,loginPromptAllowed:false}:result;
  };
  if(key==='nav')return async()=>{const r=await account.whoami(http);return {isLogin:r.state==='logged-in',mid:account.status().uid,uname:account.status().name};};
  if(key==='search')return async query=>(await activities.search(query,{limit:50})).results.map(v=>({...v,pubdate:v.publishedAt,play:v.play}));
  if(key==='popular')return async(...args)=>{const s=rules.settings();return(await raw.popular(...args)).filter(v=>(!s.minViews||Number(v.play)>=s.minViews)&&(!s.minAgeDays||Number(v.pubdate)>0&&Number(v.pubdate)<=now()-s.minAgeDays*86400000));};
  if(key==='postComment')return (aid,text,{root,parent}={})=>mutation('reply',{aid,text,root:root??null,parent:parent??null},async()=>{
   const result=await raw.postComment(aid,text,{root,parent});assert.match(String(result.rpid??''),/^\d+$/,'评论缺少确认编号');return {...result,commentId:String(result.rpid)};
  });
  if(key==='likeVideo')return aid=>mutation('interact',{aid,mode:'like'},async()=>{await raw.likeVideo(aid);return {action:'like',accepted:true};});
  if(key==='setSign')return text=>mutation('profile',{action:'sign',text},async()=>{await raw.setSign(text);return {action:'sign',accepted:true};});
  if(key==='setFace')return image=>mutation('profile',{action:'avatar',image:Buffer.isBuffer(image)?{sha256:createHash('sha256').update(image).digest('hex')}:image},async()=>{await raw.setFace(image);return {action:'avatar',accepted:true};});
  if(key==='postDanmaku')return(info,text,progress,mode,config)=>mutation('danmaku',{cid:info.cid,text,progress,mode},async()=>{
   const result=await raw.postDanmaku(info,text,progress,mode,config);assert.match(String(result.dmid_str??result.dmid??''),/^\d+$/,'弹幕缺少确认编号');return result;
  });
  const value=target[key];if(typeof value!=='function')return value;
  return async(...args)=>{const signal=biliCallContext.getStore()?.signal;signal?.throwIfAborted();const result=await value(...args);signal?.throwIfAborted();return result;};
 }});
 function withTool(tool,where,original){return {...tool,description:tool.description?.replaceAll('当前 QQ 聊天','当前会话'),async execute(args,exec){
  return biliCallContext.run(contextFor(where.sessionId,exec,original,where.chat),async()=>{
   const call=biliCallContext.getStore();try{const result=await tool.execute(args,exec);return call.receipt?{...result,...call.receipt}:result;}
   catch(error){if(error.operationResult)return error.operationResult;throw error;}
  });
 }};}
 function onRead(read){const call=biliCallContext.getStore();if(!call?.owner||call.readThroughLedger)return;
  const saved=activities.recordRead(read,{sessionId:call.sessionId,requestId:call.requestId,route:call.route,trigger:call.job?'automatic':'manual',jobId:call.job?.id,
   ...(call.job?discovery.readContext(read):{})});call.activityId=saved.activityId;
 }
 function onHistory(item){const call=biliCallContext.getStore();if(call?.activityId)activities.annotate(call.activityId,item);}
 function loadState(){const s=readState(stateFile,{day:'',runs:0,comments:0,replies:0,lastRun:0,lastReplyCheck:0,seen:[],repliedFeed:[]});return {...s,history:activities.originalHistory()};}
 function saveState(s){const {history,...rest}=s;writeState(stateFile,rest);}
 function module(){return {...originalModule,setup(host){
  const nativeHub=host.core.hub;
  const hub=new Proxy(nativeHub,{get(target,key){
   if(key==='runSystemTurn')return(name,title,prompt,config={})=>{
    const call=biliCallContext.getStore();assert.ok(call?.job,'B站自动模型调用必须归属共同任务');
    return nativeHub.runSystemTurn(name,title,prompt,{...config,noTools:true,key:'shared-owner',backgroundTask:{id:call.job.id,admit(sessionId,inputId){policy.bindSystemInput(call.job.id,sessionId,inputId);call.sessionId=String(sessionId);}}});
   };
   if(key==='sendText')return async(_chat,text)=>{const call=biliCallContext.getStore();assert.ok(call?.job,'B站自动分享必须归属共同任务');call.shares.push(text);return {queued:true};};
   if(key==='sendImage')return async(_chat,file)=>{const call=biliCallContext.getStore();assert.ok(call?.owner&&!call.job,'截图仅按主人本轮要求发送');return sendImage(call,file);};
   return Reflect.get(target,key);
  }});
  const originalRegister=host.tool.bind(host);
  const wrapped={...host,config,core:{...host.core,hub},
   every(ms,fn,label){if(label!=='刷B站')host.every(ms,fn,label);},
   tool(factory){originalRegister(where=>{
    const values=factory(where),items=(Array.isArray(values)?values:values?[values]:[]);
    if(where.chat.kind==='group')return items.filter(t=>t.name==='bili_watch').map(t=>withTool(t,where,true));
    const linkedOwner=where.chat.kind==='private'&&String(where.chat.userId)===getConfig().ownerQQ;
    const common=linkedOwner?new Set([...activityTools(activities,where.sessionId),...features.tools(where.sessionId)].map(t=>t.name)):new Set();
    return items.filter(t=>!common.has(t.name)).map(t=>withTool(t,where,true));
   });},
   biliPorts:{api,now,day:()=>localClock(now()).date,loadState,saveState,onRead,onHistory,afterBrowse:async()=>{},
    discoverKeywords:think=>{assert.ok(biliCallContext.getStore()?.job,'自动选题必须归属共同任务');return discovery.keywords(think);},
    selectVideos:(pool,limit)=>discovery.select(pool,limit),
    danmaku:{prepare:async({video,part,signal,beforePost})=>{const info=await api.danmakuInfo(video,part,{signal});return {info,post:(text,progress,mode)=>api.postDanmaku(info,text,progress,mode,{signal,beforePost})};}},
    async avatarSource(raw,{sessionId,chat,previous}){
     if(!/^(last|刚才|上一张|最近)/i.test(raw)&&raw)return avatarSource(raw);
     const call=biliCallContext.getStore();
     if(call?.route.channel==='qq')return avatarSource(previous??'');
     const image=await referenceImage?.(sessionId,call?.actor,chat);if(!image)return {ok:false,message:'当前会话没有可取得的参考图片，请提供图片或明确图片网址。'};
     assert.ok(image.length<=2*1024*1024,'头像图片超过2MiB');return {ok:true,file:image};
    },
   }};
  backend=originalModule.setup(wrapped);
  originalRegister(where=>{
   if(!(config().bili.enabled&&where.level==='full'&&where.chat.kind==='private'&&String(where.chat.userId)===getConfig().ownerQQ))return [];
   const routeForWhere=()=>getRoute(where.sessionId,where.chat);
   const deliverLoginQr=async(imagePath)=>{
    const call=biliCallContext.getStore();
    if(!call?.owner||call.route?.channel!=='qq')return null;
    assert.ok(isControlledBiliLoginQr(options,imagePath),'只允许发送受控B站登录二维码');
    const cfg=getConfig();
    if(!options.qq?.enabled||!cfg?.enabled||cfg?.dryRun||host.core.onebot?.state!=='connected')return {state:'failed',error:'QQ未连接或未启用'};
    try{
     const ack=await sendImage(call,imagePath);
     if(ack?.message_id||ack?.messageId)return {state:'confirmed',messageId:String(ack.message_id??ack.messageId)};
     return {state:'uncertain',error:'QQ图片发送回执未确认'};
    }catch(error){
     return {state:isDefiniteFailure(error)||error?.definitelyNotSent===true?'failed':'uncertain',error:String(error?.message??error).slice(0,300)};
    }
   };
   return [...activityTools(activities,where.sessionId,{backgroundJob:exec=>policy.nativeJob(exec.agent.session),getRoute:routeForWhere}),...features.tools(where.sessionId,{deliverLoginQr,getRoute:routeForWhere})].map(t=>withTool(t,where,false));
  });
  originalRegister(where=>{
   if(!(config().bili.enabled&&where.chat.kind==='group'))return [];
   return [withTool(defineTool({
    name:'bili_search',
    description:'在群聊里免登录公开搜索 B 站视频（纯只读，不涉及主人账号与私密经历）。返回标题、作者、播放量、BV 号和真实视频链接。搜索不代表已看过视频详情，需读内容再用 bili_watch。',
    properties:{
     query:str('搜索关键词，与keyword二选一'),
     keyword:str('旧搜索词参数，与query二选一'),
     limit:int('结果数量1—20，默认5'),
     num:int('旧结果数量参数1—20'),
     order:str('totalrank/click/pubdate/dm，默认totalrank'),
    },
    execute:async args=>{
     assert.ok(!args.query||!args.keyword||args.query===args.keyword,'搜索词冲突');
     const rawQuery=args.query??args.keyword;
     assert.ok(typeof rawQuery==='string'&&rawQuery.trim()&&rawQuery.trim().length<=200,'搜索词需为 1—200 字符');
     const query=rawQuery.trim();
     const limit=args.limit??args.num??5;
     assert.ok(Number.isInteger(limit)&&limit>=1&&limit<=20,'搜索数量需为 1—20');
     const order=args.order??'totalrank';
     assert.ok(['totalrank','click','pubdate','dm'].includes(order),'搜索排序无效');
     const found=await http.search(query,{limit,order,anonymous:true,signal:biliCallContext.getStore()?.signal});
     assert.ok(Array.isArray(found),'B 站搜索返回格式不正确');
     const results=found.filter(v=>validBvid(v.bvid)).slice(0,limit).map(v=>({
      bvid:v.bvid,
      title:cleanField(v.title,200),
      author:cleanField(v.author,100),
      description:cleanField(v.desc,400),
      play:Number(v.play)||0,
      publishedAt:v.pubdate??null,
      duration:v.duration??null,
      url:'https://www.bilibili.com/video/'+v.bvid,
     }));
     return {
      ok:true,
      query,
      results,
      message:results.length
       ? '以下是 B 站公开搜索结果（尚未读取视频详情）：\n'+results.map(v=>`《${v.title}》 UP：${v.author}（播放 ${v.play}，${v.bvid}）\n${v.url}`).join('\n')
       : '这次未找到可用的 B 站公开视频搜索结果。',
     };
    },
   }),where,false)];
  });
  host.rule?.(kind=>{
   if(!config().bili.enabled||kind!=='social')return [];
   return ['- 群聊里有人想找 B 站视频时，可以用公开只读的 bili_search 搜视频并分享真实标题和链接（不要编链接）；也可以用 bili_watch 看别人发的链接。群聊不做登录、评论、三连等账号操作，也不透露主人私密经历。'];
  });
  host.context(({chat})=>chat.kind==='private'&&String(chat.userId)===getConfig().ownerQQ?[biliReadingGuide,activities.context(),features.inbox.context()].filter(Boolean).join('\n'):'');
  return backend;
 }};}
 async function read(link,context){assert.ok(backend,'Original Bili module unavailable');const parent=biliCallContext.getStore();
  return biliCallContext.run({...parent,...context,route:parent?.route??options.clawchat?.route,owner:true,readThroughLedger:true},()=>backend.watch(link,{details:true}));
 }
 async function comment(link,text,settings,exec,sessionId){
  requireManualOwnerTurn(exec);const call=contextFor(sessionId,exec,false);return biliCallContext.run(call,async()=>{
   try{const result=await backend.comment(link,text,settings);return call.receipt?{...result,...call.receipt}:result;}
   catch(error){if(error.operationResult)return error.operationResult;throw error;}
  });
 }
 async function run(job){
  assert.ok(backend&&!closed,'Original Bili module unavailable');if(!getConfig().bili.enabled)return false;const target=policy.assignTarget(job.id);if(!target.available)return false;
  const call={job:target,owner:true,route:target.route,sessionId:'bili:'+job.id,requestId:job.id,shares:[]};
  const result=await biliCallContext.run(call,()=>backend.run());
  const current=policy.getJob(job.id);assert.ok(current.inputId,'Bili model job was not admitted');
  const finished=policy.finish([current.inputId],{text:result.ok?(call.shares.length?call.shares.join('\n\n'):'[沉默]'):result.message,completed:result.ok});
  if(finished.state==='awaiting-delivery')await queueDelivery(finished);
  return true;
 }
 async function resume(){for(const job of policy.pendingBrowses())if(job.engine==='aurabot-bili'&&job.state==='awaiting-delivery'&&!job.cancelRequested&&!job.deliveryHeld)await queueDelivery(job);}
 return {module,read,comment,run,resume,modelContext:()=>biliCallContext.getStore()?.job?{jobId:biliCallContext.getStore().job.id}:null,close(){closed=true;},get backend(){return backend;}};
}
