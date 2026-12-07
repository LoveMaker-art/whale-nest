import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {normalize} from '../vendor/aurabot/src/core/config.js';
import {createVoiceAdapter} from '../src/voice-adapter.mjs';
import {defaultPlatformVoice} from '../src/speech.mjs';
import {createExpressionSettings} from '../src/expression-settings.mjs';
import {selectReplyItems} from '../src/aurabot-expression.generated.mjs';
import {enablePlatformSpeech,protectVoiceRollback} from '../src/runtime-upgrade.mjs';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {createVoiceSelection} from '../src/voice-selection.mjs';
import {resolvePlatformVoice} from '../src/voice-catalog.mjs';
import {voiceModelOverlay,fastVoiceModel,selectFastVoiceModel} from '../src/voice-model.mjs';

const dottedVoice = 'qwen-audio-3.0-tts-flash-fixture';
const exec=(id,kind='user')=>({callId:id,agent:{session:{seq:1,eventAt:n=>n===1?{type:'assistant/message',data:{message:{id:'message-'+id,content:[{type:'tool-call',id}]}}}:{type:'user/message',data:{source:{kind}}}}}});
async function fixture(t,voice){
 const root=await mkdtemp(join(tmpdir(),'whalenest-shared-voice-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'provider.json');await writeFile(path,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',baseUrl:'https://fixture.test/v1'}}}}));
 const options={instanceId:'one',dataDir:root,expressions:{enabled:true},speech:enablePlatformSpeech({providerConfigPath:path})};
 if(voice)options.speech.voice=voice;
 let cfg=normalize({});
 const calls=[],wav=await readFile(new URL('fixtures/media/audio.wav',import.meta.url));
 const deps={getConfig:()=>cfg,setConfig:value=>{cfg=normalize(value);},getNative:()=>null,expressionSettings:createExpressionSettings(options,cfg),policy:{status:()=>({settings:{paused:false}})},
  fetchImpl:async(url,init)=>{calls.push({url,body:init.body});if(url.endsWith('transcriptions'))return Response.json({text:'来自真实音频的测试转写'});
   if(JSON.parse(init.body).voice==='invalid')return Response.json({error:{code:'bad_voice'}},{status:400});return new Response(wav,{headers:{'content-type':'audio/wav'}});}};
 const adapter=createVoiceAdapter({},options,deps);
 const module=adapter.module().setup({core:{local:{active(){throw Error('Must not use local TTS');}}},config:deps.getConfig,use:()=>null,dataDir:root,log(){},route(){},onDispose(){}});
 return {root,options,deps,adapter,module,calls,wav,getConfig:deps.getConfig};
}
test('original voice.speak uses one platform backend and voice; updates affect only new requests across restart',async t=>{
 const f=await fixture(t);const old=await f.module.speak('你好',{requestId:'old'});assert.equal(old.engine,'platform');assert.equal(old.voice,defaultPlatformVoice);
 const changed=await f.adapter.tool().execute({action:'update',voice:dottedVoice},exec('change'));assert.equal(changed.ok,true);assert.equal(f.getConfig().voice.platformVoice,dottedVoice);
 const next=await f.module.speak('你好',{requestId:'next'});assert.equal(next.voice,dottedVoice);
 const restarted=createVoiceAdapter({},f.options,f.deps);assert.equal((await restarted.speak('你好',{requestId:'old'})).voice,defaultPlatformVoice);
 assert.equal((await restarted.speak('你好',{requestId:'next'})).voice,dottedVoice);assert.equal(f.calls.length,3);
 await restarted.tool().execute({action:'update',voice:'invalid'},exec('bad'));assert.equal(f.getConfig().voice.platformVoice,dottedVoice);
 await restarted.tool().execute({action:'update',voice:'invalid'},exec('bad'));assert.equal(f.calls.length,4,'An unknown paid check is not retried');
 const blocked=await restarted.tool().execute({action:'update',voice:'x'},exec('background','schedule'));assert.match(JSON.stringify(blocked),/后台/);assert.equal(f.calls.length,4);
});
test('QQ ASR uses gateway decoding then the shared platform once; replay, restart and uncertainty do not bill twice',async t=>{
 const f=await fixture(t);let decodes=0;const onebot={call:async(action,params)=>{assert.equal(action,'get_record');assert.equal(params.out_format,'wav');decodes++;return {base64:f.wav.toString('base64')};}};
 const msg={chatId:'private:1',messageId:21,records:[{type:'record',data:{file:'voice.silk'}}]};
 assert.equal(await f.adapter.ports.transcribe(msg,onebot),'来自真实音频的测试转写');
 assert.equal(await createVoiceAdapter({},f.options,f.deps).ports.transcribe(msg,onebot),'来自真实音频的测试转写');assert.equal(decodes,1);assert.equal(f.calls.length,1);
 const bad={...msg,messageId:22};await assert.rejects(f.adapter.ports.transcribe(bad,{call:async()=>{throw Error('uncertain');}}));
 await assert.rejects(f.adapter.ports.transcribe(bad,onebot),/不确定/);assert.equal(decodes,1);
});
test('QQ stable voice delivery retains confirmed/unknown receipts and original voice after preference changes',async t=>{
 const f=await fixture(t);let sends=0;
 const perform=adapter=>adapter.ports.runDelivery('private:1',{operationId:'session:42'},async()=>{
  const request=adapter.ports.request('private:1','你好');const voice=await adapter.speak('你好',request);
  const result=await adapter.ports.send('private:1','你好',async()=>{sends++;return {message_id:'real-mock-ack'};});return {voice,result};});
 const a=await perform(f.adapter);await f.adapter.tool().execute({action:'update',voice:'second'},exec('second'));
 const b=await perform(createVoiceAdapter({},f.options,f.deps));assert.equal(b.voice.voice,a.voice.voice);assert.equal(b.result.replayed,true);assert.equal(sends,1);assert.equal(f.calls.length,2);
 const unknown=()=>f.adapter.ports.runDelivery('private:1',{operationId:'session:43'},()=>f.adapter.ports.send('private:1','未知',async()=>{sends++;throw Error('timeout');}));
 await assert.rejects(unknown(),/timeout/);await assert.rejects(unknown(),/不确定/);assert.equal(sends,2);
});
test('both channels use the original selector and one expression file; explicit voice survives default text',async t=>{
 const f=await fixture(t),settings=f.deps.expressionSettings,cfg=f.getConfig();settings.configure({voiceEnabled:false,stickerChance:0});
 const args={cfg,mood:()=>({voice:1,sticker:1}),stickers:{pickForReply:()=>null},opts:{},random:()=>0};
 assert.equal(selectReplyItems([{kind:'text',value:'你好'}],{...args,cfg:settings.project(cfg)})[0].kind,'text');
 assert.equal(selectReplyItems([{kind:'text',value:'你好'}],{...args,cfg:settings.project(cfg),opts:{wantVoice:true}})[0].kind,'voice');
 assert.equal(selectReplyItems([{kind:'voice',value:'你好'}],{...args,opts:{wantVoice:true,userText:'只用文字回复'}})[0].kind,'text');
 settings.configure({voiceEnabled:true,voiceChance:0.15});
 const selected=f.adapter.ports.runDelivery('private:1',{operationId:'stable-choice'},()=>f.adapter.ports.select([{kind:'text',value:'你好'}],{...args,chatId:'private:1',random:()=>0.17,mood:()=>({voice:2,sticker:1})}));
 assert.equal((await selected)[0].kind,'voice');
 assert.equal((await f.adapter.ports.runDelivery('private:1',{operationId:'stable-choice'},()=>f.adapter.ports.select([{kind:'text',value:'你好'}],{...args,chatId:'private:1',random:()=>1})))[0].kind,'voice');
 assert.equal(createExpressionSettings(f.options,cfg).read().voiceChance,0.15);
});
test('rollback preserves the chosen voice/receipts and stops older QQ desktop TTS; forward build keeps the port',()=>{
 const native={voice:{platformVoice:'new-voice',engine:'http'},modules:{voice:{enabled:true}}},instance={speech:{enabled:true,voice:'old'}};
 assert.equal(protectVoiceRollback(native,instance,'0.3.0-whalenest.m3.16').disableNativeVoice,false);
 assert.equal(native.modules.voice.enabled,true);
 const result=protectVoiceRollback(native,instance,'0.3.0-whalenest.m3.15');assert.equal(result.receiptsPreserved,true);assert.equal(native.modules.voice.enabled,false);assert.equal(instance.speech.voice,'new-voice');assert.equal(native.voice.engine,'http');
});

