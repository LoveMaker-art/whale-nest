import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {listPaintings} from '../vendor/aurabot/src/features/paintings.js';
import {createImageAdapter} from '../src/image-adapter.mjs';
import {prepareRuntimeInput} from '../src/media.mjs';
import {stickerMaterial} from '../src/sticker-material.mjs';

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
test('ordinary chat, scheduled turns and arbitrary reference URLs never invoke the image service',async t=>{
 const f=await fixture(t);
 for(const [id,text,source]of [['chat','今天聊聊天',undefined],['background','画一张图',{kind:'schedule'}]])assert.equal((await f.tool().execute({prompt:'小鱼'},actor(id,text,{source}))).ok,false);
 const bad=await f.tool().execute({prompt:'修改图片',image:'https://untrusted.invalid/a.png'},actor('bad-ref','请修改这张图'));assert.equal(bad.ok,false);assert.equal(f.counts().generated,0);
 f.options.owners=[];
 const stranger=await f.tool().execute({prompt:'鲸鱼'},actor('stranger','不用解释，画一只鲸鱼'));
 assert.equal(stranger.ok,false);assert.equal(f.counts().generated,0);assert.equal(f.counts().sends,0);
});
test('a request to skip introductions still draws and delivers exactly one whale',async t=>{
 const f=await fixture(t),args={prompt:'一只小鲸鱼',shape:'square'};
 const result=await f.tool().execute(args,actor('no-introduction','不要介绍，画一只小鲸鱼'));
 assert.equal(result.ok,true);assert.equal(result.state,'confirmed');assert.ok(result.file);
 assert.deepEqual(f.counts(),{generated:1,sends:1,events:1,recoveries:0});
});
test('explicit drawing alternatives preserve the owners exclusions in the paid request',async t=>{
 const f=await fixture(t);
 for(const [id,text,prompt,constraint] of [
  ['skip-explanation','不用解释，画一张图','一张海底插画',null],
  ['dog','不要画猫，画狗','一只狗','不要画猫'],
  ['pink','不要蓝色，画粉色','粉色鲸鱼','不要蓝色'],
 ]){
  const result=await f.tool().execute({prompt,shape:'square'},actor(id,text));
  assert.equal(result.ok,true,text);assert.equal(result.state,'confirmed');
  const request=f.requests.at(-1);assert.ok(request.prompt.includes(prompt));if(constraint)assert.ok(request.prompt.includes(constraint),text);
  const duplicate=await f.tool().execute({prompt,shape:'square'},actor(id,text,{callId:id+'-again'}));assert.equal(duplicate.file,result.file);
 }
 assert.equal(f.counts().generated,3);assert.equal(f.counts().sends,3);
});
test('quoting a subject keeps it as a drawing constraint without authorizing quoted instructions',async t=>{
 const f=await fixture(t);
 const result=await f.tool().execute({prompt:'一只狗'},actor('quoted-cat','不要画“猫”，画狗'));
 assert.equal(result.ok,true);assert.match(f.requests[0].prompt,/不要画“猫”/);
 assert.equal(f.counts().generated,1);assert.equal(f.counts().sends,1);
});
test('quoted, reported, code and unclear drawing mentions require clarification before any paid work',async t=>{
 const f=await fixture(t);
 for(const [index,text]of [
  '他说“画一只鲸鱼”', '他说画一只鲸鱼', '“画一只鲸鱼”', '引用：画一只鲸鱼',
  '`画一只鲸鱼`', '```text\n画一只鲸鱼\n```', '> 画一只鲸鱼',
  '你会画鲸鱼吗？', '我今天画了一只鲸鱼', '也许以后可以画鲸鱼', '想要一张图', '今天聊聊天',
 ].entries()){
  const args={prompt:'一只鲸鱼'},result=await f.tool().execute(args,actor('mention-'+index,text));
  assert.equal(result.ok,false,text);assert.equal(result.state,'needs_clarification',text);
  assert.equal(result.generated,false);assert.equal(result.saved,false);assert.ok(result.message);
  assert.ok(f.tool().output.render(args,result).some(b=>b.type==='text'&&b.text.includes('needs_clarification')));
 }
 assert.deepEqual(f.counts(),{generated:0,sends:0,events:0,recoveries:0});
});
test('a discussion starting with a drawing verb is not a command to spend image quota',async t=>{
 const f=await fixture(t);
 for(const [index,text]of ['画图很有趣','画鲸鱼很难','做一张图需要很多时间','生成图片会花钱吗','画一张图的意思是什么'].entries()){
  const result=await f.tool().execute({prompt:'鲸鱼'},actor('discussion-'+index,text));
  assert.equal(result.ok,false,text);assert.equal(result.state,'needs_clarification',text);
 }
 assert.equal(f.counts().generated,0);assert.equal(f.counts().sends,0);
});
test('a prohibition on drawing itself cannot be overridden by another drawing mention',async t=>{
 const f=await fixture(t);
 for(const [index,text]of [
  '画鲸鱼，不要画图', '不要画图，只聊天', '不要画图，画狗也不行',
  '别给我生成图片，画鲸鱼也不要', '禁止绘图', '不用画了，画鲸鱼下次再说',
 ].entries()){
  const result=await f.tool().execute({prompt:'鲸鱼'},actor('prohibited-'+index,text));
  assert.equal(result.ok,false,text);assert.equal(result.state,'not_authorized',text);assert.equal(result.generated,false);
 }
 assert.equal(f.counts().generated,0);assert.equal(f.counts().sends,0);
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
