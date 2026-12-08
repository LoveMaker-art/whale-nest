import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {setTimeout as delay} from 'node:timers/promises';
import {startPlatformVoiceLiveware} from '../src/platform-voice-liveware.mjs';
import {defaultPlatformVoice} from '../src/speech.mjs';
import {startPlatformVoiceBridge} from '../src/platform-voice-bridge.mjs';
import {extendRuntimeEntry} from '../src/runtime-extension.mjs';
import {serveLiveware} from '../src/liveware-service.mjs';
import {prepareConnect} from '../scripts/prepare-connect.mjs';
import {connectPlatformVoice} from './platform-voice-client.mjs';

// Keep the real bridge, gateway, sentence splitter and playback acknowledgements;
// only the external model/ASR/TTS services are fixtures.
async function visibleCall(t,prompt,clientOptions={}) {
  const root=await mkdtemp(join(tmpdir(),'whalenest-visible-call-'));
  const speech=[],playback=[];
  let service,client;
  const platform=createServer(async(req,res)=>{
    const body=[];for await(const chunk of req)body.push(chunk);
    if(req.url==='/v1/audio/transcriptions')
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({text:'运维自测'}));
    else if(req.url==='/v1/audio/speech') {
      speech.push(JSON.parse(Buffer.concat(body)).input);
      res.writeHead(200,{'Content-Type':'audio/pcm'}).end(Buffer.alloc(11000,40));
    } else res.writeHead(404).end();
  });
  await new Promise(resolve=>platform.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await client?.close();await service?.close();
    platform.closeAllConnections();await new Promise(resolve=>platform.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const provider=join(root,'provider.json');
  await writeFile(provider,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',
    baseUrl:'http://127.0.0.1:'+platform.address().port+'/v1'}}}}));
  service=await startPlatformVoiceLiveware({dataDir:root,cwd:root,clawchat:{route:{conversation:'private',sender:'owner'}},
    speech:{enabled:true,providerConfigPath:provider,asrModel:'fixture-asr',ttsModel:'fixture-tts'},
    realtime:{port:0,python:process.env.WHALENEST_TEST_PYTHON}},{
    async withCallSession(request,signal,run) {
      await run({prepareVoice:async()=> 'native-thread',voiceMode:async()=>{},
        voicePlayback:async value=>{playback.push(value);},prompt,
        cancel:async()=>{},
      },{sessionRef:'text-session',workspace:{workingDirectory:root}});
    },
  });
  await clientOptions.onReady?.('http://127.0.0.1:'+service.port);
  client=await connectPlatformVoice('http://127.0.0.1:'+service.port,'owner',clientOptions);
  return {client,speech,playback,root,origin:'http://127.0.0.1:'+service.port,async records(){
    const directory=join(root,'realtime/platform-turns');
    return Promise.all((await readdir(directory)).map(async file=>JSON.parse(await readFile(join(directory,file),'utf8'))));
  }};
}

test('the actual gateway durably acknowledges traces before a call and retains associated server timings at INFO level',async t=>{
 const visit='11111111-1111-4111-8111-111111111111',attempt='22222222-2222-4222-8222-222222222222';
 const f=await visibleCall(t,async function*(){yield {kind:'assistant',text:'主人你好。',data:{outputKind:'final'}};},{visitId:visit,attemptId:attempt,
  async onReady(origin){
    const r=await fetch(origin+'/phone-events',{method:'POST',headers:{'x-clawchat-user-id':'owner','content-type':'application/json'},body:JSON.stringify({version:3,events:[{
      event_id:'44444444-4444-4444-8444-444444444444',visit_id:visit,build_id:'abcdef012345',stage:'navigation_started',utc_ms:Date.now(),ms:0}]})});
    assert.equal(r.status,200,'page navigation is durably acknowledged before any voice session exists');
  }});
 const headers={'x-clawchat-user-id':'owner','content-type':'application/json'};
 const event={event_id:'33333333-3333-4333-8333-333333333333',visit_id:visit,attempt_id:attempt,call_id:f.client.callId,
  build_id:'abcdef012345',stage:'dial_clicked',utc_ms:Date.now(),ms:100};
 const post=body=>fetch(f.origin+'/phone-events',{method:'POST',headers,body:JSON.stringify(body)});
 assert.equal((await post({version:3,events:[event]})).status,200);
 assert.equal((await post({version:3,events:[event]})).status,200);
 assert.equal((await post({version:3,events:[{...event,text:'must not be stored'}]})).status,400);
 assert.equal((await fetch(f.origin+'/phone-events',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version:3,events:[event]})})).status,403);
 f.client.upload('trace-turn',Buffer.alloc(24000,41));
 await f.client.waitFor(frame=>frame.type==='turn_complete');
 const report=JSON.parse(execFileSync(process.env.WHALENEST_TEST_PYTHON??'python3',['-B','-m','clawnest_voice.telemetry',
  '--database',join(f.root,'realtime/platform/telemetry.sqlite3'),'--visit',visit,'--raw'],{
  cwd:fileURLToPath(new URL('../vendor/platform-liveware/',import.meta.url)),encoding:'utf8',timeout:10000}));
 const events=report.visits[0].events;
 assert.equal(events.filter(e=>e.event_id===event.event_id).length,1);
 assert.ok(events.some(e=>e.stage==='runtime_ready'&&e.source==='server'));
 assert.ok(events.some(e=>e.stage==='latency'&&e.client_turn_id==='trace-turn'));
 assert.ok(events.every(e=>!('text' in e)));
});

test('call subtitles, TTS and played text omit the complete internal sticker frame',async t=>{
  const f=await visibleCall(t,async function*(){
    yield {kind:'assistant',text:'海风很轻。<whalenest-sticker>熟人玩笑|自嘲|大肥鱼自己</whalenest-sticker>我陪着你。',data:{outputKind:'final'}};
  });
  f.client.upload('visible',Buffer.alloc(24000,41));
  await f.client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='visible');
  assert.equal(f.client.frames.filter(frame=>frame.type==='subtitle').map(frame=>frame.text).join(''),'海风很轻。我陪着你。');
  assert.equal(f.speech.join(''),'海风很轻。我陪着你。');
  const [record]=await f.records();
  assert.equal(record.generated,'海风很轻。我陪着你。');
  assert.equal(record.played,'海风很轻。我陪着你。');
});

