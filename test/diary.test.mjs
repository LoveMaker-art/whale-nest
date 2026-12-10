import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir,writeFile,unlink,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createActivities} from '../src/activities.mjs';
import {createDiary} from '../src/diary.mjs';
import {createDiaryPublisher} from '../src/diary-publisher.mjs';
import {createCompanionService} from '../src/companion-service.mjs';
import {parseSubtitle} from '../src/bili-subtitles.mjs';
import {hash,ownerScope,routeKey,senderKey} from '../src/routing.mjs';
async function fixture(t){const dataDir=await mkdtemp(join(tmpdir(),'whalenest-diary-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));let at=Date.parse('2026-11-13T10:00:00Z');
 const route={channel:'clawchat',account:'a',sender:'owner',conversation:'dm',kind:'private'},options={instanceId:'test',dataDir,owners:[route],clawchat:{route},activities:{enabled:true}};
 const api={search:async()=>[{bvid:'BV1xx411c7mD'}],view:async()=>({bvid:'BV1xx411c7mD',aid:123,cid:456,title:'真实海洋资料',author:'作者',desc:'实际简介'}),subtitle:async()=>'',comments:async()=>[]},now=()=>at;
 const activities=createActivities(options,route,{api,now}),diary=createDiary(options,route,{activities,now,compose:async()=>({text:'原生成器的日记正文'})});return {options,route,activities,diary,now,setTime:v=>{at=Date.parse(v);}};}
test('date-scoped private diaries cite only actual completed experiences and reuse an existing version',async t=>{
 const f=await fixture(t);await f.activities.run({query:'旧日',requestId:'old',sessionId:'s'});f.setTime('2026-11-14T10:00:00Z');
 const actual=await f.activities.run({query:'今日',requestId:'today',sessionId:'s'});
 const first=await f.diary.write({requestId:'write',reflection:'TEST_PRIVATE_THOUGHT'});assert.equal(first.ok,true);assert.equal(first.sources.length,1);assert.equal(first.sources[0].activityId,actual.activityId);assert.equal(first.audience,'private-owner');
 assert.equal(first.sources[0].coverage.subtitle,false);assert.equal((await f.diary.write({requestId:'write',reflection:'TEST_PRIVATE_THOUGHT'})).revision,1);
 const restarted=createDiary(f.options,f.route,{activities:f.activities,now:f.now,compose:async()=>({text:'新的原日记正文'})});assert.equal(restarted.read('2026-11-14').reflection,'TEST_PRIVATE_THOUGHT');assert.equal(restarted.list().length,1);
 await assert.rejects(restarted.write({requestId:'write',reflection:'changed'}),/冲突/);
 assert.equal((await restarted.write({requestId:'revise',reflection:'新的感想',revise:true})).revision,2);
});
test('deletion removes diary content, stops automatic regeneration and permits only explicit new manual revision',async t=>{
 const f=await fixture(t);await f.activities.run({query:'资料',requestId:'read',sessionId:'s'});await f.diary.write({requestId:'write',reflection:'PRIVATE_DELETE_ME'});f.diary.remove();
 assert.equal(f.diary.read().state,'deleted');assert.deepEqual(f.diary.list(),[]);
 assert.equal((await f.diary.write({requestId:'automatic',automatic:true})).state,'deleted');await assert.rejects(f.diary.write({requestId:'automatic-new',automatic:true,revise:true}),/自动任务/);
 const file=(await readdir(join(f.options.dataDir,'diary')))[0];assert.ok(!(await readFile(join(f.options.dataDir,'diary',file),'utf8')).includes('PRIVATE_DELETE_ME'));
 assert.equal((await f.diary.write({requestId:'explicit-new',revise:true})).revision,2);
});
test('empty, invalid and future days cannot fabricate a diary or source activity',async t=>{
 const f=await fixture(t);assert.equal((await f.diary.write({requestId:'none'})).state,'empty');assert.equal((await readdir(join(f.options.dataDir,'diary'))).length,0);
 await assert.rejects(f.diary.write({date:'2026-02-30',requestId:'invalid'}),/无效日期/);await assert.rejects(f.diary.write({date:'2026-12-01',requestId:'future'}),/未来/);
});
test('the same video is one diary source while distinct actual visits remain traceable',async t=>{
 const f=await fixture(t);const one=await f.activities.run({query:'第一次',requestId:'one',sessionId:'s'}),two=await f.activities.run({query:'第二次',requestId:'two',sessionId:'s'});
 const diary=await f.diary.write({requestId:'daily'});assert.equal(diary.sources.length,1);assert.equal(new Set(diary.sources[0].activityIds).size,2);assert.ok(diary.sources[0].activityIds.includes(one.activityId)&&diary.sources[0].activityIds.includes(two.activityId));
});
test('legacy archive migration retains text, version and requests and exposes one archive to linked QQ',async t=>{
 const f=await fixture(t);await f.activities.run({query:'资料',requestId:'source',sessionId:'s'});const written=await f.diary.write({requestId:'old-request',reflection:'保留感想'});
 const dir=join(f.options.dataDir,'diary'),file=join(dir,(await readdir(dir))[0]),old=JSON.parse(await readFile(file));const legacy=hash([f.options.instanceId,routeKey(f.route),senderKey(f.route)]);
 old.schema=1;old.scope=legacy;const legacyFile=join(dir,legacy+'-'+old.date+'.json');await writeFile(legacyFile,JSON.stringify(old));await unlink(file);
 const qq={channel:'qq',account:'20000002',sender:'10000001',conversation:'10000001',kind:'private'},options={...f.options,owners:[f.route,qq]};
 const shared=createDiary(options,qq,{activities:f.activities,now:f.now,compose:()=>{throw Error('must not regenerate');}});
 assert.equal(shared.read().message,written.message);assert.equal((await shared.write({requestId:'old-request',reflection:'保留感想'})).duplicate,true);assert.equal(shared.read().revision,1);
 const migrated=JSON.parse(await readFile(join(dir,(await readdir(dir))[0])));assert.equal(migrated.scope,ownerScope(options));assert.equal(migrated.requests['old-request'].state,'confirmed');await assert.rejects(access(legacyFile),{code:'ENOENT'});
 shared.remove();assert.equal(createDiary(options,f.route,{activities:f.activities,now:f.now}).read().state,'deleted');
 assert.throws(()=>createDiary(options,{...qq,sender:'99999999'},{activities:f.activities}),/主人/);
});
test('concurrent requests share one generation and deleting during generation prevents a late save',async t=>{
 const f=await fixture(t);await f.activities.run({query:'资料',requestId:'source',sessionId:'s'});let calls=0,release;
 const compose=()=>{calls++;return new Promise(r=>{release=r;});},diary=createDiary(f.options,f.route,{activities:f.activities,now:f.now,compose});
 const one=diary.write({requestId:'one'}),two=diary.write({requestId:'two'});await assert.rejects(diary.write({requestId:'revision',revise:true}),/并行/);assert.equal(calls,1);
 release({text:'实际原正文'});const results=await Promise.all([one,two]);assert.ok(results.every(r=>r.revision===1));assert.equal(calls,1);
 const pending=diary.write({requestId:'next',revise:true});diary.remove();release({text:'不能重新出现的内容'});assert.equal((await pending).state,'deleted');assert.equal(diary.read().state,'deleted');
});
test('unknown generation results stay held after restart until an explicit new manual revision',async t=>{
 const f=await fixture(t);await f.activities.run({query:'资料',requestId:'source',sessionId:'s'});let calls=0;
 const diary=createDiary(f.options,f.route,{activities:f.activities,now:f.now,compose:async()=>{calls++;throw Error('timeout');}});assert.equal((await diary.write({requestId:'uncertain'})).state,'uncertain');
 const resumed=createDiary(f.options,f.route,{activities:f.activities,now:f.now,compose:async()=>{calls++;return {text:'明确重新整理'};}});
 assert.equal((await resumed.write({requestId:'uncertain'})).state,'uncertain');assert.equal((await resumed.write({requestId:'another'})).state,'uncertain');assert.equal(calls,1);
 assert.equal((await resumed.write({requestId:'explicit',revise:true})).state,'completed');assert.equal(calls,2);
});
test('diary composition receives actual read content, attributed comments, summary and recorded reflection',async t=>{
 const f=await fixture(t),activities=createActivities(f.options,f.route,{now:f.now,api:{
  view:async()=>({bvid:'BV1xx411c7mD',title:'海洋资料',desc:'简介：深海探测计划'}),
  subtitle:async()=> 'SUBTITLE_CANARY：鲸落会滋养深海群落。',
  comments:async()=>[{name:'观众甲',text:'COMMENT_CANARY：我认为镜头很温柔。'}],
 }});
 const actual=await activities.run({link:'BV1xx411c7mD',requestId:'read-content',sessionId:'s'});
 activities.annotate(actual.activityId,{kind:'watch',text:'REFLECTION_CANARY：对小小生命多了一分牵挂。'});
 let received;const diary=createDiary(f.options,f.route,{activities,now:f.now,compose:async input=>{received=input;return {text:'看着鲸落滋养别的生命，我心里软了一点。'};}});
 assert.equal((await diary.write({requestId:'content'})).ok,true);
 const material=JSON.parse(received.sources[0].text);
 assert.match(JSON.stringify(material),/SUBTITLE_CANARY/);
 assert.equal(material.comments[0].name,'观众甲');assert.match(material.comments[0].text,/COMMENT_CANARY/);
 assert.match(material.summary,/鲸落会滋养深海群落/);assert.match(material.reflection,/REFLECTION_CANARY/);
 assert.equal(material.description,'简介：深海探测计划');assert.equal(received.sources[0].id,actual.activityId);
});
test('saved full subtitles do not become read material until the corresponding page has actually been returned',async t=>{
 const f=await fixture(t),info={bvid:'BV1xx411c7mD',cid:456,title:'长视频'},subtitleInfo=parseSubtitle({body:Array.from({length:101},(_,i)=>({from:i*4,to:i*4+3,content:i===100?'UNREAD_LAST_PAGE_CANARY':'已读片段'+i}))},{video:info,selected:{id:'1',language:'zh',trackType:'human'}});
 const activities=createActivities(f.options,f.route,{now:f.now,api:{view:async()=>info,subtitle:async()=>subtitleInfo,comments:async()=>[]}});
 const actual=await activities.run({link:info.bvid,requestId:'long',sessionId:'s'});let input;
 const diary=createDiary(f.options,f.route,{activities,now:f.now,compose:async value=>{input=value;return {text:'我想起读到的那一小段。'};}});
 const first=await diary.write({requestId:'partial'});assert.equal(first.ok,true);
 assert.doesNotMatch(JSON.stringify(input),/UNREAD_LAST_PAGE_CANARY/);
 let material=JSON.parse(input.sources[0].text);assert.equal(material.subtitle.completeRead,false);assert.equal(material.subtitle.sourceComplete,true);
 assert.equal(material.subtitle.pages[0].segments.length,100);assert.equal(material.subtitle.pages[0].reading.toMs,399000);
 const page=activities.readSubtitle(actual.activityId,{fromSeconds:400});assert.equal(page.segments[0].text,'UNREAD_LAST_PAGE_CANARY');
 const restarted=createActivities(f.options,f.route,{now:f.now});
 const revised=createDiary(f.options,f.route,{activities:restarted,now:f.now,compose:async value=>{input=value;return {text:'后来又读到了一段新的内容。'};}});
 await revised.write({requestId:'continued',revise:true});material=JSON.parse(input.sources[0].text);
 assert.match(JSON.stringify(material.subtitle),/UNREAD_LAST_PAGE_CANARY/);assert.equal(material.subtitle.pages[1].reading.fromMs,400000);
 assert.equal(revised.read().sources[0].materials[0].subtitle.snapshotVersion,page.snapshotVersion);
});
test('new diary display keeps natural source caveats and structured provenance without a fixed technical footer',async t=>{
 const f=await fixture(t);await f.activities.run({query:'无字幕资料',requestId:'metadata',sessionId:'s'});
 const diary=createDiary(f.options,f.route,{activities:f.activities,now:f.now,compose:async()=>({text:'只读到简介里的海洋故事，却也让我有些向往。'})});
 const entry=await diary.write({requestId:'natural'});
 assert.equal(entry.message,'2026-11-13 · 伙伴日记\n\n只读到简介里的海洋故事，却也让我有些向往。');
 assert.equal(entry.sources[0].coverage.subtitle,false);assert.equal(entry.sources[0].materials[0].version,1);
 assert.equal(entry.sources[0].url,'https://www.bilibili.com/video/BV1xx411c7mD');
});
test('diary material stays within owner, date, completion and legacy evidence boundaries without fetching',async t=>{
 const f=await fixture(t);await f.activities.run({query:'昨日',requestId:'yesterday',sessionId:'s'});
 f.setTime('2026-11-14T10:00:00Z');let release;
 const pending=createActivities(f.options,f.route,{now:f.now,reader:()=>new Promise(resolve=>{release=resolve;})});
 const running=pending.run({link:'BV1xx411c7mD',requestId:'running',sessionId:'s'});
 f.activities.importOriginalHistory([{kind:'watch',ok:true,bvid:'BV1xx411c7mD',title:'旧摘要',text:'LEGACY_SUMMARY_ONLY',at:f.now()}]);
 const metadata=await f.activities.run({query:'仅元数据',requestId:'metadata',sessionId:'s'});
 const directory=join(f.options.dataDir,'activities'),sourceFile=join(directory,metadata.activityId+'.json'),foreign=JSON.parse(await readFile(sourceFile));
 foreign.id='whalenest-activity-'+'f'.repeat(64);foreign.scope='foreign-owner';foreign.digest='FOREIGN_SOURCE_CANARY';await writeFile(join(directory,foreign.id+'.json'),JSON.stringify(foreign));
 const sources=f.diary.sources('2026-11-14');assert.equal(sources.length,2);assert.ok(sources.every(s=>s.ok));
 assert.doesNotMatch(JSON.stringify(sources),/FOREIGN_SOURCE_CANARY|昨日/);assert.ok(!sources.some(s=>s.activityId===foreign.id));
 const legacy=sources.find(s=>s.trigger==='legacy').material;assert.match(legacy.summary,/LEGACY_SUMMARY_ONLY/);assert.equal(legacy.subtitle.completeRead,false);assert.equal(legacy.subtitle.text,'');
 const meta=sources.find(s=>s.activityId===metadata.activityId).material;assert.equal(meta.subtitle.text,'');assert.equal(meta.description,'实际简介');
 release({ok:false});assert.equal((await running).state,'failed');assert.equal(f.diary.sources('2026-11-14').length,2);
 const noNetwork=createActivities(f.options,f.route,{now:f.now,api:new Proxy({},{get(){throw Error('must not fetch');}})});
 assert.equal(noNetwork.diarySources({date:'2026-11-14',limit:1}).length,1);assert.throws(()=>noNetwork.diarySources({date:'2026-11-14',limit:21}),/1..20/);
});
test('material read failures preserve the old diary and never reserve or redo generation',async t=>{
 const f=await fixture(t),info={bvid:'BV1xx411c7mD',title:'故障前真实资料'},subtitleInfo=parseSubtitle({body:[{from:0,to:3,content:'实际正文'}]},{video:info,selected:{id:'1',language:'zh',trackType:'human'}});
 const activities=createActivities(f.options,f.route,{now:f.now,api:{view:async()=>info,subtitle:async()=>subtitleInfo,comments:async()=>[]}});
 const source=await activities.run({link:info.bvid,requestId:'source',sessionId:'s'});let calls=0;
 const diary=createDiary(f.options,f.route,{activities,now:f.now,compose:async()=>{calls++;return {text:'保留的真实日记'};}}),original=await diary.write({requestId:'original'});
 await unlink(join(f.options.dataDir,'activities','subtitles',source.subtitleInfo.snapshotVersion+'.json'));
 await assert.rejects(diary.write({requestId:'failed-revision',revise:true}),/主人/);assert.deepEqual(diary.read(),original);assert.equal(calls,1);
 assert.equal((await diary.write({requestId:'original'})).duplicate,true);assert.equal(calls,1);
});
test('legacy diary bytes and publication receipts survive restart; richer private material stays out of both public projections',async t=>{
 const f=await fixture(t);await f.activities.run({query:'资料',requestId:'source',sessionId:'s'});await f.diary.write({requestId:'old'});
 const file=join(f.options.dataDir,'diary',(await readdir(join(f.options.dataDir,'diary')))[0]),old=JSON.parse(await readFile(file));
 old.body='旧日记原文';old.text='旧日记原文\n\n来源与实际读取范围：未取得字幕；未完整播放。';delete old.sources[0].materials;
 await writeFile(file,JSON.stringify(old));const original=await readFile(file,'utf8');
 const publisher=createDiaryPublisher(f.options,f.route,{diary:f.diary}),publicationFile=join(f.options.dataDir,'diary-publications.json'),publications=JSON.parse(await readFile(publicationFile));
 publications.records={old:{id:'old-receipt',platform:'clawchat',scope:ownerScope(f.options),date:'2026-11-13',revision:1,state:'confirmed',momentId:123,text:'原已发布正文'}};
 await writeFile(publicationFile,JSON.stringify(publications));const originalReceipts=JSON.stringify(publications.records);
 let calls=0;const diary=createDiary(f.options,f.route,{activities:f.activities,now:f.now,compose:async()=>{calls++;return {text:'PRIVATE_BODY_CANARY'};}});
 assert.equal(diary.read().message,old.text);await diary.write({requestId:'reuse'});assert.equal(calls,0);assert.equal(await readFile(file,'utf8'),original);
 const activity=f.activities.list()[0];f.activities.annotate(activity.activityId,{kind:'watch',text:'PRIVATE_MATERIAL_CANARY'});
 assert.equal((await diary.write({requestId:'revise',revise:true})).revision,2);assert.equal(calls,1);
 const p=createDiaryPublisher(f.options,f.route,{diary,getQzone:()=>({config:()=>({diary:{visibility:'friends'}}),connected:()=>false})}),cc=p.preview('2026-11-13'),qq=p.qq.preview('2026-11-13','self');
 assert.doesNotMatch(JSON.stringify([cc,qq]),/PRIVATE_BODY_CANARY|PRIVATE_MATERIAL_CANARY/);assert.equal(cc.audience,'owner');assert.equal(qq.visibility,'self');
 assert.equal((await p.publish(cc.date,cc.text)).state,'approval-required');assert.equal(JSON.stringify(JSON.parse(await readFile(publicationFile)).records),originalReceipts);
 assert.equal(publisher.preview('2026-11-13').revision,2);
});
test('diary material bounds visits and returned subtitle pages while keeping old snapshots conservative',async t=>{
 const f=await fixture(t),info={bvid:'BV1xx411c7mD',title:'有界素材'},subtitleInfo=parseSubtitle({body:Array.from({length:12},(_,i)=>({from:i*4,to:i*4+3,content:'第'+i+'段'}))},{video:info,selected:{id:'1',language:'zh',trackType:'human'}});
 const activities=createActivities(f.options,f.route,{now:f.now,api:{view:async()=>info,subtitle:async()=>subtitleInfo,comments:async()=>[]}});
 const actual=await activities.run({link:info.bvid,requestId:'bounded',sessionId:'s'});
 for(let i=0;i<10;i++)activities.readSubtitle(actual.activityId,{fromSeconds:i*4,toSeconds:i*4+3,limit:1});
 let material=activities.diarySources({date:'2026-11-13'})[0].material;
 assert.equal(material.subtitle.pages.length,8);assert.equal(material.subtitle.pages[0].reading.fromMs,8000);assert.equal(material.subtitle.completeRead,false);assert.equal(material.subtitle.projectionLimited,true);
 const file=join(f.options.dataDir,'activities',actual.activityId+'.json'),legacy=JSON.parse(await readFile(file));delete legacy.subtitleReads;delete legacy.digest;await writeFile(file,JSON.stringify(legacy));
 material=activities.diarySources({date:'2026-11-13'})[0].material;assert.deepEqual(material.subtitle.pages,[]);assert.equal(material.subtitle.completeRead,false);assert.match(material.summary,/第0段/);
 for(let i=0;i<21;i++)activities.recordRead({info,subtitle:'',digest:'已读摘要',comments:[],coverage:{}},{sessionId:'s',requestId:'visit-'+i});
 assert.equal(activities.diarySources({date:'2026-11-13'}).length,20);
});

test('Stage 2 US-004: companion_diary read-only queries default platform by current private channel while publish/unpublish still require explicit platform',async t=>{
 const f=await fixture(t);
 const qq={channel:'qq',account:'20000002',sender:'10000001',conversation:'10000001',kind:'private'};
 const options={...f.options,owners:[f.route,qq],clawchat:{...f.options.clawchat,delivery:{connectBin:'/bin/false',configPath:join(f.options.dataDir,'connect.json')}},qq:{enabled:true}};
 await f.activities.run({query:'今日海洋',requestId:'today',sessionId:'s'});
 const service=createCompanionService(options,f.route,{
  activities:f.activities,
  now:f.now,
  composeDiary:async()=>({text:'私人日记正文 PRIVATE_BODY_NEVER_LEAK'}),
  getQzone:()=>({config:()=>({enabled:true,dryRun:false,diary:{visibility:'friends'}}),connected:()=>true}),
  publisherRun:async()=>({stdout:JSON.stringify({status:'succeeded',result:{'moment.visibility':['owner'],'moment.publish':'allow','moment.delete':'allow',permission_windows:{}}})}),
  getRoute:sessionId=>sessionId==='qq-dm'?qq:f.route,
 });
 const diaryTool=service.tools().find(tool=>tool.name==='companion_diary');
 const makeSession=(id,kind='user')=>({
  id,
  seq:1,
  eventAt:i=>i===0
   ?{type:'user/message',data:{message:{id:'u-'+id,source:kind==='aurabot'?{kind:'aurabot',speaker:{role:'owner',chat:'private'}}:{kind:'user'}}}}
   :{type:'assistant/message',data:{message:{id:'a-'+id,content:[{type:'tool-call',id:'call-'+id}]}}},
 });
 const qqCtx={callId:'call-qq-dm',agent:{session:makeSession('qq-dm','aurabot')}};
 const ccCtx={callId:'call-cc-dm',agent:{session:makeSession('cc-dm','user')}};

 // Write diary first
 const written=await diaryTool.execute({action:'write',date:'2026-11-13'},ccCtx);
 assert.equal(written.ok,true);

 // QQ private chat omitting platform -> defaults to qq (QZone)
 const qqPreview=await diaryTool.execute({action:'publication_preview',date:'2026-11-13'},qqCtx);
 assert.equal(qqPreview.ok,true);
 assert.equal(qqPreview.platform,'qq');
 assert.equal(qqPreview.visibility,'friends');
 assert.doesNotMatch(qqPreview.text,/PRIVATE_BODY_NEVER_LEAK/);

 const qqPerms=await diaryTool.execute({action:'publication_permissions'},qqCtx);
 assert.equal(qqPerms.ok,true);
 assert.equal(qqPerms.platform,'qq');

 const qqStatus=await diaryTool.execute({action:'publication_status',date:'2026-11-13'},qqCtx);
 assert.equal(qqStatus.platform,'qq');
 assert.equal(qqStatus.state,'not-published');

 // ClawChat private chat omitting platform -> defaults to clawchat
 const ccPreview=await diaryTool.execute({action:'publication_preview',date:'2026-11-13'},ccCtx);
 assert.equal(ccPreview.ok,true);
 assert.equal(ccPreview.platform,undefined);
 assert.equal(ccPreview.audience,'owner');

 const ccPerms=await diaryTool.execute({action:'publication_permissions'},ccCtx);
 assert.equal(ccPerms.ok,true);
 assert.equal(ccPerms.platform,undefined);

 const ccStatus=await diaryTool.execute({action:'publication_status',date:'2026-11-13'},ccCtx);
 assert.equal(ccStatus.platform,undefined);
 assert.equal(ccStatus.state,'not-published');

 // Explicit platform still overrides channel default
 const explicitCCOnQQ=await diaryTool.execute({action:'publication_preview',platform:'clawchat',date:'2026-11-13'},qqCtx);
 assert.equal(explicitCCOnQQ.ok,true);
 assert.equal(explicitCCOnQQ.audience,'owner');
 const explicitQQOnCC=await diaryTool.execute({action:'publication_preview',platform:'qq',date:'2026-11-13'},ccCtx);
 assert.equal(explicitQQOnCC.ok,true);
 assert.equal(explicitQQOnCC.platform,'qq');

 // publish / unpublish omitting platform MUST still reject on BOTH channels
 const qqPub=await diaryTool.execute({action:'publish',date:'2026-11-13',approvedText:qqPreview.text,visibility:'friends'},qqCtx);
 assert.equal(qqPub.ok,false);
 assert.match(qqPub.message,/明确指定平台/);
 const qqUnpub=await diaryTool.execute({action:'unpublish',date:'2026-11-13'},qqCtx);
 assert.equal(qqUnpub.ok,false);
 assert.match(qqUnpub.message,/明确指定平台/);
 const ccPub=await diaryTool.execute({action:'publish',date:'2026-11-13',approvedText:ccPreview.text},ccCtx);
 assert.equal(ccPub.ok,false);
 assert.match(ccPub.message,/明确指定平台/);
 const ccUnpub=await diaryTool.execute({action:'unpublish',date:'2026-11-13'},ccCtx);
 assert.equal(ccUnpub.ok,false);
 assert.match(ccUnpub.message,/明确指定平台/);
});
