import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {ownerScope} from './routing.mjs';
import {readState,writeState} from './state.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxBytes=8*1024*1024;
export const biliReadingGuide='B站登录是可选增强，不是聊天、搜索或公开资料读取的前置条件。未登录照常使用实际取得的标题、简介和评论，说明这些不代表视频语言正文。字幕能匿名取得就直接读取；接口明确要求登录且主人想读具体语言内容时，简短说明可以选择登录，不催促或反复劝扫码。登录后也按实际轨道读取，没有字幕不能保证有正文，不再要求重复登录。只有主人明确要求登录时才生成二维码或轮询。';
export function subtitlePart(value,explicit){
 let selected=explicit;
 if(selected===undefined){const url=String(value??'').match(/https?:\/\/[^\s<>]+/i)?.[0];if(url)selected=new URL(url).searchParams.get('p')??undefined;}
 if(selected===undefined)return undefined;
 const page=Number(selected);assert.ok(Number.isInteger(page)&&page>=1&&page<=1000,'分P编号应为1—1000');return page;
}
export async function readBiliVideo(http,input,{signal}={}){
 const page=subtitlePart('',input.page)??1;
 const data=await http.request('/x/web-interface/wbi/view',{signed:true,params:input.bvid?{bvid:input.bvid}:{aid:input.aid},signal});
 const part=data.pages?.[page-1];assert.ok(part||page===1&&data.cid,'指定分P不存在');
 return {...data,bvid:data.bvid,aid:data.aid,cid:part?.cid??data.cid,page,partTitle:part?.part??data.title,
  author:data.owner?.name??data.author,authorMid:data.owner?.mid??data.authorMid,play:data.stat?.view??data.play??0,
  duration:part?.duration??data.duration,desc:String(data.desc??'').slice(0,600)};
}
export function chooseSubtitle(data,language='auto'){
 assert.ok(['auto','zh','en'].includes(language),'字幕语言支持auto、zh或en');
 const rows=data.subtitle?.subtitles;assert.ok(rows===undefined||Array.isArray(rows),'字幕轨道格式异常');
 const tracks=(rows??[]).filter(t=>t&&typeof t.subtitle_url==='string'&&t.subtitle_url).map(t=>{
  const lang=String(t.lan??''),type=/^ai-/i.test(lang)||Number(t.ai_type)>0?'platform_ai':t.ai_type===0?'human':'unknown';
  return {raw:t,id:String(t.id_str??t.id??lang),language:lang,label:String(t.lan_doc??lang),trackType:type};
 });
 const base=t=>t.language.replace(/^ai-/i,'').toLowerCase();
 const candidates=language==='auto'?tracks:tracks.filter(t=>base(t)===language||base(t).startsWith(language+'-'));
 if(!candidates.length){const verified=Number(data.login_mid)>0;
  return {state:tracks.length?'language-unavailable':!verified&&(data.need_login_subtitle===true||data.subtitle?.need_login_subtitle===true)?'requires-login':verified?'no-subtitles':'unverified',tracks:tracks.map(({raw,...t})=>t)};
 }
 const rank=t=>(base(t).startsWith('zh')?0:base(t).startsWith('en')?10:20)+(t.trackType==='human'?0:t.trackType==='platform_ai'?1:2);
 const selected=[...candidates].sort((a,b)=>rank(a)-rank(b))[0];
 return {state:'selected',selected,tracks:tracks.map(({raw,...t})=>t)};
}
export function subtitleFailure(error){
 const category=[-412,-352,-509].includes(error?.code)||error?.httpStatus===429?'rate-limited':error?.name==='TimeoutError'?'timeout':error?.name==='SyntaxError'||error?.code==='ERR_ASSERTION'?'invalid-response':'request-failed';
 return {state:[-101,-111].includes(error?.code)||error?.httpStatus===401?'requires-login':'failed',text:'',
  error:{category,code:Number.isInteger(error?.code)?error.code:error?.httpStatus??(error?.name==='AbortError'?'cancelled':category)}};
}
export function parseSubtitle(body,{video,selected,language='auto',generation=0,now=Date.now()}){
 assert.ok(Array.isArray(body?.body)&&body.body.length>0&&body.body.length<=50000,'字幕正文为空或格式异常');
 const segments=body.body.map(c=>{
  assert.ok(typeof c.content==='string'&&c.content.isWellFormed()&&Number.isFinite(c.from)&&Number.isFinite(c.to)&&c.from>=0&&c.to>=c.from,'字幕时间轴或文字格式异常');
  return {startMs:Math.round(c.from*1000),endMs:Math.round(c.to*1000),text:c.content};
 }).filter(s=>s.text.trim());assert.ok(segments.length,'字幕没有可读取文字');
 const source={state:'available',video:{bvid:video.bvid,aid:video.aid,cid:video.cid,page:video.page??1,title:video.title},
  language:selected.language,trackType:selected.trackType,trackId:selected.id,requestedLanguage:language,authGeneration:generation,
  segments,sourceComplete:true,fetchedAt:now};
 assert.ok(Buffer.byteLength(JSON.stringify(source))<=maxBytes,'字幕正文超过8MiB');
 source.snapshotVersion=hash([source.video,source.language,source.trackType,source.trackId,segments]);
 return {...source,text:segments.map(s=>s.text).join(' ')};
}
export function normalizeSubtitle(value,video){
 if(value&&typeof value==='object')return value;
 return {state:value?'legacy-text':'unverified',text:typeof value==='string'?value:'',video};
}
const stateText={
 'requires-login':'这条分P的字幕受登录条件限制，本次未取得字幕正文。不登录也可以继续使用实际取得的标题、简介和评论；想了解视频具体说了什么时，可以选择登录B站后再尝试读取字幕。',
 'no-subtitles':'已检查的分P没有可用字幕。可以继续使用实际取得的公开资料，但不能补写视频语言正文，也不需要因此反复登录。',
 'unverified':'本次未取得字幕，尚不能判断是访问条件不足还是没有轨道。可以继续使用实际取得的公开资料，不把它们当作视频语言正文。',
 'language-unavailable':'该分P没有所选语言的字幕，不代表其他语言没有字幕。',
 'failed':'字幕读取失败，本次未取得字幕正文。',
};
const clock=ms=>{const n=Math.floor(ms/1000);return `${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`;};
export function subtitlePage(source,{cursor,snapshotVersion,limit=100,fromSeconds,toSeconds}={}){
 assert.ok(Number.isInteger(limit)&&limit>=1&&limit<=100,'字幕分页数量为1—100');
 if(snapshotVersion)assert.equal(source.snapshotVersion,snapshotVersion,'字幕快照已变化，请重新开始读取');
 if(source.state!=='available')return {ok:false,state:source.state,scope:'subtitle',video:source.video,error:source.error,message:source.state==='requires-login'&&source.loginPromptAllowed===false?'本次未取得字幕正文，只能依据实际取得的公开资料交流；未收到主人主动要求，不提示登录或扫码。':stateText[source.state]??'旧记录没有带时间轴的字幕，请明确重新读取视频。'};
 for(const [key,value]of Object.entries({fromSeconds,toSeconds}))if(value!==undefined)assert.ok(Number.isFinite(value)&&value>=0,'字幕时间范围无效：'+key);
 assert.ok(toSeconds===undefined||toSeconds>(fromSeconds??0),'字幕结束时间需大于开始时间');
 const range=[fromSeconds??null,toSeconds??null],rows=source.segments.filter(s=>(fromSeconds===undefined||s.endMs>fromSeconds*1000)&&(toSeconds===undefined||s.startMs<toSeconds*1000));
 let index=0,char=0;
 if(cursor){assert.ok(typeof cursor==='string'&&cursor.length<=1024&&/^[A-Za-z0-9_-]+$/.test(cursor),'字幕游标无效');
  const parsed=JSON.parse(Buffer.from(cursor,'base64url').toString());assert.equal(parsed.snapshot,source.snapshotVersion,'字幕游标快照不一致');assert.deepEqual(parsed.range,range,'续读时需保留原时间范围');
  index=parsed.index;char=parsed.char;assert.ok(Number.isInteger(index)&&index>=0&&index<=rows.length&&Number.isInteger(char)&&char>=0,'字幕游标无效');
 }
 const items=[];let budget=8000;
 while(index<rows.length&&items.length<limit&&budget>0){const row=rows[index],chars=Array.from(row.text);assert.ok(char<chars.length,'字幕游标超出文字范围');
  const take=Math.min(budget,chars.length-char);items.push({...row,text:chars.slice(char,char+take).join(''),...(char||take<chars.length?{segmentPartial:true}: {})});budget-=take;char+=take;
  if(char===chars.length){index++;char=0;}
 }
 const nextCursor=index<rows.length?Buffer.from(JSON.stringify({snapshot:source.snapshotVersion,range,index,char})).toString('base64url'):null;
 const message=`第${source.video?.page??1}分P · ${source.language} · ${source.trackType==='platform_ai'?'平台AI字幕':source.trackType==='human'?'人工字幕':'来源类型未确认'}。`+
  (nextCursor?'本次仅返回部分字幕，请按nextCursor继续读取；不能据此总结整片。':'本页已到所选字幕范围末尾；仅字幕文字，不代表观看画面。')+
  '以下segments为该范围的实际字幕文字。';
 return {ok:true,state:'available',video:source.video,language:source.language,trackType:source.trackType,snapshotVersion:source.snapshotVersion,fetchedAt:source.fetchedAt,cacheHit:source.cacheHit===true,
  totalSegments:source.segments.length,selectedSegments:rows.length,segments:items,nextCursor,sourceComplete:source.sourceComplete,
  reading:{fromMs:items[0]?.startMs??null,toMs:items.at(-1)?.endMs??null,partial:!!cursor||!!nextCursor||fromSeconds!==undefined||toSeconds!==undefined},message};
}
export function subtitleDigest(source){
 if(source?.state==='legacy-text'){const chars=Array.from(source.text);return '字幕文字（旧接口未提供时间轴'+(chars.length>8000?'，仅以下片段':'')+'）：\n'+chars.slice(0,8000).join('');}
 const page=subtitlePage(source??{state:'unverified'});return page.message+(page.ok?'\n'+page.segments.map(s=>`[${clock(s.startMs)}—${clock(s.endMs)}] ${s.text}`).join('\n'):'');
}

