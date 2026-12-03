import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';

const origin = 'http://127.0.0.1:47899';
const assets = new URL('../vendor/platform-liveware/clawnest_voice/', import.meta.url);

// Load the shipped page unchanged. Only the external gateway/profile and microphone
// are fixtures; all subtitle handling, history, controls and layout run in Chromium.
async function callPage(t, viewport) {
  const browser = await chromium.launch({headless:true});
  t.after(() => browser.close());
  t.diagnostic('Chromium ' + browser.version() + ', viewport ' + JSON.stringify(viewport));
  const context = await browser.newContext({viewport, reducedMotion:'reduce', locale:'zh-CN'});
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  const traceEvents = new Map();
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'product page JavaScript errors'));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin, 'layout fixtures must never call a real service');
    const name = url.pathname.slice(1) || 'page.html';
    if (['page.html','page.css','i18n.js','voice.js','diagnostic.js','recorder.js','dsh-http.js','page.js'].includes(name)) {
      const contentType = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html';
      const body=await readFile(new URL(name, assets));
      await route.fulfill({contentType, body:name==='page.html'?body.toString().replaceAll('__VOICE_BUILD_ID__','abcdef012345'):body});
    } else if (name === 'profile') {
      await route.fulfill({json:{name:'鲸鱼娘', avatar:origin + '/default-avatar.png'}});
    } else if (name === 'default-avatar.png') {
      await route.fulfill({contentType:'image/svg+xml', body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="skyblue"/></svg>'});
    } else if (['phone-events','startup-status'].includes(name)) {
      if(name==='phone-events'){
        const data=route.request().postDataJSON();
        if(data.version===3)for(const event of data.events)traceEvents.set(event.event_id,event);
      }
      await route.fulfill({json:{}});
    }
    else throw Error('Unexpected page request: ' + name);
  });
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext(), output = audio.createMediaStreamDestination();
      const oscillator = audio.createOscillator(), gain = audio.createGain();
      gain.gain.value = 0;
      oscillator.connect(gain).connect(output); oscillator.start();
      await audio.resume();
      window.fixtureMicrophone = active => { gain.gain.value = active ? .2 : 0; };
      output.stream.getAudioTracks()[0].addEventListener('ended', () => audio.close());
      return output.stream;
    };
  });
  let socket, turn;
  const outbound = [];
  let uploaded;
  const utterance = new Promise(resolve => { uploaded = resolve; });
  const send = frame => socket.send(JSON.stringify(frame));
  await page.routeWebSocket('**/ws', ws => {
    socket = ws;
    ws.onMessage(data => {
      if (typeof data !== 'string') return;
      const frame = JSON.parse(data); outbound.push(frame);
      if (frame.type === 'start') { send({type:'session', state:'started', session_id:'vs_11111111111111111111111111111111',
        role:'owner', elapsed_seconds:0, session_limit_seconds:600, daily_remaining_seconds:null,
        input_sample_rate:16000, downstream_transport:'ws', upload_mode:'batch',
        vad:{calibration_ms:40, attack_ms:40, min_speech_ms:40, hangover_ms:80}, max_utterance_seconds:30});
        send({type:'call_ready',session_id:'vs_11111111111111111111111111111111'});
      }
      if (frame.type === 'utterance_end') { turn = frame.client_turn_id; uploaded(); }
    });
  });
  await page.goto(origin + '/?text_sync=off');
  await page.locator('#agent-avatar').waitFor({state:'visible'});
  await page.locator('#start').click();
  await page.waitForFunction(() => document.body.dataset.uiState === 'listening');
  await page.evaluate(() => window.fixtureMicrophone(true));
  await page.waitForFunction(() => document.body.dataset.uiState === 'user_speaking');
  await page.evaluate(() => window.fixtureMicrophone(false));
  await Promise.race([utterance, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(Error('No microphone upload')), 8000); timer.unref();
  })]);
  send({type:'transcript', client_turn_id:turn, text:'运维自测字幕布局'});
  send({type:'turn', client_turn_id:turn});
  await page.locator('#reply').waitFor({state:'hidden'});
  let sequence = 0;
  return {page, outbound, traceEvents,send, async subtitle(text) {
    send({type:'subtitle', client_turn_id:turn, text, text_seq:++sequence});
    await page.waitForFunction(expected => document.getElementById('reply').textContent.endsWith(expected), text);
    // The real page renders its visible captions on the existing UI cadence.
    await page.waitForFunction(tail => document.getElementById('caption-current').textContent.endsWith(tail), text.slice(-4));
  },async audio(){
    send({type:'segment_start',client_turn_id:turn,segment_id:'trace-segment',text:'主人你好',sample_rate:22050});
    const pcm=Buffer.alloc(4410);
    send({type:'audio',client_turn_id:turn,segment_id:'trace-segment',seq:0,samples:2205});socket.send(pcm);
    send({type:'segment_end',client_turn_id:turn,segment_id:'trace-segment',samples:2205});
    send({type:'tts_done',client_turn_id:turn});
  }};
}

