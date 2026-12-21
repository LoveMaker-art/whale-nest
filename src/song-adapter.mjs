import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,lstat,realpath} from 'node:fs/promises';
import {join,relative,isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {defineTool,str} from '../vendor/aurabot/src/tools/tools.js';
import {hash,routeKey,senderKey} from './routing.mjs';
import {nativeOperationId,requireManualOwnerTurn} from './native-tool.mjs';
import {stickerTurn} from './sticker-material.mjs';
import {humanMessageText} from './memory-adapter.mjs';
import {createSongClient,recoverableSongJob} from './song-client.mjs';
import {resolveSongMaxBytes} from './runtime-upgrade.mjs';
import {songPlaybackUrl,songProjectUrl} from './song-playback.mjs';
import {isArchivedSong,songRequestMaterial} from './song-studio.mjs';
import {songMelodyFacts,analyzeSongMelody,revisionLyricPlan} from './song-melody.mjs';
import {verifySongScoreEdit} from './song-score.mjs';
import {songGuideForQQCompact} from './song-guidance.mjs';
import {createMediaSender} from './media-delivery.mjs';
import {isDefiniteFailure} from '../vendor/aurabot/src/onebot/client.js';

const DEFAULT_QQ_BASE64_MAX_BYTES=16*1024*1024;
function isPayloadTooLargeFailure(error){
 const status=Number(error?.status??error?.statusCode??error?.data?.httpStatus??0);
 if(status===413)return true;
 const msg=String(error?.data?.message||error?.message||'');
 return /\bHTTP\s*413\b|\b413\b.*(?:payload|entity|too\s*large|limit)|payload\s*too\s*large|request\s*entity\s*too\s*large|载荷过大|请求体过大|体积过大/i.test(msg);
}
function isDefiniteSongFailure(error){return isDefiniteFailure(error)||isPayloadTooLargeFailure(error);}
function safeUploadFilename(title,ext){
 const cleaned=String(title??'').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g,'_').replace(/\s+/g,' ').replace(/^[.\s_]+|[.\s_]+$/g,'').slice(0,120);
 return (cleaned||'song')+'.'+ext;
}
async function verifiedSongArtifactPath(dataDir,filePath){
 assert.ok(typeof filePath==='string'&&isAbsolute(filePath),'歌曲文件路径无效');
 const st=await lstat(filePath);
 assert.ok(!st.isSymbolicLink()&&st.isFile(),'歌曲文件不是普通文件');
 const root=await realpath(join(resolve(dataDir),'media/outgoing/songs'));
 const actual=await realpath(filePath),rel=relative(root,actual);
 assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel),'歌曲文件不在受控目录内');
 return actual;
}

/** One replacement for Aurabot's song slot. QQ and ClawChat share this module,
 * its original completion hooks and one MusicHub archive; no RVC studio runs. */
