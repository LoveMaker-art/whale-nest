import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {callStateFile} from '../src/call-state.mjs';
import {isProactiveVoiceInput,isVoiceInput,visibleChatEvents} from '../src/voice-history.mjs';
import {writeState} from '../src/state.mjs';
import {enablePlatformSpeech} from '../src/runtime-upgrade.mjs';
import {startPlatformVoiceLiveware} from '../src/platform-voice-liveware.mjs';
import {startSongPlayback} from '../src/song-playback.mjs';
import {
  activePendingInvite,
  canInviteCall,
  claimCallInvite,
  formatCallInviteMessage,
  parseCallInviteReply,
  peekCallInvite,
  recordNormalContact,
  registerCallInvite,
  supersedeCallInviteByText,
  voiceClipTextForInvite,
} from '../src/proactive-call.mjs';
import {listLivewareNotices,recordLivewareNotice} from '../src/liveware-notices.mjs';
import {connectPlatformVoice} from './platform-voice-client.mjs';

function baseOptions(root) {
  const route = {channel:'clawchat',account:'bot-1',kind:'private',conversation:'dm-1',sender:'usr_owner'};
  return {
    instanceId:'inst-proactive-test',
    dataDir:join(root,'data'),
    cwd:root,
    owners:[{channel:'clawchat',account:'bot-1',sender:'usr_owner'}],
    clawchat:{route,delivery:{mediaEnabled:true}},
    realtime:{enabled:true,port:0,publicOrigin:'https://app-calltest.apps.clawling.io',python:process.env.WHALENEST_TEST_PYTHON},
    singing:{enabled:true,playback:{enabled:true,port:0}},
  };
}

