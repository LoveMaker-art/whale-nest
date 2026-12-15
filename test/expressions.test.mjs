import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {createMood} from '../vendor/aurabot/src/features/companion.js';
import {createExpressions,isLikelyNonChineseReply} from '../src/expressions.mjs';
import {createCompanionPolicy} from '../src/companion-policy.mjs';
import {createExpressionSettings} from '../src/expression-settings.mjs';
import {createVoiceAdapter} from '../src/voice-adapter.mjs';

function agent(inputId,text='好呀，今天很开心',source='user',reply='今天很开心！'){
 const events=[{seq:0,type:'turn/start',data:{}},{seq:1,type:'user/message',data:{message:{source:{kind:source,connectInputId:inputId},content:[{type:'text',text}]}}},
 {seq:2,type:'assistant/message',data:{message:{content:[{type:'text',text:reply}]}}},{seq:3,type:'turn/end',data:{reason:{kind:'completed'}}}];
 return{id:'session',session:{seq:3,eventAt:n=>events[n]}};
}
test('original mood changes expression probability; persisted results do not regenerate or resend',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-expression-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});
 process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const cfg=normalize({mood:{enabled:true,judge:false},stickers:{caption:false},dryRun:true});
 const mood=createMood({getConfig:()=>cfg}),route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
 const options={instanceId:'test',dataDir,cwd:root,owners:[route],clawchat:{route},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
 let paused=false,tts=0,send=0;
 const deps={getConfig:()=>cfg,mood,policy:{status:()=>({settings:{paused}})},random:()=>0.17,
 speech:{async synthesize(){tts++;return{path:join(root,'audio.wav'),duration:100};}},senderFor:()=>({async send(){return{state:'confirmed',messageId:'ack-'+(++send)};}})};
 let expressions=await createExpressions({},options,deps);assert.equal(expressions.status().stickerCount,1);
 await expressions.reply(agent('normal'),'normal');assert.equal(tts,0,'0.17 exceeds the original neutral 0.15');
 mood.nudge(40,'开心');const result=await expressions.reply(agent('happy'),'happy');assert.equal(tts,1);assert.equal(result.replacementText,'');assert.equal(send,1);
 const receipts=join(dataDir,'expressions/receipts');
 const savedVoice=(await Promise.all((await readdir(receipts)).map(async name=>({file:join(receipts,name),value:JSON.parse(await readFile(join(receipts,name),'utf8'))})))).find(r=>r.value.voice);
 savedVoice.value.result.replacementText='（语音回复）';await writeFile(savedVoice.file,JSON.stringify(savedVoice.value));
 await expressions.dispose();expressions=await createExpressions({},options,deps);t.after(()=>expressions.dispose());
 const repeated=await expressions.reply(agent('happy'),'happy');assert.equal(repeated.voice.messageId,result.voice.messageId);assert.equal(repeated.replacementText,'');assert.equal(tts,1);assert.equal(send,1);
 assert.equal(JSON.parse(await readFile(savedVoice.file,'utf8')).result.replacementText,'');
 await expressions.reply(agent('text-only','请用文字回复'),'text-only');assert.equal(tts,1);
 await expressions.reply(agent('schedule','定时任务','schedule'),'schedule');assert.equal(send,1);
 paused=true;await expressions.reply(agent('paused'),'paused');assert.equal(send,1);
 paused=false;expressions.configure({enabled:false});await expressions.reply(agent('off'),'off');assert.equal(send,1);
});