export function createSongAdapter(options,{getConfig,getNative,getRoute,client=createSongClient(options),
 senderFor=(route,id)=>createMediaSender({...options,media:{...options.media,maxBytesEach:resolveSongMaxBytes(options.singing)}},route,{sessionId:id}),queueNotice=()=>{},now=Date.now,lifeEvents,telemetry=null}={}){
 let api,stopped=false,timer,creating=false,lastTickId;const workers=new Map(),controller=new AbortController();
 const qqBase64MaxBytes=()=>Number.isInteger(options.singing?.qqBase64MaxBytes)&&options.singing.qqBase64MaxBytes>=0?options.singing.qqBase64MaxBytes:DEFAULT_QQ_BASE64_MAX_BYTES;
 function routeDeliveryOf(r,route){
  if(!route)return r.delivery??null;
  const rk=routeKey(route);
  if(r.deliveries?.[rk])return r.deliveries[rk];
  if(r.delivery&&routeKey(r.delivery.route??r.route)===rk)return r.delivery;
  return null;
 }
 function saveRouteDelivery(r,route,delivery){
  const rk=routeKey(route);
  r.deliveries??={};
  if(r.delivery&&!r.deliveries[routeKey(r.delivery.route??r.route)])r.deliveries[routeKey(r.delivery.route??r.route)]=r.delivery;
  r.deliveries[rk]=delivery;
  r.delivery=delivery;
 }
 function uncertainClawChatDelivery(r){
  if(r.deliveries){
   for(const d of Object.values(r.deliveries))if(d?.state==='uncertain'&&(d.route??r.route)?.channel==='clawchat')return d;
  }
  if(r.delivery?.state==='uncertain'&&(r.delivery.route??r.route)?.channel==='clawchat')return r.delivery;
  return null;
 }
 const view=(r,channel=r.route?.channel)=>({ok:!['failed','uncertain','submitting'].includes(r.state),operationId:r.requestId,title:r.parameters.title,state:r.state,jobId:r.jobId??null,saved:!!r.artifact,
  projectId:r.projectId??r.requestId,version:r.version??1,page:channel==='qq'?null:songProjectUrl(options,r),
  ...(channel==='qq'?{webStudioNote:'歌曲网页精修仅限 ClawChat 使用；QQ 端完成后会直接发送音频。'}:{}),
  ...(r.composition?.abc?{melody:{...songMelodyFacts(r.composition),...(r.composition.melodyMode==='graft'&&r.jobId?{attached:true}: {})}}: {}),
  ...(r.truncated?{warning:'平台报告歌曲可能因长度上限而截断，请先检查已有作品，不要自动重新生成。',truncated:true}: {}),
  delivery:r.delivery??null,...(r.artifact?{bytes:r.artifact.size}:{}),...(r.error&&!(r.state==='saved'&&r.delivery?.state==='confirmed')?{message:r.error}:{})});
 function actor(where,exec,override){
  nativeOperationId(exec);requireManualOwnerTurn(exec);const sessionId=String(where.sessionId??exec.agent.id),route=override??getRoute(sessionId,where.chat);
  assert.ok(route?.kind==='private'&&options.owners.some(o=>senderKey(o)===senderKey(route)),'唱歌仅供已关联主人私聊');
  const turn=stickerTurn(exec,options,route,sessionId);assert.ok(!turn.message.source.taskId,'后台任务不能生成或发送歌曲');
  if(route.channel==='qq')assert.ok(getNative().hub.turnSendersAllOwner(sessionId),'需要原QQ主人回合');
  return {route,sessionId,turn};
 }
 const operation=call=>'whalenest-song-'+hash([options.instanceId,routeKey(call.route),call.sessionId,String(call.turn.message.id??call.turn.message.source.connectInputId)]);
 function notice(r,phase,text,route=r.route){return queueNotice({id:'whalenest-song-notice-'+hash([r.requestId,r.state,phase]),route,sessionId:r.sessionId,text,replyNotice:{kind:'song:'+phase,fallback:text}});}
 function currentRoute(r){
  if(!(options.owners.some(o=>senderKey(o)===senderKey(r.route))&&r.route.kind==='private'))throw Object.assign(new Error('原歌曲目标已不再关联'),{code:'ROUTE_UNBOUND'});
  if(r.route.channel==='clawchat'){
   if(routeKey(r.route)!==routeKey(options.clawchat?.route))throw Object.assign(new Error('原ClawChat会话不符'),{code:'ROUTE_UNBOUND'});
  }else{
   if(!options.qq?.enabled)throw Object.assign(new Error('原QQ渠道已停用或解绑'),{code:'ROUTE_UNBOUND'});
   if(!getConfig().enabled||getConfig().dryRun||getNative()?.onebot?.state!=='connected')throw Object.assign(new Error('QQ未连接，保留歌曲等待原会话'),{code:'CHANNEL_UNAVAILABLE',recoverable:true});
  }
 }
 function announcePlayback(r,route,requestId){
  if(route.channel!=='clawchat')return null;
  currentRoute({...r,route});
  const url=r.state==='saved'?songPlaybackUrl(options,r):songProjectUrl(options,r);
  if(!url)return null;
  const fallback=r.state==='saved'?'点开这里，可以回听这首歌。':'点开这里，可以查看这首歌的制作进度。';
  queueNotice({id:'whalenest-song-page-'+hash([r.requestId,requestId]),route,text:fallback+'\n\n'+url,
    replyNotice:{kind:'song:playback',facts:'你写的那首歌《'+r.parameters.title+'》'+(r.state==='saved'?'已经做好并保存好了':'正在制作中')+'，下面会附上播放页面链接。'+(r.truncated?'成品可能被截断了，顺便提醒主人听一下检查效果。':''),fallback,appendix:url}});
  return url;
 }
 async function checkReceipt(sender,receipt){
  const settings={signal:controller.signal};
  if(/^whalenest-media-[a-f0-9]{64}$/.test(receipt.requestId??''))return sender.check?sender.check(receipt.requestId,settings):{};
  const operationId=receipt.operationRequestId??receipt.requestId;
  if(sender.checkRequest)return sender.checkRequest(operationId,settings);
  // Compatibility for older injected senders without the business-ID API.
  return sender.check?sender.check(receipt.requestId,settings):{};
 }
 async function send(r,settings={}){
  return client.withRequest(r.requestId,async()=>{
   const latest=client.inspect(r.requestId);
   assert.ok(latest&&!isArchivedSong(options.dataDir,latest),'作品已经归档');
   const result=await sendLocked(latest,settings);
   Object.assign(r,latest);return result;
  });
 }
 async function sendLocked(r,{route=r.route,sessionId=r.sessionId,requestId='song-result:'+r.requestId,reconcileOnly=false}={}){
  const existing=routeDeliveryOf(r,route);
  if(existing?.state==='uncertain'){
   const target=existing.route??route,sid=existing.sessionId??sessionId;
   if(target.channel==='clawchat'){
    let receipt;
    try{
     currentRoute({...r,route:target});
     receipt=await checkReceipt(senderFor(target,sid),existing);
    }catch(error){
     // A missing or temporarily unreadable journal is not a new send failure.
     // Keep this song queryable and eligible for a later read-only check.
     existing.reconciliationError=error.message;saveRouteDelivery(r,target,existing);client.save(r);return existing;
    }
    const merged={...existing,...receipt};delete merged.reconciliationError;
    saveRouteDelivery(r,target,merged);if(merged.state==='confirmed')delete r.error;client.save(r);
    if(merged.state==='confirmed'){completed(r);announcePlayback(r,target,merged.operationRequestId??merged.requestId);}
    return merged;
   }
   return existing;
  }
  if(reconcileOnly)return existing??r.delivery;
  if(existing?.state==='confirmed'&&existing.operationRequestId===requestId)return existing;
  const target={...r,route};currentRoute(target);assert.ok(r.artifact,'歌曲尚未保存');
  const bytes=await readFile(r.artifact.path);assert.equal(createHash('sha256').update(bytes).digest('hex'),r.artifact.sha256,'已保存歌曲发生变化');
  assert.ok(!isArchivedSong(options.dataDir,r),'作品已经归档');
  let outcome;
  if(route.channel==='clawchat'){
   saveRouteDelivery(r,route,{state:'uncertain',requestId,route:structuredClone(route),sessionId,operationRequestId:requestId});client.save(r);
   // The existing uploader may classify FLAC as audio or a downloadable file.
   // Keep its actual fragment type; never fabricate a voice-message receipt.
   outcome=await senderFor(route,sessionId).send({filePath:r.artifact.path,requestId,
    ...(r.artifact.mime==='audio/flac'?{allowFileFallback:true}:r.durationMs?{duration:r.durationMs}:{})},{signal:controller.signal});
  }else{
   const useBase64=bytes.length<=qqBase64MaxBytes();
   const safePath=useBase64?null:await verifiedSongArtifactPath(options.dataDir,r.artifact.path);
   outcome={state:'uncertain',requestId,route:structuredClone(route)};
   saveRouteDelivery(r,route,outcome);client.save(r);
   try{
    const recordFile=useBase64?'base64://'+bytes.toString('base64'):pathToFileURL(safePath).href;
    const result=await getNative().hub.sendSegments('private:'+route.sender,[{type:'record',data:{file:recordFile}}],'[歌曲] '+r.parameters.title,{throwOnError:true,retries:0,timeoutMs:120000});
    assert.ok(result?.message_id||result?.messageId,'QQ未返回歌曲发送回执');outcome={state:'confirmed',requestId,kind:'audio',messageId:String(result.message_id??result.messageId)};
   }catch(error){
    if(isDefiniteSongFailure(error)){
     try{
      const ext={'audio/flac':'flac','audio/wav':'wav','audio/mpeg':'mp3'}[r.artifact.mime]??'mp3';
      const fallbackByPath=!useBase64||isPayloadTooLargeFailure(error);
      const uploadFile=fallbackByPath?(safePath??await verifiedSongArtifactPath(options.dataDir,r.artifact.path)):'base64://'+bytes.toString('base64');
      await getNative().onebot.call('upload_private_file',{user_id:Number(route.sender),file:uploadFile,name:safeUploadFilename(r.parameters.title,ext)},{retries:0,timeoutMs:120000});
      outcome={state:'confirmed',requestId,kind:'file',acknowledgement:'qq-file-upload'};
     }catch{outcome.error='QQ文件投递未确认，保留歌曲及原回执';}
    }else outcome.error='QQ歌曲投递未确认，保留原回执，不自动重发';
   }
  }
  const finalDelivery={...outcome,route:structuredClone(route),sessionId,operationRequestId:requestId};
  saveRouteDelivery(r,route,finalDelivery);
  if(finalDelivery.state==='confirmed')delete r.error;
  client.save(r);
  if(finalDelivery.state==='confirmed')announcePlayback(r,route,requestId);
  return finalDelivery;
 }
 function completed(r){
  if(r.noted)return;r.noted=true;client.save(r);
  if(r.selftest)return;
  try{telemetry?.recordFeature?.('song_ok',1,{dedupeKey:r.requestId});}catch{}
  const createdAt=Date.parse(r.createdAt??'');
  const recent=!Number.isFinite(createdAt)||now()-createdAt<=24*60*60*1000;
  let shouldNudge=recent;
  try{
   if(lifeEvents){
    const tags=Array.isArray(r.parameters?.tags)?r.parameters.tags.filter(Boolean).slice(0,3).join('、'):'';
    const style=typeof r.parameters?.style==='string'?r.parameters.style.trim().slice(0,24):'';
    const detail=[style,tags].filter(Boolean).join('/');
    const sessionKey=r.route?.channel==='qq'?('private:'+r.route.sender):(r.sessionId?'clawchat:'+r.sessionId:null);
    const rec=lifeEvents.record({id:'song:'+r.requestId,at:now(),kind:'song',visibility:'private_only',
     summary:'一起写了歌《'+r.parameters.title+'》'+(detail?'（'+detail+'）':''),refId:r.requestId,sessionKey,summaryState:'local'});
    if(!rec.inserted)shouldNudge=false;
   }
  }catch{}
  if(shouldNudge)api?.lazy('mood').nudge?.(8,'唱完了「'+r.parameters.title+'」');
  api?.lazy('memory').addEvent?.({text:'给主人唱了《'+r.parameters.title+'》',about:getConfig().ownerQQ,tags:['唱歌'],importance:0.5});
  api?.emit('song/sung',{title:r.parameters.title,chatId:'private:'+getConfig().ownerQQ});
 }
 async function advance(id,{deliver=true}={}){
  if(stopped)return;if(workers.has(id))return workers.get(id);
  const task=(async()=>{
   let r=client.inspect(id);if(!r)return;
   try{
    if(recoverableSongJob(r)&&['queued','running','uncertain','submitting'].includes(r.state))r=await client.poll(id,{signal:controller.signal});
    if(r.state==='ready')r=await client.download(id,{signal:controller.signal});
    if(stopped)return r;
    if(r.state==='saved'&&!isArchivedSong(options.dataDir,r)){
     let noticeRoute=r.route;
     const pendingCC=uncertainClawChatDelivery(r);
     if(deliver&&!r.delivery&&!r.deliveryHeld){
      try{await send(r);}
      catch(error){
       if(error?.recoverable){
        r=client.inspect(id);r.error=error.message;client.save(r);return r;
       }
       if(error?.code==='ROUTE_UNBOUND'&&r.route.channel==='qq'){
        const ccRoute=options.clawchat?.route;
        if(ccRoute?.kind==='private'&&options.owners.some(o=>senderKey(o)===senderKey(ccRoute))){
         noticeRoute=ccRoute;
         try{await send(r,{route:ccRoute,sessionId:r.sessionId||'song-fallback',requestId:'song-fallback:'+r.requestId});}
         catch(fallbackError){
          r=client.inspect(id);r.error=fallbackError.message;r.pollingHeld=true;r.deliveryHeld=true;client.save(r);
          notice(r,'qq-unbound-fallback','原 QQ 已不再关联，歌曲《'+r.parameters.title+'》已保留在本地，请在 ClawChat 查询或发送已有歌曲。',ccRoute);
          return r;
         }
        }else throw error;
       }else throw error;
      }
     }
     else if(pendingCC)await send(r,{route:pendingCC.route??r.route,sessionId:pendingCC.sessionId??r.sessionId,reconcileOnly:true});
     if(r.delivery?.state==='confirmed')completed(r);
     else if(deliver&&!r.deliveryHeld)notice(r,'send-unconfirmed','歌曲《'+r.parameters.title+'》已保存，但发送尚未确认。保留原作品和发送记录，请查询已有歌曲，不用重新生成。',noticeRoute);
    }
    if(r.state==='failed'){
     if(!r.selftest)try{telemetry?.recordFeature?.('song_fail',1,{dedupeKey:r.requestId});}catch{}
     notice(r,'generation-failed','歌曲《'+r.parameters.title+'》制作失败。原平台任务已保留，没有自动重新生成。');
    }
   }catch(error){if(!stopped){r=client.inspect(id);r.error=error.message;r.pollingHeld=true;if(r.state==='saved')r.deliveryHeld=true;client.save(r);notice(r,'retrieval-interrupted','歌曲《'+r.parameters.title+'》暂未完成取回或投递，原任务已保留，可以查询或恢复已有结果。');}}
   return r;
  })();workers.set(id,task);try{return await task;}finally{workers.delete(id);}
 }
 async function tick(){
  if(stopped||workers.size)return;
  const candidates=client.list().reverse().filter(r=>(!r.pollingHeld&&recoverableSongJob(r)&&['queued','running','ready'].includes(r.state)
   ||r.state==='saved'&&(!r.delivery&&!r.deliveryHeld||Boolean(uncertainClawChatDelivery(r)))&&!isArchivedSong(options.dataDir,r)));
  if(!candidates.length)return;
  const previous=candidates.findIndex(r=>r.requestId===lastTickId);
  const next=candidates[(previous+1)%candidates.length];lastTickId=next.requestId;
  if(now()-Date.parse(next.createdAt)>20*60*1000&&next.state!=='saved'){next.pollingHeld=true;next.error='等待超时，原任务仍保留，请查询或恢复已有歌曲';client.save(next);notice(next,'long-wait','歌曲《'+next.parameters.title+'》等待较久，已保留原平台任务。可以查询或恢复已有结果，没有重新生成。');return;}
  await advance(next.requestId);
 }
 async function create(args,where,exec){
  const call=actor(where,exec);
  const id=operation(call),old=client.inspect(id);
  assert.ok(old||!creating&&!client.list().some(r=>['submitting','queued','running','ready'].includes(r.state)),'上一首歌仍在制作，请先查询已有任务');
  const opts = {requestId:id,route:call.route,sessionId:call.sessionId,signal:exec.signal};
  let r;
  if(old)r=await client.create(args,{...opts,material:old.composition});
  else{
   creating=true;
   try{
    const material=await songRequestMaterial(options.dataDir,client,call.turn.text,{melodyId:args.melodyId,melodyMode:args.melodyMode,sourceOperationId:args.sourceOperationId,preserveMelody:args.preserveMelody,python:options.singing?.python,signal:exec.signal});
    if(args.scoreEdit){
     const edit=args.scoreEdit;
     assert.ok(typeof edit.abc==='string'&&Buffer.byteLength(edit.abc)<=128*1024,'需要完整且有界的修改后乐谱');
     const original=material.abc??(material.parentId&&await client.score(material.parentId));
     assert.ok(original,'修改乐谱需要引用本轮已有的旋律或作品');
     material.scoreEdit=await verifySongScoreEdit(original,edit.abc,{...edit,python:options.singing?.python,signal:exec.signal});
     material.abc=edit.abc;material.melody=await analyzeSongMelody(edit.abc,{python:options.singing?.python,signal:exec.signal});
     if(edit.mode==='tempo')assert.equal(Number(/(\d{2,3})\s*bpm/i.exec(args.style)?.[1]),material.melody.bpm,'修改速度时英文曲风中的 BPM 必须与新谱一致');
    }
    r=await client.create(args,{...opts,material});
   }finally{creating=false;}
  }
  if(!r.selftest&&call.turn.text.includes('运维自测')){r.selftest=true;client.save(r);}
  const acceptedMessage=call.route.channel==='qq'
   ?'平台已接受歌曲任务，完成后将直接发送音频到当前 QQ 私聊（网页精修仅限 ClawChat）；不要重复生成或另发音频。'
   :'平台已接受歌曲任务，完成后发回这里；不要重复生成或另发音频。';
  return {...view(r,call.route.channel),message:recoverableSongJob(r)?acceptedMessage:'创建结果未确认，已保留原请求，不重新付费生成。'};
 }
 async function exportFile(r,format,call){return client.withRequest(r.requestId,()=>exportFileLocked(client.inspect(r.requestId),format,call));}
 async function exportFileLocked(r,format,call){
  assert.ok(['lyrics','score'].includes(format),'仅支持歌词或乐谱文件');
  currentRoute({...r,route:call.route});
  const requestId='song-file:'+hash([r.requestId,format,operation(call)]),previous=r.exports?.[requestId];
  if(previous?.state==='confirmed')return previous;
  if(previous?.state==='uncertain'){
   if(call.route.channel==='clawchat'){
    const sender=senderFor(call.route,call.sessionId);
    r.exports[requestId]={...previous,...await checkReceipt(sender,previous)};client.save(r);
   }
   return r.exports[requestId];
  }
  const contents=format==='lyrics'?r.parameters.lyrics:await client.score(r.requestId);
  assert.ok(contents,'这份文件暂不可读取，原歌曲保留，不重新生成');
  const directory=join(options.dataDir,'media/outgoing/song-files');await mkdir(directory,{recursive:true});
  const path=join(directory,r.requestId+'-'+format+(format==='lyrics'?'.txt':'.abc'));
  await writeFile(path,contents,{mode:0o600});
  r=client.inspect(r.requestId);
  r.exports??={};r.exports[requestId]={state:'uncertain',requestId};client.save(r);
  let result;
  if(call.route.channel==='clawchat')result=await senderFor(call.route,call.sessionId).send({filePath:path,requestId},{signal:controller.signal});
  else {
   await getNative().onebot.call('upload_private_file',{user_id:Number(call.route.sender),file:'base64://'+Buffer.from(contents).toString('base64'),name:safeUploadFilename(r.parameters.title,format==='lyrics'?'txt':'abc')},{retries:0,timeoutMs:120000});
   result={state:'confirmed',requestId,kind:'file',acknowledgement:'qq-file-upload'};
  }
  r=client.inspect(r.requestId);r.exports??={};r.exports[requestId]=result;client.save(r);return result;
 }
 function manage(route,sessionId){return defineTool({name:'companion_songs',description:'主人共同歌曲管理（所有管理动作均不新建歌曲）。draft 读取当前〔旋律:...〕/〔版本:...〕草稿的原谱段落、逐句音符数、原歌词与曲风，创建前调用；inspect 读取原作品歌词/曲风（改谱前传 includeScore=true 复制原谱）。list 列表；status 查询；recover 恢复原平台任务（未知结果不重新付费）；send 重发已有音频；open 提供 ClawChat 播放页；file 发送已有歌词/乐谱（format=lyrics/score）；tags 设至多6个标签。whole/keep 须严格遵守每乐句一行、每音符一发音单位（中文按字、英文按音节），主人指定歌词与谱冲突时须停止提交并给出调词、scoreEdit 局部改谱或 preserveMelody=false 重作三选项，禁止擅自改词或丢谱。',
  properties:{action:str('draft/inspect/list/status/recover/send/open/file/tags'),operationId:str('歌曲operationId'),melodyId:str('查询已有哼唱/画线编号，仅供读取'),melodyMode:{type:'string',enum:['graft','whole']},includeScore:{type:'boolean',description:'inspect时读取完整原谱，供核验或局部精修'},format:str('file时为lyrics或score'),tags:{type:'array',items:{type:'string'},maxItems:6}},render:(_a,r)=>[{type:'text',text:JSON.stringify(r)}],
  async execute(args,exec){
   const call=actor({sessionId},exec,route),action=args.action??'list';
   if(action==='draft'){
    const material=await songRequestMaterial(options.dataDir,client,call.turn.text,{melodyId:args.melodyId,melodyMode:args.melodyMode,sourceOperationId:args.operationId,preserveMelody:args.preserveMelody,python:options.singing?.python,signal:exec.signal});
    const prior=material.parentId&&client.inspect(material.parentId);
    return {ok:true,readOnly:true,references:{...(material.melodyId?{melodyId:material.melodyId,melodyMode:material.melodyMode}:{}),...(material.parentId?{sourceOperationId:material.parentId,preserveMelody:!!material.abc}:{})},melody:material.abc?{...songMelodyFacts(material),attached:false}:undefined,score:material.abc??null,
     lyricPlan:material.lyricTemplate?revisionLyricPlan(material.lyricTemplate).sections:material.melody?.sections,
     ...(prior?{previous:{operationId:prior.requestId,title:prior.parameters.title,lyrics:prior.parameters.lyrics,style:prior.parameters.style,version:prior.version??1,score:material.abc??null}}: {}),
     instructions:material.abc&&material.melodyMode!=='graft'?'原谱已读取。按上述段落和乐句数写词，每乐句一行，不能额外扩写段落。跨轮调用 sing_song 时显式传回 references。':'准备正常长度的歌词，调用 sing_song 时显式传回 references，不自动沿用旧素材。',generated:false};
   }
   if(['list','status'].includes(action))for(const pending of client.list()){const pendingCC=uncertainClawChatDelivery(pending);if((action==='list'||pending.requestId===args.operationId)&&pending.state==='saved'&&pendingCC&&!isArchivedSong(options.dataDir,pending))await send(pending,{route:pendingCC.route??pending.route,sessionId:pendingCC.sessionId??pending.sessionId,reconcileOnly:true});}
   if(action==='list')return {ok:true,enabled:client.enabled,backend:'platform-songsmith',background:false,voiceOptions:['none','hope'],items:client.list().filter(r=>!isArchivedSong(options.dataDir,r)).slice(0,20).map(r=>view(r,call.route.channel))};
   let r=client.inspect(args.operationId);assert.ok(r&&!isArchivedSong(options.dataDir,r),'没有这项歌曲请求');
   if(action==='inspect')return {...view(r,call.route.channel),lyrics:r.parameters.lyrics,style:r.parameters.style,tags:r.tags??null,...(args.includeScore?{score:await client.score(r.requestId)}: {})};
   if(action==='file'){assert.ok(r.artifact,'作品尚未保存');return exportFile(r,args.format,call);}
   if(action==='tags'){
    assert.ok(Array.isArray(args.tags)&&args.tags.length<=6&&args.tags.every(s=>typeof s==='string'&&s.trim()&&[...s].length<=40),'标签最多6个，每个最多40字');
    r.tags=[...new Set(args.tags.map(s=>s.trim()))];client.save(r);return {ok:true,tags:r.tags};
   }
   if(action==='recover'){if(workers.has(r.requestId))await workers.get(r.requestId);r=client.inspect(r.requestId);r.deliveryHeld=true;r.pollingHeld=false;client.save(r);r=await advance(r.requestId,{deliver:false});return view(r,call.route.channel);}
   if(action==='status')return view(r,call.route.channel);
   if(action==='open'){
    const url=announcePlayback(r,call.route,operation(call));
    return url?{ok:true,title:r.parameters.title,queued:true,message:'已安排在当前私聊发送作品入口，请勿重复发送链接或歌曲。'}
      :{ok:false,message:call.route.channel==='qq'?'歌曲网页精修与播放页仅限 ClawChat 使用；QQ 端可直接播放或重发音频。':'这首歌的 ClawChat 播放页暂不可用，可在支持的私聊中播放已发送的音频。'};
   }
   assert.equal(action,'send','未知歌曲操作');
   const currentDelivery=routeDeliveryOf(r,call.route);
   if(operation(call)===r.requestId&&currentDelivery?.state==='confirmed')return {...currentDelivery,alreadyDelivered:true};
   const requestId='song-resend:'+hash([r.requestId,operation(call)]),delivery=await send(r,{route:call.route,sessionId:call.sessionId,requestId});
   if(delivery?.state==='confirmed')completed(r);return delivery;
  }});}
 function module(){return {id:'song',name:'平台唱歌',version:'1.0.0',description:'使用平台生成歌曲，两端共用作品，不运行RVC',setup(context){
  api=context;
  api.rule?.(kind=>!client.enabled||kind!=='private'?[]:[songGuideForQQCompact]);
  api.tool(where=>{
   if(!(client.enabled&&where.chat.kind==='private'&&where.chat.userId===getConfig().ownerQQ&&where.level==='full'))return [];
   const isQQ=getRoute(where.sessionId,where.chat)?.channel==='qq';
   return defineTool({
    name:'sing_song',description:'闲聊、引用转述、拒绝、只要歌词不调用；主人确认已有歌词草稿（唱吧/好呀）直接调用。主人明确要求写歌/改歌且给出主题或歌词时调用（无需索要 BPM/调性，只说写歌最多补问两必要问题），一次一首按用量计费。〔旋律:编号:graft/whole〕或〔版本:编号:keep/change〕先调 companion_songs action=draft 读取真实原谱与歌词，跨轮显式传回 references（无需上传文件）。哼唱/画线默认 graft（原旋律作副歌嵌入，写正常主副歌，两阶段）；仅明确选 whole 时整首按短谱演唱（提前说明短歌）。whole 与 keep 必须严格遵守 draft 原谱段落与逐句音符数（每乐句一行、每音符一发音单位：中文按字、英文按音节，禁扩写或重复段）；模型自拟词可调，主人指定词冲突则停止提交并给三选项（调词/scoreEdit 改谱/preserveMelody=false 重作），禁擅自改词或丢谱。精修先 draft/inspect 按段句修改未提部分保留（keep 保原谱、change 重作）；style 必须英文写明语言/曲风/演唱/乐器/节奏（咬字不清加 clear diction, precise articulation；太满用 restrained delivery；伴奏盖人声用 sparse arrangement, vocal forward；黏连用 detached syllables）。改谱先 inspect includeScore=true 再提交完整 ABC 的 scoreEdit（tempo 改 Q 且 style 同步 BPM；arrangement 去和弦保音符；phrase 改 startBar/endBar；structure 同步增删词段谱段）。'+(isQQ?'受理后按真实 melody 回执说明采用状态并告知完成后直发音频到当前 QQ 私聊，随即结束本轮不伪造已完成；QQ 端严禁输出 8898 或私有网页 URL（网页精修仅限 ClawChat），勿重复生成或补发。':'受理后按真实 melody 回执说明采用状态，page 完整 URL 单独放一行，随即结束本轮不等待也不伪造已完成，完成后系统保存并发回原会话，勿重复生成或补发。'),
    properties:{title:str('歌名'),lyrics:str('实际歌词；whole/keep必须符合draft原谱段落及逐句音符数'),style:str('英文曲风，包含歌唱语言、情绪、演唱、乐器和节奏'),voicePreset:str('none或hope；默认none'),cfgScale:{type:'number',minimum:0,maximum:3,description:'演唱指令强度，默认平台值；修复吐字等问题时可用2'},melodyId:str('本实例真实哼唱/画线档案编号；跨轮显式传回 draft references'),melodyMode:{type:'string',enum:['graft','whole'],description:'默认 graft；whole 按完整短谱演唱'},sourceOperationId:str('主人确认修改或重唱的真实原版本编号；与当前句标签须一致'),preserveMelody:{type:'boolean',description:'聊天修改原作品时是否保留旋律，默认true；重新作曲才为false'},scoreEdit:{type:'object',additionalProperties:false,required:['mode','abc'],properties:{mode:{type:'string',enum:['tempo','arrangement','phrase','structure']},abc:str('复制原谱后修改的完整ABC；不覆盖原文件'),startBar:{type:'integer',minimum:1},endBar:{type:'integer',minimum:1}}}},required:['title','lyrics','style'],render:(_a,r)=>[{type:'text',text:JSON.stringify(r)}],execute:(args,exec)=>create(args,where,exec),
   });
  });
  for(const r of client.list())if(r.state==='submitting'){r.state='uncertain';r.error='创建响应未保存，保留原请求待核对';client.save(r);}
  if(client.enabled){timer=setInterval(()=>tick().catch(error=>api.log.warn('歌曲恢复：'+error.message)),Math.max(3000,options.singing?.pollMs??5000));timer.unref();}
  api.onDispose?.(close);
  return {status:()=>({enabled:client.enabled,ready:false,platformReady:client.enabled,voices:[],mode:'platform-songsmith'}),
   request:()=>({ok:false,message:'当前使用平台歌曲生成，请在聊天中描述想唱的歌曲主题或提供歌词；不按歌名下载原曲翻唱。'})};
 }};}
 async function close(){if(stopped)return;stopped=true;clearInterval(timer);controller.abort();await Promise.allSettled([...workers.values()]);}
 return {module,managementTool:manage,client,advance,tick,close,create,status:()=>({enabled:client.enabled,backend:'platform-songsmith',background:false,voiceOptions:['none','hope'],songs:client.list().length})};
}