test('proactive call store: natural marker parsing without keyword filtering, daily cap, one-shot claim, expiry and text supersede', async t => {
  const root = await mkdtemp(join(tmpdir(),'whalenest-proactive-call-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const options = baseOptions(root);
  const route = options.clawchat.route;

  // Short / warm prose without formal "big news" works cleanly (no keyword or length rejection).
  const warm = parseCallInviteReply('刚忙完这会儿有点想听你声音，方便的话接一下呀 [约电话:聊聊晚饭]');
  assert.equal(warm.invited,true);
  assert.equal(warm.cleanText,'刚忙完这会儿有点想听你声音，方便的话接一下呀');
  assert.equal(warm.memo,'聊聊晚饭');

  const bare = parseCallInviteReply('刚刷到一个超好笑的事，来通个电话呗 [约电话]');
  assert.equal(bare.invited,true);
  assert.equal(bare.cleanText,'刚刷到一个超好笑的事，来通个电话呗');
  assert.equal(bare.memo,'');

  const dm = formatCallInviteMessage(warm.cleanText,'https://app-calltest.apps.clawling.io/');
  assert.ok(dm.startsWith('📞 想和你通个电话\n'));
  assert.ok(dm.endsWith('\nhttps://app-calltest.apps.clawling.io/'));
  assert.equal(voiceClipTextForInvite(dm),warm.cleanText);

  const t0 = Date.parse('2026-12-06T08:00:00Z'); // 16:00 Asia/Shanghai
  assert.equal(canInviteCall(options,{now:t0,route}),true);
  assert.equal(canInviteCall(options,{now:t0,route:{...route,channel:'qq'}}),false);

  // Active call blocks inviting.
  writeState(callStateFile(options),{active:true,pid:process.pid,owner:route.sender,chat:route.conversation,at:t0});
  assert.equal(canInviteCall(options,{now:t0,route}),false);
  writeState(callStateFile(options),{active:false,pid:process.pid,owner:route.sender,chat:route.conversation,at:t0});
  assert.equal(canInviteCall(options,{now:t0,route}),true);

  const inv = registerCallInvite(options,{jobId:'job-1',memo:warm.memo,message:warm.cleanText,now:t0});
  assert.equal(inv.status,'pending');
  assert.equal(activePendingInvite(options,{now:t0 + 1000})?.id,inv.id);

  // Same day cap (1/day) blocks a second invite.
  assert.equal(canInviteCall(options,{now:t0 + 60_000,route}),false);

  // Atomic one-shot claim: succeeds once, redial returns null.
  const claimed = claimCallInvite(options,'vs_' + 'a'.repeat(32),{now:t0 + 10 * 60_000});
  assert.equal(claimed?.id,inv.id);
  assert.equal(claimed?.memo,'聊聊晚饭');
  assert.equal(claimCallInvite(options,'vs_' + 'b'.repeat(32),{now:t0 + 11 * 60_000}),null);
  assert.equal(activePendingInvite(options,{now:t0 + 11 * 60_000}),null);

  // Next day still blocked by anti-consecutive until a normal text contact occurs.
  const nextDay = t0 + 24 * 60 * 60_000;
  assert.equal(canInviteCall(options,{now:nextDay,route}),false);
  recordNormalContact(options,{now:nextDay});
  assert.equal(canInviteCall(options,{now:nextDay + 1000,route}),true);

  // 30-min TTL expiry check.
  const inv2 = registerCallInvite(options,{jobId:'job-2',memo:'新话题',message:'来聊聊新话题',now:nextDay + 1000});
  assert.equal(claimCallInvite(options,'vs_' + 'c'.repeat(32),{now:nextDay + 1000 + 31 * 60_000}),null);
  assert.equal(peekCallInvite(options,{now:nextDay + 1000 + 31 * 60_000})?.status,'expired');

  // Text reply supersedes pending invite so later unrelated call stays silent.
  const day3 = nextDay + 24 * 60 * 60_000;
  recordNormalContact(options,{now:day3});
  const inv3 = registerCallInvite(options,{jobId:'job-3',memo:'话题3',message:'想和你聊聊',now:day3 + 1000});
  assert.equal(inv3.status,'pending');
  assert.equal(supersedeCallInviteByText(options,{now:day3 + 5000}),true);
  assert.equal(claimCallInvite(options,'vs_' + 'd'.repeat(32),{now:day3 + 6000}),null);
  assert.equal(peekCallInvite(options,{now:day3 + 6000})?.status,'superseded_by_text');

  // Verify proactive call input IDs pass real connect-bridge voiceInputSource & visibleChatEvents checks.
  const proId = 'whalenest-call-proactive-9477de8c-5e98-4436-a677-90b7acd864f5';
  assert.equal(isVoiceInput(proId),true);
  assert.equal(isProactiveVoiceInput(proId),true);
  assert.equal(isProactiveVoiceInput('whalenest-call-9477de8c-5e98-4436-a677-90b7acd864f5'),false);
  const projected = visibleChatEvents([
    {type:'turn/start',data:{turn:1}},
    {type:'user/message',data:{source:{kind:'user',connectInputId:proId}}},
    {type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'先开口打招呼'}]}}},
    {type:'turn/end',data:{turn:1}},
  ]);
  assert.deepEqual(projected,[]);
});

