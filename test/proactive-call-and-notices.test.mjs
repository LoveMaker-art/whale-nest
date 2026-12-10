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
  dismissCallInvite,
  formatCallInviteMessage,
  parseCallInviteReply,
  peekCallInvite,
  proactiveCallContextHint,
  recordNormalContact,
  recordVoiceCallActivity,
  registerCallInvite,
  supersedeCallInviteByText,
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
  assert.equal(dm,`${warm.cleanText}\nhttps://app-calltest.apps.clawling.io/`);
  assert.equal(dm.includes('📞'),false,'Call invite message must stay natural prose without robotic prefix');

  const t0 = Date.parse('2026-12-06T08:00:00Z'); // 16:00 Asia/Shanghai
  assert.equal(canInviteCall(options,{now:t0,route}),true);
  assert.equal(canInviteCall(options,{now:t0,route,enabled:false}),false,'Independent callInviteEnabled switch blocks inviting');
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

  // Atomic one-shot claim: succeeds once, redial returns null, clears missed backoff & lock.
  const claimed = claimCallInvite(options,'vs_' + 'a'.repeat(32),{now:t0 + 10 * 60_000});
  assert.equal(claimed?.id,inv.id);
  assert.equal(claimed?.memo,'聊聊晚饭');
  assert.equal(claimCallInvite(options,'vs_' + 'b'.repeat(32),{now:t0 + 11 * 60_000}),null);
  assert.equal(activePendingInvite(options,{now:t0 + 11 * 60_000}),null);

  // Next day unlocks automatically after prior engagement or day rollover (daily cap still enforced per day).
  const nextDay = t0 + 24 * 60 * 60_000;
  assert.equal(canInviteCall(options,{now:nextDay,route}),true);

  // 30-min TTL expiry check (#1 missed -> quiet context hint within 12h, no cooldown yet).
  const inv2 = registerCallInvite(options,{jobId:'job-2',memo:'新话题',message:'来聊聊新话题',now:nextDay + 1000});
  assert.equal(claimCallInvite(options,'vs_' + 'c'.repeat(32),{now:nextDay + 1000 + 31 * 60_000}),null);
  assert.equal(peekCallInvite(options,{now:nextDay + 1000 + 31 * 60_000})?.status,'expired');
  assert.match(proactiveCallContextHint(options,{now:nextDay + 1000 + 60 * 60_000}),/未接听/);
  assert.equal(proactiveCallContextHint(options,{now:nextDay + 1000 + 13 * 60 * 60_000}),'','Outcome hint expires quietly after 12h');

  // Day 3: #2 missed via explicit "暂不接听" dismiss -> triggers 3-day polite backoff!
  const day3 = nextDay + 24 * 60 * 60_000;
  assert.equal(canInviteCall(options,{now:day3,route}),true);
  const invDismiss = registerCallInvite(options,{jobId:'job-dismiss',memo:'闲聊',message:'方便聊聊吗',now:day3});
  const dismissed = dismissCallInvite(options,{now:day3 + 5000});
  assert.equal(dismissed.dismissed,true);
  assert.equal(dismissed.id,invDismiss.id);
  assert.equal(activePendingInvite(options,{now:day3 + 6000}),null);
  assert.equal(canInviteCall(options,{now:day3 + 24 * 60 * 60_000,route}),false,'2 consecutive missed/dismissed triggers 3-day cooldown');
  assert.equal(canInviteCall(options,{now:day3 + 2 * 24 * 60 * 60_000,route}),false,'Still within 3-day cooldown');
  assert.equal(canInviteCall(options,{now:day3 + 3 * 24 * 60 * 60_000 + 10_000,route}),true,'Cooldown lifts after 3 days');

  // #3 consecutive missed -> 7-day backoff; voluntary owner call immediately clears backoff!
  const day6 = day3 + 3 * 24 * 60 * 60_000 + 10_000;
  registerCallInvite(options,{jobId:'job-miss3',memo:'话题3',message:'聊聊吗3',now:day6});
  assert.equal(dismissCallInvite(options,{now:day6 + 5000}).dismissed,true);
  assert.equal(canInviteCall(options,{now:day6 + 5 * 24 * 60 * 60_000,route}),false,'3rd consecutive miss triggers 7-day cooldown');
  recordVoiceCallActivity(options,{now:day6 + 5 * 24 * 60 * 60_000 + 1000});
  assert.equal(canInviteCall(options,{now:day6 + 5 * 24 * 60 * 60_000 + 2000,route}),true,'Voluntary voice call resets backoff immediately');
  assert.equal(proactiveCallContextHint(options,{now:day6 + 5 * 24 * 60 * 60_000 + 2000}),'','Voluntary call clears stale missed hint');
  recordNormalContact(options,{now:day6 + 5 * 24 * 60 * 60_000 + 3000});

  // Text reply supersedes pending invite so later unrelated call stays silent and unlocks consecutive lock.
  const day12 = day6 + 6 * 24 * 60 * 60_000;
  const inv3 = registerCallInvite(options,{jobId:'job-3',memo:'话题3',message:'想和你聊聊',now:day12 + 1000});
  assert.equal(inv3.status,'pending');
  assert.equal(supersedeCallInviteByText(options,{now:day12 + 5000}),true);
  assert.equal(claimCallInvite(options,'vs_' + 'd'.repeat(32),{now:day12 + 6000}),null);
  assert.equal(peekCallInvite(options,{now:day12 + 6000})?.status,'superseded_by_text');
  assert.equal(peekCallInvite(options,{now:day12 + 6000})?.lastContactWasInvite,false);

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