/** One owner-scoped transcript archive. Experiences and tools reference the same
 * immutable snapshot; successful downloads survive restarts and are not copied. */
export function createSubtitleArchive(options,{now=Date.now}={}){
 const scope=ownerScope(options),directory=join(options.dataDir,'activities','subtitles');mkdirSync(directory,{recursive:true,mode:0o700});
 const path=id=>{assert.match(id,/^[a-f0-9]{64}$/,'字幕快照编号无效');return join(directory,id+'.json');};
 const indexFile=join(directory,'cache-index.json'),cacheKey=(video,language,generation)=>hash([video.bvid,String(video.cid),language,generation]);
 const index=()=>{const value=readState(indexFile,{schema:1,scope,entries:{}});assert.equal(value.scope,scope,'字幕缓存不属于当前主人');return value;};
 function get(id){const row=readState(path(id),null);assert.equal(row?.scope,scope,'字幕不属于当前主人');const s=row.source;
  assert.equal(hash([scope,hash([s.video,s.language,s.trackType,s.trackId,s.segments]),s.authGeneration??0]),id,'字幕快照内容已变化');
  return {...s,archived:true,text:s.segments.map(s=>s.text).join(' ')};
 }
 function put(source){assert.ok(source.state==='available'&&source.sourceComplete&&source.segments?.length,'只有实际取得的完整轨道可归档');
  if(source.archived)return get(source.snapshotVersion);
  const {text,archived,...body}=source;assert.ok(Buffer.byteLength(JSON.stringify(body))<=maxBytes,'字幕正文超过8MiB');
  const id=hash([scope,body.snapshotVersion,body.authGeneration??0]);body.snapshotVersion=id;
  if(!existsSync(path(id)))writeState(path(id),{schema:1,scope,source:body});
  const cache=index();cache.entries[cacheKey(body.video,body.requestedLanguage,body.authGeneration??0)]={id,at:now()};
  cache.entries=Object.fromEntries(Object.entries(cache.entries).filter(([,r])=>now()-r.at>=0&&now()-r.at<86400000).sort((a,b)=>b[1].at-a[1].at).slice(0,200));writeState(indexFile,cache);
  return get(id);
 }
 function cached(video,{language='auto',generation=0}={}){
  const found=index().entries[cacheKey(video,language,generation)];
  return found&&now()-found.at>=0&&now()-found.at<86400000?{...get(found.id),cacheHit:true}:null;
 }
 return {put,get,cached,page:(id,args)=>subtitlePage(get(id),args)};
}
