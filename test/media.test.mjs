import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {prepareRuntimeInput,sniffMedia} from '../src/media.mjs';
import {createSpeechClient} from '../src/speech.mjs';
import {extendRuntimeEntry} from '../src/runtime-extension.mjs';
import {hash} from '../src/routing.mjs';
import {mp4Fixture} from './mp4-helper.mjs';
import {spawnSync} from 'node:child_process';
import {prepareOutgoingFormat,wavDuration} from '../src/media-format.mjs';

const wav=await readFile(new URL('./fixtures/media/audio.wav',import.meta.url));
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'whalenest-media-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const provider=join(root,'provider.json');
 await writeFile(provider,JSON.stringify({models:{providers:{test:{apiKey:'private-key',baseUrl:'https://speech.test/v1/'}}}}));
 const options={dataDir:root,speech:{enabled:true,provider:'test',providerConfigPath:provider,asrModel:'asr',ttsModel:'tts',voice:'Cherry'}};
 const path=join(root,'voice.wav');await writeFile(path,wav);
 return {root,path,options,context:{bindingId:'agent',chatId:'owner-chat',sessionId:'session',cacheMedia:async()=>path}};
}
test('mixed media preserves prompt, caches transcripts and rejects duplicate-id mutation',async t=>{
 const f=await fixture(t);let calls=0;
 const input={turnId:'turn',prompt:'身份前缀\n原用户问题',media:[{kind:'audio',name:'../voice.wav',size:wav.length,mime:'audio/wav'}]};
 const speech={transcribe:async()=>{calls++;return '明天一起看海';}};
 const [first,second]=await Promise.all([prepareRuntimeInput(input,f.context,f.options,speech),prepareRuntimeInput(input,f.context,f.options,speech)]);
 assert.equal(calls,1);assert.equal(first.prompt,second.prompt);assert.ok(first.prompt.startsWith(input.prompt+'\n\n'));
 assert.match(first.prompt,/转写：\n明天一起看海/);assert.deepEqual(first.media,[]);
 const replay=await prepareRuntimeInput(input,f.context,f.options,{transcribe:()=>{throw Error('must not bill');}});
 assert.equal(replay.prompt,first.prompt);
 await assert.rejects(prepareRuntimeInput({...input,prompt:'other'},f.context,f.options,speech),/冲突/);
 const png=await readFile(new URL('./fixtures/media/image.png',import.meta.url));const image=join(f.root,'a.png');await writeFile(image,png);
 const result=await prepareRuntimeInput({turnId:'images',prompt:'图',media:[{kind:'image',mime:'image/png'}]}, {...f.context,cacheMedia:async()=>image},f.options,speech);
 assert.equal(result.media[0].kind,'image');
});
test('media checks content and limits, holds ambiguous ASR across restart',async t=>{
 const f=await fixture(t);
 await assert.rejects(prepareRuntimeInput({turnId:'wrong-kind',media:[{kind:'image'}]},f.context,f.options,{}),/类型/);
 await assert.rejects(prepareRuntimeInput({turnId:'too-large',media:[{kind:'file',size:99999999}]},f.context,f.options,{}),/大小/);
 let calls=0;const input={turnId:'uncertain',media:[{kind:'audio'}]};
 const speech={transcribe:async()=>{calls++;throw Error('lost response');}};
 const first=await prepareRuntimeInput(input,f.context,f.options,speech);assert.match(first.prompt,/未完成转写/);
 assert.equal((await prepareRuntimeInput(input,f.context,f.options,speech)).prompt,first.prompt);assert.equal(calls,1);
 assert.equal(sniffMedia(Buffer.from('%PDF-1.0'),'image/png'),'application/pdf');
});
test('speech uses private route, durable idempotency, correct format and bounded response',async t=>{
 const f=await fixture(t);let calls=0;
 const client=createSpeechClient(f.options,async(url,init)=>{
  calls++;assert.equal(url,'https://speech.test/v1/audio/speech');assert.equal(init.headers.authorization,'Bearer private-key');
  assert.ok(init.headers['Idempotency-Key']);return new Response(wav,{headers:{'content-type':'audio/wav'}});
 });
 const result=await client.synthesize('你好','req1');assert.equal(result.mime,'audio/wav');assert.equal(result.state,'generated');
 assert.deepEqual(await readFile(result.path),wav);
 assert.deepEqual(await client.synthesize('你好','req1'),result);assert.equal(calls,1);
 await assert.rejects(client.synthesize('修改内容','req1'),/冲突/);
 const bad=createSpeechClient(f.options,async()=>{calls++;return new Response('bad',{status:503});});
 await assert.rejects(bad.synthesize('失败','req2'),/503/);
 await assert.rejects(bad.synthesize('失败','req2'),/不确定/);assert.equal(calls,2);
});
test('runtime wrapper reuses lifecycle and rejects untrusted route before caching',async t=>{
 const f=await fixture(t);const {mkdir}=await import('node:fs/promises');
 await mkdir(join(f.root,'companion/aurabot-v1'),{recursive:true});
 await writeFile(join(f.root,'companion/aurabot-v1/instance.json'),JSON.stringify({...f.options,clawchat:{route:{account:'agent',conversation:'owner-chat'}}}));
 let registered,prompted=0,closed=0;
 const base={activate:async ctx=>ctx.hostCapabilities.get('runtime-provider').register({create:()=>({listModels:async()=>[{id:'same-model',inputModalities:['text']}],start:async()=>({async *prompt(input){prompted++;yield input;},close:async()=>{closed++;}})})})};
 await extendRuntimeEntry(base).activate({hostCapabilities:{get:()=>({register:p=>{registered=p;}})}});
 const adapter=registered.create({homePath:f.root},{});assert.equal((await adapter.listModels())[0].id,'same-model');
 const good=await adapter.start(f.context);assert.equal((await Array.fromAsync(good.prompt({prompt:'hi'})))[0].prompt,'hi');
 const evil=await adapter.start({...f.context,chatId:'other',cacheMedia:()=>{throw Error('must not fetch');}});
 await assert.rejects(Array.fromAsync(evil.prompt({turnId:'bad',media:[{kind:'audio'}]})),/会话来源/);
 assert.equal(prompted,1);await good.close();assert.equal(closed,1);
});

