import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile,copyFile,rm,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {bridgeDirectory,bootBridge} from './bridge-helper.mjs';
import {buildRuntimeBase} from '../scripts/build-runtime-base.mjs';
import {extendRuntimeEntry} from '../src/runtime-extension.mjs';
import {enablePlatformSpeech} from '../src/runtime-upgrade.mjs';
import {parseWav} from '../vendor/aurabot/src/voice/wav.js';
import {readBridgeHistory} from '../src/bridge-history.mjs';
import {prepareRuntimeInput} from '../src/media.mjs';
import {createSpeechClient,defaultPlatformVoice} from '../src/speech.mjs';
import {createStickers} from '../src/stickers.mjs';

test('native read-only queries can append one sticker after body acknowledgement; failed reads and writes cannot',{timeout:90000},async t=>{
 const dir=await bridgeDirectory();dir.biliFixture=true;dir.options.clawchat.delivery.mediaEnabled=true;
 dir.options.expressions={enabled:true,stickerChance:1,voiceChance:0};
 await writeFile(dir.configPath,JSON.stringify(dir.options));const bridge=await bootBridge(dir);
 t.after(async()=>{await bridge.close();await rm(dir.root,{recursive:true,force:true});});
 const sessionId='read-query-stickers';await bridge.request('create',{sessionId,whalenestChatId:'dm-alice',cwd:dir.root,model:dir.options.model});
 const command=(name,args)=>'FOUNDATION_TOOL '+JSON.stringify({name,args});
 await bridge.turn(sessionId,'tag-library','请给大肥鱼开心加上庆祝标签。\n'+command('companion_stickers',{action:'update',query:'大肥鱼开心',tags:['庆祝']}));
 await bridge.request('companionExpression',{sessionId,inputId:'tag-library',allowVoice:false});
 const sent=async()=>{try{return(await readFile(join(dir.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);}catch{return [];}};
 const cases=[['recall_memory',{query:'兴趣'},true],['bili_explore',{query:'鲸鱼'},true],['companion_memory',{action:'get',id:'missing'},false],['remember',{text:'TEST_STICKER_WRITE'},false]];
 for(const [n,[name,args,allowed]]of cases.entries()){
  const inputId='query-'+n,before=(await sent()).length;
  await bridge.turn(sessionId,inputId,'运维自测：我拿到offer真开心，请帮我查询相关资料。STICKER_FIXTURE_CELEBRATE\n'+command(name,args));
  const result=await bridge.request('companionExpression',{sessionId,inputId,allowVoice:false});
  assert.equal((await sent()).length,before,'No sticker before body acknowledgement');
  assert.equal(result.stickerPending===true,allowed,name);
  await bridge.request('companionExpression',{sessionId,inputId,allowVoice:false,afterReply:true});
  await bridge.request('companionExpression',{sessionId,inputId,allowVoice:false,afterReply:true});
  assert.equal((await sent()).length,before+Number(allowed),'One sticker per acknowledged read reply');
 }
});

test('native reply exit sends mood-driven voice/sticker once, preserves text history and original manual voice',{timeout:120000},async t=>{
 const dir=await bridgeDirectory();let bridge,adapter,session,tts=0,stall=false;const pcm=parseWav(await readFile(new URL('./fixtures/media/audio.wav',import.meta.url))).data;
 const server=createServer(async(req,res)=>{for await(const _ of req){};tts++;if(stall)return;res.writeHead(200,{'content-type':'audio/pcm'});res.end(pcm);});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await session?.close();await adapter?.close();await bridge?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir.root,{recursive:true,force:true});});
 const provider=join(dir.root,'provider.json');await writeFile(provider,JSON.stringify({models:{providers:{clawling:{apiKey:'native-key',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}}}}));
 dir.options.owners=dir.options.owners.filter(owner=>owner.channel==='clawchat');
 dir.options.expressions={enabled:true,voiceChance:1,stickerChance:1};dir.options.speech=enablePlatformSpeech({provider:'clawling',providerConfigPath:provider});dir.options.clawchat.delivery.mediaEnabled=true;
 await writeFile(dir.configPath,JSON.stringify(dir.options));await mkdir(join(dir.options.home,'companion/aurabot-v1'),{recursive:true});await writeFile(join(dir.options.home,'companion/aurabot-v1/instance.json'),JSON.stringify(dir.options));
 const base=await import(pathToFileURL(await buildRuntimeBase(join(dir.root,'runtime-base'))));
 let runtimeId,registered;
 const context={bindingId:'agent',chatId:'dm-alice',sessionId:'expression-test',onRuntimeThreadId:id=>{runtimeId=id;}};
 async function start(){bridge=await bootBridge(dir);const entry=base.createDeepSeekHarnessOfficialPluginEntry({runtimeAdapter:{probeExecutable:()=>({path:process.execPath}),createBridge:async()=>bridge}});
 await extendRuntimeEntry(entry).activate({installationConfiguration:{},hostCapabilities:{get:()=>({register:p=>{registered=p;}})}});
 adapter=registered.create({homePath:dir.options.home,profile:'whalenest'},{});session=await adapter.start({...context,...(runtimeId?{runtimeThreadId:runtimeId}:{})});}
 await start();const prompt=(turnId,prompt)=>Array.fromAsync(session.prompt({turnId,prompt,workspace:{workingDirectory:dir.root},model:dir.options.model}));
 const command=(name,args)=>'运维自测 FOUNDATION_TOOL '+JSON.stringify({name,args});
 await bridge.control('expressionConfigure',{voiceEnabled:false});
 await prompt('tag-sticker','请给大肥鱼开心加上庆祝标签。'+command('companion_stickers',{action:'update',query:'大肥鱼开心',tags:['庆祝']}));
 await bridge.control('expressionConfigure',{voiceEnabled:true});
 const result=await prompt('auto-first','运维自测：我拿到 offer 了！STICKER_FIXTURE_CELEBRATE VOICE_ZH_FIXTURE');
 assert.equal(tts,1);const final=result.findLast(a=>a.kind==='assistant'&&a.data?.outputKind==='final');assert.equal(final.text,'');
 assert.ok(!result.some(a=>a.kind==='assistant'&&a.text==='好呀，fixture complete'),'Original short reply is not duplicated as text');
 const sent=()=>readFile(join(dir.root,'delivered.jsonl'),'utf8').then(s=>s.trim().split('\n').map(JSON.parse).filter(r=>r.tool!=='clawchat_send_message'));
 assert.deepEqual((await sent()).map(r=>r.tool),['clawchat_send_voice','clawchat_send_image'],'A confirmed voice is the primary reply for its selected sticker');
 assert.equal(session.afterClawChatReply,undefined,'Core never needs our private after-reply extension');
 assert.doesNotMatch(JSON.stringify(result),/whalenest-sticker|stickerPending/);
 const history=await readBridgeHistory(bridge,runtimeId);assert.ok(history.events.some(e=>e.type==='assistant/message'&&JSON.stringify(e.data).includes('fixture complete')));
 await session.close();session=null;await adapter.close();adapter=null;await bridge.close();bridge=null;await start();
 await bridge.request('resume',{sessionId:runtimeId,whalenestChatId:'dm-alice'});
 const replay=await bridge.request('companionExpression',{sessionId:runtimeId,inputId:'auto-first'});assert.equal(replay.voice.state,'confirmed');assert.equal(tts,1);assert.equal((await sent()).length,2);
 await prompt('manual-voice','运维自测 SEND_VOICE_FIXTURE 请用语音回复。');assert.equal(tts,2);assert.equal((await sent()).length,3,'Manual voice is not duplicated by automatic expression');
 await prompt('disable-expression',command('companion_expression',{action:'update',patch:{enabled:false}}));
 let saved=await readBridgeHistory(bridge,runtimeId);
 let toolResult=saved.events.findLast(e=>e.type==='tool/result');
 assert.match(JSON.stringify(toolResult.data.message.content),/voiceChance/,'The model must receive actual settings, not just a success checkmark');
 const qq=await prompt('qq-status-facts',command('companion_qq',{action:'status'}));
 saved=await readBridgeHistory(bridge,runtimeId);const qr=saved.events.findLast(e=>e.type==='tool/result');
 const resultContent=JSON.stringify(qr.data.message.content);
 assert.match(resultContent,/status/);assert.doesNotMatch(resultContent,/userMessage/);
 const shown=qq.findLast(a=>a.kind==='assistant'&&a.data?.outputKind==='final');
 assert.equal(shown.text,'fixture complete');assert.equal(shown.data.qqManagement,true);
 assert.equal(tts,2,'QQ management never enables automatic voice');
 const fallback=await prompt('qq-status-fallback','QQ_REPLY_MODEL_FAIL '+command('companion_qq',{action:'status'}));
 const qqFallbacks=fallback.filter(a=>a.kind==='assistant'&&a.data?.qqFallback);
 assert.equal(qqFallbacks.length,1);
 assert.match(qqFallbacks[0].text,/QQ接入尚未配置/);
 assert.doesNotMatch(qqFallbacks[0].text,/fixture-final-unavailable/);
 assert.equal(tts,2,'Verified QQ result still uses text when the model fails after the tool');
 await copyFile(resolve('test/fixtures/media/animation.gif'),join(dir.root,'sticker.gif'));
 await prompt('add-sticker','请收录这张图片为表情。'+command('companion_stickers',{action:'add',filePath:join(dir.root,'sticker.gif'),name:'测试表情',tags:['不随机']}));
 assert.equal((await bridge.request('companionStatus',{sessionId:runtimeId})).expressions.stickerCount,2);
 await prompt('list-stickers',command('companion_stickers',{action:'list'}));
 saved=await readBridgeHistory(bridge,runtimeId);toolResult=saved.events.findLast(e=>e.type==='tool/result');
 assert.match(JSON.stringify(toolResult.data.message.content),/测试表情/,'The actual tool-result message must contain library names');
 await prompt('send-sticker',command('companion_stickers',{action:'send',query:'测试表情'}));assert.equal((await sent()).length,4);
 await prompt('delete-sticker','请删除这张表情。'+command('companion_stickers',{action:'delete',query:'测试表情'}));assert.equal((await bridge.request('companionStatus',{sessionId:runtimeId})).expressions.stickerCount,1);
 assert.equal(tts,2);assert.equal((await bridge.request('companionStatus',{sessionId:runtimeId})).memory.usage.modelRequests,0);
 await bridge.control('expressionConfigure',{enabled:true,voiceEnabled:true,voiceChance:1,stickerChance:0});
 for(const variant of ['UNSOLICITED','CELEBRATE','INVALID','MULTIPLE','COMFORT']){
   await bridge.control('expressionConfigure',{stickerChance:variant==='UNSOLICITED'?0:1,voiceEnabled:false});
   const id='scene-'+variant;
   const text='运维自测这轮是普通聊天 STICKER_FIXTURE_'+variant;
   const activities=await prompt(id,text);
   assert.doesNotMatch(JSON.stringify(activities),/whalenest-sticker|stickerPending/);
 }
 const trace=(await readFile(join(dir.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 const chanceMiss=trace.filter(r=>r.messages.findLast(m=>m.source?.kind==='user')?.content.some(c=>c.text?.includes('STICKER_FIXTURE_UNSOLICITED')));
 const chanceHit=trace.filter(r=>r.messages.findLast(m=>m.source?.kind==='user')?.content.some(c=>c.text?.includes('STICKER_FIXTURE_CELEBRATE')));
 assert.equal(chanceMiss.length,1);assert.equal(chanceHit.length,2,'One provider request for each of the two celebration turns');
 assert.ok(!JSON.stringify(chanceMiss[0].messages.findLast(m=>m.source?.kind==='runtime-context')).includes('本轮已抽中自动配表情'));
 assert.ok(JSON.stringify(chanceHit.at(-1).messages.findLast(m=>m.source?.kind==='runtime-context')).includes('本轮已抽中自动配表情'));
 assert.equal((await sent()).length,5,'Only another valid celebration triggers a sticker');
 await bridge.control('expressionConfigure',{stickerChance:0,voiceEnabled:true});
 const long=await prompt('long-reply','运维自测 LONG_EXPRESSION_FIXTURE');assert.equal(tts,2);assert.equal(long.findLast(a=>a.data?.outputKind==='final').text,'长'.repeat(120));
 const englishReply=await prompt('english-no-tts','运维自测：Hi there!');assert.equal(tts,2,'Pure English reply skips automatic Chinese TTS');assert.equal(englishReply.findLast(a=>a.data?.outputKind==='final').text,'fixture complete');
 stall=true;const inflight=prompt('cancel-automatic','运维自测，今天怎么样？VOICE_ZH_FIXTURE');await bridge.wait(()=>tts===3);
 const cancelled=await Promise.race([session.cancel(),new Promise((_,reject)=>setTimeout(()=>reject(Error('Automatic expression cancellation was blocked behind its own request')),5000))]);
 assert.equal(cancelled,true);const cancelledOutput=await inflight;assert.equal(cancelledOutput.findLast(a=>a.data?.outputKind==='final').text,'好呀，fixture complete');assert.equal((await sent()).length,5);
});

test('native ASR input triggers the native voice tool and one audio delivery, with receipt reuse after restart',{timeout:90000},async t=>{
 const dir=await bridgeDirectory();let bridge,adapter,session;const calls={asr:0,tts:0},errors=[];const wav=await readFile(new URL('./fixtures/media/audio.wav',import.meta.url)),pcm=parseWav(wav).data;
 const server=createServer(async(req,res)=>{try{let body='';for await(const p of req)body+=p.toString('utf8');assert.equal(req.headers.authorization,'Bearer native-key');if(req.url==='/v1/audio/transcriptions'){calls.asr++;assert.match(body,/fun-asr-flash/);assert.match(body,/name="language"\r\n\r\nzh/);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({text:'SEND_VOICE_FIXTURE 请用语音回复。'}));}else{assert.equal(req.url,'/v1/audio/speech');calls.tts++;const j=JSON.parse(body);assert.equal(j.voice,defaultPlatformVoice);assert.equal(j.response_format,'pcm');res.writeHead(200,{'content-type':'audio/pcm'});res.end(pcm);}}catch(e){errors.push(e.message);res.writeHead(500);res.end();}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{await session?.close();await adapter?.close();await bridge?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir.root,{recursive:true,force:true});});
 const provider=join(dir.root,'provider.json');await writeFile(provider,JSON.stringify({models:{providers:{clawling:{apiKey:'native-key',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}}}}));
 dir.options.speech=enablePlatformSpeech({provider:'clawling',providerConfigPath:provider});dir.options.clawchat.delivery.mediaEnabled=true;dir.options.expressions={enabled:true};await writeFile(dir.configPath,JSON.stringify(dir.options));
 const instance=join(dir.options.home,'companion/aurabot-v1');await mkdir(instance,{recursive:true});await writeFile(join(instance,'instance.json'),JSON.stringify(dir.options));await copyFile(resolve('test/fixtures/media/audio.wav'),join(dir.root,'audio.wav'));
 const {createDeepSeekHarnessOfficialPluginEntry}=await import(pathToFileURL(await buildRuntimeBase(join(dir.root,'runtime'))));
 bridge=await bootBridge(dir);let providerAdapter;const base=createDeepSeekHarnessOfficialPluginEntry({runtimeAdapter:{probeExecutable:()=>({path:process.execPath}),createBridge:async()=>bridge}});await extendRuntimeEntry(base).activate({installationConfiguration:{},hostCapabilities:{get:()=>({register:p=>{providerAdapter=p;}})}});adapter=providerAdapter.create({homePath:dir.options.home,profile:'whalenest'},{});
 let runtimeId;const context={bindingId:'agent',chatId:'dm-alice',sessionId:'speech',onRuntimeThreadId:id=>{runtimeId=id;},cacheMedia:async()=>join(dir.root,'audio.wav')};session=await adapter.start(context);
 const input={turnId:'voice-native-once',prompt:'运维自测，请根据语音回复。',workspace:{workingDirectory:dir.root},model:dir.options.model,media:[{kind:'audio',mime:'audio/wav',name:'audio.wav',url:'https://media.fixture/audio.wav'}]};
 const activities=await Array.fromAsync(session.prompt(input));assert.deepEqual(calls,{asr:1,tts:1});assert.deepEqual(errors,[]);
 assert.equal(activities.findLast(a=>a.kind==='assistant'&&a.data?.outputKind==='final').text,'','Confirmed manual voice must not add a text confirmation');
 const history=await readBridgeHistory(bridge,runtimeId),result=history.events.findLast(e=>e.type==='tool/result').data.message;
 assert.equal(JSON.parse(result.content.find(b=>b.type==='text').text).state,'confirmed','Native tool history must retain the structured receipt');
 assert.ok(history.events.some(e=>e.type==='assistant/message'&&e.data.message.content.some(b=>b.text==='fixture complete')),'Suppressing a chat bubble must preserve the native model answer');
 const sent=(await readFile(join(dir.root,'delivered.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(sent.length,1);assert.equal(sent[0].tool,'clawchat_send_voice');assert.ok(sent[0].input.duration_ms>0);assert.equal(parseWav(Buffer.from(sent[0].artifact,'base64')).rate,22050);
 const status=await bridge.request('companionStatus',{sessionId:runtimeId});assert.equal(status.tools.filter(x=>x==='send_voice').length,1);
 await session.close();session=null;await adapter.close();adapter=null;await bridge.close();bridge=await bootBridge(dir);
 const prepared=await prepareRuntimeInput(input,context,dir.options,createSpeechClient(dir.options));await bridge.request('resume',{sessionId:runtimeId,whalenestChatId:'dm-alice'});await bridge.request('prompt',{sessionId:runtimeId,inputId:input.turnId,text:prepared.prompt});assert.deepEqual(calls,{asr:1,tts:1});assert.equal((await readFile(join(dir.root,'delivered.jsonl'),'utf8')).trim().split('\n').length,1);
});

test('US-004 native: 72h turn-3 light capability hint injects once on turn 3, consumes on turn/end completed, and skips self-tests and turn 4',{timeout:90000},async t=>{
 const dir=await bridgeDirectory();
 dir.options.onboarding={enabled:true};
 await writeFile(dir.configPath,JSON.stringify(dir.options));
 const bridge=await bootBridge(dir);
 t.after(async()=>{await bridge.close();await rm(dir.root,{recursive:true,force:true});});
 const sessionId='onboarding-hint-native';
 await bridge.request('create',{sessionId,whalenestChatId:'dm-alice',cwd:dir.root,model:dir.options.model});
 const readTrace=async()=>(await readFile(join(dir.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 const latestContext=row=>JSON.stringify(row.messages.findLast(m=>m.source?.kind==='runtime-context')??'');

 // Self-test must not count toward ownerTurns or trigger hint
 await bridge.turn(sessionId,'st-0','运维自测：预检');
 assert.equal((await bridge.control('policyState')).onboarding.ownerTurns,0);

 // Turn 1 & Turn 2: zero injection
 await bridge.turn(sessionId,'turn-1','今天天气真好');
 await bridge.turn(sessionId,'turn-2','你在干嘛呀');
 let traces=await readTrace();
 assert.equal(traces.filter(r=>latestContext(r).includes('前72小时轻提示')).length,0);
 assert.equal((await bridge.control('policyState')).onboarding.callHintDone,false);

 // Turn 3: injected once in Turn 3's runtime-context and marked consumed on turn/end completed
 await bridge.turn(sessionId,'turn-3','平时我们还能玩点啥');
 traces=await readTrace();
 assert.equal(latestContext(traces.at(-1)).includes('前72小时轻提示'),true);
 assert.equal((await bridge.control('policyState')).onboarding.callHintDone,true);

 // Turn 4: zero new injection in Turn 4's runtime-context
 await bridge.turn(sessionId,'turn-4','晚饭吃什么好');
 traces=await readTrace();
 assert.equal(latestContext(traces.at(-1)).includes('前72小时轻提示'),false);
 assert.equal(traces.filter(r=>latestContext(r).includes('前72小时轻提示')).length,1);
});

test('Stage 2 US-003 native: 4-act prologue injects naming once, stops asking after companion_addressing set, injects settling once on turn 3, and includes daily language adaptation',{timeout:90000},async t=>{
 const dir=await bridgeDirectory();
 dir.options.onboarding={enabled:true};
 await writeFile(dir.configPath,JSON.stringify(dir.options));
 const bridge=await bootBridge(dir);
 t.after(async()=>{await bridge.close();await rm(dir.root,{recursive:true,force:true});});
 const sessionId='onboarding-prologue-native';
 await bridge.request('create',{sessionId,whalenestChatId:'dm-alice',cwd:dir.root,model:dir.options.model});
 const readTrace=async()=>(await readFile(join(dir.root,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 const latestContext=row=>JSON.stringify(row.messages.findLast(m=>m.source?.kind==='runtime-context')??'');

 // Turn 1: injects naming hint (NOT settling) + daily language adaptation; calling companion_addressing(set) immediately advances to settling
 const setCall='FOUNDATION_TOOL '+JSON.stringify({name:'companion_addressing',args:{action:'set',name:'阿白'}});
 await bridge.turn(sessionId,'p-turn-1','你好呀，以后叫我阿白吧 '+setCall);
 let traces=await readTrace();
 const t1Ctx=latestContext(traces.find(r=>JSON.stringify(r.messages).includes('以后叫我阿白吧')));
 assert.match(t1Ctx,/初遇序章 · 自然认人/);
 assert.equal(t1Ctx.includes('前72小时轻提示'),false,'Turn 1 must not stack settling hint with naming hint');
 assert.match(t1Ctx,/无视客户端或系统界面语言，日常交流一律使用自然简体中文回复/);
 assert.match(t1Ctx,/仅当对方明确要求翻译或指定用外语写作时/);
 assert.equal((await bridge.control('policyState')).onboarding.prologueStage,'settling');

 // Turn 2: already named -> ZERO naming hint and ZERO settling hint
 await bridge.turn(sessionId,'p-turn-2','今天工作有点累');
 traces=await readTrace();
 const t2Ctx=latestContext(traces.at(-1));
 assert.equal(t2Ctx.includes('初遇序章'),false,'Turn 2 after naming must not repeat naming or inject settling early');
 assert.equal((await bridge.control('policyState')).onboarding.prologueStage,'settling');

 // Turn 3: injects ONLY settling hint once and advances to echo_pending on completion
 await bridge.turn(sessionId,'p-turn-3','你平时喜欢干嘛');
 traces=await readTrace();
 const t3Ctx=latestContext(traces.at(-1));
 assert.match(t3Ctx,/初遇序章 · 无痕安家/);
 assert.equal(t3Ctx.includes('自然认人'),false,'Turn 3 must never stack naming and settling hints');
 assert.equal((await bridge.control('policyState')).onboarding.prologueStage,'echo_pending');

 // Turn 4: ZERO prologue hint
 await bridge.turn(sessionId,'p-turn-4','晚安啦');
 traces=await readTrace();
 assert.equal(latestContext(traces.at(-1)).includes('初遇序章'),false);
});

test('Stage 2 US-006: stickers manualCall hook covers qq_send_shot and companion_songs send/file while allowing read-only song queries',()=>{
 const stickers=createStickers({instanceId:'expr-manual',dataDir:'/tmp/whalenest-expr-manual',owners:[]},{getConfig:()=>({}),getNative:()=>({})});
 assert.equal(stickers.ports.manualCall({name:'qq_send_shot',arguments:{file:'shot.png'}}),true);
 assert.equal(stickers.ports.manualCall({name:'companion_songs',arguments:{action:'send',operationId:'op1'}}),true);
 assert.equal(stickers.ports.manualCall({name:'companion_songs',arguments:{action:'file',operationId:'op1',format:'lyrics'}}),true);
 assert.equal(stickers.ports.manualCall({name:'companion_songs',arguments:{action:'list'}}),false);
 assert.equal(stickers.ports.manualCall({name:'companion_songs',arguments:{action:'inspect',operationId:'op1'}}),false);
 assert.equal(stickers.ports.manualCall({name:'companion_songs',arguments:'{bad-json'}),true);
});
