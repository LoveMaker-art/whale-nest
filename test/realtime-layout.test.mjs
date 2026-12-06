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
    if (['page.html','page.css','i18n.js','voice.js','diagnostic.js','recorder.js','page.js'].includes(name)) {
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
    const transcript = document.getElementById('transcript');
    const historyPanel = document.getElementById('call-history');
    return {portrait:rect('.call-portrait'), mic:rect('#mic-toggle'), hangup:rect('#start'), records:rect('#captions-toggle'),
      historyVisible:!historyPanel.hidden,
      panel:historyPanel.hidden ? null : rect('#call-history'),
      clientHeight:transcript.clientHeight, scrollHeight:transcript.scrollHeight,
      scrollTop:transcript.scrollTop,
      horizontalTranscriptOverflow:transcript.scrollWidth - transcript.clientWidth,
      overflow:document.documentElement.scrollWidth - innerWidth};
  });
}

function stableLayout(actual, baseline, viewport) {
  for (const item of ['portrait','mic','hangup','records']) for (const edge of ['top','right','bottom','left']) {
    assert.ok(Math.abs(actual[item][edge] - baseline[item][edge]) <= 1, item + '.' + edge + ' moved');
  }
  for (const item of ['portrait','mic','hangup','records']) {
    assert.ok(actual[item].left >= 0 && actual[item].right <= viewport.width, item + ' must remain in viewport');
    assert.ok(actual[item].top >= 0 && actual[item].bottom <= viewport.height, item + ' must remain in viewport');
  }
  if (actual.panel) {
    assert.ok(actual.panel.bottom <= Math.min(actual.mic.top, actual.hangup.top, actual.records.top) + 2, 'record panel must not overlap dock controls');
    assert.ok(actual.horizontalTranscriptOverflow <= 1, 'long strings must wrap within the record transcript');
  }
  assert.ok(actual.overflow <= 0, 'no horizontal page overflow');
}

test('idle record button toggles empty transcript immediately and settings default to audio sync under 记录', {timeout:25000}, async t => {
  const browser = await chromium.launch({headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:390,height:844}, reducedMotion:'reduce', locale:'zh-CN'});
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'page.html';
    if (['page.html','page.css','i18n.js','voice.js','diagnostic.js','recorder.js','page.js'].includes(name)) {
      const contentType = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html';
      const body = await readFile(new URL(name, assets));
      await route.fulfill({contentType, body: name === 'page.html' ? body.toString().replaceAll('__VOICE_BUILD_ID__','abcdef012345') : body});
    } else if (name === 'profile') await route.fulfill({json:{name:'鲸鱼娘', avatar:origin + '/default-avatar.png'}});
    else if (name === 'default-avatar.png') await route.fulfill({contentType:'image/svg+xml', body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="skyblue"/></svg>'});
    else if (['phone-events','startup-status'].includes(name)) await route.fulfill({json:{}});
    else throw Error('Unexpected: ' + name);
  });
  await page.goto(origin + '/');
  await page.locator('#agent-avatar').waitFor({state:'visible'});
  assert.equal(await page.locator('#caption-current').count(), 0, 'legacy 3-line caption bar must be removed');
  assert.equal(await page.locator('#captions-view').count(), 0, 'redundant 查看字幕 button must be removed');
  assert.equal((await page.locator('#captions-toggle').textContent()).trim(), '记录');
  assert.equal((await page.locator('#caption-title').textContent()).trim(), '这次通话的记录');
  assert.equal(await page.locator('#call-history').isVisible(), false);
  // Idle click immediately opens the unified record panel with empty-state guidance.
  await page.locator('#captions-toggle').click();
  await page.locator('#call-history').waitFor({state:'visible'});
  await page.locator('#empty-state').waitFor({state:'visible'});
  assert.equal(await page.locator('#captions-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#captions-toggle').getAttribute('aria-expanded'), 'true');
  await page.locator('#captions-close').click();
  await page.locator('#call-history').waitFor({state:'hidden'});
  assert.equal(await page.locator('#captions-toggle').getAttribute('aria-pressed'), 'false');
  const tapStyles = await page.evaluate(() => ['#captions-toggle', '#start', '#settings-open'].map(sel => {
    const el = document.querySelector(sel);
    const s = getComputedStyle(el);
    return {sel, tap: s.webkitTapHighlightColor, outline: s.outlineStyle};
  }));
  for (const item of tapStyles) {
    assert.equal(item.tap, 'rgba(0, 0, 0, 0)', `${item.sel} must suppress rectangular mobile tap highlight`);
    assert.equal(item.outline, 'none', `${item.sel} must not leave a rectangular outline after pointer click`);
  }
  // Settings display section uses 记录 and defaults to audio-synced text reveal.
  await page.locator('#settings-open').click();
  assert.equal((await page.locator('#section-display > summary').textContent()).trim(), '记录');
  assert.match(await page.locator('label[for="text-sync"]').textContent(), /记录显示时机/);
  assert.equal(await page.locator('#text-sync').inputValue(), 'audio');
  assert.equal(await page.locator('#prebuffer').inputValue(), '350');
});