test('the shipped page uploads navigation, dial readiness and real render-clock first-audio timings while still open', {timeout:25000},async t=>{
 const f=await callPage(t,{width:390,height:844});
 await f.page.locator('#captions-toggle').click();
 await f.subtitle('主人你好');await f.audio();
 await f.page.waitForFunction(()=>[...callTrace.onceKeys].some(key=>key.endsWith(':first_audio_played')));
 for(let n=0;n<20&&!Array.from(f.traceEvents.values()).some(e=>e.stage==='first_audio_played');n++){
   await f.page.evaluate(()=>callTrace.flush());await f.page.waitForTimeout(25);
 }
 const events=[...f.traceEvents.values()];
 for(const stage of ['navigation_started','page_loaded','page_interactive','dial_clicked','microphone_ready','microphone_calibrated','runtime_ready','call_ready','voice_ended','speech_ended','first_text','first_audio_played'])
   assert.ok(events.some(e=>e.stage===stage),'missing persisted milestone '+stage);
 const ready=events.find(e=>e.stage==='call_ready'),clicked=events.find(e=>e.stage==='dial_clicked');
 assert.equal(ready.attempt_id,clicked.attempt_id);assert.ok(ready.ms>=clicked.ms);
 const speech=events.find(e=>e.stage==='speech_ended'),audio=events.find(e=>e.stage==='first_audio_played');
 assert.equal(audio.client_turn_id,speech.client_turn_id);assert.ok(audio.ms>speech.ms);
 assert.ok(events.every(e=>!('text' in e)&&!('audio' in e)));
});

async function geometry(page) {
  return page.evaluate(() => {
    const rect = selector => {
      const {top,right,bottom,left} = document.querySelector(selector).getBoundingClientRect();
      return {top,right,bottom,left};
    };
    const caption = document.getElementById('caption-current');
    return {portrait:rect('.call-portrait'), mic:rect('#mic-toggle'), hangup:rect('#start'),
      caption:rect('#caption-current'), clientHeight:caption.clientHeight, scrollHeight:caption.scrollHeight,
      scrollTop:caption.scrollTop, lineHeight:parseFloat(getComputedStyle(caption).lineHeight),
      horizontalCaptionOverflow:caption.scrollWidth - caption.clientWidth,
      overflow:document.documentElement.scrollWidth - innerWidth};
  });
}

function stableLayout(actual, baseline, viewport) {
  assert.ok(actual.clientHeight > 0 && actual.clientHeight <= actual.lineHeight * 3 + 1, 'at most three visible lines');
  for (const item of ['portrait','mic','hangup']) for (const edge of ['top','right','bottom','left']) {
    assert.ok(Math.abs(actual[item][edge] - baseline[item][edge]) <= 1, item + '.' + edge + ' moved');
  }
  for (const item of ['portrait','mic','hangup']) {
    assert.ok(actual[item].left >= 0 && actual[item].right <= viewport.width, item + ' must remain in viewport');
    assert.ok(actual[item].top >= 0 && actual[item].bottom <= viewport.height, item + ' must remain in viewport');
  }
  assert.ok(actual.caption.bottom <= Math.min(actual.mic.top,actual.hangup.top), 'caption must not overlap controls');
  assert.ok(actual.overflow <= 0, 'no horizontal page overflow');
  assert.ok(actual.horizontalCaptionOverflow <= 1, 'long strings must wrap within the caption');
}