test('attachment reception does not require an enabled ASR backend',async t=>{
 const f=await fixture(t);f.options.speech.enabled=false;
 const document=join(f.root,'document.txt'),video=join(f.root,'container.mp4'),gif=join(f.root,'image.gif');
 await writeFile(document,'M2 attachment');
 await writeFile(video,await readFile(new URL('./fixtures/media/video.mp4',import.meta.url)));
 await writeFile(gif,await readFile(new URL('./fixtures/media/animation.gif',import.meta.url)));
 const paths=new Map([['audio',f.path],['file',document],['video',video],['gif',gif]]);
 const input={turnId:'attachments',prompt:'平台身份前缀\n看看这些附件',media:[
  {kind:'audio',url:'audio',name:'audio.wav'},
  {kind:'file',url:'file',name:'document.txt',mime:'text/plain'},
  {kind:'video',url:'video',name:'container.mp4'},
  {kind:'image',url:'gif',name:'image.gif'},
 ]};
 let calls=0;
 const result=await prepareRuntimeInput(input,{...f.context,cacheMedia:async m=>paths.get(m.url)},f.options,{transcribe:async()=>{calls++;throw Error('ASR must not be called');}});
 assert.equal(calls,0);assert.equal(result.media.length,1);assert.equal(result.media[0].mime,'image/gif');
 assert.ok(result.prompt.startsWith(input.prompt));assert.match(result.prompt,/未启用转写/);
 const {readdir}=await import('node:fs/promises');
 const directories=await readdir(join(f.root,'media/incoming'));
 const receipt=JSON.parse(await readFile(join(f.root,'media/incoming',directories[0],'input.json')));
 assert.equal(receipt.files.length,4);assert.equal(receipt.state,'completed');
 for(const file of receipt.files)assert.deepEqual(await readFile(file.path),await readFile(paths.get(input.media.find(m=>m.name===file.name).url)));
 assert.equal((await prepareRuntimeInput(input,{...f.context,cacheMedia:()=>{throw Error('cached input must be reused');}},f.options,{})).prompt,result.prompt);
});
test('completed input rejects a same-size change to a preserved attachment',async t=>{
 const f=await fixture(t),input={turnId:'integrity',media:[{kind:'audio',name:'voice.wav'}]};
 await prepareRuntimeInput(input,f.context,f.options,{transcribe:async()=>'测试语音'});
 const {readdir}=await import('node:fs/promises');const entries=await readdir(join(f.root,'media/incoming'));
 const receipt=JSON.parse(await readFile(join(f.root,'media/incoming',entries[0],'input.json')));
 await writeFile(receipt.files[0].path,Buffer.alloc(wav.length,42));
 await assert.rejects(prepareRuntimeInput(input,f.context,f.options,{}),/已接收附件发生变化/);
});