test('ClawChat and QQ share original mood-driven speech; disabled mood and other voices stay plain',async t=>{
 const f=await fixture(t,'longanfengyue');let label='超开心';
 f.deps.setConfig({...f.getConfig(),mood:{...f.getConfig().mood,enabled:true}});
 f.deps.getNative=()=>({modules:{use:id=>{assert.equal(id,'mood');return {label:()=>label};}}});
 const adapter=createVoiceAdapter({},f.options,f.deps);
 const module=adapter.module().setup({core:{local:{active(){throw Error('No local TTS');}}},config:f.deps.getConfig,use:()=>null,dataDir:f.root,log(){},route(){},onDispose(){}});
 const cc=await module.speak('你回来啦',{requestId:'clawchat-emotion'});
 await adapter.ports.runDelivery('private:1',{operationId:'qq-emotion'},()=>module.speak('你回来啦',adapter.ports.request('private:1','你回来啦')));
 assert.deepEqual(f.calls.map(x=>JSON.parse(x.body).input),['[excited]你回来啦','[excited]你回来啦']);
 assert.ok(f.calls.every(x=>JSON.parse(x.body).voice==='longanfengyue'));assert.equal(cc.emotion,'excited');
 label='有点低落';assert.deepEqual(await module.speak('你回来啦',{requestId:'clawchat-emotion'}),cc);assert.equal(f.calls.length,2);
 await module.speak('你回来啦',{requestId:'low'});assert.equal(JSON.parse(f.calls.at(-1).body).input,'[sad]你回来啦');
 for(const [mood,tag] of [['心情不错','[excited]'],['平平常常',''],['不太开心','[sad]']]){
  label=mood;await module.speak('你回来啦',{requestId:'mood-'+mood});assert.equal(JSON.parse(f.calls.at(-1).body).input,tag+'你回来啦');
 }
 label='超开心';f.deps.setConfig({...f.getConfig(),mood:{...f.getConfig().mood,enabled:false}});
 await module.speak('你回来啦',{requestId:'disabled'});assert.equal(JSON.parse(f.calls.at(-1).body).input,'你回来啦');
 f.deps.setConfig({...f.getConfig(),mood:{...f.getConfig().mood,enabled:true},voice:{...f.getConfig().voice,platformVoice:'other-voice'}});
 await module.speak('你回来啦',{requestId:'new-voice'});assert.equal(JSON.parse(f.calls.at(-1).body).input,'你回来啦');assert.equal(JSON.parse(f.calls.at(-1).body).voice,'other-voice');
});

