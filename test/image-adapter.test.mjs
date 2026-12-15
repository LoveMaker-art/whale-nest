import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile,writeFile,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {listPaintings} from '../vendor/aurabot/src/features/paintings.js';
import {createImageAdapter} from '../src/image-adapter.mjs';
import {prepareRuntimeInput} from '../src/media.mjs';
import {stickerMaterial} from '../src/sticker-material.mjs';
import {OneBotError} from '../vendor/aurabot/src/onebot/client.js';

const route={channel:'clawchat',account:'agent',sender:'owner',conversation:'dm-owner',kind:'private'};
function actor(turn,text,{callId=turn,source={kind:'user',connectInputId:turn},sessionId='session'}={}){
 const events=[{type:'user/message',data:{message:{id:'user-'+turn,source,content:[{type:'text',text}]}}},{type:'assistant/message',data:{message:{id:'assistant-'+callId,content:[{type:'tool-call',id:callId}]}}}];
 return {callId,agent:{id:sessionId,session:{seq:1,eventAt:n=>events[n]}}};
}
async function fixture(t,{uncertain=false,downloadFailure=false}={}){
 const root=await mkdtemp(join(tmpdir(),'whalenest-image-adapter-'));t.after(()=>rm(root,{recursive:true,force:true}));const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const options={instanceId:'image',dataDir,cwd:root,owners:[route],clawchat:{route,delivery:{mediaEnabled:true}},image:{enabled:true,model:'qwen-image-3.0'}};
 const cfg=normalize({imageGen:{enabled:true}}),png=await readFile(new URL('./fixtures/media/image.png',import.meta.url));let generated=0,sends=0,events=0,recoveries=0;const paid=new Map(),requests=[];
 const client={enabled:true,inspect:id=>paid.get(id),generate:async(prompt,parameters)=>{const {requestId}=parameters;requests.push({prompt,...parameters});generated++;paid.set(requestId,{state:'completed'});if(downloadFailure)throw Error('Download unavailable');return png;},recover:async()=>{recoveries++;return png;}};
 const hub={turnSendersAllOwner:()=>true,canSeeImages:async()=>false};let factory;
 const deps={getConfig:()=>cfg,getNative:()=>({hub}),getRoute:()=>route,client,senderFor:()=>({send:async()=>{assert.ok(listPaintings({}).total>0,'Save before delivery');sends++;return uncertain?{state:'uncertain',requestId:'media-held'}:{state:'confirmed',messageId:'image-ack',requestId:'media-ack'};},check:async()=>({state:'uncertain',requestId:'media-held'})})};
 const adapter=createImageAdapter({},options,deps);adapter.module().setup({core:{hub,local:{active:()=>false}},dsh:{},config:()=>cfg,lazy:()=>({addEvent:()=>events++}),route(){},onDispose(){},log:{info(){},warn(){},debug(){}},tool(fn){factory=fn;}});
 const tool=(sessionId='session')=>factory({chat:{chatId:'private:1',kind:'private',userId:'1'},sessionId})[0];
 return {root,options,adapter,tool,png,requests,counts:()=>({generated,sends,events,recoveries}),deps};
}
test('the original drawing tool saves first, generates once per user turn and retains one shared archive across restart',async t=>{
 const f=await fixture(t);const args={prompt:'小鱼',shape:'square'},exec=actor('draw','运维自测，请画一张小鱼');
 const first=await f.tool().execute(args,exec);assert.equal(first.ok,true);assert.equal(first.state,'confirmed');assert.ok(first.file);
 const again=await f.tool().execute(args,actor('draw','运维自测，请画一张小鱼',{callId:'second-call'}));assert.equal(again.file,first.file);assert.deepEqual(f.counts(),{generated:1,sends:1,events:0,recoveries:0});
 assert.ok(f.tool().output.render(args,first).some(b=>b.type==='text'&&b.text.includes('"messageId":"image-ack"')&&b.text.includes('"state":"confirmed"')),'The model receives the actual ACK separately from its own vision access');
 const conflict=await f.tool().execute({prompt:'另外一张'},actor('draw','运维自测，请画一张小鱼',{callId:'third-call'}));assert.equal(conflict.ok,false);assert.equal(f.counts().generated,1);
 const restarted=createImageAdapter({},f.options,f.deps),listed=await restarted.managementTool(route,'session').execute({action:'list'},actor('list','查看作品'));assert.equal(listed.total,1);assert.ok(!listed.items[0].prompt.includes('--wn-'));
 const duplicate=await restarted.managementTool(route,'session').execute({action:'send',file:first.file},actor('draw','运维自测，请画一张小鱼',{callId:'compensating-send'}));assert.equal(duplicate.alreadyDelivered,true);assert.equal(duplicate.messageId,'image-ack');assert.equal(f.counts().sends,1,'The model cannot compensate a confirmed drawing with a second send in the same user turn');
 const material=await stickerMaterial(f.options,route,'session',{painting:'#1'},actor('collect','请把刚画的图 #1 收录为表情'));assert.deepEqual(material,f.png,'Sticker collection reuses the original painting map and archive');
 await restarted.managementTool(route,'session').execute({action:'send',file:first.file},actor('resend-later','请再发一次已有作品'));assert.equal(f.counts().sends,2,'A new explicit user turn can send the existing artwork');assert.equal(f.counts().generated,1);
});
test('scheduled turns, empty prompts, strangers and arbitrary reference URLs never invoke the image service',async t=>{
 const f=await fixture(t);
 assert.equal((await f.tool().execute({prompt:'小鱼'},actor('background','画一张图',{source:{kind:'schedule'}}))).ok,false);
 assert.equal((await f.tool().execute({prompt:'   '},actor('empty','来张图'))).ok,false);
 const bad=await f.tool().execute({prompt:'修改图片',image:'https://untrusted.invalid/a.png'},actor('bad-ref','把背景换掉'));assert.equal(bad.ok,false);assert.equal(f.counts().generated,0);
 f.options.owners=[];
 const stranger=await f.tool().execute({prompt:'鲸鱼'},actor('stranger','不用解释，画一只鲸鱼'));
 assert.equal(stranger.ok,false);assert.equal(f.counts().generated,0);assert.equal(f.counts().sends,0);
});
test('natural language drawing requests work without brittle keyword regexes and preserve model prompts',async t=>{
 const f=await fixture(t);
 for(const [id,text,prompt] of [
  ['polite-question','能不能帮我来一张海边日落呀？','海边日落水彩插画'],
  ['wallpaper','来张猫猫壁纸吧','温暖治愈系猫猫壁纸'],
  ['exclusion','不要画猫，画一只小狗','一只可爱小狗，画面中不要出现猫'],
 ]){
  const result=await f.tool().execute({prompt,shape:'square'},actor(id,text));
  assert.equal(result.ok,true,text);assert.equal(result.state,'confirmed');
  assert.ok(f.requests.at(-1).prompt.includes(prompt));
  const duplicate=await f.tool().execute({prompt,shape:'square'},actor(id,text,{callId:id+'-again'}));assert.equal(duplicate.file,result.file);
 }
 assert.equal(f.counts().generated,3);assert.equal(f.counts().sends,3);
});
test('reference images stay in the current Session, and ambiguous inputs fail before generation',async t=>{
 const f=await fixture(t),media=[{kind:'image',mime:'image/png',name:'image.png',url:'https://fixture.invalid/image'}];
 await prepareRuntimeInput({turnId:'received',prompt:'图片',media},{bindingId:route.account,chatId:route.conversation,sessionId:'session',cacheMedia:async()=>fileURLToPath(new URL('./fixtures/media/image.png',import.meta.url))},f.options,{});
 assert.equal((await f.tool('other').execute({prompt:'修改小鱼',image:'last'},actor('edit-other','请修改图片',{sessionId:'other'}))).ok,false);assert.equal(f.counts().generated,0);
 assert.equal((await f.tool().execute({prompt:'修改小鱼',image:'last'},actor('received','请修改这张图片'))).ok,true);assert.equal(f.counts().generated,1);
});
test('an unknown send holds its receipt; recover downloads a known result without another generation',async t=>{
 const f=await fixture(t,{uncertain:true});const result=await f.tool().execute({prompt:'小鱼'},actor('draw','请画一张小鱼'));assert.equal(result.ok,false);assert.ok(result.saved&&result.file);
 const held=await f.adapter.managementTool(route,'session').execute({action:'send',file:result.file},actor('retry','请发送已有作品'));assert.equal(held.state,'uncertain');assert.equal(f.counts().sends,1);assert.equal(f.counts().generated,1);
 const g=await fixture(t,{downloadFailure:true}),failed=await g.tool().execute({prompt:'小鱼'},actor('download','请画一张小鱼'));assert.equal(failed.ok,false);
 const restored=await g.adapter.managementTool(route,'session').execute({action:'recover',operationId:failed.operationId},actor('recover','请恢复已有结果'));assert.ok(restored.ok&&restored.file);assert.equal(g.counts().generated,1);assert.equal(g.counts().recoveries,1);assert.equal(g.counts().sends,0);
});