for (const viewport of [{width:320,height:568},{width:390,height:844},{width:844,height:390},{width:1280,height:800}]) {
  test('call caption layout and controls at ' + viewport.width + 'x' + viewport.height, {timeout:25000}, async t => {
    const f = await callPage(t, viewport);
    const baseline = await geometry(f.page);
    await f.page.locator('#captions-toggle').click();
    await f.subtitle('海风');
    stableLayout(await geometry(f.page), baseline, viewport);
    assert.ok((await geometry(f.page)).clientHeight <= baseline.lineHeight + 1, 'one line');
    await f.subtitle('\n浪花\n鲸尾');
    stableLayout(await geometry(f.page), baseline, viewport);
    assert.ok(Math.abs((await geometry(f.page)).clientHeight - baseline.lineHeight * 3) <= 1, 'three lines');
    let full = '海风\n浪花\n鲸尾';
    for (const text of ['\n' + '海风轻轻吹过，小鲸鱼陪主人看海'.repeat(50),
      '\n' + '每一行都要保留\n'.repeat(20), '\n' + 'WhaleNest'.repeat(150),
      '\nhttps://example.invalid/' + 'long-path-without-spaces/'.repeat(90) + '?view=latest']) {
      const before = await geometry(f.page);
      await f.subtitle(text); full += text;
      const actual = await geometry(f.page);
      stableLayout(actual, baseline, viewport);
      assert.ok(actual.scrollHeight > before.scrollHeight, 'new content must remain in the scroll region');
      assert.ok(actual.scrollHeight - actual.clientHeight - actual.scrollTop <= 1, 'follow latest caption');
      assert.equal(await f.page.locator('#caption-current').textContent(), full);
      t.diagnostic(JSON.stringify({input:text.startsWith('\nhttps:') ? 'URL' : text.slice(1,12), ...actual}));
    }
    await f.page.locator('#caption-current').hover();
    await f.page.mouse.wheel(0,-10000);
    await f.page.waitForFunction(() => document.getElementById('caption-current').scrollTop === 0);
    await f.page.waitForTimeout(160); // Cross two existing 80 ms UI ticks.
    assert.equal((await geometry(f.page)).scrollTop, 0, 'read earlier captions until new content arrives');
    await f.subtitle('\n最新内容到了。'); full += '\n最新内容到了。';
    const latest = await geometry(f.page);
    assert.ok(latest.scrollHeight - latest.clientHeight - latest.scrollTop <= 1, 'new update resumes following');
    await f.page.locator('#captions-view').click();
    await f.page.locator('#call-history').waitFor({state:'visible'});
    assert.equal(await f.page.locator('#reply').textContent(), full, 'existing history holds the complete reply');
    await f.page.waitForFunction(() => {
      const e = document.getElementById('transcript');
      return e.scrollHeight > e.clientHeight && e.scrollHeight - e.clientHeight - e.scrollTop <= 1;
    });
    await f.page.locator('#transcript').hover();
    await f.page.mouse.wheel(0,-10000);
    await f.page.waitForFunction(() => document.getElementById('transcript').scrollTop === 0);
    await f.page.locator('#captions-close').click();
    await f.page.locator('#captions-toggle').click();
    await f.page.locator('#caption-current').waitFor({state:'hidden'});
    await f.page.locator('#captions-view').waitFor({state:'hidden'});
    await f.page.locator('#captions-toggle').click();
    assert.equal(await f.page.locator('#caption-current').textContent(), full, 'toggle preserves all text');
    stableLayout(await geometry(f.page), baseline, viewport);
    await f.page.locator('#mic-toggle').click();
    assert.equal(await f.page.locator('#mic-toggle').getAttribute('aria-pressed'), 'true');
    await f.page.locator('#mic-toggle').click();
    assert.equal(await f.page.locator('#mic-toggle').getAttribute('aria-pressed'), 'false');
    await f.page.locator('#start').click();
    await f.page.waitForFunction(() => document.getElementById('start').dataset.mode === 'start');
    assert.ok(f.outbound.some(frame => frame.type === 'end_session'), 'hangup uses the original gateway action');
    assert.equal(await f.page.locator('#reply').textContent(), full, 'hangup retains complete subtitles');
  });
}

test('caption layout responds to rotation while preserving the complete reply', {timeout:25000}, async t => {
  const f = await callPage(t, {width:390,height:844});
  await f.page.locator('#captions-toggle').click();
  const text = '旋转屏幕后也能看到完整字幕。'.repeat(60);
  await f.subtitle(text);
  await f.page.setViewportSize({width:844,height:390});
  await f.page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--viewport-width') === '844px');
  const baseline = await geometry(f.page);
  await f.subtitle('\n旋转后的最新一句。');
  stableLayout(await geometry(f.page), baseline, {width:844,height:390});
  assert.equal(await f.page.locator('#reply').textContent(), text + '\n旋转后的最新一句。');
});

test('multi-line captions keep every sentence and newline while following new content', {timeout:25000}, async t => {
  const f = await callPage(t, {width:390,height:844});
  await f.page.locator('#captions-toggle').click();
  const text = '第一行海风。\n第二行浪花。\n第三行白饭。\n第四行鲸尾。\n最后一行主人。';
  await f.subtitle(text);
  assert.equal(await f.page.locator('#caption-current').textContent(), text);
});