function selectionFixture(t){
  const root=mkdtempSync(join(tmpdir(),'whalenest-voice-selection-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'config.json');writeFileSync(file,JSON.stringify({voice:{platformVoice:defaultPlatformVoice},unrelated:'retain'}));
  const calls=[],options={instanceId:'fixture',dataDir:root,speech:{enabled:true,ttsModel:'qwen-audio-3.0-tts-flash'}};
  const deps={getConfig:()=>JSON.parse(readFileSync(file,'utf8')),setConfig:value=>writeFileSync(file,JSON.stringify(value)),
    speech:{async synthesize(_text,id,{voice}){calls.push({id,voice});if(voice==='bad')throw Error('uncertain synthesis');return {voice};}}};
  return {root,file,options,deps,calls,selection:createVoiceSelection(options,deps)};
}

test('approved names are selectable, defaults remain intact and legacy voices are retained',async t=>{
  const f=selectionFixture(t),initial=f.selection.status();assert.equal(initial.voice,defaultPlatformVoice);
  assert.equal(initial.voiceName,'小鲸娘3');assert.equal(initial.voice,'qwen-audio-3.0-tts-flash-longweimeiyi');
  assert.deepEqual(initial.choices.map(v=>v.name),['小鲸娘1','小鲸娘2','小鲸娘3','小鲸娘4','大鲸娘1']);
  assert.deepEqual(initial.choices.map(v=>v.style),['搞怪逗趣','娇嗲甜腻','呆萌软糯','元气活力','呆萌软糯']);
  assert.doesNotMatch(JSON.stringify(initial.choices),/龙翼雀菊|龙晖泉晴|龙薇梅翼|龙萱桃烁|龙晖杉朔|aliases/);
  assert.equal(f.calls.length,0);
  for(const [name,id]of [['小鲸娘1','longyiqueju'],['小鲸娘2','longhuiquanqing'],['小鲸娘3','longweimeiyi'],['小鲸娘4','longxuantaoshuo'],['大鲸娘1','longhuishanshuo']]){
    const r=await f.selection.change(name,{requestId:name});assert.equal(r.voice,'qwen-audio-3.0-tts-flash-'+id);assert.equal(r.voiceName,name);
    assert.equal(f.calls.at(-1).voice,r.voice);assert.equal(f.deps.getConfig().unrelated,'retain');
  }
  await f.selection.change('默认',{requestId:'default'});assert.equal(f.selection.current(),defaultPlatformVoice);
  for(const [oldName,name]of [['龙翼雀菊','小鲸娘1'],['龙晖泉晴','小鲸娘2'],['龙薇梅翼','小鲸娘3'],['龙萱桃烁','小鲸娘4'],['龙晖杉朔','大鲸娘1']])
    assert.equal(resolvePlatformVoice(oldName,f.options.speech.ttsModel),resolvePlatformVoice(name,f.options.speech.ttsModel),'Old names stay compatible without appearing in the public catalogue');
  await f.selection.change('my-custom-speaker',{requestId:'custom'});
  const restarted=createVoiceSelection(f.options,f.deps);assert.equal(restarted.current(),'my-custom-speaker');
  assert.ok(restarted.status().choices.some(v=>v.voice==='my-custom-speaker'&&v.selected));
});

test('failed or replayed requests never reapply an older choice or repeat the paid check',async t=>{
  const f=selectionFixture(t);await assert.rejects(f.selection.change('bad',{requestId:'bad'}),/uncertain/);
  assert.equal(f.selection.current(),defaultPlatformVoice);
  await assert.rejects(createVoiceSelection(f.options,f.deps).change('bad',{requestId:'bad'}),/uncertain/);assert.equal(f.calls.length,1);
  await f.selection.change('小鲸娘1',{requestId:'first'});await f.selection.change('小鲸娘2',{requestId:'second'});
  const count=f.calls.length,r=await createVoiceSelection(f.options,f.deps).change('龙翼雀菊',{requestId:'first'});
  assert.equal(r.replayed,true);assert.equal(r.voiceName,'小鲸娘2');assert.equal(f.calls.length,count);
  await assert.rejects(f.selection.change('小鲸娘4',{requestId:'first'}),/编号/);assert.equal(f.calls.length,count);
});

test('unknown names and unsupported models are rejected before billing; current selection needs no new check',async t=>{
  const f=selectionFixture(t);
  await assert.rejects(f.selection.change('不存在的音色',{requestId:'unknown'}),/没有找到/);
  const result=await f.selection.change('默认',{requestId:'current'});
  assert.equal(result.voice,defaultPlatformVoice);assert.equal(f.calls.length,0);
  const wrong=createVoiceSelection({...f.options,speech:{...f.options.speech,ttsModel:'other-model'}},f.deps);
  await assert.rejects(wrong.change('小鲸娘1',{requestId:'wrong-model'}),/不支持/);assert.equal(f.calls.length,0);
});

test('concurrent selections are serialized, preserve unrelated edits and detect external voice changes during synthesis',async t=>{
  const f=selectionFixture(t);let finish,entered;
  const gate=new Promise(r=>{finish=r;}),started=new Promise(r=>{entered=r;});
  f.deps.speech.synthesize=async(_text,id,{voice})=>{f.calls.push({id,voice});entered();await gate;return {voice};};
  const first=f.selection.change('小鲸娘1',{requestId:'first'});await started;
  const second=f.selection.change('小鲸娘2',{requestId:'second'});
  assert.equal(f.calls.length,1,'A queued chat selection must wait for the previous check');
  f.deps.setConfig({...f.deps.getConfig(),unrelated:'later edit'});finish();await first;await second;
  assert.equal(f.selection.status().voiceName,'小鲸娘2');assert.equal(f.calls.length,2);assert.equal(f.deps.getConfig().unrelated,'later edit');
  f.deps.speech.synthesize=async(_text,_id,{voice})=>{f.deps.setConfig({...f.deps.getConfig(),voice:{platformVoice:'external-choice'}});return {voice};};
  await assert.rejects(f.selection.change('小鲸娘4',{requestId:'external'}),e=>e.code==='VOICE_SELECTION_CONFLICT');
  assert.equal(f.selection.current(),'external-choice');
});

test('restart resumes a verified selection after a failed config save without synthesizing again',async t=>{
  const f=selectionFixture(t),save=f.deps.setConfig;let fail=true;
  f.deps.setConfig=value=>{if(fail){fail=false;throw Error('config save interrupted');}return save(value);};
  const selection=createVoiceSelection(f.options,f.deps),request={requestId:'interrupted'};
  await assert.rejects(selection.change('小鲸娘4',request),/interrupted/);
  assert.equal(f.selection.current(),defaultPlatformVoice);assert.equal(f.calls.length,1);
  const restarted=createVoiceSelection(f.options,f.deps),result=await restarted.change('小鲸娘4',request);
  assert.equal(result.voiceName,'小鲸娘4');assert.equal(f.calls.length,1);assert.equal(f.deps.getConfig().unrelated,'retain');
});

test('a saved legacy voice stays selected until the owner explicitly restores the new default',async t=>{
  const f=selectionFixture(t),legacy='qwen-audio-3.0-tts-flash-fy1ae4cdd1-95f01c83d3984a62bffbfcaae018a8cf';
  f.deps.setConfig({...f.deps.getConfig(),voice:{platformVoice:legacy}});
  const restarted=createVoiceSelection(f.options,f.deps),status=restarted.status();
  assert.equal(status.voice,legacy);assert.equal(status.voiceName,'当前音色');
  assert.equal(status.choices.find(v=>v.voice===legacy).default,false);
  assert.ok(!status.choices.some(v=>v.name==='鲸鱼娘'));
  const restored=await restarted.change('默认',{requestId:'restore-new-default'});
  assert.equal(restored.voiceName,'小鲸娘3');assert.equal(restored.voice,defaultPlatformVoice);
  assert.equal(f.deps.getConfig().unrelated,'retain');
});

async function modelFixture(t,providers){
 const home=await mkdtemp(join(tmpdir(),'whalenest-call-model-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const modelPatchFile=join(home,'.clawchat-dsh/models.patch.yml');
 await mkdir(join(home,'.clawchat-dsh'));
 const patch=[{id:'llm-pi-ai',config:{providers}},{id:'agent-default-model',config:{provider:'clawling',model:fastVoiceModel.model}}];
 await writeFile(modelPatchFile,JSON.stringify(patch));
 return {home,modelPatchFile,patch};
}

const nativeProvider=()=>({api:'openai-completions',apiKeyEnv:'FIXTURE_EXISTING_CREDENTIAL_REFERENCE',baseURL:'https://fixture.invalid/v1',models:[
 {id:fastVoiceModel.model,name:'Existing Flash',contextWindow:12000,maxTokens:300,input:['text','image'],reasoning:false},
 {id:'vision',input:['text','image']},
]});

test('call model configuration retains all official routes and uses the existing credential reference',async t=>{
 const providers={clawling:nativeProvider(),other:{api:'openai-completions',apiKeyEnv:'OTHER_REFERENCE',models:[{id:'other'}]}};
 const f=await modelFixture(t,providers),before=await readFile(f.modelPatchFile,'utf8');
 const overlay=voiceModelOverlay({env:{HOME:f.home}}),configured=overlay[0].config.providers,alias=configured[fastVoiceModel.provider];
 assert.deepEqual(configured.clawling,providers.clawling);
 assert.deepEqual(configured.other,providers.other);
 assert.equal(alias.apiKeyEnv,providers.clawling.apiKeyEnv);
 assert.equal(alias.baseURL,providers.clawling.baseURL);
 assert.deepEqual(alias.compat,{thinkingFormat:'deepseek'});
 assert.deepEqual(alias.models,[{...providers.clawling.models[0],reasoningEfforts:{off:null,low:'low'}}]);
 assert.equal(await readFile(f.modelPatchFile,'utf8'),before,'Only the process overlay may contain the call alias');
 assert.deepEqual(f.patch[1],{id:'agent-default-model',config:{provider:'clawling',model:fastVoiceModel.model}});
 const models=[{selection:{provider:'clawling',model:fastVoiceModel.model},isDefault:true},
  {selection:fastVoiceModel,supportedReasoningEfforts:['off','low']}];
 assert.deepEqual(selectFastVoiceModel(models),{model:fastVoiceModel,reasoningEffort:'off'});
});

test('optional call configuration leaves absent, unsupported or already configured routes alone',async t=>{
 const missing=await mkdtemp(join(tmpdir(),'whalenest-call-absent-'));t.after(()=>rm(missing,{recursive:true,force:true}));
 assert.deepEqual(voiceModelOverlay({modelPatchFile:join(missing,'missing.json')}),[]);
 for(const providers of [
  {},{clawling:{...nativeProvider(),api:'anthropic-messages'}},
  {clawling:{...nativeProvider(),models:[]}},
  {clawling:nativeProvider(),[fastVoiceModel.provider]:{api:'openai-completions',models:[{id:'custom'}]}},
 ]){
  const f=await modelFixture(t,providers),before=await readFile(f.modelPatchFile,'utf8');
  assert.deepEqual(voiceModelOverlay({modelPatchFile:f.modelPatchFile}),[]);
  assert.equal(await readFile(f.modelPatchFile,'utf8'),before);
 }
});