for (const viewport of [{width:320,height:568},{width:390,height:844},{width:844,height:390},{width:1280,height:800}]) {
  test('unified record panel layout and controls at ' + viewport.width + 'x' + viewport.height, {timeout:25000}, async t => {
    const f = await callPage(t, viewport);
    const baseline = await geometry(f.page);
    await f.page.locator('#captions-toggle').click();
    await f.page.locator('#call-history').waitFor({state:'visible'});
    await f.subtitle('海风');
    stableLayout(await geometry(f.page), baseline, viewport);
    await f.subtitle('\n浪花\n鲸尾');
    stableLayout(await geometry(f.page), baseline, viewport);
    let full = '海风\n浪花\n鲸尾';
    for (const text of ['\n' + '海风轻轻吹过，小鲸鱼陪主人看海'.repeat(50),
      '\n' + '每一行都要保留\n'.repeat(20), '\n' + 'WhaleNest'.repeat(150),
      '\nhttps://example.invalid/' + 'long-path-without-spaces/'.repeat(90) + '?view=latest']) {
      const before = await geometry(f.page);
      await f.subtitle(text); full += text;
      const actual = await geometry(f.page);
      stableLayout(actual, baseline, viewport);
      assert.ok(actual.scrollHeight > before.scrollHeight, 'new content must remain in the scroll region');
      assert.ok(actual.scrollHeight - actual.clientHeight - actual.scrollTop <= 2, 'follow latest record');
      assert.equal(await f.page.locator('#reply').textContent(), full);
      t.diagnostic(JSON.stringify({input:text.startsWith('\nhttps:') ? 'URL' : text.slice(1,12), ...actual}));
    }
    await f.page.locator('#transcript').hover();
    await f.page.mouse.wheel(0,-10000);
    await f.page.waitForFunction(() => document.getElementById('transcript').scrollTop === 0);
    await f.page.waitForTimeout(160);
    assert.equal((await geometry(f.page)).scrollTop, 0, 'read earlier records until user returns to bottom');
    await f.page.locator('#captions-close').click();
    await f.page.locator('#call-history').waitFor({state:'hidden'});
    assert.equal(await f.page.locator('#captions-toggle').getAttribute('aria-pressed'), 'false');
    await f.page.locator('#captions-toggle').click();
    await f.page.locator('#call-history').waitFor({state:'visible'});
    assert.equal(await f.page.locator('#reply').textContent(), full, 'reopening preserves all text');
    stableLayout(await geometry(f.page), baseline, viewport);
    await f.page.locator('#captions-toggle').click();
    await f.page.locator('#call-history').waitFor({state:'hidden'});
    await f.page.locator('#mic-toggle').click();
    assert.equal(await f.page.locator('#mic-toggle').getAttribute('aria-pressed'), 'true');
    await f.page.locator('#mic-toggle').click();
    assert.equal(await f.page.locator('#mic-toggle').getAttribute('aria-pressed'), 'false');
    await f.page.locator('#start').click();
    await f.page.waitForFunction(() => document.getElementById('start').dataset.mode === 'start');
    assert.ok(f.outbound.some(frame => frame.type === 'end_session'), 'hangup uses the original gateway action');
    await f.page.locator('#captions-toggle').click();
    await f.page.locator('#call-history').waitFor({state:'visible'});
    assert.equal(await f.page.locator('#reply').textContent(), full, 'hangup retains complete records');
  });
}