test('manual voice omits a follow-up only for matching confirmed tool results, including when automatic expression is off',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-manual-voice-reply-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const cfg=normalize({dryRun:true}),route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
 const options={instanceId:'manual-voice',dataDir,cwd:root,owners:[route],clawchat:{route},expressions:{enabled:true}};
 const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy:{status:()=>({settings:{paused:true}})},
  speech:{synthesize:async()=>{throw Error('must not synthesize again');}},senderFor:()=>({send:async()=>{throw Error('must not send again');}})});
 t.after(()=>expressions.dispose());expressions.configure({enabled:false});
 const manual=(result,{callId='voice-call',resultId=callId,extra=false}={})=>{
  const events=[{seq:0,type:'turn/start',data:{}},
   {seq:1,type:'user/message',data:{message:{source:{kind:'user',connectInputId:'manual'},content:[{type:'text',text:'请用语音回复'}]}}},
   {seq:2,type:'assistant/message',data:{message:{content:[{type:'tool-call',id:callId,name:'send_voice'},...(extra?[{type:'tool-call',id:'other',name:'companion_update'}]:[])]}}},
   {seq:3,type:'tool/result',data:{message:{toolCallId:resultId,content:[{type:'text',text:JSON.stringify(result)}]}}},
   {seq:4,type:'assistant/message',data:{message:{content:[{type:'text',text:'发好了'}]}}},
   {seq:5,type:'turn/end',data:{reason:{kind:'completed'}}}];
  return{id:'session',session:{seq:5,eventAt:n=>events[n]}};
 };
 const confirmed={state:'confirmed',messageId:'real-audio-ack',kind:'audio'};
 assert.equal((await expressions.reply(manual(confirmed),'manual')).replacementText,'');
 for(const result of [{state:'failed'},{state:'uncertain'},{state:'confirmed'}, {...confirmed,textReply:true}])
  assert.equal((await expressions.reply(manual(result),'manual')).replacementText,undefined);
 assert.equal((await expressions.reply(manual(confirmed,{resultId:'unrelated-call'}),'manual')).replacementText,undefined);
 assert.equal((await expressions.reply(manual(confirmed,{extra:true}),'manual')).replacementText,undefined);
});

test('unconfirmed automatic voice preserves text, is not retried, and starter deletion survives restart',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-expression-failure-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const cfg=normalize({voice:{autoChance:1},stickers:{autoChance:0,caption:false},mood:{enabled:true,judge:false},dryRun:true});
 const route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
 const options={instanceId:'failure',dataDir,cwd:root,owners:[route],clawchat:{route},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
 let calls=0;const deps={getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy:{status:()=>({settings:{paused:false}})},random:()=>0,
 speech:{async synthesize(){calls++;throw Error('uncertain upstream result');}},senderFor:()=>({async send(){throw Error('must not send');}})};
 let expressions=await createExpressions({},options,deps);
 const result=await expressions.reply(agent('uncertain'),'uncertain');assert.equal(result.replacementText,undefined);assert.equal(result.voice.state,'unconfirmed');
 await expressions.reply(agent('uncertain'),'uncertain');assert.equal(calls,1);
 await assert.rejects(()=>expressions.reply(agent('uncertain'),'wrong-input'),/different native input/);
 expressions.cancel('session','early-cancel');assert.equal((await expressions.reply(agent('early-cancel'),'early-cancel')).state,'cancelled');assert.equal(calls,1);
 await expressions.store.remove(expressions.store.library().items[0].md5,{fromQQ:false});await expressions.dispose();
 expressions=await createExpressions({},options,deps);assert.equal(expressions.status().stickerCount,0,'Deleting the starter is respected');await expressions.dispose();
});

test('account and plugin update replies preserve text without automatic mood media',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-expression-qq-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const cfg=normalize({voice:{autoChance:1},stickers:{autoChance:1,caption:false},mood:{enabled:true,judge:false},dryRun:true});
 const route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
 const options={instanceId:'qq-quiet',dataDir,cwd:root,owners:[route],clawchat:{route},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
 let sends=0,voices=0;
 const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy:{status:()=>({settings:{paused:false}})},random:()=>0,
  speech:{synthesize:async()=>{voices++;return {path:join(root,'voice.wav')};}},senderFor:()=>({send:async()=>{sends++;return {state:'confirmed',messageId:'fixture'};}})});
 t.after(()=>expressions.dispose());
 const events=[{seq:0,type:'turn/start',data:{}},{seq:1,type:'user/message',data:{message:{source:{kind:'user',connectInputId:'qq-login'},content:[{type:'text',text:'连接QQ'}]}}},
  {seq:2,type:'assistant/message',data:{message:{content:[{type:'tool-call',name:'companion_qq',arguments:{action:'start_login'}}]}}},
  {seq:3,type:'assistant/message',data:{message:{content:[{type:'text',text:'二维码暂未准备完成。'}]}}},{seq:4,type:'turn/end',data:{reason:{kind:'completed'}}}];
 const result=await expressions.reply({id:'session',session:{seq:4,eventAt:n=>events[n]}},'qq-login');
 assert.equal(result.state,'skipped');assert.equal(sends,0);assert.equal(voices,0);
 events[2].data.message.content[0]={type:'tool-call',name:'companion_update',arguments:{action:'check'}};
 assert.equal((await expressions.reply({id:'session',session:{seq:4,eventAt:n=>events[n]}},'qq-login')).state,'skipped');
 assert.equal(sends,0);assert.equal(voices,0);
});

