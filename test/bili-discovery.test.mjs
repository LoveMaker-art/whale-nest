import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createActivities} from '../src/activities.mjs';
import {createBiliDiscovery} from '../src/bili-discovery.mjs';
import {createBili} from '../src/aurabot-bili.generated.mjs';

function fixture(t){
 const dataDir=mkdtempSync(join(tmpdir(),'whalenest-discovery-'));t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
 const route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'dm'};
 const options={instanceId:'discovery',dataDir,owners:[route],activities:{enabled:true}};
 let at=Date.parse('2026-11-29T01:00:00Z');
 const activities=()=>createActivities(options,route,{now:()=>at});
 const jobs=[],inputs=[],facts=[],settings={interests:['音乐','美食','有趣的日常']};
 const discovery=()=>createBiliDiscovery({activities:activities(),policy:{status:()=>({settings,jobs})},
  memory:()=>({ownerId:'1',items:facts}),ownerInputs:()=>inputs});
 function read(bvid,title,query,topic,jobId){return activities().recordRead({info:{bvid,title},digest:title,comments:[],coverage:{}},
  {sessionId:'bili',requestId:jobId,trigger:'automatic',jobId,query,discovery:{topic}});}
 return {discovery,activities,jobs,inputs,facts,settings,read,next:()=>at+=86400000};
}
test('automatic planner uses real owner evidence without inherited rice examples or invented feedback',async t=>{
 const f=fixture(t);f.inputs.push({id:'owner-1',at:1,text:'最近想看天文科普，不想再看美食视频了'});
 f.facts.push({about:'1',source:'manual',text:'主人喜欢天文科普'},
  {about:'2',text:'别人喜欢白米饭'}, {about:'1',source:'event',text:'她今天刷了白米饭视频'});
 let prompt,calls=0;const d=f.discovery();
 const keys=await d.keywords(async p=>{prompt=p;calls++;return '[{"keyword":"天文 星系","topic":"天文","mode":"familiar"},{"keyword":"吉他 演奏","topic":"音乐","mode":"familiar"},{"keyword":"深海 科普","topic":"海洋","mode":"explore"}]';});
 assert.equal(calls,1);assert.ok(prompt.includes('主人喜欢天文科普'));assert.ok(prompt.includes('不想再看美食视频'));
 assert.ok(!prompt.includes('白米饭'));assert.match(prompt,/未回复不代表不喜欢/);assert.match(prompt,/探索/);
 assert.deepEqual(keys,['天文 星系','吉他 演奏','深海 科普']);
 assert.equal(d.select(keys.map((kw,i)=>({kw,bvid:'BV000000000'+i})),1)[0].kw,'天文 星系');
});
test('topic and video history survive restart, rotate a repeated first choice and periodically allow exploration',async t=>{
 const f=fixture(t),plan='[{"keyword":"吉他 演奏","topic":"音乐","mode":"familiar"},{"keyword":"日常 趣事","topic":"日常","mode":"familiar"},{"keyword":"深海 科普","topic":"海洋","mode":"explore"}]';
 let d=f.discovery();await d.keywords(async()=>plan);
 assert.equal(d.select([{kw:'吉他 演奏',bvid:'BV0000000000'},{kw:'日常 趣事',bvid:'BV0000000001'}],1)[0].kw,'吉他 演奏');
 const first=f.read('BV0000000000','吉他现场','吉他 演奏','音乐','browse1');f.next();
 d=f.discovery();await d.keywords(async()=>plan);
 assert.equal(d.select([{kw:'吉他 演奏',bvid:'BV0000000000'},{kw:'吉他 演奏',bvid:'BV0000000002'},{kw:'日常 趣事',bvid:'BV0000000001'},{kw:'深海 科普',bvid:'BV0000000003'}],1)[0].kw,'日常 趣事');
 f.read('BV0000000001','生活趣事','日常 趣事','日常','browse2');f.next();f.read('BV0000000002','另一场演奏','吉他 演奏','音乐','browse3');
 d=f.discovery();await d.keywords(async()=>plan);
 assert.equal(d.select([{kw:'吉他 演奏',bvid:'BV0000000004'},{kw:'深海 科普',bvid:'BV0000000003'}],1)[0].kw,'深海 科普');
 assert.equal(f.activities().get(first.activityId).query,'吉他 演奏');
});
test('confirmed, queued and uncertain shares are not offered again by contact; manual context and follow-up stay available',t=>{
 const f=fixture(t);f.read('BV1bmnm6MEtG','他只点了白米饭','白米饭 懒人做法','美食','browse1');
 for(const state of ['awaiting-delivery','confirmed','uncertain']){
  f.jobs.splice(0,10,{id:'browse1',kind:'browse',state,reply:'刷到《他只点了白米饭》\nhttps://www.bilibili.com/video/BV1bmnm6MEtG'});
  const d=f.discovery();assert.match(d.contactPrompt('想说点什么'),/他只点了白米饭/);
  assert.equal(d.contactText('刚刷到《他只点了白米饭》，主人今天吃了没？'),'[沉默]');
  assert.equal(d.contactText('在窗边发了会儿呆，主人在忙什么呀？'),'在窗边发了会儿呆，主人在忙什么呀？');
 }
 assert.match(f.activities().context(),/他只点了白米饭/,'Normal owner follow-up retains the real experience');
 f.jobs[0].state='failed';assert.equal(f.discovery().contactText('刚刷到《他只点了白米饭》'),'刚刷到《他只点了白米饭》');
});
test('empty interests and malformed planning do not fall back to canned topics or another model call',async t=>{
 const f=fixture(t);f.settings.interests=[];let calls=0;
 await assert.rejects(f.discovery().keywords(async()=>{calls++;return '[]';}),/话题/);assert.equal(calls,0);
 f.settings.interests=['美食'];await assert.rejects(f.discovery().keywords(async()=>{calls++;return '无效内容';}),/选题/);assert.equal(calls,1);
 f.inputs.push({id:'rice',text:'我喜欢白米饭做法，之后也给我看看'});
 const d=f.discovery();assert.deepEqual(await d.keywords(async p=>{assert.ok(p.includes('喜欢白米饭'));return '["白米饭 做法"]';}),['白米饭 做法']);
});
test('the actual automatic browse path uses the adaptive planner rather than group defaults and records the selected topic',async t=>{
 const f=fixture(t),d=f.discovery(),prompts=[],reads=[],queries=[];
 const bili=createBili({getConfig:()=>({ownerQQ:'1',group:{interests:['白米饭','猫']},bili:{enabled:true,keywords:['音乐'],perRun:1,minViews:0}}),
  log:{debug(){},warn(){},info(){}},memory:{list:()=>[],recentEvents:()=>[],addEvent(){}},
  loadState:()=>({day:'',seen:[],history:[]}),saveState(){},
  discoverKeywords:think=>d.keywords(think),selectVideos:(pool,n)=>d.select(pool,n),onRead:r=>reads.push(r),
  hub:{runSystemTurn:async(_n,_t,p)=>{prompts.push(p);return p.includes('给这轮B站')?'[{"keyword":"吉他演奏","topic":"音乐","mode":"familiar"}]':'[]';}},
  api:{search:async q=>{queries.push(q);return [{bvid:'BV0000000000',title:'真实演奏',kw:q}];},view:async()=>({bvid:'BV0000000000',title:'真实演奏'}),subtitle:async()=>'',comments:async()=>[]}});
 assert.equal((await bili.run()).ok,true);assert.ok(!prompts[0].includes('白米饭'));
 assert.deepEqual(queries,['吉他演奏']);assert.equal(reads[0].query,'吉他演奏');
});
test('contactText excludes the current awaiting-delivery job from self-dedup while still blocking repeats from another job',t=>{
 const f=fixture(t);
 const msg='主人今天忙不忙呀，刚想起昨天聊的事想找你说两句';
 f.jobs.push({id:'contact-self',kind:'contact',state:'awaiting-delivery',reply:msg});
 const d=f.discovery();
 assert.equal(d.contactText(msg,{excludeJobId:'contact-self'}),msg);
 assert.equal(d.contactText(msg,{excludeJobId:'contact-next'}),'[沉默]');
});