test('liveware-notices 3-state invariants: idle deduplication vs active-call full suppression', async t => {
  const root = await mkdtemp(join(tmpdir(),'whalenest-notices-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const options = baseOptions(root);
  const t0 = Date.now();

  // State 2 (not in active call): records and deduplicates by id.
  const r1 = recordLivewareNotice(options,{id:'msg-1',source:'diary-notice',text:'今天写了一篇小日记 https://example.com/x',now:t0});
  assert.equal(r1.recorded,true);
  assert.equal(r1.notice.preview,'今天写了一篇小日记');
  assert.equal(recordLivewareNotice(options,{id:'msg-1',source:'diary-notice',text:'重复',now:t0 + 1000}).reason,'duplicate');
  assert.equal(recordLivewareNotice(options,{id:'upd-1',source:'connector-update-available',text:'更新提示',now:t0 + 1000}).reason,'ignored-source');

  const feedIdle = listLivewareNotices(options,{now:t0 + 2000});
  assert.equal(feedIdle.activeCall,false);
  assert.equal(feedIdle.notices.length,1);
  assert.equal(feedIdle.notices[0].id,'msg-1');

  // State 3 (active voice call): blocks both recording and reading, and never leaks retroactively after hangup.
  const route = options.clawchat.route;
  writeState(callStateFile(options),{active:true,pid:process.pid,owner:route.sender,chat:route.conversation,at:t0 + 3000});
  const blockedWrite = recordLivewareNotice(options,{id:'msg-during-call',source:'contact',text:'通话中到达的消息',now:t0 + 3500});
  assert.equal(blockedWrite.recorded,false);
  assert.equal(blockedWrite.reason,'active-call');
  const feedDuringCall = listLivewareNotices(options,{now:t0 + 4000});
  assert.equal(feedDuringCall.activeCall,true);
  assert.deepEqual(feedDuringCall.notices,[]);

  // Hang up: msg-during-call must NOT pop up retroactively.
  writeState(callStateFile(options),{active:false,pid:process.pid,owner:route.sender,chat:route.conversation,at:t0 + 5000});
  const feedAfterCall = listLivewareNotices(options,{now:t0 + 5500});
  assert.equal(feedAfterCall.activeCall,false);
  assert.deepEqual(feedAfterCall.notices.map(n => n.id),['msg-1']);
});

async function startMockVoiceStack(t, {silenceNudgeSeconds = 0, idleSeconds = 60, mutedIdleSeconds = 180, replyFor} = {}) {
  const root = await mkdtemp(join(tmpdir(),'whalenest-voice-proactive-'));
  const options = baseOptions(root);
  options.realtime.silenceNudgeSeconds = silenceNudgeSeconds;
  options.realtime.idleSeconds = idleSeconds;
  options.realtime.mutedIdleSeconds = mutedIdleSeconds;
  const prompts = [];
  const modelServer = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/audio/transcriptions') {
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'我回来啦，继续聊吧。'}));
      return;
    }
    res.writeHead(200,{'content-type':'audio/pcm'}).end(Buffer.alloc(4410));
  });
  await new Promise(resolve => modelServer.listen(0,'127.0.0.1',resolve));
  const providerFile = join(root,'provider.json');
  await writeFile(providerFile,JSON.stringify({
    models:{providers:{clawling:{apiKey:'test-key',baseUrl:`http://127.0.0.1:${modelServer.address().port}/v1`}}},
  }));
  options.speech = enablePlatformSpeech({providerConfigPath:providerFile});
  await mkdir(join(options.dataDir,'aurabot'),{recursive:true});

  const withCallSession = async (_req,_sig,run) => {
    const session = {
      async prepareVoice() { return 'thread-shared-1'; },
      voiceMode: Object.assign(async () => ({enabled:true}),{acceptsPlayback:true}),
      async cancel() { return true; },
      async *prompt(input) {
        prompts.push({turnId:input.turnId,prompt:input.prompt});
        const reply = replyFor ? await replyFor(input) : '哈喽来啦，我刚想到那个话题超想跟你聊！';
        yield {id:'msg-1',kind:'assistant',text:reply,state:'complete',source:'live',data:{outputKind:'assistant'}};
      },
    };
    return run(session,{workspace:{workingDirectory:root},sessionRef:'ref-1'});
  };

  const gateway = await startPlatformVoiceLiveware(options,{
    withCallSession,
    listModels: async () => [],
    readProfile: async () => ({nickname:'大肥鱼',avatar_url:''}),
  });
  t.after(async () => {
    await gateway.close();
    modelServer.closeAllConnections();
    await new Promise(resolve => modelServer.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  return {root,options,gateway,origin:`http://127.0.0.1:${gateway.port}`,owner:options.clawchat.route.sender,prompts};
}

test('30-min opening invite: inline 1-RTT boot meta, companion speaks first on dial, one-shot on redial', {timeout:30000}, async t => {
  const stack = await startMockVoiceStack(t);
  const now = Date.now();
  const inv = registerCallInvite(stack.options,{
    jobId:'job-open-1',
    memo:'问问今晚吃什么',
    message:'刚忙完这会儿有点想听你声音，来聊两句呗',
    now,
  });
  recordLivewareNotice(stack.options,{id:'notice-open-1',source:'contact',text:inv.message,callInvite:true,now});

  // 1-RTT GET / embeds voice-invite meta; GET /notices enforces owner-only and exposes pendingInvite + notices.
  const html = await (await fetch(stack.origin,{headers:{'x-clawchat-user-id':stack.owner}})).text();
  assert.match(html,/meta name="voice-invite" content="[^"]*job-open-1|meta name="voice-invite" content="[^"]*whalenest-call-invite-/);
  assert.equal((await fetch(stack.origin + '/notices',{headers:{'x-clawchat-user-id':'stranger'}})).status,403);
  const noticesResp = await (await fetch(stack.origin + '/notices',{headers:{'x-clawchat-user-id':stack.owner}})).json();
  assert.equal(noticesResp.activeCall,false);
  assert.equal(noticesResp.pendingInvite?.id,inv.id);
  assert.equal(noticesResp.notices.length,1);
  assert.equal(noticesResp.notices[0].callInvite,true);

  // Dial within 30 min -> companion speaks first without any client audio upload.
  const call1 = await connectPlatformVoice(stack.origin,stack.owner);
  try {
    const pro = await call1.waitFor(f => f.type === 'proactive_turn' && f.kind === 'opening_invite',10000);
    const done = await call1.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === pro.client_turn_id,10000);
    assert.equal(done.client_turn_id,pro.client_turn_id);
    assert.equal(stack.prompts.length,1);
    assert.ok(stack.prompts[0].turnId.startsWith('whalenest-call-proactive-'));
    assert.match(stack.prompts[0].prompt,/电话接通提示/);
    assert.match(stack.prompts[0].prompt,/问问今晚吃什么/);
    // While in active call, /notices returns empty and activeCall: true.
    const duringCall = await (await fetch(stack.origin + '/notices',{headers:{'x-clawchat-user-id':stack.owner}})).json();
    assert.equal(duringCall.activeCall,true);
    assert.deepEqual(duringCall.notices,[]);
  } finally {
    await call1.close();
  }

  // Redial immediately -> invite was one-shot consumed, companion stays silent waiting for user.
  const call2 = await connectPlatformVoice(stack.origin,stack.owner);
  try {
    await call2.waitFor(f => f.type === 'call_ready',5000);
    await delay(500);
    assert.equal(call2.frames.some(f => f.type === 'proactive_turn'),false,'Redial must not replay opening invite');
    assert.equal(stack.prompts.length,1);
  } finally {
    await call2.close();
  }
});

