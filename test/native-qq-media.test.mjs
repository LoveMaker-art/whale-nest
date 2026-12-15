import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {bootBridge} from './bridge-helper.mjs';
import {createServer} from 'node:http';
import {linkedFixture,until,call} from './native-qq-helper.mjs';
import {readBridgeHistory} from '../src/bridge-history.mjs';
import {createStickers} from '../src/stickers.mjs';

test('native QQ and ClawChat use original voice, shared tone/settings and platform ASR without local or QQ STT fallback',{timeout:90000},async t=>{
 const wav=await readFile(new URL('./fixtures/media/audio.wav',import.meta.url)),requests=[];
 const server=createServer(async(req,res)=>{let body='';for await(const c of req)body+=c.toString();requests.push({path:req.url,body});
  if(req.url.endsWith('/transcriptions')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({text:'QQ_PLATFORM_ASR_VERIFIED 请用文字回复'}));}
  else{res.writeHead(200,{'content-type':'audio/wav'});res.end(wav);}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const {mock,directory,bridge}=await linkedFixture(t,{voiceServer:'http://127.0.0.1:'+server.address().port+'/v1'});
 const cc='shared-voice-cc';await bridge.request('create',{sessionId:cc,whalenestChatId:'dm-alice',cwd:directory.root,model:directory.options.model});
 await bridge.turn(cc,'set-voice',call('companion_voice',{action:'update',voice:'shared-fixture-voice'}));
 await bridge.turn(cc,'default-text',call('companion_expression',{action:'update',patch:{voiceEnabled:false}}));
 const push=(id,message)=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message,sender:{user_id:10000001,nickname:'主人'}});
 const sent=()=>mock.calls.filter(c=>c.action==='send_private_msg');
 await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 push(8201,[{type:'text',data:{text:'请用语音回复。'}}]);
 await until(()=>sent().some(c=>c.params.message.some(s=>s.type==='record')));
 const tts=requests.filter(r=>r.path.endsWith('/speech'));assert.equal(tts.length,2);assert.ok(tts.every(r=>JSON.parse(r.body).voice==='shared-fixture-voice'));
 assert.match(sent().find(c=>c.params.message.some(s=>s.type==='record')).params.message[0].data.file,/^base64:\/\//,'Gateway receives bytes, not a cloud-only file path');
 const speechFile=join(directory.root,'qq-record.wav');await writeFile(speechFile,wav);await bridge.control('setQQRecord',{filePath:speechFile});
 const before=sent().length;push(8202,[{type:'record',data:{file:'voice.silk'}}]);await until(()=>sent().length>before);
 assert.equal(requests.filter(r=>r.path.endsWith('/transcriptions')).length,1);assert.ok(!mock.calls.some(c=>c.action==='fetch_ptt_text'),'No second QQ ASR backend');
 const trace=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 assert.ok(trace.some(r=>r.messages.some(m=>m.source?.kind==='aurabot'&&JSON.stringify(m.content).includes('QQ_PLATFORM_ASR_VERIFIED'))));
 assert.equal(requests.filter(r=>r.path.endsWith('/speech')).length,2,'Default text and explicit text do not auto speak');
 const beforeManage=sent().length;push(8203,[{type:'text',data:{text:call('companion_voice',{action:'status'})}}]);await until(()=>sent().length>beforeManage);
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.settings.voiceEnabled,false);
 const native=await bridge.control('nativeState');assert.equal(native.modules.filter(n=>n==='voice').length,1);
});