test('Stage 1 US-001: prepareContactPrompt emits QQ-specific no-URL call invite hint when QQ is proactive target and ClawChat call is ready',t=>{
 const f=fixture(t);
 const qqRoute={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const qqDiscovery=createBiliDiscovery({
  activities:f.activities(),
  policy:{status:()=>({settings:{...f.settings,proactivePlatform:'qq'},jobs:f.jobs}),target:()=>({ok:true,route:qqRoute})},
  memory:()=>({ownerId:'1',items:[]}),
  ownerInputs:()=>[],
  canInviteCall:()=>true,
 });
 const qqPrompt=qqDiscovery.prepareContactPrompt('想找对方聊聊').prompt;
 assert.match(qqPrompt,/\[约电话:/);
 assert.match(qqPrompt,/ClawChat/);
 assert.match(qqPrompt,/严禁.*链接|8897/);
 assert.doesNotMatch(qqPrompt,/在消息末尾附上可点击的通话卡片/);

 const degraded=createBiliDiscovery({
  activities:f.activities(),
  policy:{status:()=>({settings:{...f.settings,proactivePlatform:'qq'},jobs:f.jobs}),target:()=>({ok:true,route:qqRoute})},
  memory:()=>({ownerId:'1',items:[]}),
  ownerInputs:()=>[],
  canInviteCall:()=>false,
 });
 assert.doesNotMatch(degraded.prepareContactPrompt('想找对方聊聊').prompt,/\[约电话:/);
});