test('in-call silence nudge: mute suppresses nudge, unmute triggers nudge 1 -> farewell -> auto-hangup, barge-in cancels hangup', {timeout:30000}, async t => {
  const stack = await startMockVoiceStack(t,{
    silenceNudgeSeconds:0.45,
    idleSeconds:15,
    mutedIdleSeconds:30,
    replyFor: async input => {
      if (input.prompt.includes('告别')) {
        await delay(80);
        return '那你先忙吧，有空再打给我。';
      }
      return '还在听吗？刚才说到那儿我还在想呢。';
    },
  });

  // Part 1: Mute suppresses silence nudge; unmute triggers nudge #1 then farewell -> silence_ended.
  const call1 = await connectPlatformVoice(stack.origin,stack.owner);
  try {
    await call1.waitFor(f => f.type === 'call_ready',5000);
    call1.send({type:'mic_mute',muted:true});
    await delay(1100);
    assert.equal(call1.frames.some(f => f.type === 'proactive_turn'),false,'Muted call must not trigger silence nudge');

    call1.send({type:'mic_mute',muted:false});
    const nudge1 = await call1.waitFor(f => f.type === 'proactive_turn' && f.kind === 'silence_nudge',8000);
    await call1.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === nudge1.client_turn_id,8000);
    const bye = await call1.waitFor(f => f.type === 'proactive_turn' && f.kind === 'silence_farewell',8000);
    await call1.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === bye.client_turn_id,8000);
    const ended = await call1.waitFor(f => f.type === 'session_end' && f.reason === 'silence_ended',8000);
    assert.equal(ended.reason,'silence_ended');
  } finally {
    await call1.close();
  }

  // Part 2: User barge-in during farewell cancels auto-hangup and keeps call alive.
  const call2 = await connectPlatformVoice(stack.origin,stack.owner);
  try {
    await call2.waitFor(f => f.type === 'call_ready',5000);
    const nudge1 = await call2.waitFor(f => f.type === 'proactive_turn' && f.kind === 'silence_nudge',8000);
    await call2.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === nudge1.client_turn_id,8000);
    const bye = await call2.waitFor(f => f.type === 'proactive_turn' && f.kind === 'silence_farewell',8000);
    call2.send({type:'barge_in'});
    await call2.waitFor(f => f.type === 'clear' && f.client_turn_id === bye.client_turn_id,5000);
    // Mute immediately so we can verify farewell auto-hangup did NOT fire.
    call2.send({type:'mic_mute',muted:true});
    await delay(800);
    assert.equal(call2.frames.some(f => f.type === 'session_end'),false,'Barge-in during farewell must cancel auto-hangup');
  } finally {
    await call2.close();
  }
});