test('original QQ sticker aliases and ClawChat share one store, explicit collection and ACKs without QQ favorites or auto duplicates',{timeout:90000},async t=>{
 const {mock,directory,bridge,data}=await linkedFixture(t,{expressions:true});
 const cc='shared-stickers-cc';await bridge.request('create',{sessionId:cc,whalenestChatId:'dm-alice',cwd:directory.root,model:directory.options.model});
 const gif=await readFile(new URL('./fixtures/media/animation.gif',import.meta.url)),sent=()=>mock.calls.filter(c=>c.action==='send_private_msg');
 const push=(id,text,pics=[])=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text}},...pics],sender:{user_id:10000001,nickname:'主人'}});
 await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 push(8301,'看这张图',[{type:'image',data:{file:'base64://'+gif.toString('base64'),sub_type:1}}]);await until(()=>sent().length===1);
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.stickerCount,1,'Ordinary image is not collected');
 let n=sent().length;push(8303,'把刚才那张留着斗图。'+call('qq_collect_sticker',{index:1,name:'共享QQ动图',tags:['不随机']}));await until(()=>sent().length>n);
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.stickerCount,2,'Natural owner QQ collection works with collect=false');
 n=sent().length;push(8313,'请收录刚才这张图片为表情。'+call('qq_save_sticker',{name:'另一个名字'}));await until(()=>sent().length>n);
 const workspaceGif=join(directory.root,'explicit-sticker.gif');await writeFile(workspaceGif,gif);
 n=sent().length;push(8314,'请收录这张图片 '+workspaceGif+'。'+call('qq_add_sticker',{source:workspaceGif,name:'同一张图'}));await until(()=>sent().length>n);
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.stickerCount,2,'Original add/save aliases use the same MD5 dedup');
 n=sent().length;push(8304,'请把共享QQ动图改名为双端动图。'+call('qq_edit_sticker',{sticker:'共享QQ动图',new_name:'双端动图'}));await until(()=>sent().length>n);
 await bridge.turn(cc,'cc-list-sticker',call('companion_stickers',{action:'list'}));
 let trace=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.ok(JSON.stringify(trace.at(-1)).includes('双端动图'));
 await bridge.turn(cc,'cc-send-sticker','请发双端动图表情。'+call('companion_stickers',{action:'send',query:'双端动图'}));
 const delivered=(await readFile(join(directory.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(delivered.length,1);assert.equal(delivered[0].tool,'clawchat_send_image');assert.equal(delivered[0].input.expectedKind,undefined);assert.match(delivered[0].input.path,/\.gif$/);
 await bridge.control('expressionConfigure',{stickerChance:1,voiceChance:0});
 const imageCount=()=>sent().filter(c=>c.params.message.some(s=>s.type==='image')).length;
 const priorImages=imageCount();n=sent().length;push(8305,'请发表情双端动图。'+call('companion_stickers',{action:'send',query:'双端动图'}));await until(()=>sent().length>=n+2);
 assert.equal(imageCount(),priorImages+1,'One manual sticker, no second random sticker');
 n=sent().length;push(8317,'请给大肥鱼开心增加庆祝标签。'+call('qq_edit_sticker',{sticker:'大肥鱼开心',tags:['庆祝']}));await until(()=>sent().length>n);
 n=sent().length;push(8318,'我拿到 offer 了！STICKER_FIXTURE_CELEBRATE');await until(()=>sent().length>=n+2);
 assert.equal(sent()[n].params.message[0].type,'text');
 assert.equal(sent()[n+1].params.message[0].type,'image');
 assert.doesNotMatch(JSON.stringify(sent().slice(n)),/whalenest-sticker/);
 n=sent().length;push(8319,'我一点也不开心 STICKER_FIXTURE_COMFORT');await until(()=>sent().length===n+1);
 assert.equal(sent()[n].params.message[0].type,'text');
 await bridge.control('expressionConfigure',{stickerChance:0});
 n=sent().length;push(8306,'请删除双端动图表情。'+call('qq_edit_sticker',{sticker:'双端动图',delete:true}));await until(()=>sent().length>n);
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.stickerCount,1);
 assert.ok(!mock.calls.some(c=>['add_custom_face','modify_custom_face','delete_custom_face','fetch_custom_face'].includes(c.action)),'Shared CRUD does not touch QQ favorites');
 n=sent().length;push(8316,'把我常用的那些收藏拉过来。'+call('qq_import_qq_stickers',{}));await until(()=>sent().length>n);assert.equal(mock.calls.filter(c=>c.action==='fetch_custom_face').length,1,'Owner QQ-only import remains native without keyword regexes');
 const nativeConfig=JSON.parse(await readFile(join(data,'config.json'),'utf8'));assert.equal(nativeConfig.stickers.collect,false);assert.equal(nativeConfig.stickers.caption,false);
});