test('P0-8: QQ deliver distinguishes definite failure (resendable via companion_paintings without re-generating) from uncertain timeout (anti-duplicate held)',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-image-qq-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const qqRoute={channel:'qq',account:'20000002',sender:'10000001',conversation:'10000001',kind:'private'};
 const options={instanceId:'image-qq',dataDir,cwd:root,owners:[qqRoute],qq:{enabled:true},image:{enabled:true,model:'qwen-image-3.0'}};
 const cfg=normalize({enabled:true,dryRun:false,botQQ:'20000002',ownerQQ:'10000001',imageGen:{enabled:true}});
 const png=await readFile(new URL('./fixtures/media/image.png',import.meta.url));
 let generated=0,qqSends=0,sendMode='definite';
 const onebot={state:'connected'};
 const hub={
  turnSendersAllOwner:()=>true,canSeeImages:async()=>false,
  sendSegments:async()=>{
   qqSends++;
   if(sendMode==='definite')throw new OneBotError('send_private_msg',{status:'failed',retcode:100,message:'upload rejected'});
   if(sendMode==='timeout')throw new OneBotError('send_private_msg',{message:'超时'},{uncertain:true});
   return {message_id:'qq-img-'+qqSends};
  },
 };
 let factory;
 const adapter=createImageAdapter({},options,{
  getConfig:()=>cfg,getNative:()=>({hub,onebot}),getRoute:()=>qqRoute,
  client:{enabled:true,generate:async()=>{generated++;return png;},recover:async()=>png},
 });
 adapter.module().setup({core:{hub,local:{active:()=>false}},dsh:{},config:()=>cfg,lazy:()=>({addEvent(){}}),route(){},onDispose(){},log:{info(){},warn(){},debug(){}},tool(fn){factory=fn;}});
 const qqTool=()=>factory({chat:{chatId:'private:10000001',kind:'private',userId:'10000001'},sessionId:'qq-s'})[0];
 const qqActor=(id,text)=>actor(id,text,{sessionId:'qq-s',source:{kind:'aurabot',humanText:text,speaker:{role:'owner',chat:'private'}}});

 // 1. Definite failure -> state='failed', companion_paintings(send) resends without regenerating
 const first=await qqTool().execute({prompt:'海上日出'},qqActor('qq-draw-1','画张海上日出'));
 assert.equal(first.ok,false);assert.equal(first.saved,true);assert.equal(first.state,'failed');assert.equal(generated,1);assert.equal(qqSends,1);
 sendMode='ok';
 const resent=await adapter.managementTool(qqRoute,'qq-s').execute({action:'send',file:first.file},qqActor('qq-resend-1','把刚才画好的发过来'));
 assert.equal(resent.state,'confirmed');assert.equal(resent.messageId,'qq-img-2');assert.equal(generated,1,'Resending saved artwork must not re-generate');assert.equal(qqSends,2);

 // 2. Gateway offline -> state='failed' without calling sendSegments, resendable once connected
 onebot.state='disconnected';
 const offline=await qqTool().execute({prompt:'星空小猫'},qqActor('qq-draw-offline','画只星空小猫'));
 assert.equal(offline.state,'failed');assert.equal(qqSends,2,'Offline gateway must fail before sendSegments');assert.equal(generated,2);
 onebot.state='connected';
 const resentOffline=await adapter.managementTool(qqRoute,'qq-s').execute({action:'send',file:offline.file},qqActor('qq-resend-offline','发给我'));
 assert.equal(resentOffline.state,'confirmed');assert.equal(generated,2);assert.equal(qqSends,3);

 // 3. Real timeout -> state='uncertain', companion_paintings(send) blocks duplicate send
 sendMode='timeout';
 const timedOut=await qqTool().execute({prompt:'森林小屋'},qqActor('qq-draw-timeout','画个森林小屋'));
 assert.equal(timedOut.state,'uncertain');assert.equal(generated,3);assert.equal(qqSends,4);
 sendMode='ok';
 const blocked=await adapter.managementTool(qqRoute,'qq-s').execute({action:'send',file:timedOut.file},qqActor('qq-resend-timeout','再发一遍'));
 assert.equal(blocked.state,'uncertain');assert.equal(qqSends,4,'Real uncertain timeout must still block duplicate send');
});