test('Stage 1 US-001 & US-002: linked QQ cross-channel call invite gate, sourceChannel tracking, normal-contact unlock, and QQ text supersede', async t => {
  const root = await mkdtemp(join(tmpdir(),'whalenest-qq-proactive-call-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cc = {channel:'clawchat',account:'bot-1',kind:'private',conversation:'dm-1',sender:'usr_owner'};
  const qq = {channel:'qq',account:'20000002',kind:'private',conversation:'10000001',sender:'10000001'};
  const options = {
    ...baseOptions(root),
    owners:[
      {channel:'clawchat',account:'bot-1',sender:'usr_owner'},
      {channel:'qq',account:'20000002',sender:'10000001'},
    ],
    qq:{enabled:true},
  };
  const t0 = Date.parse('2026-12-10T08:00:00Z');

  // Linked QQ owner route + ClawChat realtime ready -> allowed
  assert.equal(canInviteCall(options,{now:t0,route:qq}),true);
  assert.equal(canInviteCall(options,{now:t0,route:qq,enabled:false}),false,'callInviteEnabled=false blocks QQ invite');
  // QQ group or unlinked QQ -> blocked
  assert.equal(canInviteCall(options,{now:t0,route:{...qq,kind:'group',conversation:'group-1'}}),false);
  assert.equal(canInviteCall({...options,qq:{enabled:false}},{now:t0,route:qq}),false);
  // ClawChat realtime not ready -> degrades cleanly (returns false)
  assert.equal(canInviteCall({...options,realtime:{...options.realtime,enabled:false}},{now:t0,route:qq}),false);
  assert.equal(canInviteCall({...options,realtime:{...options.realtime,sessionEnabled:false}},{now:t0,route:qq}),false);
  assert.equal(canInviteCall({...options,realtime:{enabled:true,port:0}},{now:t0,route:qq}),false,'Missing ClawChat call URL blocks QQ invite');

  // Register QQ-originated invite -> tracks sourceChannel='qq' and 30m TTL
  const inv = registerCallInvite(options,{jobId:'qq-job-1',memo:'聊聊今晚',message:'方便的话去 ClawChat 接我电话呀',sourceChannel:'qq',now:t0});
  assert.equal(inv.sourceChannel,'qq');
  assert.equal(inv.status,'pending');
  assert.equal(inv.expiresAt,t0 + 30 * 60 * 1000);
  assert.equal(activePendingInvite(options,{now:t0 + 1000})?.sourceChannel,'qq');
  assert.equal(peekCallInvite(options,{now:t0 + 1000})?.dailyCount,1);
  assert.equal(peekCallInvite(options,{now:t0 + 1000})?.lastContactWasInvite,true);

  // QQ private text reply supersedes cleanly with zero missed penalty, even at same timestamp or later
  assert.equal(supersedeCallInviteByText(options,{now:t0,channel:'qq'}),true);
  const peeked = peekCallInvite(options,{now:t0 + 1000});
  assert.equal(peeked?.status,'superseded_by_text');
  assert.equal(peeked?.supersededByChannel,'qq');
  assert.equal(peeked?.consecutiveMissed,0);
  assert.equal(peeked?.cooldownUntil,0);
  assert.equal(peeked?.lastContactWasInvite,false);
  assert.equal(activePendingInvite(options,{now:t0 + 1000}),null);
  assert.equal(claimCallInvite(options,'vs_' + 'e'.repeat(32),{now:t0 + 1000}),null);

  // Next day: normal contact unlocks consecutive-invite lock after an earlier invite
  const day2 = t0 + 24 * 60 * 60 * 1000;
  registerCallInvite(options,{jobId:'qq-job-2',memo:'打个招呼',message:'想听你声音',sourceChannel:'qq',now:day2});
  assert.equal(peekCallInvite(options,{now:day2 + 1000})?.lastContactWasInvite,true);
  recordNormalContact(options,{now:day2 + 2000});
  assert.equal(peekCallInvite(options,{now:day2 + 3000})?.lastContactWasInvite,false);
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

test('browser UX: clean incoming-invite state, no stale toast on entry, live arrival toast, post-turn silence nudge & calm silence_ended, Song page same-webview CTA', {timeout:45000}, async t => {
  const stack = await startMockVoiceStack(t);
  const now = Date.now();
  registerCallInvite(stack.options,{
    jobId:'job-browser-1',
    memo:'聊聊晚饭吃什么',
    message:'刚忙完这会儿有点想听你声音，来聊两句呗',
    now,
  });
  recordLivewareNotice(stack.options,{
    id:'notice-browser-preexisting',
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

  // 1. Call Liveware page: clean 0-RTT incoming-invite state (NO truncated stage hint, NO stale toast on entry).
  const callPage = await context.newPage();
  const callErrors = [];
  callPage.on('pageerror',e => callErrors.push(e.message));
  // Speed up 10s poll interval to 120ms for fast deterministic browser verification.
  await callPage.addInitScript(() => {
    const origSetInterval = window.setInterval;
    window.setInterval = (fn, ms, ...args) => origSetInterval(fn, ms === 10000 ? 120 : ms, ...args);
    const origSetTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 1500 ? 80 : ms, ...args);
  });
  await callPage.goto(stack.origin,{waitUntil:'domcontentloaded'});
  await callPage.waitForFunction(() => document.body.dataset.incomingInvite === 'true');
  await delay(300);
  const initialState = await callPage.evaluate(() => ({
    status: document.getElementById('status').textContent,
    action: document.getElementById('call-action').textContent,
    stageHintVisible: document.getElementById('call-stage-hint').dataset.visible,
    toastHidden: document.getElementById('liveware-toast').hidden,
    portrait: document.getElementById('call-portrait').getBoundingClientRect().toJSON(),
    start: document.getElementById('start').getBoundingClientRect().toJSON(),
  }));
  assert.equal(initialState.status,'在等你接听');
  assert.equal(initialState.action,'接听');
  assert.equal(initialState.stageHintVisible,'false','Incoming invite must not cram truncated DM prose under avatar');
  assert.equal(initialState.toastHidden,true,'Pre-existing notice must NOT pop a duplicate toast on fresh page open');

  // 2. While staying idle on Call page, a brand-new non-call notice arrives -> toast pops with 0px shift.
  recordLivewareNotice(stack.options,{
    id:'notice-browser-live-diary',
    source:'diary-notice',
    text:'今天写了一篇新日记，记了你喜欢的那首歌。',
    callInvite:false,
    now:Date.now() + 2000,
  });
  await callPage.waitForFunction(() => !document.getElementById('liveware-toast').hidden,{timeout:4000});
  const afterLiveToast = await callPage.evaluate(() => ({
    toastTitle: document.getElementById('liveware-toast-title').textContent,
    toastText: document.getElementById('liveware-toast-text').textContent,
    portrait: document.getElementById('call-portrait').getBoundingClientRect().toJSON(),
    start: document.getElementById('start').getBoundingClientRect().toJSON(),
  }));
  assert.match(afterLiveToast.toastTitle,/刚发来消息/);
  assert.match(afterLiveToast.toastText,/新日记/);
  assert.ok(Math.abs(afterLiveToast.portrait.top - initialState.portrait.top) <= 0.5,'Toast must not shift portrait');
  assert.ok(Math.abs(afterLiveToast.start.top - initialState.start.top) <= 0.5,'Toast must not shift start button');

  // Reload Call page: already-seen notice stays hidden.
  await callPage.reload({waitUntil:'domcontentloaded'});
  await delay(300);
  assert.equal(await callPage.evaluate(() => document.getElementById('liveware-toast').hidden),true);
  assert.deepEqual(callErrors,[]);

  // 3. Real browser WS branch check: normal turn -> turn_complete -> proactive_turn (silence_nudge) -> silence_ended (calm UI, no error card!).
  const wsPage = await context.newPage();
  const wsErrors = [];
  wsPage.on('pageerror',e => wsErrors.push(e.message));
  await wsPage.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext(), out = audio.createMediaStreamDestination();
      return out.stream;
    };
    window.__wsInstances = [];
    window.WebSocket = class FakeWS {
      constructor() {
        this.readyState = 0;
        window.__wsInstances.push(this);
        setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 10);
      }
      send(raw) {
        if (typeof raw !== 'string') return;
        const msg = JSON.parse(raw);
        window.__wsSent = window.__wsSent || [];
        window.__wsSent.push(msg);
        if (msg.type === 'start') {
          setTimeout(() => this.emit({
            type:'session',state:'started',session_id:'vs_fake_1',role:'owner',
            elapsed_seconds:0,session_limit_seconds:1800,daily_remaining_seconds:null,
            idle_remaining_seconds:60,vad:{threshold:0.018,calibration_ms:10},
            max_utterance_seconds:30,input_sample_rate:16000,playback_prebuffer_ms:350,
            playback_fade_ms:3,diagnostic_enabled:false,downstream_transport:'ws',
            upload_mode:'batch',background_pause_seconds:120,
          }), 10);
        }
      }
      emit(obj) { this.onmessage?.({data:JSON.stringify(obj)}); }
      close() { this.readyState = 3; }
    };
  });
  await wsPage.goto(stack.origin,{waitUntil:'domcontentloaded'});
  await wsPage.waitForFunction(() => document.body.dataset.incomingInvite === 'true');
  await wsPage.click('#start');
  await wsPage.waitForFunction(() => window.__wsInstances.length > 0 && document.body.dataset.connected === 'true');
  // Before proactive_turn arrives, answering an incoming invite must NOT flicker to "正在听你说".
  await delay(80);
  const preProactiveStatus = await wsPage.evaluate(() => document.getElementById('status').textContent);
  assert.notEqual(preProactiveStatus,'正在听你说','Answering incoming invite must not flicker to listening before proactive_turn');
  // Simulate turn 1 (opening_invite) -> brief 200ms visibility dip must NOT send pause!
  await wsPage.evaluate(() => {
    const ws = window.__wsInstances[0];
    ws.emit({type:'proactive_turn',client_turn_id:'pro_open_1',kind:'opening_invite'});
    ws.emit({type:'turn',client_turn_id:'pro_open_1',turn_id:'t1',proactive:true,kind:'opening_invite'});
  });
  assert.equal(await wsPage.evaluate(() => document.getElementById('status').textContent),'正在开口…');
  await wsPage.evaluate(() => {
    Object.defineProperty(document,'hidden',{configurable:true,get:() => true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await delay(200);
  await wsPage.evaluate(() => {
    Object.defineProperty(document,'hidden',{configurable:true,get:() => false});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const sentPauseOnDip = await wsPage.evaluate(() => (window.__wsSent || []).some(m => m.type === 'pause'));
  assert.equal(sentPauseOnDip,false,'Brief visibility dip (<1.8s) must not pause/cancel active opening greeting');
  await wsPage.evaluate(() => {
    const ws = window.__wsInstances[0];
    ws.emit({type:'subtitle',client_turn_id:'pro_open_1',turn_id:'t1',text_seq:1,text:'哈喽你来啦！'});
    ws.emit({type:'turn_complete',client_turn_id:'pro_open_1'});
  });
  // Now simulate 25s silence nudge AFTER a completed turn (regression for activeTurn reset bug!).
  await wsPage.evaluate(() => {
    const ws = window.__wsInstances[0];
    ws.emit({type:'proactive_turn',client_turn_id:'pro_nudge_1',kind:'silence_nudge'});
    ws.emit({type:'turn',client_turn_id:'pro_nudge_1',turn_id:'t2',proactive:true,kind:'silence_nudge'});
    ws.emit({type:'subtitle',client_turn_id:'pro_nudge_1',turn_id:'t2',text_seq:1,text:'还在听吗？'});
    ws.emit({type:'tts_done',client_turn_id:'pro_nudge_1'});
  });
  const afterNudge = await wsPage.evaluate(() => ({
    saidHidden: document.getElementById('said').parentElement.hidden,
    replyText: document.getElementById('reply').textContent,
  }));
  assert.equal(afterNudge.saidHidden,true,'Proactive nudge must never render a fake user bubble');
  assert.match(afterNudge.replyText,/还在听吗/);

  // Simulate opening_invite non-fatal error -> calm listening fallback, NO red error card!
  await wsPage.evaluate(() => {
    const ws = window.__wsInstances[0];
    ws.emit({type:'turn_complete',client_turn_id:'pro_nudge_1'});
    ws.emit({type:'proactive_turn',client_turn_id:'pro_open_fail',kind:'opening_invite'});
    ws.emit({type:'error',code:'plugin_error',status:502,client_turn_id:'pro_open_fail',proactive:true,kind:'opening_invite'});
  });
  const afterOpeningFail = await wsPage.evaluate(() => ({
    uiState: document.body.dataset.uiState,
    errorText: document.getElementById('error').textContent,
  }));
  assert.equal(afterOpeningFail.uiState,'listening');
  assert.equal(afterOpeningFail.errorText,'','Failed opening_invite must calmly fall back to listening without showing a red error card');

  // Simulate calm silence_ended hangup -> NO error card ('#error' must stay empty)!
  await wsPage.evaluate(() => {
    const ws = window.__wsInstances[0];
    ws.emit({type:'session_end',reason:'silence_ended'});
  });
  const afterSilenceEnd = await wsPage.evaluate(() => ({
    uiState: document.body.dataset.uiState,
    errorText: document.getElementById('error').textContent,
    stageHint: document.getElementById('call-stage-hint').textContent,
    stageHintVisible: document.getElementById('call-stage-hint').dataset.visible,
  }));
  assert.equal(afterSilenceEnd.uiState,'ended');
  assert.equal(afterSilenceEnd.errorText,'','Gentle silence_ended must NOT show a harsh error card');
  assert.equal(afterSilenceEnd.stageHintVisible,'true');
  assert.match(afterSilenceEnd.stageHint,/暂时没有回应/);
  assert.deepEqual(wsErrors,[]);

  // 3b. Real browser "暂不接听" dismiss flow: zero layout shift, immune to stale in-flight /notices poll resurrection, persists dismissal via POST /dismiss-invite.
  const dismissInvite = registerCallInvite(stack.options,{
    jobId:'job-browser-dismiss',
    memo:'晚点聊也行',
    message:'现在方便聊两句吗',
    now:Date.now() + 2000,
  });
  const dismissPage = await context.newPage();
  const dismissErrors = [];
  dismissPage.on('pageerror',e => dismissErrors.push(e.message));
  let delayedStalePoll = false;
  await dismissPage.route('**/notices*', async routeReq => {
    const resp = await routeReq.fetch();
    const body = await resp.text();
    if (!delayedStalePoll) {
      delayedStalePoll = true;
      await delay(220);
    }
    await routeReq.fulfill({status:resp.status(), headers:resp.headers(), body});
  });
  await dismissPage.addInitScript(() => {
    const origSetTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 1500 ? 40 : ms, ...args);
  });
  await dismissPage.goto(stack.origin,{waitUntil:'domcontentloaded'});
  await dismissPage.waitForFunction(() => document.body.dataset.incomingInvite === 'true');
  await delay(70); // /notices poll is now in flight carrying pre-dismiss pendingInvite
  const beforeDismiss = await dismissPage.evaluate(() => ({
    dismissHidden: document.getElementById('dismiss-invite').hidden,
    micHidden: document.getElementById('mic-toggle').hidden,
    dismissRect: document.getElementById('dismiss-invite').getBoundingClientRect().toJSON(),
    startRect: document.getElementById('start').getBoundingClientRect().toJSON(),
  }));
  assert.equal(beforeDismiss.dismissHidden,false,'Incoming invite must show 「暂不接听」 in the left dock slot');
  assert.equal(beforeDismiss.micHidden,true,'Disabled mic button yields its left dock slot during incoming invite');
  assert.ok(beforeDismiss.dismissRect.right < beforeDismiss.startRect.left,'Dismiss button must sit to the left of the green answer button');
  assert.ok(Math.abs(beforeDismiss.dismissRect.top - beforeDismiss.startRect.top) < 12,'Dismiss and answer buttons must align on the same bottom dock row');
  await dismissPage.click('#dismiss-invite');
  await delay(300); // Wait past the delayed stale /notices response!
  const afterDismiss = await dismissPage.evaluate(() => ({
    incoming: document.body.dataset.incomingInvite,
    dismissHidden: document.getElementById('dismiss-invite').hidden,
    micHidden: document.getElementById('mic-toggle').hidden,
    startTop: document.getElementById('start').getBoundingClientRect().top,
    startLeft: document.getElementById('start').getBoundingClientRect().left,
    actionText: document.getElementById('call-action').textContent,
  }));
  assert.equal(afterDismiss.incoming,'false','Stale in-flight /notices response must NOT resurrect a dismissed invite');
  assert.equal(afterDismiss.dismissHidden,true);
  assert.equal(afterDismiss.micHidden,false);
  assert.equal(afterDismiss.actionText,'拨打');
  assert.ok(Math.abs(afterDismiss.startTop - beforeDismiss.startRect.top) <= 0.5,'Dismissing invite must not shift start button vertically');
  assert.ok(Math.abs(afterDismiss.startLeft - beforeDismiss.startRect.left) <= 0.5,'Dismissing invite must not shift start button horizontally');
  assert.equal(activePendingInvite(stack.options,{now:Date.now() + 3000}),null,'Server invite must be dismissed persistently');
  await dismissPage.reload({waitUntil:'domcontentloaded'});
  await delay(150);
  assert.equal(await dismissPage.evaluate(() => document.body.dataset.incomingInvite),'false','Reload after dismiss must stay normal idle');
  assert.deepEqual(dismissErrors,[]);

  // 3c. Answering an invite that expired/superseded right on connect: call_ready(opening_invite:false) switches immediately to listening (no 4.5s wait!).
  registerCallInvite(stack.options,{jobId:'job-exp-mid',memo:'瞬过',message:'瞬过测试',now:Date.now() + 3100});
  const expPage = await context.newPage();
  await expPage.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext(), out = audio.createMediaStreamDestination();
      return out.stream;
    };
    window.WebSocket = class FakeWS {
      constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 10); }
      send(raw) {
        if (typeof raw !== 'string') return;
        const msg = JSON.parse(raw);
        if (msg.type === 'start') {
          setTimeout(() => {
            this.onmessage?.({data:JSON.stringify({type:'session',state:'started',session_id:'vs_exp_now',role:'owner',elapsed_seconds:0,session_limit_seconds:1800,daily_remaining_seconds:null,idle_remaining_seconds:60,vad:{threshold:0.018,calibration_ms:10},max_utterance_seconds:30,input_sample_rate:16000,playback_prebuffer_ms:350,playback_fade_ms:3,diagnostic_enabled:false,downstream_transport:'ws',upload_mode:'batch',background_pause_seconds:120})});
            this.onmessage?.({data:JSON.stringify({type:'call_ready',session_id:'vs_exp_now',opening_invite:false})});
          }, 15);
        }
      }
      close() { this.readyState = 3; }
    };
  });
  await expPage.goto(stack.origin,{waitUntil:'domcontentloaded'});
  await expPage.waitForFunction(() => document.body.dataset.incomingInvite === 'true');
  await expPage.click('#start');
  await expPage.waitForFunction(() => document.body.dataset.uiState === 'listening',{timeout:1000});
  assert.equal(await expPage.evaluate(() => document.body.dataset.uiState),'listening','call_ready(opening_invite:false) must transition immediately to listening without waiting 4.5s');

  // Re-register a fresh active invite so Song page CTA test verifies active-invite filtering & song-notice self-suppression!
  const songActiveInvite = registerCallInvite(stack.options,{
    jobId:'job-song-live-call',
    memo:'聊两句',
    message:'刚忙完想跟你聊两句',
    now:Date.now() + 3500,
  });

  // 4. Song Liveware page: silent baseline on entry -> live arrival pops toast with same-webview 「去接听」 CTA.
  const songPage = await context.newPage();
  const songErrors = [];
  songPage.on('pageerror',e => songErrors.push(e.message));
  await songPage.addInitScript(() => {
    const origSetInterval = window.setInterval;
    window.setInterval = (fn, ms, ...args) => origSetInterval(fn, ms === 10000 ? 120 : ms, ...args);
    const origSetTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 1500 ? 80 : ms, ...args);
  });
  await songPage.goto(songOrigin,{waitUntil:'domcontentloaded'});
  await delay(300);
  const songInitialHidden = await songPage.evaluate(() => {
    const el = document.getElementById('wn-liveware-toast');
    return !el || el.hidden;
  });
  assert.equal(songInitialHidden,true,'Song page must NOT pop pre-existing notices on initial load');

  // Song-completion self-notice must NOT pop on Song page itself.
  recordLivewareNotice(stack.options,{
    id:'notice-song-self',
    source:'song-notice',
    text:'你的新歌写好啦',
    callInvite:false,
    now:Date.now() + 3800,
  });
  await delay(260);
  assert.equal(await songPage.evaluate(() => {
    const el = document.getElementById('wn-liveware-toast');
    return !el || el.hidden;
  }),true,'Song page must suppress redundant song-notice self-toasts');

  // New call-invite notice arrives while user is listening on Song page -> pops toast with same-tab CTA!
  recordLivewareNotice(stack.options,{
    id:'notice-song-live-call',
    source:'contact',
    text:'刚忙完想跟你聊两句',
    callInvite:true,
    inviteId:songActiveInvite.id,
    now:Date.now() + 4000,
  });
  await songPage.waitForFunction(() => {
    const el = document.getElementById('wn-liveware-toast');
    return el && !el.hidden;
  },{timeout:4000});
  const songToast = await songPage.evaluate(() => {
    const el = document.getElementById('wn-liveware-toast');
    const cta = el.querySelector('.wn-toast-cta');
    return {
      callInvite: el.dataset.callInvite,
      title: el.querySelector('.wn-toast-title').textContent,
      text: el.querySelector('.wn-toast-text').textContent,
      ctaHidden: cta.hidden,
      ctaHref: cta.getAttribute('href'),
      ctaTarget: cta.getAttribute('target'),
    };
  });
  assert.equal(songToast.callInvite,'true');
  assert.equal(songToast.title,'想和你通个电话');
  assert.match(songToast.text,/刚忙完想跟你聊两句/);
  assert.equal(songToast.ctaHidden,false);
  assert.equal(songToast.ctaHref,'https://app-calltest.apps.clawling.io/');
  assert.equal(songToast.ctaTarget,null,'Song CTA must stay in same WebView (no target=_blank)');

  // Reload Song page: stays hidden!
  await songPage.reload({waitUntil:'domcontentloaded'});
  await delay(300);
  assert.equal(await songPage.evaluate(() => {
    const el = document.getElementById('wn-liveware-toast');
    return !el || el.hidden;
  }),true);
  assert.deepEqual(songErrors,[]);
});