test('QQ quotes admit only same-conversation text and images',{timeout:90000},async t=>{
 const {mock,directory,bridge}=await linkedFixture(t,{loginDelayMs:0});
 const owner=10000001,bot=20000002,group=30000001;
 await bridge.control('nativeConfigure',{allow:{private:[],groups:[String(group)]}});
 const png=await readFile(new URL('./fixtures/media/image.png',import.meta.url));
 const text=value=>({type:'text',data:{text:value}});
 const image={type:'image',data:{file:'base64://'+png.toString('base64')}};
 const samples=[
  {route:'private',source:{message_type:'private',sender:{user_id:owner}},allowed:true},
  {route:'private',source:{message_type:'private',sender:{user_id:bot},target_id:owner},allowed:true},
  {route:'group',source:{message_type:'group',group_id:group,sender:{user_id:owner}},allowed:true},
  {route:'private',source:{message_type:'private',sender:{user_id:bot},target_id:10000008},allowed:false},
  {route:'group',source:{message_type:'group',group_id:30000002,sender:{user_id:owner}},allowed:false},
  {route:'private',source:{message_type:'private',sender:{user_id:bot}},allowed:false},
  {route:'private',source:{message_type:'private',sender:{user_id:bot},target_id:owner},
   allowed:true,attachment:true,history:{}},
  {route:'private',source:{message_type:'private',sender:{user_id:bot},target_id:owner},
   allowed:true,attachment:false,history:{message_type:'private',target_id:10000008}},
 ];
 mock.state.messages=Object.fromEntries(samples.map(({source,history},index)=>[8500+index,{
  ...source,message_id:8500+index,message:[text('QUOTE_CONTENT_'+index),history?{type:'image',data:{file:'picture.png'}}:image],
 }]));
 await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 const log=join(directory.root,'trace.jsonl');
 for(const [index,{route,allowed,attachment=allowed,history}] of samples.entries()){
  const input='QUOTE_CHECK_'+index;
  mock.state.history=history?[{...history,message_id:8500+index,sender:{user_id:bot},message:[text('QUOTE_CONTENT_'+index),image]}]:[];
  const message=[{type:'reply',data:{id:String(8500+index)}},text(input)];
  if(route==='group')message.unshift({type:'at',data:{qq:String(bot)}});
  mock.push({post_type:'message',message_type:route,self_id:bot,user_id:owner,
   ...(route==='group'?{group_id:group}:{sub_type:'friend'}),
   message_id:8600+index,time:Math.floor(Date.now()/1000),message,sender:{user_id:owner,nickname:'主人'}});
  const turn=await until(async()=>{
   const raw=await readFile(log,'utf8').catch(()=> '');
   return raw.trim().split('\n').filter(Boolean).map(JSON.parse).flatMap(row=>row.messages)
    .findLast(m=>m.role==='user'&&m.source?.kind==='aurabot'&&JSON.stringify(m.content).includes(input));
  });
  assert.equal(JSON.stringify(turn.content).includes('QUOTE_CONTENT_'+index),allowed,'Quote text must follow conversation scope');
  assert.equal(turn.content.some(part=>part.type==='image'),attachment,'Quote media must follow conversation scope');
 }
});