// Keep this group's fixture separate from the other media scenarios.
{
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'whalenest-inbound-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const options={dataDir:root,speech:{enabled:true,asrModel:'existing-asr'},clawchat:{route:{account:'dsh',conversation:'owner-chat'}}};
 await mkdir(join(root,'companion/aurabot-v1'),{recursive:true});
 await writeFile(join(root,'companion/aurabot-v1/instance.json'),JSON.stringify(options));
 const context={bindingId:'dsh',chatId:'owner-chat',sessionId:'same-session',cacheMedia:async media=>join(root,media.name)};
 for(const name of ['audio.wav','image.png','document.txt','video.mp4'])await writeFile(join(root,name),await readFile(new URL('./fixtures/media/'+name,import.meta.url)));
 return {root,options,context};
}
test('an unavailable optional ASR does not block receipt or rebill a repeated audio turn',async t=>{
 const f=await fixture(t);let calls=0;
 const input={turnId:'asr-down',prompt:'身份前缀\n收到请回复',media:[{kind:'audio',name:'audio.wav'}]};
 const speech={transcribe:async()=>{calls++;throw Error('HTTP 503');}};
 const first=await prepareRuntimeInput(input,f.context,f.options,speech);
 assert.ok(first.prompt.startsWith(input.prompt));assert.match(first.prompt,/未完成转写/);assert.deepEqual(first.media,[]);
 const again=await prepareRuntimeInput(input,f.context,f.options,speech);assert.equal(again.prompt,first.prompt);assert.equal(calls,1);
 const dirs=await readdir(join(f.root,'media/incoming'));
 const receipt=JSON.parse(await readFile(join(f.root,'media/incoming',dirs[0],'input.json')));
 assert.equal(receipt.state,'completed');assert.equal(receipt.files.length,1);
 assert.equal(receipt.transcription[0].state,'uncertain');
});
test('an interrupted old transcription journal resumes attachment receipt without another ASR call',async t=>{
 const f=await fixture(t),input={turnId:'interrupted',prompt:'语音',media:[{kind:'audio',name:'audio.wav'},{kind:'file',name:'document.txt',mime:'text/plain'}]};
 const key=hash([f.context.bindingId,f.context.chatId,f.context.sessionId,input.turnId]);
 const directory=join(f.root,'media/incoming',key);await mkdir(directory,{recursive:true});
 await writeFile(join(directory,'input.json'),JSON.stringify({state:'transcribing',fingerprint:hash({text:input.prompt,media:input.media}),files:[{kind:'audio'}],images:[],transcripts:{}}));
 let calls=0;const result=await prepareRuntimeInput(input,f.context,f.options,{transcribe:async()=>{calls++;throw Error('must not retry');}});
 assert.equal(calls,0);assert.match(result.prompt,/未完成转写/);assert.match(result.prompt,/document.txt/);
 const receipt=JSON.parse(await readFile(join(directory,'input.json')));assert.equal(receipt.state,'completed');assert.equal(receipt.files.length,2);
});
async function adapter(f,models){
 let provider;
 const base={activate:async ctx=>ctx.hostCapabilities.get('runtime-provider').register({create:()=>({listModels:async()=>structuredClone(models),start:async()=>({async *prompt(input){yield input;},close:async()=>{}})})})};
 await extendRuntimeEntry(base).activate({hostCapabilities:{get:()=>({register:p=>{provider=p;}})}});
 return provider.create({homePath:f.root},{});
}
test('the runtime advertises attachment receipt but keeps text-only models free of image input',async t=>{
 const f=await fixture(t),models=[{id:'provider:text',selection:{provider:'provider',model:'text'},isDefault:true,inputModalities:['text'],turnSubmissionCapability:{prompt:{allowed:true,required:true},attachments:{allowedKinds:[],allowedMediaTypes:[]}}}];
 const a=await adapter(f,models),catalog=await a.listModels();
 assert.deepEqual(catalog[0].turnSubmissionCapability.attachments.allowedKinds,['image','audio','file','video']);assert.deepEqual(catalog[0].inputModalities,['text']);
 const s=await a.start(f.context);
 const input={turnId:'text-model-image',prompt:'帮我看看',model:models[0].selection,media:[{kind:'image',mime:'image/png',name:'image.png'}]};
 const [result]=await Array.fromAsync(s.prompt(input));assert.deepEqual(result.media,[]);assert.match(result.prompt,/image.png/);assert.match(result.prompt,/当前模型.*图片/);
 const [text]=await Array.fromAsync(s.prompt({turnId:'next-text',prompt:'继续聊天'}));assert.equal(text.prompt,'继续聊天');await s.close();
});
test('verified vision input remains enabled; an unknown model receives only cached attachment metadata',async t=>{
 const f=await fixture(t),models=[{id:'provider:vision',selection:{provider:'provider',model:'vision'},isDefault:true,inputModalities:['text','image'],turnSubmissionCapability:{prompt:{allowed:true,required:true},attachments:{allowedKinds:['image'],allowedMediaTypes:['image/png'],maxCount:1,maxBytesEach:10000,maxBytesTotal:10000}}}];
 const a=await adapter(f,models),s=await a.start(f.context),media=[{kind:'image',mime:'image/png',name:'image.png'}];
 const [vision]=await Array.fromAsync(s.prompt({turnId:'vision',prompt:'看图',model:models[0].selection,media}));assert.equal(vision.media.length,1);
 const [unknown]=await Array.fromAsync(s.prompt({turnId:'unknown',prompt:'看图',model:{provider:'provider',model:'missing'},media}));assert.deepEqual(unknown.media,[]);assert.match(unknown.prompt,/当前模型.*图片/);await s.close();
});
}