test('in-call edge cases: mute during farewell cancels auto-hangup, unmute resets nudge count, and non-candidate utterance_start during proactive turn never 409s', {timeout:30000}, async t => {
  const stack = await startMockVoiceStack(t,{
    silenceNudgeSeconds:0.45,
    mutedIdleSeconds:30,
    idleSeconds:15,
    replyFor: async input => {
      await delay(120);
      return input.prompt.includes('告别') ? '那你先忙吧，有空再打给我。' : '还在听吗？刚才说到那儿我还在想呢。';
    },
  });

  // 1. Mute during silence_farewell cancels auto-hangup; unmute resets silence_nudges cleanly.
  const c1 = await connectPlatformVoice(stack.origin,stack.owner);
  try {
    await c1.waitFor(f => f.type === 'call_ready',5000);
    // Wait for nudge #1 to complete.
    const n1 = await c1.waitFor(f => f.type === 'proactive_turn' && f.kind === 'silence_nudge',8000);
    await c1.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === n1.client_turn_id,8000);

    // Wait for farewell #2 to start -> immediately tap mute! Auto-hangup must be cancelled!
    const bye = await c1.waitFor(f => f.type === 'proactive_turn' && f.kind === 'silence_farewell',8000);
    c1.send({type:'mic_mute',muted:true});
    await c1.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === bye.client_turn_id,8000);
    await delay(600);
    assert.equal(c1.frames.some(f => f.type === 'session_end'),false,'Muting during farewell must cancel auto-hangup');

    // Unmute -> silence_nudges must have reset to 0, so next silence triggers silence_nudge (NOT silence_farewell)!
    const seenIds = new Set(c1.frames.filter(f => f.type === 'proactive_turn').map(f => f.client_turn_id));
    c1.send({type:'mic_mute',muted:false});
    const afterUnmute = await c1.waitFor(f => f.type === 'proactive_turn' && !seenIds.has(f.client_turn_id),8000);
    assert.equal(afterUnmute.kind,'silence_nudge','Unmuting must reset silence_nudges back to 0');

    // 2. Non-candidate utterance_start arriving in the 20ms flight while a proactive turn is active upgrades cleanly (no 409 turn_busy!).
    const errCountBefore = c1.frames.filter(f => f.type === 'error' && f.code === 'turn_busy').length;
    c1.send({type:'utterance_start',client_turn_id:'race_user_1',candidate:false,encoding:'pcm_s16le',sample_rate:16000,upload_mode:'batch'});
    await delay(100);
    c1.send({type:'utterance_abort',client_turn_id:'race_user_1'});
    await delay(100);
    const errCountAfter = c1.frames.filter(f => f.type === 'error' && f.code === 'turn_busy').length;
    assert.equal(errCountAfter,errCountBefore,'User speaking during proactive turn flight must never raise 409 turn_busy');

    // 3. Pause -> resume after nudge #1 resets silence_nudges to 0 (next silence triggers nudge #1, NOT farewell!).
    await c1.waitFor(f => f.type === 'turn_complete' && f.client_turn_id === afterUnmute.client_turn_id,8000);
    c1.send({type:'pause'});
    await delay(150);
    const seenBeforeResume = new Set(c1.frames.filter(f => f.type === 'proactive_turn').map(f => f.client_turn_id));
    c1.send({type:'resume'});
    const afterResume = await c1.waitFor(f => f.type === 'proactive_turn' && !seenBeforeResume.has(f.client_turn_id),8000);
    assert.equal(afterResume.kind,'silence_nudge','Resuming from background pause must reset silence_nudges back to 0');
  } finally {
    await c1.close();
  }
});