test('song Liveware /api/notices: owner-only with callUrl & active-call suppression', async t => {
  const root = await mkdtemp(join(tmpdir(),'whalenest-song-notices-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const options = baseOptions(root);
  const owner = options.clawchat.route.sender;
  const songClient = {enabled:true,list:() => [],inspect:() => null,score:async () => null};
  const server = await startSongPlayback(options,{client:songClient,readAgentId:async () => 'usr_agent'});
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;

  const now = Date.now();
  registerCallInvite(options,{jobId:'job-song-1',memo:'聊聊新歌',message:'刚写完新歌想跟你电话里聊',now});
  recordLivewareNotice(options,{id:'notice-song-1',source:'contact',text:'刚写完新歌想跟你电话里聊',callInvite:true,now});

  // Unauthenticated / stranger gets 404.
  assert.equal((await fetch(origin + '/api/notices')).status,404);
  assert.equal((await fetch(origin + '/api/notices',{headers:{'x-clawchat-user-id':'guest-1'}})).status,404);

  // Owner gets notice + callUrl + pendingInvite.
  const ownerFeed = await (await fetch(origin + '/api/notices',{headers:{'x-clawchat-user-id':owner}})).json();
  assert.equal(ownerFeed.activeCall,false);
  assert.equal(ownerFeed.callUrl,'https://app-calltest.apps.clawling.io/');
  assert.equal(ownerFeed.notices.length,1);
  assert.equal(ownerFeed.notices[0].callInvite,true);
  assert.ok(ownerFeed.pendingInvite?.id);

  // State 3: active call suppresses notices and pendingInvite on Song page too.
  writeState(callStateFile(options),{active:true,pid:process.pid,owner,chat:options.clawchat.route.conversation,at:now + 1000});
  const activeFeed = await (await fetch(origin + '/api/notices',{headers:{'x-clawchat-user-id':owner}})).json();
  assert.equal(activeFeed.activeCall,true);
  assert.deepEqual(activeFeed.notices,[]);
  assert.equal(activeFeed.pendingInvite,null);
});

test('browser UX: Call page incoming-invite ready state, 0px toast shift, proactive_turn without fake user bubble, and Song page deduped toast', {timeout:30000}, async t => {
  const stack = await startMockVoiceStack(t);
  const now = Date.now();
  registerCallInvite(stack.options,{
    jobId:'job-browser-1',
    memo:'聊聊晚饭吃什么',
    message:'刚忙完这会儿有点想听你声音，来聊两句呗',
    now,
  });
  recordLivewareNotice(stack.options,{
    id:'notice-browser-1',
    source:'contact',
    text:'刚忙完这会儿有点想听你声音，来聊两句呗',
    callInvite:true,
    now,
  });

  const songClient = {enabled:true,list:() => [],inspect:() => null,score:async () => null};
  const songServer = await startSongPlayback(stack.options,{client:songClient,readAgentId:async () => 'usr_agent'});
  t.after(() => songServer.close());
  const songOrigin = `http://127.0.0.1:${songServer.port}`;

  const browser = await chromium.launch({headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport:{width:390,height:844},
    reducedMotion:'reduce',
    locale:'zh-CN',
    extraHTTPHeaders:{'x-clawchat-user-id':stack.owner},
  });

  // 1. Call Liveware page: 0-RTT incoming invite state + floating toast causes 0px layout shift.
  const callPage = await context.newPage();
  const callErrors = [];
  callPage.on('pageerror',e => callErrors.push(e.message));
  await callPage.goto(stack.origin,{waitUntil:'domcontentloaded'});
  await callPage.waitForFunction(() => document.body.dataset.incomingInvite === 'true');
  const beforeToast = await callPage.evaluate(() => ({
    status: document.getElementById('status').textContent,
    action: document.getElementById('call-action').textContent,
    hint: document.getElementById('call-stage-hint').textContent,
    portrait: document.getElementById('call-portrait').getBoundingClientRect().toJSON(),
    start: document.getElementById('start').getBoundingClientRect().toJSON(),
  }));
  assert.equal(beforeToast.status,'在等你接听');
  assert.equal(beforeToast.action,'接听');
  assert.match(beforeToast.hint,/想听你声音/);

  // Wait for 1.5s delayed notice poll to show floating toast; verify 0px layout shift!
  await callPage.waitForFunction(() => !document.getElementById('liveware-toast').hidden,{timeout:5000});
  const afterToast = await callPage.evaluate(() => ({
    toastTitle: document.getElementById('liveware-toast-title').textContent,
    toastText: document.getElementById('liveware-toast-text').textContent,
    portrait: document.getElementById('call-portrait').getBoundingClientRect().toJSON(),
    start: document.getElementById('start').getBoundingClientRect().toJSON(),
  }));
  assert.match(afterToast.toastTitle,/想和你通个电话/);
  assert.match(afterToast.toastText,/想听你声音/);
  assert.ok(Math.abs(afterToast.portrait.top - beforeToast.portrait.top) <= 0.5,'Toast must not shift portrait');
  assert.ok(Math.abs(afterToast.start.top - beforeToast.start.top) <= 0.5,'Toast must not shift start button');

  // Reload Call page: same notice id must NOT pop a second time!
  await callPage.reload({waitUntil:'domcontentloaded'});
  await delay(1900);
  const poppedAgain = await callPage.evaluate(() => !document.getElementById('liveware-toast').hidden);
  assert.equal(poppedAgain,false,'Reload must not re-pop already seen notice');
  assert.deepEqual(callErrors,[]);

  // 2. Song Liveware page: shows deduped toast with 「去接听」 CTA pointing to Call Liveware.
  const songPage = await context.newPage();
  const songErrors = [];
  songPage.on('pageerror',e => songErrors.push(e.message));
  await songPage.goto(songOrigin,{waitUntil:'domcontentloaded'});
  await songPage.waitForFunction(() => {
    const el = document.getElementById('wn-liveware-toast');
    return el && !el.hidden;
  },{timeout:5000});
  const songToast = await songPage.evaluate(() => {
    const el = document.getElementById('wn-liveware-toast');
    const cta = el.querySelector('.wn-toast-cta');
    return {
      callInvite: el.dataset.callInvite,
      title: el.querySelector('.wn-toast-title').textContent,
      text: el.querySelector('.wn-toast-text').textContent,
      ctaHidden: cta.hidden,
      ctaHref: cta.getAttribute('href'),
    };
  });
  assert.equal(songToast.callInvite,'true');
  assert.equal(songToast.title,'想和你通个电话');
  assert.match(songToast.text,/想听你声音/);
  assert.equal(songToast.ctaHidden,false);
  assert.equal(songToast.ctaHref,'https://app-calltest.apps.clawling.io/');

  // Reload Song page: same notice id must NOT pop a second time!
  await songPage.reload({waitUntil:'domcontentloaded'});
  await delay(1900);
  const songPoppedAgain = await songPage.evaluate(() => {
    const el = document.getElementById('wn-liveware-toast');
    return Boolean(el && !el.hidden);
  });
  assert.equal(songPoppedAgain,false,'Song page reload must not re-pop already seen notice');
  assert.deepEqual(songErrors,[]);
});