test('MP4 track handlers distinguish audio-only mp42 recordings from video, independent of declared MIME',()=>{
 assert.equal(sniffMedia(mp4Fixture(),'audio/mp4'),'audio/mp4');
 assert.equal(sniffMedia(mp4Fixture({brand:'isom',extended:false}),'video/mp4'),'audio/mp4');
 assert.equal(sniffMedia(mp4Fixture({handlers:['soun','vide']}),'audio/mp4'),'video/mp4');
 assert.equal(sniffMedia(mp4Fixture({brand:'M4A ',handlers:['vide']}),'audio/mp4'),'video/mp4');
});

test('late moov audio survives the real input preparation boundary and replays without a second ASR',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-mp4-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const bytes=mp4Fixture(),source=join(dataDir,'voice.m4a');await writeFile(source,bytes);let calls=0;
 const options={dataDir,speech:{enabled:true,asrModel:'configured'}},context={bindingId:'dsh',chatId:'owner',sessionId:'original',cacheMedia:async()=>source};
 const input={turnId:'native-mp42',prompt:'运维自测',media:[{kind:'audio',mime:'audio/mp4',size:bytes.length,name:'voice.m4a'}]};
 const speech={transcribe:async(file,mime)=>{calls++;assert.equal(mime,'audio/mp4');assert.deepEqual(await readFile(file),bytes);return '收到真实音频';}};
 const first=await prepareRuntimeInput(input,context,options,speech);assert.equal(calls,1);assert.match(first.prompt,/收到真实音频/);assert.deepEqual(first.media,[]);
 assert.deepEqual(await prepareRuntimeInput(input,context,options,speech),first);assert.equal(calls,1);
});

