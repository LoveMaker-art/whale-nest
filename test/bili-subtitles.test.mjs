import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {subtitlePart,readBiliVideo,chooseSubtitle,parseSubtitle,subtitlePage,subtitleDigest,createSubtitleArchive,subtitleFailure} from '../src/bili-subtitles.mjs';
import {createBiliHttp} from '../src/bili-http.mjs';
import {createActivities} from '../src/activities.mjs';
import {createBiliFeatures} from '../src/bili-tools.mjs';
import {createBiliAdapter,biliCallContext} from '../src/bili-adapter.mjs';

const video={bvid:'BV1xx411c7mD',aid:123,cid:456,page:2,title:'来源标题'},manual={id:'1',language:'zh-CN',trackType:'human'};
const makeSource=(contents=['来自字幕的实际内容'])=>parseSubtitle({body:contents.map((content,i)=>({from:i*4,to:i*4+3,content}))},{video,selected:manual,now:1700000000000});
function fixture(t){const dataDir=mkdtempSync(join(tmpdir(),'whalenest-subtitles-'));t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
 const route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'dm'},options={instanceId:'subtitle-fixture',dataDir,cwd:dataDir,owners:[route],clawchat:{route},activities:{enabled:true}};
 return {dataDir,route,options,archive:createSubtitleArchive(options,{now:()=>1700000000000})};
}
test('the requested URL part and explicit page map to the actual cid',async()=>{
 assert.equal(subtitlePart('https://www.bilibili.com/video/BV1xx411c7mD?p=2'),2);assert.equal(subtitlePart('https://www.bilibili.com/video/BV1xx411c7mD?p=2',3),3);
 assert.throws(()=>subtitlePart('https://www.bilibili.com/video/BV1xx411c7mD?p=0'),/分P/);
 const http={request:async()=>({...video,pages:[{cid:11,part:'第一P'},{cid:22,part:'第二P'}]})};
 assert.equal((await readBiliVideo(http,{bvid:video.bvid,page:2})).cid,22);await assert.rejects(readBiliVideo(http,{bvid:video.bvid,page:3}),/不存在/);
});
test('track selection distinguishes login, anonymous uncertainty, absent language and genuine empty tracks',()=>{
 const tracks=[{id:1,lan:'ai-zh',subtitle_url:'https://aisubtitle.hdslb.com/ai'},{id:2,lan:'zh-CN',ai_type:0,subtitle_url:'https://aisubtitle.hdslb.com/human'},{id:3,lan:'en',ai_type:0,subtitle_url:'https://aisubtitle.hdslb.com/en'}];
 assert.equal(chooseSubtitle({subtitle:{subtitles:tracks}}).selected.id,'2');assert.equal(chooseSubtitle({subtitle:{subtitles:tracks}},'en').selected.id,'3');
 assert.equal(chooseSubtitle({need_login_subtitle:true,subtitle:{subtitles:[]}}).state,'requires-login');
 assert.equal(chooseSubtitle({subtitle:{subtitles:[]}}).state,'unverified');
 assert.equal(chooseSubtitle({login_mid:123,subtitle:{subtitles:[]}}).state,'no-subtitles');
 assert.equal(chooseSubtitle({subtitle:{subtitles:[tracks[2]]}},'zh').state,'language-unavailable');
 assert.throws(()=>chooseSubtitle({subtitle:{subtitles:'broken'}}),/格式/);
});
test('failure pages keep rate-limit, timeout and format evidence instead of calling them absent subtitles',()=>{
 for(const [error,category]of [[{code:-412},'rate-limited'],[{httpStatus:429},'rate-limited'],[{name:'TimeoutError'},'timeout'],[{name:'SyntaxError'},'invalid-response']]){
  const page=subtitlePage(subtitleFailure(error));assert.equal(page.ok,false);assert.equal(page.state,'failed');assert.equal(page.error.category,category);
 }
});
test('bounded cursor pages preserve long individual cues and the final text past 32000 characters',()=>{
 const text='鲸'.repeat(34000)+'真正的最后一句',source=makeSource([text]);let cursor,actual='',pages=0;
 do{const p=subtitlePage(source,{cursor});assert.ok(Array.from(p.segments.map(s=>s.text).join('')).length<=8000);actual+=p.segments.map(s=>s.text).join('');cursor=p.nextCursor;pages++;}while(cursor);
 assert.equal(actual,text);assert.equal(pages,5);assert.doesNotMatch(subtitleDigest(source),/真正的最后一句/);assert.match(subtitleDigest(source),/不能据此总结整片/);
 const first=subtitlePage(source);assert.throws(()=>subtitlePage({...source,snapshotVersion:'different'},{cursor:first.nextCursor}),/快照/);
 assert.throws(()=>subtitlePage(source,{cursor:first.nextCursor,fromSeconds:2}),/时间范围/);
});
test('immutable transcripts are shared by experiences, survive restart and retain original text and times',t=>{
 const f=fixture(t),source=makeSource(['x < y，原文不删除数学符号','真正的最后一句']),saved=f.archive.put(source);
 assert.equal(f.archive.put(saved).snapshotVersion,saved.snapshotVersion);
 let activities=createActivities(f.options,f.route,{subtitleArchive:f.archive});
 const read={info:video,subtitle:source.text,subtitleInfo:saved,comments:[],coverage:{},digest:subtitleDigest(saved)};
 const one=activities.recordRead(read,{sessionId:'native',requestId:'one'}),two=activities.recordRead(read,{sessionId:'native',requestId:'two'});
 assert.notEqual(one.activityId,two.activityId);assert.equal(readdirSync(join(f.dataDir,'activities/subtitles')).filter(n=>/^[a-f0-9]{64}\.json$/.test(n)).length,1);
 activities=createActivities(f.options,f.route);const result=activities.readSubtitle(one.activityId,{fromSeconds:4});
 assert.equal(result.segments.length,1);assert.equal(result.segments[0].startMs,4000);assert.equal(result.segments[0].text,'真正的最后一句');
 assert.equal(activities.readSubtitle(two.activityId).segments[0].text,'x < y，原文不删除数学符号');
 assert.equal(f.archive.cached(video,{generation:1}),null);assert.ok(f.archive.cached(video,{generation:0}));
 const foreign=createSubtitleArchive({...f.options,instanceId:'another'});assert.throws(()=>foreign.get(saved.snapshotVersion),/主人/);
});
function networkFixture(archive,{generation=()=>0}={}){
 const calls=[];let mode='ok';
 const fetchImpl=async(input,options={})=>{const url=new URL(String(input));calls.push(url.href);assert.equal(options.method??'GET','GET');
  if(url.hostname==='aisubtitle.hdslb.com')return Response.json({body:[{from:0,to:4,content:'标题简介评论之外的具体结论'}]});
  if(url.pathname.endsWith('/spi'))return Response.json({code:0,data:{b_3:'fixture'}});
  if(url.pathname.endsWith('/nav'))return Response.json({code:0,data:{wbi_img:{img_url:'https://i0.hdslb.com/'+('a'.repeat(32))+'.png',sub_url:'https://i0.hdslb.com/'+('b'.repeat(32))+'.png'}}});
  if(url.pathname.endsWith('/wbi/view'))return Response.json({code:0,data:{...video,desc:'公开简介',pages:[{cid:11,part:'第一P'},{cid:456,part:'第二P'}]}});
  if(url.pathname.endsWith('/wbi/main'))return Response.json({code:0,data:{replies:[{member:{uname:'观众'},content:{message:'观众自己的看法'}}]}});
  if(mode==='network')throw Error('fixture network');
  if(mode==='auth')return Response.json({code:-101,message:'not logged in'});
  return Response.json({code:0,data:mode==='login'?{need_login_subtitle:true,subtitle:{subtitles:[]}}:{login_mid:0,subtitle:{subtitles:[{id:1,lan:'ai-zh',subtitle_url:'https://aisubtitle.hdslb.com/fixture'}]}}});
 };
 return {http:createBiliHttp({fetchImpl,subtitleArchive:archive,getAccountGeneration:generation,now:()=>1700000000000}),fetchImpl,calls,setMode:v=>{mode=v;}};
}
test('the shared HTTP reader caches successful bodies, classifies failures and does not cache account-gated results',async t=>{
 const f=fixture(t),n=networkFixture(f.archive);const first=await n.http.subtitle(video);
 assert.equal(first.state,'available');assert.equal(first.trackType,'platform_ai');assert.equal(first.segments[0].startMs,0);
 const count=n.calls.length;assert.equal((await n.http.subtitle(video)).cacheHit,true);assert.equal(n.calls.length,count);
 n.setMode('login');assert.equal((await n.http.subtitle(video,{refresh:true})).state,'requires-login');
 n.setMode('auth');assert.equal((await n.http.subtitle(video,{refresh:true})).state,'requires-login');
 n.setMode('network');assert.equal((await n.http.subtitle(video,{refresh:true})).state,'failed');
});
test('bili_subtitle uses the URL part, resumes the saved snapshot without network and reports mismatched video',async t=>{
 const f=fixture(t),n=networkFixture(f.archive),activities=createActivities(f.options,f.route,{subtitleArchive:f.archive});
 const features=createBiliFeatures(f.options,f.route,{activities,http:n.http}),tool=features.tools('native').find(t=>t.name==='bili_subtitle');
 const first=await tool.execute({bvid:'https://www.bilibili.com/video/BV1xx411c7mD?p=2'});assert.equal(first.ok,true);assert.equal(first.video.cid,456);assert.equal(first.segments[0].text,'标题简介评论之外的具体结论');
 const count=n.calls.length;const replay=await tool.execute({snapshotVersion:first.snapshotVersion});assert.equal(replay.ok,true);assert.equal(n.calls.length,count);
 assert.equal((await tool.execute({bvid:'BV0000000000',snapshotVersion:first.snapshotVersion})).ok,false);
});
function adapterFixture(t){
 const f=fixture(t),n=networkFixture(f.archive);let adapter;
 const original=globalThis.fetch;globalThis.fetch=n.fetchImpl;t.after(()=>{globalThis.fetch=original;});
 const activities=createActivities(f.options,f.route,{subtitleArchive:f.archive,reader:(link,context)=>adapter.read(link,context)});
 adapter=createBiliAdapter({},f.options,{http:n.http,activities,discovery:{readContext:()=>({})},policy:{status:()=>({settings:{}})},account:{getCookie:()=>''},rules:{settings:()=>({minViews:0})},getConfig:()=>({bili:{enabled:true},ownerQQ:'1'})});
 adapter.module().setup({core:{hub:{}},config:()=>({}),dataDir:file=>join(f.dataDir,file),lazy:()=>null,log:{debug(){},warn(){},info(){}},on(){},onDispose(){},every(){},tool(){},context(){},route(){}});t.after(()=>adapter.close());
 return {f,n,activities,adapter};
}
test('the actual original browse reader receives anonymously accessible subtitles through the shared adapter',async t=>{
 const {activities}=adapterFixture(t);
 const result=await activities.run({link:'https://www.bilibili.com/video/BV1xx411c7mD?p=2',sessionId:'native',requestId:'specific-part'});
 assert.equal(result.ok,true);assert.equal(result.video.cid,456);assert.equal(result.subtitleInfo.state,'available');assert.match(result.message,/标题简介评论之外的具体结论/);
 assert.equal(result.url,'https://www.bilibili.com/video/BV1xx411c7mD?p=2');assert.match(result.message,/BV1xx411c7mD\?p=2/);
 assert.equal(activities.readSubtitle(result.activityId).segments[0].text,'标题简介评论之外的具体结论');
});
test('a subtitle login requirement does not block public metadata or comments and offers login as optional',async t=>{
 const {activities,n}=adapterFixture(t);n.setMode('login');
 const result=await activities.run({link:'https://www.bilibili.com/video/BV1xx411c7mD?p=2',sessionId:'native',requestId:'public-only'});
 assert.equal(result.ok,true);assert.equal(result.coverage.metadata,true);assert.equal(result.coverage.comments,true);assert.equal(result.coverage.subtitle,false);
 assert.equal(result.subtitleInfo.state,'requires-login');assert.match(result.message,/公开简介/);assert.match(result.message,/观众自己的看法/);assert.match(result.message,/不登录也可以继续/);assert.match(result.message,/可以选择登录/);
 const page=subtitlePage({state:'requires-login'});assert.equal(page.scope,'subtitle');
 assert.doesNotMatch(subtitlePage({state:'no-subtitles'}).message,/可以选择登录/);
});
test('automatic browsing keeps public material without prompting the owner to log in or scan',async t=>{
 const {adapter,n}=adapterFixture(t);n.setMode('login');
 const result=await biliCallContext.run({job:{id:'automatic-test'},owner:true,sessionId:'automatic-session',requestId:'automatic-read'},()=>adapter.backend.watch(video.bvid,{details:true}));
 assert.equal(result.ok,true);assert.equal(result.read.subtitleInfo.loginPromptAllowed,false);assert.match(result.message,/不提示登录或扫码/);assert.doesNotMatch(result.message,/可以选择登录/);assert.match(result.message,/公开简介/);
});