test('original QQ imagegen and ClawChat draw/edit share one generator and gallery; saved artifacts survive sends and restart',{timeout:90000},async t=>{
 const png=await readFile(new URL('./fixtures/media/image.png',import.meta.url)),posts=[],downloads=[];let url,traceFile;
 const server=createServer(async(req,res)=>{if(req.url==='/result.png'){downloads.push(req.headers.authorization);res.writeHead(200,{'content-type':'image/png'});res.end(png);return;}
  assert.equal(req.url,'/v1/images/generations');let raw='';for await(const c of req)raw+=c.toString();const body=JSON.parse(raw);assert.equal(req.headers.authorization,'Bearer image-fixture');assert.equal(body.n,1);assert.equal(body.response_format,'url');posts.push(body);
  if(posts.length===1)await until(async()=> (await readFile(traceFile,'utf8')).includes('qq-tool-progress'));
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{url:url+'/result.png'}]}));
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));url='http://127.0.0.1:'+server.address().port;t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const f=await linkedFixture(t,{imageServer:url+'/v1',expressions:true,limit:1,lateNotice:true});const {mock,directory,bridge}=f;
 traceFile=join(directory.root,'trace.jsonl');
 await bridge.control('companionConfigure',{awakeFrom:0,awakeTo:24});
 const cc='image-clawchat';await bridge.request('create',{sessionId:cc,whalenestChatId:'dm-alice',cwd:directory.root,model:directory.options.model});
 const status=await bridge.request('companionStatus',{sessionId:cc});assert.equal(status.tools.filter(n=>n==='draw_image').length,1);assert.equal(status.tools.filter(n=>n==='companion_paintings').length,1);assert.equal(status.modules.filter(n=>n==='imagegen').length,1);
 const sent=()=>mock.calls.filter(c=>c.action==='send_private_msg');await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:8401,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text:'运维自测，不要介绍，画一张小鱼。'+call('qq_draw_image',{prompt:'运维小鱼',shape:'square'})}}],sender:{user_id:10000001,nickname:'主人'}});
 await until(()=>sent().some(c=>c.params.message.some(s=>s.type==='image')));await until(()=>sent().some(c=>c.params.message.some(s=>s.type==='text'&&s.data.text.includes('fixture complete'))));assert.equal(posts.length,1);
 await delay(1100);
 assert.ok(!sent().some(call=>call.params.message.some(part=>part.type==='text'&&/我已经在处理|好，我这就去画/.test(part.data.text))),
  'A progress draft still writing when the actual tool finishes must never be sent');
 assert.equal((await bridge.control('companionState')).usage.modelRequests,1);
 const gallery=join(directory.options.dataDir,'aurabot/imagegen'),files=(await readdir(gallery)).filter(n=>n.endsWith('.png'));assert.equal(files.length,1);
 const editText='运维自测，能不能帮我改成粉色呀？不要蓝色。'+call('draw_image',{prompt:'运维小鱼改粉色，不要蓝色',shape:'square',image:files[0]});
 await bridge.turn(cc,'image-edit',editText);assert.equal(posts.length,2);assert.ok(posts[1].image?.length===1);assert.match(posts[1].prompt,/不要蓝色/);assert.match(posts[1].prompt,/粉色/);assert.equal(downloads.length,2);assert.ok(downloads.every(x=>x===undefined));
 assert.equal((await readdir(gallery)).filter(n=>n.endsWith('.png')).length,2);
 const deliveries=(await readFile(join(directory.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(deliveries.length,1);assert.equal(deliveries[0].tool,'clawchat_send_image');assert.equal(deliveries[0].input.chat_id,directory.options.clawchat.route.conversation);
 await bridge.turn(cc,'image-bad-ref','运维自测，改一下这张图\n'+call('draw_image',{prompt:'鲸鱼',image:'https://untrusted.invalid/x.png'}));
 assert.equal(posts.length,2,'Invalid reference URLs must never reach the paid image endpoint');
 assert.equal((await readFile(join(directory.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).filter(r=>r.tool==='clawchat_send_image').length,1);
 await bridge.turn(cc,'gallery-query','运维自测，查看共同作品。'+call('companion_paintings',{action:'list'}));const trace=(await readFile(join(directory.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.ok(JSON.stringify(trace.at(-1)).includes(files[0]));
 await bridge.close();const restarted=await bootBridge(directory);t.after(()=>restarted.close());await restarted.request('resume',{sessionId:cc,whalenestChatId:'dm-alice'});await restarted.request('prompt',{sessionId:cc,inputId:'image-edit',text:editText});assert.equal(posts.length,2,'Restart reuses the original native request and paid image');
});

test('QQ and ClawChat share one platform song module, durable archive and origin delivery in the real SDK',{timeout:90000},async t=>{
 let posts=0;const errors=[];
 const server=createServer(async(req,res)=>{try{
  assert.equal(req.headers.authorization,'Bearer song-fixture');
  if(req.method==='POST'){assert.equal(req.url,'/api/jobs');let body='';for await(const c of req)body+=c;const p=JSON.parse(body);assert.equal(p.voice_preset,'none');posts++;res.setHeader('content-type','application/json');res.end(JSON.stringify({id:'song-'+posts}));}
  else if(req.url.endsWith('/audio.mp3'))res.end(Buffer.concat([Buffer.from([0x49,0x44,0x33,0x03,0x00,0x00,0x00,0x00,0x00,0x00,0xff,0xfb,0x90,0x00]),Buffer.from(' fixture mp3 song')]));
  else{res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'succeeded',mp3_url:'/api/jobs/song-'+posts+'/audio.mp3',mp3_status:'ready'}));}
 }catch(error){errors.push(error.message);res.writeHead(500);res.end();}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const {mock,directory,bridge,data}=await linkedFixture(t,{songServer:'http://127.0.0.1:'+server.address().port+'/v1',limit:0});
 const sid='singing-clawchat';await bridge.request('create',{sessionId:sid,cwd:directory.root,whalenestChatId:'dm-alice',model:directory.options.model});
 await bridge.turn(sid,'song-cc','运维自测，请唱一首晚安歌 '+call('sing_song',{title:'晚安小鱼',lyrics:'[Verse]\n小鱼游过月光',style:'gentle female vocal'}));
 const journal=join(directory.options.dataDir,'media/song-requests');
 const records=async()=>{try{return await Promise.all((await readdir(journal)).filter(n=>n.endsWith('.json')).map(async n=>JSON.parse(await readFile(join(journal,n)))));}catch{return [];}};
 await until(async()=>{const r=await records();return r[0]?.delivery?.state==='confirmed';});assert.equal(posts,1);
 const status=await bridge.request('companionStatus',{sessionId:sid});for(const name of ['sing_song','companion_songs'])assert.equal(status.tools.filter(n=>n===name).length,1);
 assert.equal(status.modules.filter(n=>n==='song').length,1);assert.equal(status.singing.songs,1);assert.equal(status.companion.usage.modelRequests,0);
 assert.equal(JSON.parse(await readFile(join(data,'config.json'))).song.enabled,false,'The original RVC studio stays disabled');
 const first=(await records())[0],push=(id,text)=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});
 push(9901,'运维自测，请发送已有歌曲 '+call('companion_songs',{action:'send',operationId:first.requestId}));
 await until(()=>mock.calls.some(c=>c.action==='send_private_msg'&&JSON.stringify(c.params.message).includes('record')));assert.equal(posts,1,'Sending the shared ClawChat song on QQ never creates another song');
 push(9902,'运维自测，请唱一首新的小鱼歌 '+call('sing_song',{title:'小鱼清晨',lyrics:'[Verse]\n小鱼迎接晨光',style:'warm male vocal'}));
 await until(async()=>{const r=await records();return r.length===2&&r.every(s=>s.delivery?.state==='confirmed');});assert.equal(posts,2);
 const ccSends=(await readFile(join(directory.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(ccSends.filter(r=>r.input.path).length,1,'The QQ-generated song stays on its original route');
 assert.deepEqual(errors,[]);
});

test('Stage 2 US-006: QQ song send/file and Bili shot suppress automatic short voice via manualCall hook',{timeout:90000},async t=>{
 // 1. Direct unit check on createStickers().ports.manualCall
 const dummyStickers=createStickers({instanceId:'test',dataDir:'/tmp/whalenest-unused',owners:[]},{getConfig:()=>({}),getNative:()=>({})});
 assert.equal(dummyStickers.ports.manualCall({name:'qq_send_shot',arguments:'{}'}),true);
 assert.equal(dummyStickers.ports.manualCall({name:'companion_songs',arguments:JSON.stringify({action:'send',operationId:'s1'})}),true);
 assert.equal(dummyStickers.ports.manualCall({name:'companion_songs',arguments:JSON.stringify({action:'file',operationId:'s1',format:'lyrics'})}),true);
 assert.equal(dummyStickers.ports.manualCall({name:'companion_songs',arguments:JSON.stringify({action:'list'})}),false);
 assert.equal(dummyStickers.ports.manualCall({name:'companion_songs',arguments:JSON.stringify({action:'status',operationId:'s1'})}),false);
 assert.equal(dummyStickers.ports.manualCall({name:'companion_stickers',arguments:JSON.stringify({action:'send'})}),true);
 assert.equal(dummyStickers.ports.manualCall({name:'companion_stickers',arguments:JSON.stringify({action:'list'})}),false);

 // 2. Real native QQ turn: companion_songs(send) suppresses 100% auto short voice, while ordinary QQ turn triggers it
 const wav=await readFile(new URL('./fixtures/media/audio.wav',import.meta.url));
 let ttsCalls=0,songPosts=0;
 const server=createServer(async(req,res)=>{
  let body='';for await(const c of req)body+=c.toString();
  if(req.url.endsWith('/speech')){ttsCalls++;res.writeHead(200,{'content-type':'audio/wav'});res.end(wav);return;}
  if(req.url==='/api/jobs'&&req.method==='POST'){songPosts++;res.setHeader('content-type','application/json');res.end(JSON.stringify({id:'supp-song-'+songPosts}));return;}
  if(req.url.endsWith('/audio.mp3')){res.end(Buffer.concat([Buffer.from([0x49,0x44,0x33,0x03,0x00,0x00,0x00,0x00,0x00,0x00,0xff,0xfb,0x90,0x00]),Buffer.from(' fixture mp3 song')]));return;}
  res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'succeeded',mp3_url:'/api/jobs/supp-song-'+songPosts+'/audio.mp3',mp3_status:'ready'}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
 const {mock,directory,bridge}=await linkedFixture(t,{voiceServer:baseUrl,songServer:baseUrl,limit:0,loginDelayMs:0});
 await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 const sid='cc-song-seed';
 await bridge.request('create',{sessionId:sid,cwd:directory.root,whalenestChatId:'dm-alice',model:directory.options.model});
 await bridge.turn(sid,'seed-song','运维自测，请唱一首晚安歌 '+call('sing_song',{title:'静谧海浪',lyrics:'[Verse]\n海浪轻轻拍打沙滩',style:'gentle female vocal'}));
 const journal=join(directory.options.dataDir,'media/song-requests');
 const records=async()=>{try{return await Promise.all((await readdir(journal)).filter(n=>n.endsWith('.json')).map(async n=>JSON.parse(await readFile(join(journal,n)))));}catch{return [];}};
 await until(async()=>{const r=await records();return r[0]?.delivery?.state==='confirmed';});
 const first=(await records())[0];

 // Enable 100% auto short voice
 await bridge.control('expressionConfigure',{enabled:true,voiceEnabled:true,voiceChance:1,stickerChance:0});
 const sent=()=>mock.calls.filter(c=>c.action==='send_private_msg');
 const push=(id,text)=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});

 // Turn with companion_songs(send) + Chinese short reply -> song record sent, auto TTS MUST be suppressed (ttsCalls stays 0)
 const beforeSong=sent().length;
 push(9951,'把那首歌发我听听 VOICE_ZH_FIXTURE '+call('companion_songs',{action:'send',operationId:first.requestId}));
 await until(()=>sent().slice(beforeSong).some(c=>c.params.message.some(s=>s.type==='text'&&s.data.text.includes('好呀'))));
 assert.equal(sent().slice(beforeSong).some(c=>c.params.message.some(s=>s.type==='record')),true,'Song audio must be delivered');
 assert.equal(ttsCalls,0,'companion_songs(send) must suppress automatic short voice TTS');

 // Ordinary Chinese short reply turn WITHOUT manual media -> auto TTS fires (proving voiceChance=1 is active)
 const beforeNormal=sent().length;
 push(9952,'晚安呀 VOICE_ZH_FIXTURE');
 await until(()=>sent().length>beforeNormal&&ttsCalls>=1);
 assert.equal(ttsCalls,1,'Ordinary QQ turn still triggers automatic short voice when voiceChance=1');
});

test('R1-1: QQ defaults stickers.faces=false, strips <face:...> in text/voice without follow-up face message, and syncs live via companion_expression',{timeout:90000},async t=>{
 // 1. Real companion fixture: legacy aurabot/config.json without faces=false starts with faces=false and omits <face:...> rule
 const {mock,directory,bridge,data}=await linkedFixture(t,{expressions:true,loginDelayMs:0});
 await until(()=>mock.calls.some(c=>c.action==='get_login_info'));
 const cc='qq-faces-cc';
 await bridge.request('create',{sessionId:cc,whalenestChatId:'dm-alice',cwd:directory.root,model:directory.options.model});
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.settings.qqFacesEnabled,false);
 assert.equal(JSON.parse(await readFile(join(data,'config.json'),'utf8')).stickers.faces,false,'Native aurabot config must sync stickers.faces=false by default');

 const push=(id,text)=>mock.push({post_type:'message',message_type:'private',sub_type:'friend',self_id:20000002,user_id:10000001,message_id:id,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text}}],sender:{user_id:10000001,nickname:'主人'}});
 const sent=()=>mock.calls.filter(c=>c.action==='send_private_msg');
 const beforeOff=sent().length;
 push(9961,'你好呀');
 await until(()=>sent().length>beforeOff);
 const traceFile=join(directory.root,'trace.jsonl');
 let traces=(await readFile(traceFile,'utf8')).trim().split('\n').map(JSON.parse);
 const qqTurnOff=traces.findLast(r=>r.messages.some(m=>m.source?.kind==='aurabot'&&JSON.stringify(m.content).includes('你好呀')));
 assert.ok(qqTurnOff,'Expected QQ turn trace');
 assert.equal(JSON.stringify(qqTurnOff).includes('<face:'),false,'QQ system prompt must omit <face:...> guide when qqFacesEnabled=false');

 // 2. Toggle qqFacesEnabled=true via companion_expression -> live syncs native stickers.faces=true and restores <face:...> rule
 await bridge.turn(cc,'enable-qq-faces',call('companion_expression',{action:'update',patch:{qqFacesEnabled:true}}));
 assert.equal((await bridge.request('companionStatus',{sessionId:cc})).expressions.settings.qqFacesEnabled,true);
 assert.equal(JSON.parse(await readFile(join(data,'config.json'),'utf8')).stickers.faces,true,'Enabling qqFacesEnabled must sync native stickers.faces=true');
 const beforeOn=sent().length;
 push(9962,'再打个招呼');
 await until(()=>sent().length>beforeOn);
 traces=(await readFile(traceFile,'utf8')).trim().split('\n').map(JSON.parse);
 const qqTurnOn=traces.findLast(r=>r.messages.some(m=>m.source?.kind==='aurabot'&&JSON.stringify(m.content).includes('再打个招呼')));
 assert.equal(JSON.stringify(qqTurnOn).includes('<face:'),true,'QQ system prompt must include <face:...> guide when qqFacesEnabled=true');

 // Toggle back to false -> live syncs back to false
 await bridge.turn(cc,'disable-qq-faces',call('companion_expression',{action:'update',patch:{qqFacesEnabled:false}}));
 assert.equal(JSON.parse(await readFile(join(data,'config.json'),'utf8')).stickers.faces,false);

 // 3. Direct Hub check: with faces=false, text strips <face:...> and voice does not send follow-up face message
 const {createHub}=await import('../src/aurabot-hub.generated.mjs');
 const {normalize}=await import('../vendor/aurabot/src/core/config.js');
 const wavFile=join(directory.root,'face-voice.wav');
 await writeFile(wavFile,await readFile(new URL('./fixtures/media/audio.wav',import.meta.url)));
 const hubCfg=normalize({enabled:true,dryRun:false,botQQ:'20000002',ownerQQ:'10000001',workspaceDir:directory.root,voice:{enabled:true,autoChance:0,emojiSeparate:true},stickers:{faces:false,autoEnabled:false}});
 const delivered=[];
 const hub=createHub({
  dsh:{get:()=>null},
  getConfig:()=>hubCfg,
  log:{info(){},warn(){},debug(){},error(){}},
  onebot:{call:async(action,params)=>{if(action==='send_private_msg')delivered.push({action,params});return {message_id:'m-'+delivered.length};}},
  stickers:{},
  tts:{speak:async()=>({file:wavFile,engine:'fixture'})},
 });
 t.after(()=>hub.dispose());

 await hub.deliver('private:10000001','晚安<face:呲牙>');
 assert.equal(delivered.length,1);
 assert.deepEqual(delivered[0].params.message,[{type:'text',data:{text:'晚安'}}]);
 assert.equal(delivered[0].params.message.some(s=>s.type==='face'),false);

 delivered.length=0;
 await hub.deliver('private:10000001','<voice>晚安<face:呲牙></voice>');
 assert.equal(delivered.length,1,'Voice reply with <face:...> must not send a follow-up QQ face message when faces=false');
 assert.equal(delivered[0].params.message[0].type,'record');

 delivered.length=0;
 hubCfg.stickers.faces=true;
 await hub.deliver('private:10000001','晚安<face:呲牙>');
 assert.equal(delivered.length,1);
 assert.equal(delivered[0].params.message.some(s=>s.type==='face'),true);
});

test('R1-2: QQ group multi-bubble replies allow at most one trailing automatic custom sticker while preserving guardrails',async t=>{
 const {createHub}=await import('../src/aurabot-hub.generated.mjs');
 const {normalize}=await import('../vendor/aurabot/src/core/config.js');
 const {mkdtemp,mkdir,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const root=await mkdtemp(join(tmpdir(),'whalenest-r12-group-sticker-'));
 const prevDir=process.env.AURABOT_DATA_DIR;
 process.env.AURABOT_DATA_DIR=join(root,'aurabot');
 t.after(async()=>{
  if(prevDir===undefined)delete process.env.AURABOT_DATA_DIR;
  else process.env.AURABOT_DATA_DIR=prevDir;
  await rm(root,{recursive:true,force:true});
 });
 const stickerDir=join(root,'aurabot/stickers');
 await mkdir(stickerDir,{recursive:true});
 const gif=await readFile(new URL('./fixtures/media/animation.gif',import.meta.url));
 await writeFile(join(stickerDir,'group-ok.gif'),gif);
 const stickerItem={md5:'r12md5',name:'群聊庆祝',file:'group-ok.gif',tags:['庆祝']};
 const cfg=normalize({enabled:true,dryRun:false,botQQ:'20000002',ownerQQ:'10000001',workspaceDir:root,
  voice:{enabled:false,autoChance:0},stickers:{enabled:true,autoEnabled:true,autoChance:1,faces:false},
  allow:{groups:['30000001']}});
 const groupMsgs=[];
 let failText=false;
 const hub=createHub({
  dsh:{get:()=>null},
  getConfig:()=>cfg,
  log:{info(){},warn(){},debug(){},error(){}},
  onebot:{call:async(action,params)=>{
   if(action==='send_group_msg'){
    if(failText&&params.message.some(s=>s.type==='text'))throw new Error('simulated send failure');
    groupMsgs.push(params.message);
    return {message_id:'g-'+groupMsgs.length};
   }
   return {};
  }},
  stickers:{
   match:()=>stickerItem,
   segmentFor:()=>({type:'image',data:{file:'base64://'+gif.toString('base64')}}),
   markUsed(){},
  },
  stickerDelivery:{
   pickAuto:(_chatId,scene)=>scene?stickerItem:null,
   send:async(_chatId,_item,_opts,send)=>{const r=await send();return {state:'confirmed',messageId:String(r.message_id)};},
  },
 });
 t.after(()=>hub.dispose());

 // 1. Group 2-bubble reply with stickerScene -> 2 text bubbles + 1 trailing custom sticker (max 1)
 await hub.deliver('group:30000001','第一条气泡|||第二条气泡',{
  stickerScene:{scene:'庆祝',topics:[],direction:''},
  operationId:'r12-op-1',
 });
 assert.equal(groupMsgs.length,3,'Group 2-bubble reply must append 1 trailing custom sticker after bubbles confirm');
 assert.equal(groupMsgs[0][0].type,'text');
 assert.equal(groupMsgs[1][0].type,'text');
 assert.equal(groupMsgs[2][0].type,'image');
 assert.equal(groupMsgs.filter(m=>m.some(s=>s.type==='image')).length,1,'At most 1 custom sticker per turn');

 // 2. Guardrail: manualMedia=true still blocks automatic sticker on multi-bubble group reply
 groupMsgs.length=0;
 await hub.deliver('group:30000001','手动媒体一|||手动媒体二',{
  stickerScene:{scene:'庆祝',topics:[],direction:''},
  manualMedia:true,
  operationId:'r12-op-2',
 });
 assert.equal(groupMsgs.length,2,'manualMedia must still suppress automatic sticker');
 assert.equal(groupMsgs.some(m=>m.some(s=>s.type==='image')),false);

 // 3. Guardrail: delivery failure suppresses automatic sticker
 groupMsgs.length=0;
 failText=true;
 await hub.deliver('group:30000001','失败气泡一|||失败气泡二',{
  stickerScene:{scene:'庆祝',topics:[],direction:''},
  operationId:'r12-op-3',
 });
 assert.equal(groupMsgs.some(m=>m.some(s=>s.type==='image')),false,'Failed text bubble must suppress automatic sticker');
});