test('P2-3: platform imagegen adds private 你会画画 rule without duplicating, draw output avoids local-path qq_add_sticker guidance, and host rules strip qq_song_cover / social qq_edit_sticker',async t=>{
 const f=await fixture(t);
 const cfg=normalize({ownerQQ:'10000001',imageGen:{enabled:true,ownerOnly:true}});
 const rules=[];
 let factory;
 const hub={turnSendersAllOwner:()=>true,canSeeImages:async()=>true};
 const dsh={attachments:{register:async()=>({attachment:{id:'att-1',mediaType:'image/png'}})}};
 const adapter=createImageAdapter({},f.options,{...f.deps,getConfig:()=>cfg,getNative:()=>({hub})});
 adapter.module().setup({core:{hub,local:{active:()=>false}},dsh,config:()=>cfg,lazy:()=>({addEvent(){}}),route(){},rule:fn=>rules.push(fn),onDispose(){},log:{info(){},warn(){},debug(){}},tool(fn){factory=fn;}});
 assert.equal(rules.length,1,'Platform imagegen must register a rule provider');
 const privateRule=[].concat(rules[0]('private',cfg)||[]).join('\n');
 assert.match(privateRule,/你会画画.*qq_draw_image/,'Platform imagegen must provide 你会画画 capability sentence in QQ private chat');
 assert.deepEqual([].concat(rules[0]('social',cfg)||[]).filter(Boolean),[]);
 assert.deepEqual([].concat(rules[0]('group',cfg)||[]).filter(Boolean),[]);
 const cfgWithOpenAI=normalize({ownerQQ:'10000001',imageGen:{enabled:true,baseUrl:'https://api.example/v1',model:'img-1',ownerOnly:true}});
 assert.deepEqual([].concat(rules[0]('private',cfgWithOpenAI)||[]).filter(Boolean),[],'Must not duplicate 你会画画 when personas.js already emits it');

 // Rendered draw output when shown && saved must not direct model to pass local path to qq_add_sticker
 const draw=factory({chat:{chatId:'private:10000001',kind:'private',userId:'10000001'},sessionId:'session'})[0];
 const drawn=await draw.execute({prompt:'一只小鲸鱼',shape:'square'},actor('draw-shown','请画一只小鲸鱼'));
 assert.equal(drawn.ok,true);
 assert.ok(!drawn.message.includes('已保存到本机：'),'Must not tell model to pass local file path to qq_add_sticker');
 assert.ok(!drawn.message.includes('可以用这个路径'),'Must not advise passing local path');
 assert.match(drawn.message,/画作编号 #1/);

 // Verify aurabot-host.generated.mjs and companion.mjs clean qq_song_cover and social qq_edit_sticker
 const hostSrc=await readFile(new URL('../src/aurabot-host.generated.mjs',import.meta.url),'utf8');
 assert.ok(hostSrc.includes('qq_song_cover'),'Generated host must strip non-existent qq_song_cover from rules');
 assert.ok(hostSrc.includes('qq_edit_sticker'),'Generated host must strip qq_edit_sticker from non-private rules');
 const companionSrc=await readFile(new URL('../src/companion.mjs',import.meta.url),'utf8');
 assert.match(companionSrc,/cfg\.song\?\.enabled/);
});

test('P2-4: QQ img2img last prefers new image over quoted image in same message, quote strictly scopes to current turn, and >10 MiB download aborts early',async t=>{
 const {createHub}=await import('../src/aurabot-hub.generated.mjs');
 const dir=await mkdtemp(join(tmpdir(),'whalenest-p24-hub-'));
 const prevAurabotDir=process.env.AURABOT_DATA_DIR;
 process.env.AURABOT_DATA_DIR=dir;
 t.after(async()=>{
  if(prevAurabotDir===undefined)delete process.env.AURABOT_DATA_DIR;
  else process.env.AURABOT_DATA_DIR=prevAurabotDir;
  await rm(dir,{recursive:true,force:true});
 });
 const png=await readFile(new URL('./fixtures/media/image.png',import.meta.url));
 const quotedImg=Buffer.from(png);
 quotedImg[quotedImg.length-1]^=0xff;
 const newImg=Buffer.from(png);
 newImg[quotedImg.length-2]^=0xaa;
 const OWNER='10000001',BOT='20000002',GROUP='30000001';
 const privateChat={kind:'private',chatId:`private:${OWNER}`,userId:OWNER};
 const groupChat={kind:'group',chatId:`group:${GROUP}`,groupId:GROUP};
 const cfg=normalize({
  enabled:true,botQQ:BOT,ownerQQ:OWNER,dryRun:true,workspaceDir:dir,
  merge:{enabled:false},
  titleFilter:{enabled:false},
  stickers:{collect:false},
  allow:{groups:[GROUP]},
 });

 const agents=new Map();
 let sessionSeq=0,followupWaiter=null;
 const nextFollowup=()=>new Promise((resolve,reject)=>{followupWaiter={resolve,reject};});
 const dsh={
  get:k=>dsh[k],
  agents:{get:id=>agents.get(id)},
  sessionController:{
   create:async()=>{
    const sid=`s-${++sessionSeq}`;
    const agent={
     id:sid,
     session:{id:sid,seq:0,eventAt:()=>null},
     ctx:{tools:{restrict:()=>()=>{},guard:()=>()=>{},definitions:()=>[],register:()=>()=>{}},systemPrompt:{context:()=>()=>{}}},
     followup:async()=>{const w=followupWaiter;followupWaiter=null;w?.resolve();},
    };
    agents.set(sid,agent);
    return {sessionId:sid};
   },
   rename:async()=>{},
   resolveAgent:async sid=>({agent:agents.get(sid)}),
  },
  workspaceRegistry:{list:()=>[],create:async()=>({id:'ws-1',title:'Aurabot · QQ',path:dir}),archivedSessionIds:[]},
  sessions:{flush:async()=>{}},
 };

 let getImageCalls=0;
 const messages={
  '7001':{message_type:'private',sender:{user_id:OWNER},message:[{type:'image',data:{file:'base64://'+quotedImg.toString('base64')}}]},
  '7002':{message_type:'group',group_id:Number(GROUP),sender:{user_id:OWNER},message:[{type:'image',data:{file:'base64://'+quotedImg.toString('base64')}}]},
 };
 const onebot={
  call:async(action,params)=>{
   if(action==='get_msg')return messages[String(params.message_id)];
   if(action==='get_image'){getImageCalls++;return {};}
   return {};
  },
 };

 const hub=createHub({dsh,getConfig:()=>cfg,log:{info(){},warn(){},debug(){},error(...a){const w=followupWaiter;followupWaiter=null;w?.reject(new Error(a.join(' ')));}},onebot,stickers:{}});
 t.after(()=>hub.dispose());

 // 1. Same private message contains BOTH a quoted image AND a newly sent image:
 //    last MUST select newImg, quote MUST select quotedImg!
 let turned=nextFollowup();
 await hub.onMessage({
  message_type:'private',self_id:BOT,user_id:OWNER,sender:{nickname:'主人'},message_id:'8001',
  message:[
   {type:'reply',data:{id:'7001'}},
   {type:'image',data:{file:'base64://'+newImg.toString('base64')}},
   {type:'text',data:{text:'改一下刚发的新图'}},
  ],
 });
 await turned;
 assert.deepEqual(await hub.referenceImage(privateChat,'last'),newImg,'last must pick newly sent image, not quoted image');
 assert.deepEqual(await hub.referenceImage(privateChat,'quote'),quotedImg,'quote must pick current turn quoted image');

 // End Turn 1
 const privSid=hub.sessions()[privateChat.chatId].sessionId;
 hub.onSessionEvent({id:privSid},{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});

 // 2. Turn 2 has NO quote -> quote mode MUST fail instead of reusing Turn 1's quote (< 30 min old)!
 turned=nextFollowup();
 await hub.onMessage({
  message_type:'private',self_id:BOT,user_id:OWNER,sender:{nickname:'主人'},message_id:'8002',
  message:[{type:'text',data:{text:'把刚才引用的图改成水彩'}}],
 });
 await turned;
 await assert.rejects(
  hub.referenceImage(privateChat,'quote'),
  /没有可用的引用图片|引用/,
  'quote mode must not reuse an earlier turn quote from quoteCache',
 );
 hub.onSessionEvent({id:privSid},{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});

 // 2b. Same strict quote scoping in group chat: Turn 1 quotes 7002 -> succeeds; Turn 2 without quote -> fails
 turned=nextFollowup();
 await hub.onMessage({
  message_type:'group',group_id:Number(GROUP),self_id:BOT,user_id:OWNER,sender:{nickname:'主人'},message_id:'8101',
  message:[{type:'at',data:{qq:BOT}},{type:'reply',data:{id:'7002'}},{type:'text',data:{text:'按这张引用画'}}],
 });
 await turned;
 assert.deepEqual(await hub.referenceImage(groupChat,'quote'),quotedImg,'Group current turn quote must work');
 const grpSid=hub.sessions()[groupChat.chatId].sessionId;
 hub.onSessionEvent({id:grpSid},{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
 turned=nextFollowup();
 await hub.onMessage({
  message_type:'group',group_id:Number(GROUP),self_id:BOT,user_id:OWNER,sender:{nickname:'主人'},message_id:'8102',
  message:[{type:'at',data:{qq:BOT}},{type:'text',data:{text:'再按引用画一张'}}],
 });
 await turned;
 await assert.rejects(
  hub.referenceImage(groupChat,'quote'),
  /没有可用的引用图片|引用/,
  'Group quote mode must not reuse previous turn quote',
 );
 hub.onSessionEvent({id:grpSid},{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});

 // 3a. >10 MiB Content-Length rejected immediately before reading response body, without falling back to get_image
 cfg.enabled=false;
 await hub.onMessage({
  message_type:'private',self_id:BOT,user_id:OWNER,sender:{nickname:'主人'},message_id:'8003',
  message:[{type:'image',data:{file:'huge-cl.png',url:'https://93.184.216.34/huge-cl.png'}}],
 });
 let bodyReadAttempted=false;
 await assert.rejects(
  hub.referenceImage(privateChat,'last',{
   fetchImpl:async()=>({
    ok:true,status:200,
    headers:new Headers({'content-length':String(11*1024*1024)}),
    body:{getReader(){bodyReadAttempted=true;throw Error('body must not be read when Content-Length > 10 MiB');}},
   }),
  }),
  /10 MiB|太大了/,
 );
 assert.equal(bodyReadAttempted,false,'Content-Length > 10 MiB must abort before reading body');
 assert.equal(getImageCalls,0,'Size limit rejection must not retry via get_image');

 // 3b. Streaming response without Content-Length aborts immediately once total exceeds 10 MiB
 await hub.onMessage({
  message_type:'private',self_id:BOT,user_id:OWNER,sender:{nickname:'主人'},message_id:'8004',
  message:[{type:'image',data:{file:'huge-stream.png',url:'https://93.184.216.34/huge-stream.png'}}],
 });
 const chunk=Buffer.alloc(1024*1024,0x42);
 let pulledChunks=0,streamCancelled=false;
 const stream=new ReadableStream({
  pull(controller){
   pulledChunks++;
   if(pulledChunks<=30)controller.enqueue(chunk);
   else controller.close();
  },
  cancel(){streamCancelled=true;},
 });
 await assert.rejects(
  hub.referenceImage(privateChat,'last',{
   fetchImpl:async()=>new Response(stream,{status:200}),
  }),
  /10 MiB|太大了/,
 );
 assert.equal(streamCancelled,true,'Oversized stream must cancel reader immediately');
 assert.ok(pulledChunks<=12,`Stream must abort near 10 MiB without downloading all 30 MiB (pulled ${pulledChunks})`);
 assert.equal(getImageCalls,0,'Streaming size limit rejection must not retry via get_image');
});

test('R2: qq_draw_image falls back to options.media.ffmpeg when aurabot.bili.ffmpegPath is empty, and preserves an explicit valid ffmpegPath',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-r2-ffmpeg-'));
 const prevAurabotDir=process.env.AURABOT_DATA_DIR;
 const prevPath=process.env.PATH;
 t.after(async()=>{
  if(prevAurabotDir===undefined)delete process.env.AURABOT_DATA_DIR;
  else process.env.AURABOT_DATA_DIR=prevAurabotDir;
  if(prevPath===undefined)delete process.env.PATH;
  else process.env.PATH=prevPath;
  await rm(root,{recursive:true,force:true});
 });
 const dataDir=join(root,'data');
 await mkdir(join(dataDir,'aurabot'),{recursive:true});
 process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');

 // Create a >500 KiB valid PNG buffer (valid PNG header + padded bytes so mimeOf==='image/png' && length > 500 KiB)
 const basePng=await readFile(new URL('./fixtures/media/image.png',import.meta.url));
 const largePng=Buffer.concat([basePng,Buffer.alloc(550*1024,0)]);
 assert.ok(largePng.length>500*1024);

 // Create stub ffmpeg executables that record invocation and emit a small valid JPEG
 const makeStubFfmpeg=async(name,marker)=>{
  const script=join(root,name);
  await writeFile(script,
   `#!/bin/sh\n`+
   `echo "${name}" >> "${marker}"\n`+
   `cat > /dev/null\n`+
   `printf '\\377\\330\\377\\340\\000\\020JFIF\\000\\001\\001\\000\\000\\001\\000\\001\\000\\000\\377\\331'\n`,
   {mode:0o700});
  await chmod(script,0o700);
  return script;
 };
 const fallbackMarker=join(root,'fallback-called.txt');
 const explicitMarker=join(root,'explicit-called.txt');
 const fallbackFfmpeg=await makeStubFfmpeg('stub-media-ffmpeg',fallbackMarker);
 const explicitFfmpeg=await makeStubFfmpeg('stub-explicit-ffmpeg',explicitMarker);

 const qqRoute={channel:'qq',account:'20000002',sender:'10000001',conversation:'10000001',kind:'private'};
 const onebot={state:'connected'};
 const hub={
  turnSendersAllOwner:()=>true,
  canSeeImages:async()=>true,
  sendSegments:async()=>({message_id:'qq-r2-img-1'}),
 };
 const admittedCalls=[];
 const dsh={
  attachments:{
   admitPromptContent:async blocks=>{
    admittedCalls.push(blocks);
    return [{type:'image',attachment:{id:'att-shrunk-'+admittedCalls.length,mediaType:blocks[0].mediaType}}];
   },
  },
 };

 // 1. bili.ffmpegPath === '' and PATH empty -> must fall back to options.media.ffmpeg and return admitted attachment block
 process.env.PATH='';
 const cfgEmpty=normalize({enabled:true,dryRun:false,botQQ:'20000002',ownerQQ:'10000001',imageGen:{enabled:true,seeOwn:true},bili:{ffmpegPath:''}});
 const options1={instanceId:'r2-fallback',dataDir,cwd:root,owners:[qqRoute],qq:{enabled:true},image:{enabled:true,model:'qwen-image-3.0'},media:{ffmpeg:fallbackFfmpeg}};
 let factory1;
 const adapter1=createImageAdapter({},options1,{
  getConfig:()=>cfgEmpty,getNative:()=>({hub,onebot}),getRoute:()=>qqRoute,
  client:{enabled:true,generate:async()=>largePng,recover:async()=>largePng},
 });
 adapter1.module().setup({core:{hub,local:{active:()=>false}},dsh,config:()=>cfgEmpty,lazy:()=>({addEvent(){}}),route(){},onDispose(){},log:{info(){},warn(){},debug(){}},tool(fn){factory1=fn;}});
 const tool1=factory1({chat:{chatId:'private:10000001',kind:'private',userId:'10000001'},sessionId:'qq-r2-1'})[0];
 const res1=await tool1.execute({prompt:'海边小鲸鱼'},actor('r2-1','请画一只海边小鲸鱼',{sessionId:'qq-r2-1',source:{kind:'aurabot',humanText:'请画一只海边小鲸鱼',speaker:{role:'owner',chat:'private'}}}));
 assert.equal(res1.ok,true);
 assert.equal(res1.image?.attachment?.id,'att-shrunk-1','>500 KiB painting must shrink via options.media.ffmpeg and register attachment');
 assert.equal(admittedCalls[0][0].mediaType,'image/jpeg');
 assert.match(await readFile(fallbackMarker,'utf8'),/stub-media-ffmpeg/,'Fallback options.media.ffmpeg executable must be invoked');

 // 2. Explicit valid bili.ffmpegPath -> must be preferred over options.media.ffmpeg
 const cfgExplicit=normalize({enabled:true,dryRun:false,botQQ:'20000002',ownerQQ:'10000001',imageGen:{enabled:true,seeOwn:true},bili:{ffmpegPath:explicitFfmpeg}});
 let factory2;
 const adapter2=createImageAdapter({},options1,{
  getConfig:()=>cfgExplicit,getNative:()=>({hub,onebot}),getRoute:()=>qqRoute,
  client:{enabled:true,generate:async()=>largePng,recover:async()=>largePng},
 });
 adapter2.module().setup({core:{hub,local:{active:()=>false}},dsh,config:()=>cfgExplicit,lazy:()=>({addEvent(){}}),route(){},onDispose(){},log:{info(){},warn(){},debug(){}},tool(fn){factory2=fn;}});
 const tool2=factory2({chat:{chatId:'private:10000001',kind:'private',userId:'10000001'},sessionId:'qq-r2-2'})[0];
 const res2=await tool2.execute({prompt:'星空小鲸鱼'},actor('r2-2','请画一只星空小鲸鱼',{sessionId:'qq-r2-2',source:{kind:'aurabot',humanText:'请画一只星空小鲸鱼',speaker:{role:'owner',chat:'private'}}}));
 assert.equal(res2.ok,true);
 assert.equal(res2.image?.attachment?.id,'att-shrunk-2');
 assert.match(await readFile(explicitMarker,'utf8'),/stub-explicit-ffmpeg/,'Explicit valid bili.ffmpegPath must take precedence over options.media.ffmpeg');
});