test('character-split cumulative call snapshots keep normal comparisons and unrelated code',async t=>{
  const text='海风很轻。<whalenest-sticker>熟人玩笑|自嘲|大肥鱼自己</whalenest-sticker>我陪着你。x < 3；`<div>`；`<whalenest-stickerish>`；末尾 <';
  const expected='海风很轻。我陪着你。x < 3；`<div>`；`<whalenest-stickerish>`；末尾 <';
  const f=await visibleCall(t,async function*(){
    for(let n=1;n<=text.length;n++) {
      const item={id:'split',kind:'assistant',state:'streaming',text:text.slice(0,n),data:{outputKind:'assistant'}};
      yield item;
      yield item; // duplicate cumulative snapshots must not repeat spoken text
    }
    yield {id:'split',kind:'assistant',state:'complete',text,data:{outputKind:'final'}};
  });
  f.client.upload('split',Buffer.alloc(24000,41));
  await f.client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='split');
  assert.equal(f.client.frames.filter(frame=>frame.type==='subtitle').map(frame=>frame.text).join(''),expected);
  assert.doesNotMatch(f.speech.join(''),/熟人玩笑|大肥鱼自己|<whalenest-sticker>/);
  assert.match(f.speech.join(''),/我陪着你/);
  const [record]=await f.records();assert.equal(record.generated,expected);
});

test('call text before and after tools keeps message order and never speaks a control-only block',async t=>{
  const f=await visibleCall(t,async function*(){
    yield {id:'before',kind:'assistant',state:'streaming',text:'先看 x <',data:{outputKind:'assistant'}};
    yield {kind:'tool',state:'streaming'};
    yield {id:'hidden',kind:'assistant',state:'complete',text:'<whalenest-sticker>跳过</whalenest-sticker>',data:{outputKind:'assistant'}};
    yield {id:'after',kind:'assistant',state:'complete',text:'工具后继续。`a < b`。',data:{outputKind:'final'}};
  });
  f.client.upload('tools',Buffer.alloc(24000,41));
  await f.client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='tools');
  const expected='先看 x <\n工具后继续。`a < b`。';
  assert.equal(f.client.frames.filter(frame=>frame.type==='subtitle').map(frame=>frame.text).join(''),expected);
  assert.doesNotMatch(f.speech.join(''),/whalenest|跳过/);
  assert.equal((await f.records())[0].generated,expected);
});

test('unfinished and oversized call frames are discarded without holding the first spoken sentence',async t=>{
  let release,turn=0;
  const gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const f=await visibleCall(t,async function*(){
    turn++;
    const item={id:'reply',kind:'assistant',data:{outputKind:'assistant'}};
    if(turn===1) {
      yield {...item,text:'我先陪你看海。<whalenest-sticker>'};
      await gate;
      yield {...item,text:'我先陪你看海。<whalenest-sticker>'+ '隐'.repeat(100000)};
    } else if(turn===2) {
      yield {...item,text:'新一轮正常。<whalenest-sticker>'+ '隐'.repeat(100000)+'</whalenest-sticker>继续聊。'};
    } else yield {...item,text:'比较符号仍在：2 < 3。<whalenest-stic'};
  });
  const pcm=Buffer.alloc(24000,41);
  f.client.upload('unfinished',pcm);
  await f.client.waitFor(frame=>frame.type==='audio'&&frame.client_turn_id==='unfinished',3000);
  assert.ok(!f.client.frames.some(frame=>frame.type==='generation_done'));
  release();
  await f.client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='unfinished');
  for(const [id,expected] of [['oversized','新一轮正常。继续聊。'],['partial','比较符号仍在：2 < 3。']]) {
    f.client.upload(id,pcm);
    await f.client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id===id);
    assert.equal(f.client.frames.filter(frame=>frame.type==='subtitle'&&frame.client_turn_id===id).map(frame=>frame.text).join(''),expected);
  }
  assert.deepEqual(f.playback.map(value=>value.played),['我先陪你看海。','新一轮正常。继续聊。']);
  assert.doesNotMatch(f.speech.join(''),/隐|whalenest/);
  for(const record of await f.records()) {
    assert.equal(record.generated,record.played);
    assert.doesNotMatch(record.generated,/隐|whalenest/);
  }
});

test('a control-only call fails without subtitle, TTS or a successful playback',async t=>{
  const f=await visibleCall(t,async function*(){
    yield {id:'only',kind:'assistant',text:'<whalenest-sticker>跳过</whalenest-sticker>',data:{outputKind:'final'}};
  });
  f.client.upload('only',Buffer.alloc(24000,41));
  await assert.rejects(f.client.waitFor(frame=>frame.type==='turn_complete'),/plugin_error/);
  assert.deepEqual(f.speech,[]);
  assert.ok(!f.client.frames.some(frame=>['subtitle','audio','generation_done','turn_complete'].includes(frame.type)));
});