test('US-003: first 4 owner turns guarantee 1 short voice across ClawChat and QQ, honoring text-only, voiceEnabled, >80 chars, 5th-turn cutoff, TTS failure and old-user immunity',async t=>{
 // 1. ClawChat turn 1 (120 chars) skipped -> turn 2 (30 chars) 100% voice even with random=0.99 & low mood -> turn 3 (ClawChat + QQ) reverts to 15%
 {
  const root=await mkdtemp(join(tmpdir(),'whalenest-us003-cc-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
  let at=Date.parse('2026-12-08T04:00:00Z');
  const cc={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
  const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
  const options={instanceId:'us003-cc',dataDir,cwd:root,owners:[cc,qq],clawchat:{firstBinding:true,route:cc},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
  const policy=createCompanionPolicy(options,cc,{now:()=>at});
  const cfg=normalize({ownerQQ:'10000001',botQQ:'20000002',mood:{enabled:true,judge:false},stickers:{caption:false},dryRun:true});
  const mood=createMood({getConfig:()=>cfg});mood.nudge(-40,'低落'); // voice multiplier < 1
  const settings=createExpressionSettings(options,cfg);
  let tts=0,send=0;
  const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood,policy,settings,random:()=>0.99,
   speech:{async synthesize(){tts++;return{path:join(root,'audio.wav'),duration:100};}},
   senderFor:()=>({async send(){return{state:'confirmed',messageId:'ack-'+(++send)};}})});
  t.after(()=>expressions.dispose());
  const voice=createVoiceAdapter({},options,{getConfig:()=>cfg,setConfig(){},getNative:()=>null,expressionSettings:settings,policy});

  // Turn 1: 120 chars (> 80) -> text only, does not consume firstVoiceDone
  policy.input('第一句聊聊',{id:'t1',route:cc});
  const r1=await expressions.reply(agent('t1','第一句聊聊','user','很'.repeat(120)),'t1');
  assert.equal(tts,0);assert.equal(r1.replacementText,undefined);assert.equal(policy.status().onboarding.firstVoiceDone,false);

  // Turn 2: 30 chars -> 100% guaranteed voice, confirmed -> replacementText='', firstVoiceDone=true
  policy.input('第二句短回复',{id:'t2',route:cc});
  const r2=await expressions.reply(agent('t2','第二句短回复','user','这句只有三十个字不到，刚好听见声音呀！'),'t2');
  assert.equal(tts,1);assert.equal(send,1);assert.equal(r2.replacementText,'');assert.equal(policy.status().onboarding.firstVoiceDone,true);

  // Turn 3 on ClawChat: reverts to 15% -> random 0.99 stays text
  policy.input('第三句再聊聊',{id:'t3',route:cc});
  const r3=await expressions.reply(agent('t3','第三句再聊聊','user','第三句短句回复'),'t3');
  assert.equal(tts,1);assert.equal(r3.replacementText,undefined);

  // Turn 3/4 on QQ private: shared firstVoiceDone=true -> reverts to 15%, random 0.99 stays text
  const qqItems=await voice.ports.runDelivery('private:10000001',{operationId:'qq-t3'},()=>
   voice.ports.select([{kind:'text',value:'QQ这句短回复'}],{cfg,mood:()=>({voice:1,sticker:1}),stickers:{pickForReply:()=>null},opts:{userText:'QQ你好'},chatId:'private:10000001',random:()=>0.99}));
  assert.equal(qqItems[0].kind,'text');
 }

 // 2. Reverse cross-channel: QQ private confirms first voice (group does not), then ClawChat reverts to 15%
 {
  const root=await mkdtemp(join(tmpdir(),'whalenest-us003-qq-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
  const cc={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
  const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
  const options={instanceId:'us003-qq',dataDir,cwd:root,owners:[cc,qq],clawchat:{firstBinding:true,route:cc},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
  const policy=createCompanionPolicy(options,cc,{now:()=>Date.parse('2026-12-08T04:00:00Z')});
  const cfg=normalize({ownerQQ:'10000001',botQQ:'20000002',mood:{enabled:true,judge:false},stickers:{caption:false},dryRun:true});
  const settings=createExpressionSettings(options,cfg);
  const voice=createVoiceAdapter({},options,{getConfig:()=>cfg,setConfig(){},getNative:()=>null,expressionSettings:settings,policy});
  policy.input('QQ第一句',{id:'qt1',route:qq});

  // Group chat must NEVER trigger owner onboarding voice guarantee
  const grp=await voice.ports.runDelivery('group:999',{operationId:'grp-1'},()=>
   voice.ports.select([{kind:'text',value:'群里短句'}],{cfg,mood:()=>({voice:1,sticker:1}),stickers:{pickForReply:()=>null},opts:{userText:'群里聊'},chatId:'group:999',random:()=>0.99}));
  assert.equal(grp[0].kind,'text');

  // QQ owner private triggers 100% voice guarantee and send confirmation persists firstVoiceDone
  await voice.ports.runDelivery('private:10000001',{operationId:'qq-t1'},async()=>{
   const picked=voice.ports.select([{kind:'text',value:'QQ私聊第一条短语音'}],{cfg,mood:()=>({voice:0.4,sticker:1}),stickers:{pickForReply:()=>null},opts:{userText:'QQ第一句'},chatId:'private:10000001',random:()=>0.99});
   assert.equal(picked[0].kind,'voice');
   await voice.ports.send('private:10000001','QQ私聊第一条短语音',async()=>({message_id:'qq-v1'}));
  });
  assert.equal(policy.status().onboarding.firstVoiceDone,true);

  // ClawChat turn 2 now reverts to 15%
  let tts=0;
  const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy,settings,random:()=>0.99,
   speech:{async synthesize(){tts++;return{path:join(root,'a.wav'),duration:100};}},senderFor:()=>({async send(){return{state:'confirmed',messageId:'cc-1'};}})});
  t.after(()=>expressions.dispose());
  policy.input('ClawChat第二句',{id:'ct2',route:cc});
  await expressions.reply(agent('ct2','ClawChat第二句','user','短回复'),'ct2');
  assert.equal(tts,0,'QQ confirmed voice must satisfy shared first-voice guarantee');
 }

 // 3. Explicit text-only, voiceEnabled=false, 5th-turn natural cutoff, TTS failure no retry, and old-instance immunity
 {
  const root=await mkdtemp(join(tmpdir(),'whalenest-us003-guards-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
  const cc={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
  const options={instanceId:'us003-guards',dataDir,cwd:root,owners:[cc],clawchat:{firstBinding:true,route:cc},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
  const policy=createCompanionPolicy(options,cc,{now:()=>Date.parse('2026-12-08T04:00:00Z')});
  const cfg=normalize({mood:{enabled:true,judge:false},stickers:{caption:false},dryRun:true});
  let tts=0,failTts=false;
  const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy,random:()=>0.99,
   speech:{async synthesize(){tts++;if(failTts)throw Error('tts failed');return{path:join(root,'a.wav'),duration:100};}},
   senderFor:()=>({async send(){return{state:'confirmed',messageId:'ok'};}})});
  t.after(()=>expressions.dispose());

  // Turn 1: explicit "别发语音，我只看文字" -> skipped
  policy.input('别发语音，我只看文字',{id:'g1',route:cc});
  await expressions.reply(agent('g1','别发语音，我只看文字','user','好的，我都发文字'),'g1');
  assert.equal(tts,0);

  // Turn 2: explicit "只看文字" -> skipped
  policy.input('我只看文字',{id:'g2',route:cc});
  await expressions.reply(agent('g2','我只看文字','user','明白，纯文字'),'g2');
  assert.equal(tts,0);

  // Turn 3: voiceEnabled=false -> skipped
  expressions.configure({voiceEnabled:false});
  policy.input('第三句',{id:'g3',route:cc});
  await expressions.reply(agent('g3','第三句','user','短回复'),'g3');
  assert.equal(tts,0);
  expressions.configure({voiceEnabled:true});

  // Turn 4: TTS fails -> preserves readable text, does not retry on replay, does not mark firstVoiceDone
  failTts=true;
  policy.input('第四句',{id:'g4',route:cc});
  const r4=await expressions.reply(agent('g4','第四句','user','短回复失败测试'),'g4');
  assert.equal(tts,1);assert.equal(r4.replacementText,undefined);assert.equal(r4.voice.state,'unconfirmed');
  await expressions.reply(agent('g4','第四句','user','短回复失败测试'),'g4');
  assert.equal(tts,1,'Failed TTS must not retry');
  assert.equal(policy.status().onboarding.firstVoiceDone,false);

  // Turn 5: beyond 4-turn window -> reverts to 15%, no forced guarantee
  failTts=false;
  policy.input('第五句',{id:'g5',route:cc});
  const r5=await expressions.reply(agent('g5','第五句','user','第五句短回复'),'g5');
  assert.equal(tts,1);assert.equal(r5.replacementText,undefined);
 }

 // 4. Old instance (eligible=false) never overrides 15% auto voice probability
 {
  const root=await mkdtemp(join(tmpdir(),'whalenest-us003-old-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
  const cc={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
  const options={instanceId:'us003-old',dataDir,cwd:root,owners:[cc],clawchat:{firstBinding:true,route:cc},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
  const seed=createCompanionPolicy({...options,clawchat:{route:cc}},cc,{now:()=>Date.parse('2026-12-07T04:00:00Z')});
  assert.equal(seed.status().onboarding.eligible,false);
  const policy=createCompanionPolicy(options,cc,{now:()=>Date.parse('2026-12-08T04:00:00Z')});
  assert.equal(policy.status().onboarding.eligible,false);
  const cfg=normalize({mood:{enabled:true,judge:false},stickers:{caption:false},dryRun:true});
  let tts=0;
  const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy,random:()=>0.99,
   speech:{async synthesize(){tts++;return{path:join(root,'a.wav'),duration:100};}},
   senderFor:()=>({async send(){return{state:'confirmed',messageId:'ok'};}})});
  t.after(()=>expressions.dispose());
  policy.input('老用户第一句',{id:'o1',route:cc});
  await expressions.reply(agent('o1','老用户第一句','user','老用户短回复'),'o1');
  assert.equal(tts,0,'Old instance must not override 15% voice probability');
 }
});

test('Stage 2 US-003: non-Chinese/Latin replies skip automatic Chinese TTS and firstVoiceDone guarantee without consuming eligibility',async t=>{
 // 1. Language detector unit cases
 assert.equal(isLikelyNonChineseReply('Hello! Nice to meet you.'),true);
 assert.equal(isLikelyNonChineseReply("Hey, how's your day going? 😊"),true);
 assert.equal(isLikelyNonChineseReply('Bonjour! Ça va bien?'),true);
 assert.equal(isLikelyNonChineseReply('OK!'),true);
 assert.equal(isLikelyNonChineseReply('你好呀！'),false);
 assert.equal(isLikelyNonChineseReply('OK啦，今天去吃KFC吧！'),false);
 assert.equal(isLikelyNonChineseReply('今天玩了一把 LOL'),false);
 assert.equal(isLikelyNonChineseReply('😊 123'),false);
 assert.equal(isLikelyNonChineseReply(''),false);
 // High-Latin-ratio English replies with occasional Chinese words must also be detected as non-Chinese
 assert.equal(isLikelyNonChineseReply('Sure thing! I can help you plan your weekend trip, 没问题!'),true);
 assert.equal(isLikelyNonChineseReply('Haha, that sounds really exhausting, 抱抱! Hope you get some rest tonight.'),true);
 assert.equal(isLikelyNonChineseReply('Hey there! Nice to meet you, 我是鲸鱼娘, let me know if you need anything!'),true);
 // Normal Chinese replies with tech acronyms, URLs, Markdown links, or code snippets must remain Chinese
 assert.equal(isLikelyNonChineseReply('明天把 API 文档和 PPT 发你 QQ 上，顺便核对一下 JSON 和 HTTP 参数。'),false);
 assert.equal(isLikelyNonChineseReply('看下这个链接 https://docs.example.com/v1/reference/authentication-guide 里的说明吧'),false);
 assert.equal(isLikelyNonChineseReply('参考 [DeepSeek Harness Documentation Guide](https://example.com/very/long/docs/path) 改一下就行'),false);
 assert.equal(isLikelyNonChineseReply('运行 `npm run check && node scripts/test.mjs --reuse` 看看结果'),false);
 assert.equal(isLikelyNonChineseReply('```js\nconst veryLongEnglishVariableName = "hello world from code block";\n```\n改好了'),false);
 assert.equal(isLikelyNonChineseReply('发 API、SDK、HTTP、JSON、YAML、HTML、CSS、PPT、PDF、QQ 给我'),false);

 // 2. ClawChat + QQ: English turn 1 skips Chinese auto-voice & firstVoiceDone guarantee; Chinese turn 2 still receives 100% guarantee
 const root=await mkdtemp(join(tmpdir(),'whalenest-us003-lang-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const cc={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
 const qq={channel:'qq',account:'20000002',sender:'10000001',kind:'private',conversation:'10000001'};
 const options={instanceId:'us003-lang',dataDir,cwd:root,owners:[cc,qq],clawchat:{firstBinding:true,route:cc},expressions:{enabled:true},speech:{enabled:true,ttsModel:'test'}};
 const policy=createCompanionPolicy(options,cc,{now:()=>Date.parse('2026-12-08T04:00:00Z')});
 const cfg=normalize({ownerQQ:'10000001',botQQ:'20000002',voice:{autoChance:1},mood:{enabled:true,judge:false},stickers:{caption:false},dryRun:true});
 const settings=createExpressionSettings(options,cfg);
 let tts=0,send=0;
 const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy,settings,random:()=>0,
  speech:{async synthesize(){tts++;return{path:join(root,'a.wav'),duration:100};}},
  senderFor:()=>({async send(){return{state:'confirmed',messageId:'ack-'+(++send)};}})});
 t.after(()=>expressions.dispose());
 const voice=createVoiceAdapter({},options,{getConfig:()=>cfg,setConfig(){},getNative:()=>null,expressionSettings:settings,policy});

 // Turn 1 on ClawChat: English reply even with autoChance=1 & random=0 & firstVoiceDone=false -> MUST skip Chinese TTS!
 policy.input('Hi there, can we chat in English?',{id:'en-1',route:cc});
 const r1=await expressions.reply(agent('en-1','Hi there, can we chat in English?','user','Sure! Nice to meet you!'),'en-1');
 assert.equal(tts,0,'Pure English reply must skip automatic Chinese TTS');
 assert.equal(send,0);
 assert.equal(r1.replacementText,undefined);
 assert.equal(policy.status().onboarding.firstVoiceDone,false,'English turn must not consume firstVoiceDone');

 // High-Latin mixed English reply with 1-2 Chinese words also skips automatic Chinese TTS & preserves firstVoiceDone
 policy.input('Hey how is your weekend going?',{id:'en-mixed',route:cc});
 const rMixed=await expressions.reply(agent('en-mixed','Hey how is your weekend going?','user','Haha, that sounds super relaxing, 抱抱! Hope you enjoy your weekend!'),'en-mixed');
 assert.equal(tts,0,'High-Latin mixed English reply must skip automatic Chinese TTS');
 assert.equal(send,0);
 assert.equal(rMixed.replacementText,undefined);
 assert.equal(policy.status().onboarding.firstVoiceDone,false,'High-Latin mixed reply must not consume firstVoiceDone');

 // QQ private English & mixed high-Latin replies also skip Chinese TTS & preserve firstVoiceDone
 const qqEn=await voice.ports.runDelivery('private:10000001',{operationId:'qq-en-1'},()=>
  voice.ports.select([{kind:'text',value:'Hey! Glad to chat with you!'}],{cfg,mood:()=>({voice:1,sticker:1}),stickers:{pickForReply:()=>null},opts:{userText:'Hi!'},chatId:'private:10000001',random:()=>0}));
 assert.equal(qqEn[0].kind,'text','QQ pure English reply must skip automatic Chinese TTS');
 const qqMixed=await voice.ports.runDelivery('private:10000001',{operationId:'qq-en-mixed'},()=>
  voice.ports.select([{kind:'text',value:'Sure thing! I can help you check that right away, 没问题!'}],{cfg,mood:()=>({voice:1,sticker:1}),stickers:{pickForReply:()=>null},opts:{userText:'Can you help?'},chatId:'private:10000001',random:()=>0}));
 assert.equal(qqMixed[0].kind,'text','QQ high-Latin mixed reply must skip automatic Chinese TTS');
 assert.equal(policy.status().onboarding.firstVoiceDone,false);

 // Turn 2 on ClawChat: switch back to Chinese -> firstVoiceDone guarantee still fires!
 policy.input('还是用中文聊吧',{id:'zh-2',route:cc});
 const r2=await expressions.reply(agent('zh-2','还是用中文聊吧','user','好呀，那我们用中文慢慢聊！'),'zh-2');
 assert.equal(tts,1,'Subsequent Chinese reply must still trigger firstVoiceDone voice');
 assert.equal(send,1);
 assert.equal(r2.replacementText,'');
 assert.equal(policy.status().onboarding.firstVoiceDone,true);
});

test('R1-1: qqFacesEnabled defaults to false for new and legacy configs, projects to stickers.faces, and toggles via companion_expression',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-qq-faces-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dataDir=join(root,'data');await mkdir(join(dataDir,'aurabot'),{recursive:true});process.env.AURABOT_DATA_DIR=join(dataDir,'aurabot');
 const route={channel:'clawchat',account:'agent',sender:'owner',kind:'private',conversation:'chat'};
 const options={instanceId:'qq-faces',dataDir,cwd:root,owners:[route],clawchat:{route},expressions:{enabled:true}};
 const cfg=normalize({mood:{enabled:true,judge:false},stickers:{caption:false,faces:true},dryRun:true});
 assert.equal(cfg.stickers.faces,true,'Upstream normalize defaults stickers.faces to true');

 // 1. Fresh config defaults qqFacesEnabled=false and projects stickers.faces=false
 const settings=createExpressionSettings(options,cfg);
 assert.equal(settings.read().qqFacesEnabled,false);
 assert.equal(settings.project(cfg,{paused:false}).stickers.faces,false);

 // 2. Legacy settings.json missing qqFacesEnabled also defaults to false
 await mkdir(join(dataDir,'expressions'),{recursive:true});
 await writeFile(join(dataDir,'expressions/settings.json'),JSON.stringify({enabled:true,voiceEnabled:true,stickersEnabled:true,voiceChance:0.15,stickerChance:0.3,voiceMaxChars:80}));
 const legacySettings=createExpressionSettings(options,cfg);
 assert.equal(legacySettings.read().qqFacesEnabled,false);
 assert.equal(legacySettings.project(cfg,{paused:false}).stickers.faces,false);

 // 3. companion_expression tool exposes and persists qqFacesEnabled toggle
 const expressions=await createExpressions({},options,{getConfig:()=>cfg,mood:createMood({getConfig:()=>cfg}),policy:{status:()=>({settings:{paused:false}})},settings:legacySettings});
 t.after(()=>expressions.dispose());
 const tool=expressions.tools(route,'session').find(x=>x.name==='companion_expression');
 assert.equal(tool.parameters.properties.patch.properties.qqFacesEnabled?.type,'boolean');
 const manualExec={callId:'expr-1',agent:{id:'session',session:{seq:1,eventAt:n=>n===0?{type:'user/message',data:{message:{source:{kind:'user',connectInputId:'u1'},content:[{type:'text',text:'把QQ小黄脸打开'}]}}}:{type:'assistant/message',data:{message:{content:[{type:'tool-call',id:'expr-1'}]}}}}}};
 const enabledRes=await tool.execute({action:'update',patch:{qqFacesEnabled:true}},manualExec);
 assert.equal(enabledRes.ok,true);
 assert.equal(enabledRes.settings.qqFacesEnabled,true);
 assert.equal(legacySettings.project(cfg,{paused:false}).stickers.faces,true);
 // Reload from disk verifies persistence
 assert.equal(createExpressionSettings(options,cfg).read().qqFacesEnabled,true);
 assert.equal(createExpressionSettings(options,cfg).project(cfg,{paused:false}).stickers.faces,true);
 // Turn back off
 const disabledRes=await tool.execute({action:'update',patch:{qqFacesEnabled:false}},manualExec);
 assert.equal(disabledRes.settings.qqFacesEnabled,false);
 assert.equal(createExpressionSettings(options,cfg).project(cfg,{paused:false}).stickers.faces,false);
 // Non-boolean rejected
 assert.throws(()=>legacySettings.configure({qqFacesEnabled:'yes'}),/Invalid expression switch/);
});
