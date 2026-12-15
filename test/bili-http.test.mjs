import test from 'node:test';
import assert from 'node:assert/strict';
import {createBiliHttp,parseBiliJson} from '../src/bili-http.mjs';

const cookie='SESSDATA=TEST_SESSION; bili_jct=TEST_CSRF; buvid3=TEST_BUVID';
function fixture(handler,{readOnly=false}={}){const calls=[];const api=createBiliHttp({getCookie:()=>cookie,deviceId:'fixed-test-device',now:()=>1700000000000,fetchImpl:async(input,options)=>{const url=new URL(input);calls.push({url,options,method:options.method});if(readOnly)assert.equal(options.method,'GET','inbox must never perform an account write');if(url.pathname.endsWith('/nav'))return Response.json({code:0,data:{isLogin:true,mid:123,uname:'test',wbi_img:{img_url:'https://i0.hdslb.com/'+('a'.repeat(32))+'.png',sub_url:'https://i0.hdslb.com/'+('b'.repeat(32))+'.png'}}});return handler(url,options);}});return {api,calls};}
test('comment cursors and subtitle coverage remain explicit; API errors are not empty results',async()=>{const f=fixture(url=>{if(url.pathname.endsWith('/main')){assert.equal(JSON.parse(url.searchParams.get('pagination_str')).offset,'CURSOR_2');assert.ok(url.searchParams.get('w_rid'));return Response.json({code:0,data:{replies:[{rpid:1,member:{uname:'作者'},content:{message:'事实'}}],cursor:{pagination_reply:{next_offset:'CURSOR_3'},is_end:false}}});}return Response.json({code:0,data:{subtitle:{subtitles:[]}}});});
 const page=await f.api.comments(123,{cursor:'CURSOR_2'});assert.equal(page.items[0].text,'事实');assert.equal(page.nextCursor,'CURSOR_3');assert.equal((await f.api.subtitle({bvid:'BV1xx411c7mD',cid:456})).state,'unverified');
 const denied=fixture(()=>Response.json({code:-101,message:'login'}));await assert.rejects(denied.api.comments(123),e=>e.code===-101);
});
test('Bili DM uses signed sender/receiver/device and preserves unsafe integer receipts',async()=>{assert.equal(parseBiliJson('{"id":9223372036854775807}').id,'9223372036854775807');const f=fixture((url,options)=>{assert.equal(url.host,'api.vc.bilibili.com');assert.equal(url.searchParams.get('w_dev_id'),'fixed-test-device');assert.equal(url.searchParams.get('w_sender_uid'),'123');const body=new URLSearchParams(options.body);assert.equal(body.get('msg[dev_id]'),'fixed-test-device');assert.equal(JSON.parse(body.get('msg[content]')).content,'你好');assert.equal(body.get('csrf'),'TEST_CSRF');return new Response('{"code":0,"data":{"msg_key":9223372036854775807}}');});
 assert.equal((await f.api.sendMessage('456','你好',{sender:'123'})).messageKey,'9223372036854775807');const missing=fixture(()=>Response.json({code:0,data:{msg_seqno:1}}));await assert.rejects(missing.api.sendMessage('456','你好',{sender:'123'}),/回执/);
});
test('coin fields, triple result and partial like/fav failure are handled without a false all-success',async()=>{const f=fixture((url,options)=>{if(url.pathname.endsWith('/add')){const body=new URLSearchParams(options.body);assert.equal(body.get('multiply'),'2');assert.equal(body.get('select_like'),'0');assert.equal(body.has('like'),false);return Response.json({code:0,data:{}});}return Response.json({code:0,data:{like:true,coin:true,fav:true,multiply:1}});});assert.equal((await f.api.interact(123,{mode:'coin',coins:2})).coins,2);assert.equal((await f.api.interact(123,{mode:'triple'})).multiply,1);
 const partial=fixture(url=>url.pathname.endsWith('/like')?Response.json({code:0,data:{}}):Response.json({code:-403,data:{}}));await assert.rejects(partial.api.interact(123,{mode:'like_fav',uid:'123'}),e=>!e.definitelyNotApplied);
});
test('dynamic upload, precheck and publish are separate and require a real publication ID',async()=>{const f=fixture((url,options)=>{if(url.pathname.endsWith('/upload_bfs')){assert.equal(options.body.get('biz'),'dyn');assert.equal(options.body.get('category'),'daily');assert.ok(options.body.get('file_up') instanceof Blob);return Response.json({code:0,data:{image_url:'https://i0.hdslb.com/image.png',image_width:10,image_height:20}});}if(url.pathname.endsWith('/submit_check'))return Response.json({code:0,data:{}});assert.equal(JSON.parse(options.body).dyn_req.scene,2);return new Response('{"code":0,"data":{"dyn_id":9223372036854775807}}');});
 const image=await f.api.uploadImage(Buffer.from('fixture'));assert.equal(image.img_size,7/1024);const receipt=await f.api.sendDynamic('正文',{pictures:[image]});assert.equal(receipt.dynamicId,'9223372036854775807');assert.ok(f.calls.find(c=>c.url.pathname.endsWith('/submit_check')));
 const missing=fixture(()=>Response.json({code:0,data:{}}));await assert.rejects(missing.api.sendDynamic('正文'),/发布ID/);
});
test('scheduled dynamics use the current create API and are never reported as already published',async()=>{const scheduledAt=1700000000+600;const f=fixture((url,options)=>{if(url.pathname.endsWith('/submit_check'))return Response.json({code:0,data:{}});assert.ok(url.pathname.endsWith('/create/dyn'));assert.equal(JSON.parse(options.body).dyn_req.option.timer_pub_time,scheduledAt);return Response.json({code:0,data:{dyn_id_str:'9223372036854775807'}});});
 const result=await f.api.sendDynamic('预约的内容',{scheduleTime:scheduledAt});assert.equal(result.publicationState,'scheduled');assert.equal(result.draftId,'9223372036854775807');assert.equal(result.dynamicId,undefined);const calls=f.calls.length;await assert.rejects(f.api.sendDynamic('不足5分钟',{scheduleTime:1700000000+300}),/5分钟/);assert.equal(f.calls.length,calls);
});
test('a dynamic topic is loaded from platform metadata, rather than guessed from its numeric ID',async()=>{const f=fixture((url,options)=>{if(url.pathname.endsWith('/details/top')){assert.equal(url.searchParams.get('topic_id'),'42');assert.equal(url.searchParams.get('source'),'Web');return Response.json({code:0,data:{top_details:{topic_item:{id:42,name:'真实话题'}}}});}if(url.pathname.endsWith('/submit_check'))return Response.json({code:0,data:{}});assert.deepEqual(JSON.parse(options.body).dyn_req.topic,{id:42,name:'真实话题',from_source:'dyn.web.detail',from_topic_id:42});return Response.json({code:0,data:{dyn_id_str:'12345'}});});
 const topic=await f.api.topic(42);assert.equal((await f.api.sendDynamic('明确的正文',{topic})).publicationState,'published');const missing=fixture(()=>Response.json({code:0,data:{top_details:{}}}));await assert.rejects(missing.api.topic(42),/真实话题/);assert.ok(missing.calls.every(c=>c.options.method==='GET'));
});
test('sorted search preserves the original 50-result limit with bounded real API pagination',async()=>{const f=fixture(url=>{assert.equal(url.searchParams.get('order'),'pubdate');const page=Number(url.searchParams.get('page'));return Response.json({code:0,data:{result:Array.from({length:20},(_,n)=>({bvid:'BV'+String((page-1)*20+n).padStart(10,'0'),title:'<em>实际</em>标题',author:'作者',play:10,pubdate:1700000000}))}});});
 const rows=await f.api.search('鲸鱼',{limit:50,order:'pubdate'});assert.equal(rows.length,50);assert.equal(rows[0].title,'实际标题');assert.equal(f.calls.filter(c=>c.url.pathname.endsWith('/search/type')).length,3);await assert.rejects(f.api.search('鲸鱼',{limit:51}),/搜索数量/);
});
test('anonymous search never transmits owner SESSDATA or bili_jct cookies',async()=>{
 const f=fixture(url=>{
  if(url.pathname.endsWith('/spi'))return Response.json({code:0,data:{b_3:'anon-buvid'}});
  return Response.json({code:0,data:{result:[{bvid:'BV1xx411c7mD',aid:123,title:'<em>公开</em>视频',author:'UP主',play:99,pubdate:1700000000}]}});
 });
 const rows=await f.api.search('猫猫',{limit:5,anonymous:true});
 assert.equal(rows.length,1);
 assert.equal(rows[0].bvid,'BV1xx411c7mD');
 assert.ok(f.calls.length>=2);
 for(const call of f.calls){
  const sentCookie=String(call.options?.headers?.cookie??'');
  assert.ok(!sentCookie.includes('SESSDATA'),'anonymous search must not send SESSDATA: '+sentCookie);
  assert.ok(!sentCookie.includes('bili_jct'),'anonymous search must not send bili_jct: '+sentCookie);
 }
});