test('every two-chunk frame boundary has identical delta/done replay and duplicate requests never regenerate',async t=>{
  const root=await mkdtemp(join(tmpdir(),'whalenest-call-replay-'));
  const secret=Buffer.from('fixture-secret'),text='海风很轻。<whalenest-sticker>熟人玩笑|自嘲|大肥鱼自己</whalenest-sticker>我陪着你。';
  let split=0,prompts=0;
  const bridge=await startPlatformVoiceBridge({dataDir:root,clawchat:{route:{sender:'owner',conversation:'private'}}},{secret,
    async withCallSession(request,signal,run) {
      return run({prepareVoice:async()=> 'native-thread',voiceMode:async()=>{},voicePlayback:async()=>{},
        async *prompt(){
          prompts++;
          yield {id:'reply',kind:'assistant',source:'history',text:'不得读历史',data:{outputKind:'final'}};
          yield {id:'reply',kind:'assistant',text:text.slice(0,split),data:{outputKind:'assistant'}};
          yield {id:'reply',kind:'assistant',state:'complete',text,data:{outputKind:'final'}};
          yield {id:'reply',kind:'assistant',state:'complete',text,data:{outputKind:'final'}};
        },
      },{sessionRef:'original',workspace:{workingDirectory:root}});
    },
  });
  t.after(async()=>{await bridge.close();await rm(root,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+bridge.port,headers={'x-voice-secret':secret.toString()};
  const post=async(path,body)=>{
    const response=await fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
    assert.ok(response.ok,await response.clone().text());return response.json();
  };
  const events=async(id,cursor=0)=>{
    const response=await fetch(base+'/voice/v1/turns/'+id+'/events',{headers:{...headers,'last-event-id':String(cursor)}});
    assert.equal(response.status,200);
    return (await response.text()).split('\n\n').filter(Boolean).map(row=>{
      const [,index,type,data]=/^id: (\d+)\nevent: (\w+)\ndata: (.+)$/.exec(row);
      return {index:Number(index),type,...JSON.parse(data)};
    });
  };
  let callId;
  for(split=0;split<=text.length;split++) {
    if(split%30===0) {
      if(callId)await post('/voice/v1/calls/'+callId+'/close',{});
      callId='vs_'+String(split).padStart(32,'0');
    }
    const input={user_id:'owner',call_id:callId,client_turn_id:'split-'+split,text:'运维自测'};
    const {turn_id:id}=await post('/voice/v1/turns',input),rows=await events(id);
    assert.equal(rows.filter(row=>row.type==='delta').map(row=>row.text).join(''),'海风很轻。我陪着你。');
    assert.equal(rows.find(row=>row.type==='done').text,'海风很轻。我陪着你。');
    const cursor=rows.find(row=>row.type==='delta').index;
    assert.deepEqual(await events(id,cursor),rows.filter(row=>row.index>cursor));
    assert.equal((await post('/voice/v1/turns',input)).turn_id,id);
    assert.equal(prompts,split+1);
    await post('/voice/v1/turns/'+id+'/delivery',{delivered_text:'海风很轻。我陪着你。',final:true});
  }
});

test('optional companion settings cannot fail official preparation or model discovery',async t=>{
  const home = await mkdtemp(join(tmpdir(),'whalenest-optional-call-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  let provider, closed=false;
  const base = {activate(context) {
    context.hostCapabilities.get('runtime-provider').register({create:()=>({
      prepare:async()=> 'official-ready',
      listModels:async()=>[{id:'model',selection:{provider:'fixture',model:'chat'}}],
      close:async()=>{closed=true;},
    })});
  }};
  await extendRuntimeEntry(base).activate({hostCapabilities:{get:()=>({register:value=>{provider=value;}})}});
  const adapter = provider.create({homePath:home},{});
  assert.equal(await adapter.prepare(),'official-ready');
  assert.equal((await adapter.listModels())[0].id,'model');
  await adapter.close();
  assert.equal(closed,true);
});

test('a temporary unknown manager keeps the page healthy and pauses publication until selection is known',async t=>{
 const root=await mkdtemp(join(tmpdir(),'whalenest-manager-restart-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const reservation=createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
 const route={channel:'clawchat',kind:'private',account:'agent',sender:'owner',conversation:'dm'},file=join(root,'instance.json');
 await writeFile(file,JSON.stringify({dataDir:root,cwd:root,owners:[route],clawchat:{route},realtime:{enabled:true,sessionEnabled:false,port}}));
 const stop=new AbortController();let selection=null,failure;
 const running=serveLiveware('call',file,stop.signal,20,async()=>selection);running.catch(e=>{failure=e;});
 t.after(async()=>{stop.abort();await running.catch(()=>{});});
 let healthy=false;
 for(let i=0;i<50&&!healthy;i++){if(failure)throw failure;try{healthy=(await fetch('http://127.0.0.1:'+port+'/healthz')).ok;}catch{}if(!healthy)await delay(20);}
 assert.ok(healthy);assert.equal((await fetch('http://127.0.0.1:'+port+'/healthz')).status,200);
 assert.deepEqual((await readdir(root)).sort(),['instance.json'],'Unknown selection must not submit or persist publication');
 selection=false;await running;assert.equal(failure,undefined);
});

for (const [kind,unavailable] of [['call','song-playback.mjs'],['song','platform-voice-liveware.mjs']]) {
  test(kind+' Liveware remains healthy when the other backend cannot load',{timeout:20000},async t=>{
    const root = await mkdtemp(join(tmpdir(),'whalenest-isolated-liveware-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const reservation = createServer();
    await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
    const port = reservation.address().port;
    await new Promise(resolve=>reservation.close(resolve));
    const provider = join(root,'provider.json');
    await writeFile(provider,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',baseUrl:'http://127.0.0.1:1/v1'}}}}));
    const route = {channel:'clawchat',kind:'private',account:'agent',conversation:'private',sender:'owner'};
    const config = join(root,'instance.json');
    await writeFile(config,JSON.stringify({dataDir:root,cwd:root,owners:[route],clawchat:{route},
      realtime:{enabled:true,port,python:process.env.WHALENEST_TEST_PYTHON},
      speech:{enabled:true,providerConfigPath:provider,asrModel:'fixture-asr',ttsModel:'fixture-tts'},
      singing:{enabled:true,providerConfigPath:provider,playback:{enabled:true,port}},
    }));
    const source = new URL('../src/liveware-service.mjs',import.meta.url).href;
    const script = `
      import {registerHooks} from 'node:module';
      import assert from 'node:assert/strict';
      registerHooks({resolve(specifier,context,next) {
        if (specifier.endsWith(${JSON.stringify(unavailable)})) throw Error('unavailable unrelated backend');
        return next(specifier,context);
      }});
      const {serveLiveware} = await import(${JSON.stringify(source)});
      const stop = new AbortController();
      const running = serveLiveware(${JSON.stringify(kind)},${JSON.stringify(config)},stop.signal,50);
      let failure, healthy=false;
      running.catch(error=>{failure=error;});
      try {
        for (let n=0;n<80 && !healthy;n++) {
          if (failure) throw failure;
          try { healthy=(await fetch('http://127.0.0.1:'+${port}+'/healthz',{signal:AbortSignal.timeout(1000)})).ok; } catch {}
          if (!healthy) await new Promise(resolve=>setTimeout(resolve,50));
        }
        assert.ok(healthy);
      } finally {
        stop.abort();
        await running.catch(error=>{if(error.name!=='AbortError')throw error;});
      }
      console.log('isolation-ok');
    `;
    assert.match(execFileSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:15000}),/isolation-ok/);
  });
}

test('official page and gateway use the verified DSH lane, shared voice, playback receipts and cancellation',{timeout:30000},async t=>{
  const root = await mkdtemp(join(tmpdir(),'whalenest-platform-voice-'));
  let service, client, stopPrompt, release, releaseStream, cancelCount=0, turnCount=0, speechRequests=[];
  let transcript='你好大肥鱼';
  const platform = createServer(async(req,res)=>{
    const body = [];
    for await (const chunk of req) body.push(chunk);
    assert.equal(req.headers.authorization,'Bearer fixture');
    if (req.url==='/v1/audio/transcriptions') {
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({text:transcript}));
    } else if (req.url==='/v1/audio/speech') {
      speechRequests.push(JSON.parse(Buffer.concat(body)));
      res.writeHead(200,{'Content-Type':'audio/pcm'}).end(Buffer.alloc(11000,40));
    } else res.writeHead(404).end();
  });
  await new Promise(resolve=>platform.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    releaseStream?.();
    await client?.close();
    await service?.close();
    platform.closeAllConnections();
    await new Promise(resolve=>platform.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const provider = join(root,'provider.json');
  await writeFile(provider,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',
    baseUrl:'http://127.0.0.1:'+platform.address().port+'/v1'}}}}));
  const verifiedVoice = 'qwen-audio-3.0-tts-flash-fixture';
  await mkdir(join(root,'aurabot'));
  const route={account:'verified',conversation:'private',sender:'owner'};
  const publicOrigin='https://app-fixture.apps.clawling.io';
  const options={dataDir:root,cwd:root,clawchat:{route},speech:{enabled:true,providerConfigPath:provider,
    asrModel:'fixture-asr',ttsModel:'fixture-tts'},realtime:{port:0,publicOrigin,python:process.env.WHALENEST_TEST_PYTHON}};
  let playback, voiceActive=false, prepared=0, profileReads=0, resolveProfile;
  const profile = new Promise(resolve=>{resolveProfile=resolve;});
  service=await startPlatformVoiceLiveware(options,{readProfile:()=>{profileReads++;return profile;},listModels:async()=>[
    {isDefault:true,selection:{provider:'clawling',model:'deepseek-v4.1-flash'}},
    {selection:{provider:'clawling-voice',model:'deepseek-v4.1-flash'},supportedReasoningEfforts:['off','low']},
  ],async withCallSession(request,signal,run){
    assert.equal(request.chatId,route.conversation);
    assert.equal(request.ownerId,route.sender);
    if(request.sessionRef)assert.equal(request.sessionRef,'text-session');
    else prepared++;
    signal.throwIfAborted();
    await run({
      async prepareVoice(){return 'dsh-thread';},
      async voiceMode(enabled){voiceActive=enabled;}, async voicePlayback(value){playback=value;},
      async *prompt({prompt,model,reasoningEffort,onAccepted}){
        assert.deepEqual(model,{provider:'clawling-voice',model:'deepseek-v4.1-flash'});
        assert.equal(reasoningEffort,'off');
        await onAccepted();
        turnCount++;
        yield {kind:'reasoning',text:'private reasoning'};
        if (prompt==='流式测试') {
          yield {id:'streamed',kind:'assistant',state:'streaming',text:'海面上的风很轻。<whalenest-sticker>熟人玩笑|自嘲|大肥鱼自己',data:{outputKind:'assistant'}};
          await new Promise(resolve=>{releaseStream=resolve;});
          yield {id:'streamed',kind:'assistant',state:'complete',text:'海面上的风很轻。<whalenest-sticker>熟人玩笑|自嘲|大肥鱼自己</whalenest-sticker>浪花正在醒来。',data:{outputKind:'final'}};
          return;
        }
        if (prompt==='等一下') {
          stopPrompt?.();
          await new Promise(resolve=>{release=resolve;});
        }
        yield {kind:'assistant',text:'你好，我在这里。',data:{outputKind:'final'}};
      },
      async cancel(){cancelCount++;release?.();},
    },{sessionRef:'text-session',workspace:{workingDirectory:root}});
  }});
  const origin='http://127.0.0.1:'+service.port;
  assert.equal((await fetch(origin)).status,403);
  assert.equal((await fetch(origin,{headers:{'x-clawchat-user-id':'different'}})).status,403);
  assert.equal((await fetch(origin+'/health',{headers:{'x-clawchat-user-id':route.sender,origin:'https://app-unrelated.apps.clawling.io'}})).status,403);
  const headers={'x-clawchat-user-id':route.sender};
  assert.equal((await fetch(origin+'/profile')).status,403);
  assert.equal((await fetch(origin+'/default-avatar.png')).status,403);
  const avatar=await fetch(origin+'/default-avatar.png',{headers});
  assert.equal(avatar.headers.get('content-type'),'image/png');
  assert.equal(avatar.headers.get('cache-control'),'no-cache');
  assert.deepEqual(Buffer.from(await avatar.arrayBuffer()),await readFile(new URL('../src/assets/whalenest-avatar.png',import.meta.url)));
  const pageRes=await fetch(origin,{headers});
  assert.equal(pageRes.headers.get('content-encoding'),'gzip');
  assert.equal(pageRes.headers.get('cache-control'),'no-store');
  assert.equal(pageRes.headers.get('vary'),'Accept-Encoding');
  const csp=pageRes.headers.get('content-security-policy')||'';
  const nonce=csp.match(/script-src 'self' 'nonce-([0-9a-f]{32})'/)?.[1];
  assert.ok(nonce,'served HTML must carry per-request CSP script nonce');
  const page=await pageRes.text();
  assert.match(page,/<title>鲸栖通话<\/title>/);
  assert.match(page,/鲸栖通话<\/h1>/);
  const buildId=page.match(/id="build-id">([0-9a-f]{12})</)?.[1];
  assert.ok(buildId,'page must embed 12-char build id');
  assert.ok(page.includes(`<script nonce="${nonce}">`),'served HTML must inline bundled script with matching CSP nonce');
  assert.ok(page.includes('<style>')&&!page.includes('href="page.css?v='),'served HTML must inline stylesheet to eliminate second round-trip');
  assert.doesNotMatch(page,/src="(?:app|i18n|page)\.js\?v=/,'served HTML must not require external script round-trips');
  const bundleRes=await fetch(`${origin}/app.js?v=${buildId}`,{headers});
  assert.equal(bundleRes.status,200);
  assert.equal(bundleRes.headers.get('content-encoding'),'gzip');
  assert.equal(bundleRes.headers.get('cache-control'),'private, max-age=31536000, immutable');
  assert.equal(bundleRes.headers.get('vary'),'Accept-Encoding');
  const bundleEtag=bundleRes.headers.get('etag');
  assert.ok(bundleEtag);
  const bundleText=await bundleRes.text();
  for(const token of ['VoiceI18n','VoiceDiagnostic','VoiceRecorder','setupView']) assert.ok(bundleText.includes(token),'app.js bundle must include '+token);
  assert.equal((await fetch(`${origin}/app.js?v=${buildId}`,{headers:{...headers,'if-none-match':bundleEtag}})).status,304);
  assert.equal((await fetch(`${origin}/app.js`,{headers})).headers.get('cache-control'),'no-cache');
  const versionedAvatar=await fetch(`${origin}/default-avatar.png?v=${buildId}`,{headers});
  assert.equal(versionedAvatar.headers.get('cache-control'),'private, max-age=31536000, immutable');
  assert.equal((await fetch(`${origin}/default-avatar.png?v=${buildId}`,{headers:{...headers,'if-none-match':versionedAvatar.headers.get('etag')}})).status,304);
  assert.doesNotMatch(page,/dsh-http\.js/,'the page must not load an HTTP call transport');
  assert.equal((await fetch(origin+'/voice-http/start',{method:'POST',body:'{}'})).status,403);
  for(const [path,method]of [['/voice-http/start','POST'],['/voice-http/retired/poll?after=0','GET'],['/voice-http/retired/frames','POST'],['/voice-http/retired/end','POST'],['/dsh-http.js','GET']]){
    assert.equal((await fetch(origin+path,{method,headers,...(method==='POST'?{body:'{}'}:{})})).status,404,'the retired call endpoint must be unavailable');
  }
  assert.equal(turnCount,0);assert.equal(speechRequests.length,0,'retired HTTP endpoints cannot invoke the model or speech providers');
  const portrait=page.match(/<img id="agent-avatar"[^>]*>/)?.[0]??'';
  assert.match(portrait,/\bhidden\b/);
  assert.doesNotMatch(portrait,/\ssrc=/,'The browser must wait for the account profile before displaying any portrait');
  const fallback=portrait.match(/data-fallback="([^"]+)"/)?.[1];
  assert.match(fallback,/^default-avatar\.png\?v=[0-9a-f]{12}$/);
  const pageScript=await (await fetch(origin+'/page.js',{headers})).text();
  const transports=[],notices=[],failures=[],states=[];
  const timers=new Map();let finished=0,timerId=0;
  const context={
    WS_OPEN_TIMEOUT_MS:10000,DIAL_NETWORK_MS:15000,MAX_DIAL_RETRIES:2,
    dialRetries:0,dialRetryTimer:undefined,unackedUtterance:null,pendingReplay:null,
    armMicWatchdog(){},performance:{now:()=>1000},
    callTrace:{mark(stage,data){if(stage==='startup_failed')failures.push(data);},context(){return {}; }},
    running:true,paused:false,reconnects:0,micPrepare:null,
    ws:undefined,socketOpeningTimer:undefined,connectionDeadline:undefined,
    location:{pathname:'/',protocol:'https:',host:'app-fixture.apps.clawling.io'},t:text=>text,
    state(...args){states.push(args);},notice(...args){notices.push(args);},releaseMedia:action=>action(),
    finish(){finished++;context.running=false;context.ws?.close();context.ws=null;context.micPrepare=null;context.dialRetries=0;timers.clear();},
    recorder:{add(){},upload(){}},failureSnapshot(){},socketSend(){},BUILD_ID:1,PROTOCOL_VERSION:2,
    connectionId:'fixture',admittedSession:null,CAPABILITIES:{},transportPreference:null,
    setTimeout(callback,ms){const id=++timerId;timers.set(id,{ms,callback});return id;},
    clearTimeout(id){timers.delete(id);},
    WebSocket:class { constructor(){transports.push('websocket');} close(){} },
    DshHttpVoiceSocket:class { constructor(){transports.push('https');throw Error('HTTP transport must never be selected');} },
  };
  const findTimer=ms=>[...timers.entries()].find(([,entry])=>entry.ms===ms);
  runInNewContext(pageScript.slice(pageScript.indexOf('function connect()'),pageScript.indexOf('async function begin()'))
    +'\nconnect();',context);
  assert.deepEqual(transports,['websocket']);
  assert.equal(Boolean(findTimer(2000)),false);assert.equal(Boolean(findTimer(5000)),false);
  const [,openingEntry]=findTimer(10000);assert.ok(openingEntry,'opening wait uses 10s timeout');
  context.ws.onopen();
  openingEntry.callback();
  assert.deepEqual(transports,['websocket']);assert.equal(Boolean(findTimer(10000)),false);assert.equal(finished,0);
  // During initial dialing (micPrepare active), up to 2 automatic retries keep the mic alive before failing cleanly.
  transports.length=0;notices.length=0;failures.length=0;states.length=0;timers.clear();
  context.running=true;context.micPrepare={stage:4};context.dialRetries=0;context.connect();
  assert.equal(transports.length,1);
  findTimer(10000)[1].callback(); // timeout #1 -> retry 1/2 after 600ms
  assert.equal(finished,0);assert.match(states.at(-1)[1],/重试（1\/2）/);
  const [r1Id,r1]=findTimer(600);assert.ok(r1);timers.delete(r1Id);r1.callback();
  assert.equal(transports.length,2);
  context.ws.onerror(); // error #2 -> retry 2/2 after 1200ms
  assert.equal(finished,0);assert.match(states.at(-1)[1],/重试（2\/2）/);
  const [r2Id,r2]=findTimer(1200);assert.ok(r2);timers.delete(r2Id);r2.callback();
  assert.equal(transports.length,3);
  findTimer(10000)[1].callback(); // timeout #3 -> retries exhausted -> release & prompt retry
  assert.equal(finished,1);assert.equal(context.running,false);
  assert.equal(notices.at(-1)[1],'retry');assert.match(notices.at(-1)[0],/语音连接.*重新拨打/);
  assert.deepEqual(failures.map(x=>x.reason),[2]);
  // Without micPrepare (or after retries exhausted), timeout/error/close each stop without HTTP fallback.
  failures.length=0;finished=0;
  for(const trigger of ['timeout','error','close']){
    transports.length=0;notices.length=0;timers.clear();context.running=true;context.micPrepare=null;context.dialRetries=0;context.connect();
    if(trigger==='timeout')findTimer(10000)[1].callback();
    else if(trigger==='error')context.ws.onerror();
    else context.ws.onclose({code:1006});
    assert.deepEqual(transports,['websocket']);assert.equal(context.running,false);
    assert.equal(notices.at(-1)[1],'retry');assert.match(notices.at(-1)[0],/语音连接.*重新拨打/);
  }
  assert.equal(finished,3);assert.deepEqual(failures.map(x=>x.reason),[2,4,4]);
  const script=pageScript.slice(pageScript.indexOf('async function loadAgentProfile()'),pageScript.indexOf('function showCaptionHistory('));
  const avatarLoads=[],avatarEvents={};
  const image={dataset:{fallback},hidden:true,set src(value){avatarLoads.push(value);},get src(){return avatarLoads.at(-1);},
    addEventListener(name,callback){avatarEvents[name]=callback;}};
  const correctedAvatar='https://media.clawling.chat/current.png';
  const queuedProfiles=[{pending:true},{name:'',avatar:correctedAvatar,pending:false}];
  await runInNewContext(script+'\nloadAgentProfile()',{
    callTrace:{once(){}},
    $:()=>image,URL,location:{href:origin+'/'},basePath:()=>'/',setTimeout:callback=>callback(),
    fetch:async()=>({ok:true,json:async()=>queuedProfiles.shift()}),
  });
  assert.deepEqual(avatarLoads,[correctedAvatar]);
  assert.equal(image.hidden,true,'Do not reveal the browser image until it has loaded');
  avatarEvents.load();
  assert.equal(image.hidden,false);
  assert.match(await (await fetch(origin+'/classic',{headers})).text(),/<title>鲸栖通话<\/title>/);
  for (const id of ['agent-avatar','agent-name','mic-toggle','captions-toggle','text-sync']) assert.match(page,new RegExp('id="'+id+'"'));
  const readProfile=async()=>await (await fetch(origin+'/profile',{headers})).json();
  assert.deepEqual(await readProfile(),{pending:true});
  assert.deepEqual(await readProfile(),{pending:true});
  client=await connectPlatformVoice(origin,route.sender);
  for(let i=0;i<30&&prepared===0;i++)await delay(25);
  assert.equal(prepared,1,'Opening the call prepares the DSH session before the first utterance');
  resolveProfile({nickname:' 测试大肥鱼 ',avatar_url:'https://media.clawling.chat/fixture.png',private:'unused'});
  assert.deepEqual(await readProfile(),{name:'测试大肥鱼',avatar:'https://media.clawling.chat/fixture.png',pending:false});
  assert.equal(profileReads,1);
  const pcm=Buffer.alloc(24000,41);
  client.upload('first',pcm);
  await client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='first');
  assert.ok(client.frames.some(frame=>frame.type==='subtitle'&&frame.text==='你好，我在这里。'));
  assert.ok(client.frames.some(frame=>frame.type==='audio'&&frame.pcm.length>0));
  assert.ok(!JSON.stringify(client.frames).includes('private reasoning'));
  assert.equal(speechRequests[0].voice,defaultPlatformVoice);
  assert.equal(speechRequests.length,1);
  client.upload('first',pcm);
  await delay(150);
  assert.equal(turnCount,1);
  transcript='等一下';
  const pending=new Promise(resolve=>{stopPrompt=resolve;});
  client.upload('second',pcm);
  await pending;
  assert.deepEqual(playback,{played:'你好，我在这里。',interrupted:false});
  client.send({type:'barge_in',client_turn_id:'second'});
  for(let i=0;i<70&&cancelCount===0;i++)await delay(20);
  assert.equal(cancelCount,1);
  await client.close();
  for(let i=0;i<70&&voiceActive;i++)await delay(20);
  assert.equal(voiceActive,false);
  const dir=join(root,'realtime/platform-turns');
  const evidence=await Promise.all((await readdir(dir)).map(async name=>JSON.parse(await readFile(join(dir,name)))));
  assert.ok(evidence.some(row=>row.state==='played'&&row.played==='你好，我在这里。'));
  assert.ok(evidence.some(row=>row.state==='interrupted'&&row.played===''));
  const status='/startup-status?stage=4&socket=1&mic=1';
  assert.equal((await fetch(origin+status)).status,403);
  assert.equal((await fetch(origin+status,{headers:{'x-clawchat-user-id':route.sender}})).status,200);
  await writeFile(join(root,'aurabot/config.json'),JSON.stringify({voice:{platformVoice:verifiedVoice}}));
  transcript='你好大肥鱼';
  client=await connectPlatformVoice(origin,route.sender,{browserOrigin:publicOrigin});
  client.upload('new-voice',pcm);
  await client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='new-voice');
  assert.equal(speechRequests[1].voice,verifiedVoice);
  assert.ok(client.frames.some(frame=>frame.type==='audio'&&frame.pcm.length>0));
  assert.equal(speechRequests.length,2);
  transcript='流式测试';
  client.upload('sse-stream',pcm);
  await client.waitFor(frame=>frame.type==='audio'&&frame.client_turn_id==='sse-stream',1600);
  assert.ok(!client.frames.some(frame=>frame.type==='generation_done'&&frame.client_turn_id==='sse-stream'));
  releaseStream();
  await client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='sse-stream');
  assert.equal(client.frames.filter(frame=>frame.type==='subtitle'&&frame.client_turn_id==='sse-stream').map(frame=>frame.text).join(''),
    '海面上的风很轻。浪花正在醒来。');
  transcript='等一下';
  const thinking=new Promise(resolve=>{stopPrompt=resolve;});
  client.upload('sse-thinking',pcm);
  await thinking;
  client.send({type:'barge_in',source:'vad_confirmed'});
  await delay(150);
  release();
  const afterNoise=await client.waitFor(frame=>['clear','turn_complete'].includes(frame.type)&&frame.client_turn_id==='sse-thinking');
  assert.equal(afterNoise.type,'turn_complete','Local microphone detection must not cancel a reply before playback');
  assert.equal(cancelCount,1);
  transcript='流式测试';
  client.upload('sse-audible',pcm);
  const audible=await client.waitFor(frame=>frame.type==='audio'&&frame.client_turn_id==='sse-audible');
  client.send({type:'audio_started',client_turn_id:'sse-audible',segment_id:audible.segment_id});
  client.send({type:'barge_in',source:'vad_confirmed'});
  await client.waitFor(frame=>frame.type==='clear'&&frame.client_turn_id==='sse-audible');
  releaseStream();
  for(let i=0;i<70&&cancelCount<2;i++)await delay(20);
  assert.equal(cancelCount,2);
  transcript='等一下';
  const cancelPending=new Promise(resolve=>{stopPrompt=resolve;});
  client.upload('sse-cancel',pcm);
  await cancelPending;
  client.send({type:'barge_in',client_turn_id:'sse-cancel'});
  for(let i=0;i<70&&cancelCount<3;i++)await delay(20);
  assert.equal(cancelCount,3);
  await client.close();
  client=undefined;
  for(let i=0;i<30&&voiceActive;i++)await delay(25);
  assert.equal(voiceActive,false);
  transcript='你好大肥鱼';
  client=await connectPlatformVoice(origin,route.sender,{browserOrigin:publicOrigin});
  client.upload('ws-reconnect',pcm);
  await client.waitFor(frame=>frame.type==='turn_complete'&&frame.client_turn_id==='ws-reconnect');
  assert.ok(client.frames.some(frame=>frame.type==='audio'&&frame.pcm.length>0));
  assert.equal(speechRequests.at(-1).voice,verifiedVoice);
  assert.doesNotMatch(JSON.stringify(client.frames),/whalenest-sticker|熟人玩笑|大肥鱼自己/);
  assert.doesNotMatch(JSON.stringify(speechRequests),/whalenest-sticker|熟人玩笑|大肥鱼自己/);
  const receipts=await Promise.all((await readdir(dir)).map(async name=>JSON.parse(await readFile(join(dir,name)))));
  for(const receipt of receipts) {
    assert.ok(receipt.generated.startsWith(receipt.played));
    assert.doesNotMatch(receipt.generated+receipt.played,/whalenest-sticker|熟人玩笑|大肥鱼自己/);
  }
});

test('an unobserved text Session stops call admission with an actionable hint before any ASR request',{timeout:18000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'whalenest-call-unobserved-'));let service,client,requests=0;
  const platform=createServer((req,res)=>{requests++;res.writeHead(500).end();});
  await new Promise(r=>platform.listen(0,'127.0.0.1',r));
  t.after(async()=>{await client?.close();await service?.close();platform.closeAllConnections();await new Promise(r=>platform.close(r));await rm(root,{recursive:true,force:true});});
  const provider=join(root,'provider.json');
  await writeFile(provider,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',baseUrl:'http://127.0.0.1:'+platform.address().port+'/v1'}}}}));
  const options={dataDir:root,cwd:root,clawchat:{route:{account:'fixture',conversation:'private',sender:'owner'}},
    speech:{enabled:true,providerConfigPath:provider,asrModel:'fixture-asr',ttsModel:'fixture-tts'},realtime:{port:0,python:process.env.WHALENEST_TEST_PYTHON}};
  service=await startPlatformVoiceLiveware(options,{withCallSession:async()=>{throw Object.assign(Error('unobserved'),{status:409,code:'chat_session_not_observed'});}});
  await assert.rejects(async()=>{client=await connectPlatformVoice('http://127.0.0.1:'+service.port,'owner');await client.waitFor(()=>false);},/chat_session_not_observed/);
  assert.equal(requests,0,'No speech service is called for an unobserved text Session');
  const page=await readFile(new URL('../vendor/platform-liveware/clawnest_voice/page.js',import.meta.url),'utf8');
  let finished,noticeText;
  const start=page.indexOf('function showError(frame)'),end=page.indexOf('\nfunction message(event)',start);
  runInNewContext(page.slice(start,end)+'\nshowError({code:"chat_session_not_observed",status:409});',{
    t:text=>text,$:()=>({textContent:''}),textSync:{},finish:value=>{finished=value;},sttServiceError:()=>false,
    notice:text=>{noticeText=text;},
  });
  assert.equal(finished,false);assert.match(noticeText,/聊天里和我说句话/);
});