test('video tracks declared as audio remain rejected before ASR even under an m4a name',async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'whalenest-mp4-video-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const source=join(dataDir,'voice.m4a');await writeFile(source,mp4Fixture({handlers:['soun','vide']}));let calls=0;
 await assert.rejects(prepareRuntimeInput({turnId:'mislabeled',media:[{kind:'audio',mime:'audio/mp4',name:'voice.m4a'}]},{bindingId:'dsh',chatId:'owner',sessionId:'original',cacheMedia:async()=>source},{dataDir,speech:{enabled:true,asrModel:'configured'}},{transcribe:async()=>{calls++;return 'must not transcribe video';}}),/附件内容与媒体类型不符/);
 assert.equal(calls,0);
});

test('truncated or invalid boxes and handler text inside mdat cannot masquerade as an audio track',()=>{
 const bytes=mp4Fixture();assert.equal(sniffMedia(bytes.subarray(0,8192),'audio/mp4'),'video/mp4');
 const corrupt=Buffer.from(bytes);corrupt.writeUInt32BE(0xffffffff,24);assert.equal(sniffMedia(corrupt,'audio/mp4'),'video/mp4');
 const noTrack=mp4Fixture({handlers:[]});noTrack.write('hdlrxxxxsoun',80);assert.equal(sniffMedia(noTrack,'audio/mp4'),'video/mp4');
});

test('media format preserves PNG/GIF/WAV content and obtains WAV duration from actual chunks',async()=>{
 for(const [name,kind]of [['image.png','image'],['animation.gif','image'],['audio.wav','audio'],['document.txt','file']]){
  const bytes=await readFile(new URL('./fixtures/media/'+name,import.meta.url));
  const result=await prepareOutgoingFormat(bytes,{name,maxBytes:1024*1024});assert.equal(result.kind,kind);assert.equal(result.bytes,bytes);
  if(kind==='audio')assert.ok(result.duration>0);
 }
});
test('FLAC can be decoded for voice without resampling, artifacts on disk, or overwriting the original',async t=>{
 const bytes=await readFile(new URL('./fixtures/media/audio.wav',import.meta.url));
 const encoded=spawnSync('ffmpeg',['-nostdin','-loglevel','error','-i','pipe:0','-c:a','flac','-f','flac','pipe:1'],{input:bytes,maxBuffer:1024*1024});
 if(encoded.error?.code==='ENOENT'){t.skip('ffmpeg is not installed; deployment preflight must verify it');return;}
 assert.equal(encoded.status,0,encoded.stderr?.toString());const flac=encoded.stdout,original=Buffer.from(flac);
 const result=await prepareOutgoingFormat(flac,{name:'song.flac',maxBytes:1024*1024});
 assert.equal(result.kind,'audio');assert.equal(result.mime,'audio/wav');assert.equal(result.name,'song.wav');assert.equal(result.converted,true);
 assert.equal(result.duration,wavDuration(bytes));assert.deepEqual(flac,original);
 const preserved=await prepareOutgoingFormat(flac,{name:'song.flac',maxBytes:1024*1024,allowFileFallback:true});assert.equal(preserved.bytes,flac);
 await assert.rejects(prepareOutgoingFormat(flac,{name:'song.flac',maxBytes:50}),/超过附件大小限制/);
 await assert.rejects(prepareOutgoingFormat(flac,{name:'song.flac',maxBytes:1024*1024,ffmpeg:'/missing/ffmpeg'}),/ENOENT/);
});