test('record panel layout responds to rotation while preserving the complete reply', {timeout:25000}, async t => {
  const f = await callPage(t, {width:390,height:844});
  await f.page.locator('#captions-toggle').click();
  await f.page.locator('#call-history').waitFor({state:'visible'});
  const text = '旋转屏幕后也能看到完整记录。'.repeat(60);
  await f.subtitle(text);
  await f.page.setViewportSize({width:844,height:390});
  await f.page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--viewport-width') === '844px');
  const baseline = await geometry(f.page);
  await f.subtitle('\n旋转后的最新一句。');
  stableLayout(await geometry(f.page), baseline, {width:844,height:390});
  assert.equal(await f.page.locator('#reply').textContent(), text + '\n旋转后的最新一句。');
});

test('multi-line records keep every sentence and newline while following new content', {timeout:25000}, async t => {
  const f = await callPage(t, {width:390,height:844});
  await f.page.locator('#captions-toggle').click();
  await f.page.locator('#call-history').waitFor({state:'visible'});
  const text = '第一行海风。\n第二行浪花。\n第三行白饭。\n第四行鲸尾。\n最后一行主人。';
  await f.subtitle(text);
  assert.equal(await f.page.locator('#reply').textContent(), text);
});

test('brief mid-call disconnect replays an unaccepted utterance with the same client_turn_id after reconnect', {timeout:25000}, async t => {
  const browser = await chromium.launch({headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:390,height:844}, reducedMotion:'reduce', locale:'zh-CN'});
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'page.html';
    if (['page.html','page.css','i18n.js','voice.js','diagnostic.js','recorder.js','page.js'].includes(name)) {
      const contentType = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html';
      const body = await readFile(new URL(name, assets));
      await route.fulfill({contentType, body: name === 'page.html' ? body.toString().replaceAll('__VOICE_BUILD_ID__','abcdef012345') : body});
    } else if (name === 'profile') await route.fulfill({json:{name:'鲸鱼娘', avatar:origin + '/default-avatar.png'}});
    else if (name === 'default-avatar.png') await route.fulfill({contentType:'image/svg+xml', body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="skyblue"/></svg>'});
    else if (['phone-events','startup-status'].includes(name)) await route.fulfill({json:{}});
    else throw Error('Unexpected: ' + name);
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
  const ends = [];
  let connections = 0, resolveReplay;
  const replayed = new Promise(resolve => { resolveReplay = resolve; });
  await page.routeWebSocket('**/ws', ws => {
    const num = ++connections;
    ws.onMessage(data => {
      if (typeof data !== 'string') return;
      const frame = JSON.parse(data);
      if (frame.type === 'start') {
        ws.send(JSON.stringify({type:'session', state:'started', session_id:`vs_${String(num).padStart(32,'0')}`,
          role:'owner', elapsed_seconds:0, session_limit_seconds:600, daily_remaining_seconds:null,
          input_sample_rate:16000, downstream_transport:'ws', upload_mode:'batch',
          vad:{calibration_ms:40, attack_ms:40, min_speech_ms:40, hangover_ms:80}, max_utterance_seconds:30}));
        ws.send(JSON.stringify({type:'call_ready', session_id:`vs_${String(num).padStart(32,'0')}`}));
      } else if (frame.type === 'utterance_end') {
        ends.push({connection:num, id:frame.client_turn_id});
        if (num === 1) ws.close({code:1006, reason:'drop'});
        else resolveReplay(frame.client_turn_id);
      }
    });
  });
  await page.goto(origin + '/?text_sync=off');
  await page.locator('#agent-avatar').waitFor({state:'visible'});
  await page.locator('#start').click();
  await page.waitForFunction(() => document.body.dataset.uiState === 'listening');
  await page.evaluate(() => window.fixtureMicrophone(true));
  await page.waitForFunction(() => document.body.dataset.uiState === 'user_speaking');
  await page.evaluate(() => window.fixtureMicrophone(false));
  const replayedId = await Promise.race([replayed, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(Error('Unaccepted utterance was not replayed after reconnect')), 8000); timer.unref();
  })]);
  assert.equal(ends.length, 2);
  assert.equal(ends[0].connection, 1);
  assert.equal(ends[1].connection, 2);
  assert.equal(replayedId, ends[0].id, 'reconnect replay must preserve the exact client_turn_id for server idempotency');
});