test('call gateway and song publication start on first binding and survive a Runtime stop',{timeout:18000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'whalenest-liveware-first-binding-'));
  const directory=join(root,'companion/aurabot-v1');
  await mkdir(directory,{recursive:true});
  let adapter;
  const stop = new AbortController(), services = [];
  t.after(async()=>{stop.abort();await Promise.allSettled(services);await adapter?.close();await rm(root,{recursive:true,force:true});});
  const instancePath=join(directory,'instance.json');
  const providerPath=join(root,'provider.json');
  const connectBin=join(root,'connect');
  const commands=join(root,'commands.jsonl');
  const reservation=createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));
  const bridgePort=reservation.address().port;await new Promise(r=>reservation.close(r));
  const route={channel:'clawchat',kind:'private',account:'verified',conversation:'private',sender:'owner'};
  const template={instanceId:'provisioned',home:root,dataDir:directory,cwd:root,clawchat:{firstBinding:true,
    delivery:{connectBin,configPath:join(root,'connect.json')}},
    speech:{providerConfigPath:providerPath,asrModel:'fixture-asr',ttsModel:'fixture-tts'},
    realtime:{port:0,bridgePort,python:process.env.WHALENEST_TEST_PYTHON},
    singing:{playback:{port:0}}};
  await writeFile(providerPath,JSON.stringify({models:{providers:{clawling:{apiKey:'fixture',baseUrl:'http://127.0.0.1:1/v1'}}}}));
  const templatePath=join(root,'instance-template.json'),preparation=join(root,'prepared');
  await writeFile(templatePath,JSON.stringify(template));
  await prepareConnect(templatePath,preparation);
  const options=JSON.parse(await readFile(join(preparation,'instance.json'),'utf8'));
  assert.ok(options.realtime.enabled&&options.singing.enabled&&options.singing.playback.enabled);
  assert.equal(options.image.enabled,true);
  assert.equal(options.expressions.enabled,true);assert.equal(options.expressions.stickerChance,0.5);
  assert.equal(options.memory.automatic,true);assert.deepEqual(options.memory.consolidateTimes,['21:00']);
  assert.equal(options.activities.automatic,true);assert.equal(options.activities.maxDailyBackgroundModelCalls,20);
  assert.equal(options.qq.nativeModules,true);assert.ok(!options.qq.enabled);
  await writeFile(instancePath,JSON.stringify(options));
  await writeFile(connectBin,'#!'+process.execPath+'\n'+
    `const fs=require('node:fs');const [channel,type,action,...args]=process.argv.slice(2);
      const get=flag=>args[args.indexOf(flag)+1];
      if(channel==='__clawnest-state'){console.log(JSON.stringify({userId:'agent-id',ownerId:'owner',conversationId:'private',connected:true,available:true}));process.exit(0);}
      if(channel==='config'){console.log(JSON.stringify({defaultAgent:'verified',agents:{verified:{}}}));process.exit(0);}
      if(channel!=='liveware')process.exit(1);
      fs.appendFileSync(${JSON.stringify(commands)},JSON.stringify({type,action,args})+'\\n');
      const key=action==='create'?(get('--name')==='鲸栖通话'?'app-call':'app-songs'):get('--app-id');
      const result=action==='create'?{appId:key,name:get('--name'),publicUrl:'https://'+key+'.apps.clawling.io/'}:
        {appId:key,publicUrl:'https://'+key+'.apps.clawling.io/',registeredInClawChat:true};
      console.log(JSON.stringify({status:'succeeded',result}));`,{mode:0o700});
  let provider;
  const base={activate(context){context.hostCapabilities.get('runtime-provider').register({create:()=>({
    async prepare(){
      await writeFile(join(directory,'first-binding.json'),JSON.stringify({id:'verified-first-binding',identity:{account:'verified',agent:'agent-id',owner:'owner',conversation:'private'}}));
      await writeFile(instancePath,JSON.stringify({...options,owners:[route],clawchat:{...options.clawchat,route}}));
    },
  })});}};
  await extendRuntimeEntry(base).activate({hostCapabilities:{get:()=>({register:value=>{provider=value;}})}});
  adapter=provider.create({homePath:root},{withCallSession:async()=>{}});
  for (const kind of ['call', 'song']) services.push(serveLiveware(kind, instancePath, stop.signal, 50));
  await assert.rejects(readFile(commands),{code:'ENOENT'});
  await adapter.prepare();
  const load=async name=>JSON.parse(await readFile(join(directory,name),'utf8'));
  let gateway,song;
  for(let i=0;i<100&&!(gateway?.port&&song?.url);i++){
    gateway=await load('realtime/server.json').catch(()=>null);
    song=await load('song-liveware.json').catch(()=>null);
    if(!(gateway?.port&&song?.url))await delay(50);
  }
  assert.ok(gateway?.port>0);
  assert.equal(song?.url,'https://app-songs.apps.clawling.io/');
  await assert.rejects(load('call-liveware.json'),{code:'ENOENT'},'Official Exposure owns call publication');
  assert.equal(song.binding,route.account);
  const invocations=async()=> (await readFile(commands,'utf8')).trim().split('\n').map(JSON.parse);
  const initial=await invocations();
  assert.equal(initial.length,2);
  for(const item of initial.filter(row=>row.action==='create'))assert.ok(item.args.includes('private'));
  for(const item of initial.filter(row=>row.action==='bind')){
    const target=item.args[item.args.indexOf('--upstream')+1];
    assert.match(target,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(target+'/healthz')).status,200);
  }
  await adapter.prepare();
  await adapter.close();
  adapter=undefined;
  assert.equal((await fetch('http://127.0.0.1:'+gateway.port+'/healthz')).status,200);
  for(const item of initial.filter(row=>row.action==='bind')){
    const target=item.args[item.args.indexOf('--upstream')+1];
    assert.equal((await fetch(target+'/healthz')).status,200);
  }
  assert.deepEqual(await invocations(),initial);
});