const inboxFixture=handler=>fixture(handler,{readOnly:true});
const session={talker_id:'456',session_type:1,system_msg_type:0,session_ts:'9223372036854775807',max_seqno:'200',unread_count:2,account_info:{name:'合成来信人'}};
const message=(seq,sender='456',extra={})=>({msg_key:String(seq),msg_seqno:String(seq),sender_uid:sender,receiver_type:1,receiver_id:sender==='123'?'456':'123',msg_type:1,msg_status:0,timestamp:1794704400,content:JSON.stringify({content:'合成私信'}),...extra});
test('first-party inbox shapes, signed GETs, incoming direction and full-size IDs are preserved',async()=>{const f=inboxFixture(url=>{
 if(url.pathname.endsWith('/get_sessions')){assert.equal(url.host,'api.vc.bilibili.com');assert.ok(url.searchParams.get('w_rid'));assert.equal(url.searchParams.get('sort_rule'),'2');return Response.json({code:0,data:{session_list:[session,{...session,talker_id:'789',system_msg_type:1}],has_more:0}});}
 if(url.pathname.endsWith('/fetch_session_msgs')){assert.equal(url.searchParams.get('sender_device_id'),'1');return new Response('{"code":0,"data":{"max_seqno":"200","min_seqno":"1","has_more":0,"messages":'+JSON.stringify([message(1),message(2,'123'),message(3,'456',{receiver_id:'999'}),message(4,'456',{msg_status:1}),message(5,'456',{msg_type:2})]).replace('"msg_key":"1"','"msg_key":9223372036854775807')+'}}');}
 const kind=url.pathname.split('/').at(-1);return Response.json({code:0,data:{cursor:{is_end:true,id:23,time:1794704400},last_view_at:0,items:[{id:23,user:{mid:456,nickname:'来信人'},[kind+'_time']:1794704400,item:{business:'评论',source_id:999,subject_id:123,root_id:999,source_content:'实际回复',uri:'https://www.bilibili.com/video/BV1xx411c7mD'}}]}});
 });const result=await f.api.inbox({uid:'123'});assert.equal(result.streams.dm.items.length,2);assert.equal(result.streams.dm.items[0].id,'9223372036854775807');assert.equal(result.streams.dm.items[1].text,'[图片消息]');assert.equal(result.streams.at.items[0].id,'23');assert.equal(result.streams.reply.items[0].source.sourceId,'999');assert.equal(result.streams.at.items[0].unread,true);assert.ok(f.calls.every(c=>c.method==='GET'&&!c.url.pathname.includes('update_ack')));
});
test('login errors and malformed streams remain partial failures, never successful empty baselines',async()=>{const f=inboxFixture(url=>{if(url.pathname.endsWith('/get_sessions'))return Response.json({code:0,data:{}});if(url.pathname.endsWith('/at'))return Response.json({code:-101,data:{}});return Response.json({code:0,data:{items:[],cursor:{is_end:true}}});});const result=await f.api.inbox({uid:'123'});assert.equal(result.streams.dm.fetched,false);assert.equal(result.streams.dm.partial,true);assert.equal(result.streams.at.error.code,-101);assert.equal(result.streams.reply.fetched,true);
});
test('bounded DM pagination resumes beyond own outgoing messages without advancing an unfinished cursor',async()=>{const f=inboxFixture(url=>{if(url.pathname.endsWith('/get_sessions'))return Response.json({code:0,data:{session_list:[session],has_more:0}});
 const end=Number(url.searchParams.get('end_seqno')??201);if(end===141)return Response.json({code:0,data:{messages:[message(140)],has_more:0,max_seqno:'140',min_seqno:'140'}});
 const rows=Array.from({length:20},(_,n)=>message(end-1-n,'123'));return Response.json({code:0,data:{messages:rows,has_more:1,max_seqno:String(end-1),min_seqno:String(end-20)}});
 });const first=await f.api.inbox({uid:'123',at:false,cursors:{dm:{sessions:{456:{maxSeqno:'10'}}}}});assert.equal(first.streams.dm.partial,true);assert.equal(first.streams.dm.cursor.sessions['456'].maxSeqno,'10');assert.equal(first.streams.dm.cursor.sessions['456'].nextEndSeqno,'141');
 const next=await f.api.inbox({uid:'123',at:false,cursors:{dm:first.streams.dm.cursor}});assert.equal(next.streams.dm.items[0].seq,'140');assert.equal(next.streams.dm.cursor.sessions['456'].maxSeqno,'200');assert.equal(next.streams.dm.partial,false);
});