test('interactive UX upgrades: idle clock, whisper preview, mute state, drawer backdrop/scroll-latest, segmented settings and hangup summary', {timeout:25000}, async t => {
  const browser = await chromium.launch({headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:390,height:844}, reducedMotion:'reduce', locale:'zh-CN'});
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'page.html';
    if (['page.html','page.css','i18n.js','voice.js','diagnostic.js','recorder.js','page.js'].includes(name)) {
      const contentType = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html';
      const body = await readFile(new URL(name, assets));
      await route.fulfill({contentType, body: name === 'page.html' ? body.toString().replaceAll('__VOICE_BUILD_ID__','abcdef012345') : body});
    } else if (name === 'profile') await route.fulfill({json:{name:'鲸鱼娘', avatar:origin + '/default-avatar.png'}});
    else if (name === 'default-avatar.png') await route.fulfill({contentType:'image/svg+xml', body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="skyblue"/></svg>'});
    else if (['phone-events','startup-status'].includes(name)) await route.fulfill({json:{}});
    else throw Error('Unexpected: ' + name);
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
  let uploaded;
  const utterance = new Promise(resolve => { uploaded = resolve; });
  await page.routeWebSocket('**/ws', ws => {
    socket = ws;
    ws.onMessage(data => {
      if (typeof data !== 'string') return;
      const frame = JSON.parse(data);
      if (frame.type === 'start') {
        ws.send(JSON.stringify({type:'session', state:'started', session_id:'vs_22222222222222222222222222222222',
          role:'owner', elapsed_seconds:75, session_limit_seconds:600, daily_remaining_seconds:null,
          input_sample_rate:16000, downstream_transport:'ws', upload_mode:'batch',
          vad:{calibration_ms:40, attack_ms:40, min_speech_ms:40, hangover_ms:80}, max_utterance_seconds:30}));
        ws.send(JSON.stringify({type:'call_ready', session_id:'vs_22222222222222222222222222222222'}));
      } else if (frame.type === 'utterance_end') { turn = frame.client_turn_id; uploaded(); }
    });
  });
  await page.goto(origin + '/?text_sync=off');
  await page.locator('#agent-avatar').waitFor({state:'visible'});
  // 1. Idle hides fake 00:00 clock and resolves companion name cleanly.
  assert.equal((await page.locator('#time').textContent()).trim(), '');
  assert.equal((await page.locator('#agent-name').textContent()).trim(), '鲸鱼娘');
  assert.equal(await page.locator('#agent-name').getAttribute('data-loading'), null);
  // 2. Settings segmented controls + collapsed advanced section with mic meter.
  await page.locator('#settings-open').click();
  assert.equal(await page.locator('#section-debug').getAttribute('open'), null);
  assert.equal(await page.locator('#section-debug #mic-level').count(), 1);
  await page.locator('.segmented[data-for="barge-sensitivity"] button[data-value="high"]').click();
  assert.equal(await page.locator('#barge-sensitivity').inputValue(), 'high');
  assert.equal(await page.locator('.segmented[data-for="barge-sensitivity"] button[data-value="high"]').getAttribute('aria-checked'), 'true');
  await page.locator('.segmented[data-for="text-sync"] button[data-value="audio"]').click();
  assert.equal(await page.locator('#text-sync').inputValue(), 'audio');
  await page.locator('.segmented[data-for="text-sync"] button[data-value="text"]').click();
  assert.equal(await page.locator('#text-sync').inputValue(), 'text');
  assert.equal(await page.locator('#settings-toast').getAttribute('data-visible'), 'true');
  await page.locator('#settings-close').click();
  await page.locator('#settings-sheet').waitFor({state:'hidden'});
  // 3. Dial and speak -> whisper preview + companion speaker + status pill + backdrop close + scroll-latest.
  await page.locator('#start').click();
  await page.waitForFunction(() => document.body.dataset.uiState === 'listening');
  assert.equal((await page.locator('#time').textContent()).trim(), '01:15');
  await page.evaluate(() => window.fixtureMicrophone(true));
  await page.waitForFunction(() => document.body.dataset.uiState === 'user_speaking');
  await page.evaluate(() => window.fixtureMicrophone(false));
  await utterance;
  socket.send(JSON.stringify({type:'transcript_partial', client_turn_id:turn, text:'今天海风好舒服'}));
  await page.waitForFunction(() => document.getElementById('live-whisper').dataset.visible === 'true');
  assert.equal((await page.locator('#live-whisper-text').textContent()).trim(), '今天海风好舒服');
  assert.equal(await page.locator('#live-whisper').getAttribute('data-role'), 'user');
  socket.send(JSON.stringify({type:'transcript', client_turn_id:turn, text:'今天海风好舒服呀'}));
  socket.send(JSON.stringify({type:'turn', client_turn_id:turn}));
  const longReply = '海风确实很舒服，晚上一起看星星吧。\n'.repeat(35);
  socket.send(JSON.stringify({type:'subtitle', client_turn_id:turn, text:longReply, text_seq:1}));
  await page.waitForFunction(len => document.getElementById('reply').textContent.length >= len, longReply.length);
  // Open drawer -> check companion nickname, live status pill, scroll-latest, backdrop close.
  await page.locator('#captions-toggle').click();
  await page.locator('#call-history').waitFor({state:'visible'});
  assert.equal((await page.locator('#reply-speaker').textContent()).trim(), '鲸鱼娘');
  assert.equal(await page.locator('#history-status-pill').isVisible(), true);
  await page.locator('#transcript').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await page.locator('#scroll-latest').waitFor({state:'visible'});
  await page.locator('#scroll-latest').click();
  await page.locator('#scroll-latest').waitFor({state:'hidden'});
  // Clicking backdrop closes drawer.
  await page.locator('#history-backdrop').click({position:{x:10, y:10}});
  await page.locator('#call-history').waitFor({state:'hidden'});
  // 4. Mute state sets data-muted="true" and switches status.
  socket.send(JSON.stringify({type:'turn_complete', client_turn_id:turn}));
  await page.waitForFunction(() => document.body.dataset.uiState === 'listening');
  await page.locator('#mic-toggle').click();
  assert.equal(await page.evaluate(() => document.body.dataset.muted), 'true');
  assert.equal((await page.locator('#status').textContent()).trim(), '麦克风已静音');
  // 5. Hangup retains call duration summary and records (past the 600ms accidental-tap guard).
  await page.waitForTimeout(650);
  await page.locator('#start').click();
  await page.waitForFunction(() => document.body.dataset.uiState === 'ended');
  assert.match((await page.locator('#status').textContent()).trim(), /^通话已结束 · 01:1[5-9]$/);
  assert.match((await page.locator('#time').textContent()).trim(), /^01:1[5-9]$/);
});
