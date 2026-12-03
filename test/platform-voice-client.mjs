import assert from 'node:assert/strict';
import {WebSocket} from 'undici';
import {setTimeout as delay} from 'node:timers/promises';

/** Exercise the app's actual SSE/WS contract without a hardware microphone. */
export async function connectPlatformVoice(origin,owner,{browserOrigin,visitId,attemptId}={}) {
  const headers = {'x-clawchat-user-id':owner};
  const page = await fetch(origin,{headers});
  assert.equal(page.status,200);
  const markup = await page.text();
  assert.match(markup,/aria-label="开始通话"/);
  const build = Number.parseInt(/id="build-id">([a-f0-9]{12})</.exec(markup)?.[1],16);
  assert.ok(build);
  const wsHeaders = browserOrigin ? {...headers,origin:browserOrigin} : headers;
  const ws = new WebSocket(origin.replace(/^http/,'ws')+'/ws',{headers:wsHeaders});
  ws.binaryType='arraybuffer';
  const frames = [];
  const controller = new AbortController();
  let stream;
  let ended = false;
  let audioMetadata;
  function receive(frame) {
    frames.push(frame);
    if (frame.type==='segment_end') send({type:'played',source:'audio_ended',
      client_turn_id:frame.client_turn_id,segment_id:frame.segment_id,samples:frame.samples});
  }
  ws.addEventListener('message',message=>{
    if (message.data instanceof ArrayBuffer) {
      assert.equal(audioMetadata?.type,'audio');
      receive({...audioMetadata,pcm:Buffer.from(message.data).toString('base64')});
      audioMetadata=undefined;
      return;
    }
    const frame=JSON.parse(message.data);
    if (frame.type==='audio') audioMetadata=frame;
    else receive(frame);
  });
  ws.addEventListener('close',()=>{ended=true;});
  const send = value=>ws.send(JSON.stringify(value));
  async function waitFor(predicate,timeout=18000) {
    const end = Date.now()+timeout;
    while (Date.now()<end) {
      const failure = frames.find(frame=>frame.type==='error');
      if (failure) throw Error(JSON.stringify(failure));
      const match = frames.find(predicate);
      if (match) return match;
      if (ended) break;
      await delay(30);
    }
    throw Error('Platform voice frames missing: '+JSON.stringify(frames.map(f=>f.type)));
  }
  try {
    await Promise.race([new Promise((resolve,reject)=>{
      ws.addEventListener('open',resolve,{once:true});
      ws.addEventListener('error',()=>reject(Error('Voice websocket failed')),{once:true});
    }),delay(4000,undefined,{ref:false}).then(()=>{throw Error('Voice websocket timeout');})]);
    send({type:'start',protocol_version:2,build_id:build,
      ...(visitId?{visit_id:visitId}:{}),...(attemptId?{attempt_id:attemptId}:{}),
      capabilities:{sse_downstream:1,stream_upload:1,recorder:1}});
    const start = await waitFor(frame=>frame.type==='session'&&frame.state==='started');
    assert.equal(start.downstream_transport,'sse');
    const response = await fetch(origin+'/downstream?session_id='+start.session_id+'&after=0',{headers,signal:controller.signal});
    assert.equal(response.status,200);
    stream = (async()=>{
      let buffered = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffered += chunk;
        const lines = buffered.split('\n');
        buffered = lines.pop();
        for (const line of lines) {
          if (line.startsWith('data: ')) receive(JSON.parse(line.slice(6)));
        }
      }
    })();
    stream.catch(()=>{});
    await waitFor(frame=>frame.type==='sse_ready',5000);
    return {
      frames,waitFor,send,callId:start.session_id,
      upload(id,pcm) {
        send({type:'utterance_start',client_turn_id:id,encoding:'pcm_s16le',sample_rate:16000,upload_mode:'batch'});
        for (let offset=0;offset<pcm.length;offset+=4096) ws.send(pcm.subarray(offset,offset+4096));
        send({type:'utterance_end',client_turn_id:id});
      },
      async close(){
        if (ws.readyState===WebSocket.OPEN) {
          send({type:'end_session'});
          await waitFor(frame=>frame.type==='session_end',4000).catch(()=>{});
        }
        ws.close();
        controller.abort();
        await stream?.catch(()=>{});
      },
    };
  } catch (error) {
    ws.close();
    controller.abort();
    await stream?.catch(()=>{});
    throw error;
  }
}
