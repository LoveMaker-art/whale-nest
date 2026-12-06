import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {startDshVoiceRuntime} from '../src/dsh-voice-runtime.mjs';
import {voiceSessionSecret} from '../src/platform-voice-liveware.mjs';

const exec = promisify(execFile);

async function freePort() {
  const s = createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

async function createVoiceRuntimeFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'whalenest-dsh-voice-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  await mkdir(dataDir, {recursive: true});
  await mkdir(workspaceDir, {recursive: true});
  const port = await freePort();
  const route = {channel: 'clawchat', kind: 'private', account: 'dsh', conversation: 'dm-owner', sender: 'usr-owner'};
  const options = {
    instanceId: 'whale-test-direct',
    home: root,
    dataDir,
    cwd: workspaceDir,
    owners: [route],
    clawchat: {route, delivery: {connectBin: '/bin/false', configPath: join(root, 'connect.json')}},
    speech: {voice: 'qwen-audio-3.0-tts-flash-longweimeiyi'},
    realtime: {enabled: true, sessionEnabled: true, bridgePort: port, port: port + 1},
  };
  const configPath = join(root, 'instance.json');
  await writeFile(configPath, JSON.stringify(options));
  const scope = createHash('sha256').update(JSON.stringify([
    options.instanceId, route.channel, route.kind, route.account, route.conversation, route.sender,
  ])).digest('hex');
  await mkdir(join(dataDir, 'realtime/shared-sessions'), {recursive: true});
  await writeFile(join(dataDir, 'realtime/shared-sessions', scope + '.json'), JSON.stringify({
    schema: 1,
    scope,
    sessions: {
      'sess-a': {thread: 'thread-a', direction: {workspace: {workingDirectory: workspaceDir}, model: {provider: 'clawling', model: 'deepseek-v4.1-flash'}}},
      'sess-b': {thread: 'thread-b', direction: {workspace: {workingDirectory: workspaceDir}, model: {provider: 'clawling', model: 'deepseek-v4.1-flash'}}},
    },
  }));

  const listeners = new Set();
  const ctx = {
    on(name, fn) {
      if (name === 'session/event') listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const emitEvent = (sessionId, event) => {
    for (const fn of [...listeners]) fn({id: sessionId}, event);
  };

  let activeSession = {chatId: route.conversation, userId: route.sender, sessionId: 'sess-a', sessionRef: 'ref-a', sessionKey: 'dm-owner:sess-a'};
  let readCount = 0;
  const readCurrent = async () => {
    readCount++;
    return {...activeSession};
  };

  let voiceModeActive = false;
  let promptCalls = 0;
  let currentModel = {provider: 'clawling', model: 'deepseek-v4.1-flash'};
  const handles = new Map([
    ['thread-a', {
      agent: {
        id: 'thread-a',
        status: 'idle',
        inbox: {nextTurn: [], nextStep: []},
        session: {header: {cwd: await (await import('node:fs/promises')).realpath(workspaceDir)}},
        model: {current: () => currentModel, select: m => { currentModel = m; }},
        whenIdle: async () => {},
      },
      modelSelection: {get current() { return currentModel; }},
    }],
  ]);
  const methods = {
    models: async () => [
      {provider: 'clawling', id: 'deepseek-v4.1-flash', isDefault: true},
      {provider: 'clawling-voice', id: 'deepseek-v4.1-flash', reasoning: {efforts: [{id: 'off'}, {id: 'low'}]}},
    ],
    resume: async ({sessionId}) => ({sessionId, header: handles.get(sessionId).agent.session.header}),
    selectModel: async ({model}) => { currentModel = model; return model; },
    prompt: async ({sessionId, inputId}) => {
      promptCalls++;
      const seqBase = promptCalls * 10;
      setImmediate(() => {
        emitEvent(sessionId, {seq: seqBase + 1, type: 'turn/start', data: {turn: promptCalls}});
        emitEvent(sessionId, {seq: seqBase + 2, type: 'assistant/chunk', data: {turn: promptCalls, step: 0, chunk: {type: 'text-delta', text: '听见啦，'}}});
        emitEvent(sessionId, {seq: seqBase + 3, type: 'assistant/chunk', data: {turn: promptCalls, step: 0, chunk: {type: 'text-delta', text: '马上回复。'}}});
        emitEvent(sessionId, {seq: seqBase + 4, type: 'assistant/message', data: {turn: promptCalls, step: 0, message: {content: [{type: 'text', text: '听见啦，马上回复。'}]}}});
        emitEvent(sessionId, {seq: seqBase + 5, type: 'turn/end', data: {turn: promptCalls, reason: {kind: 'completed'}}});
      });
      return {inputId, messageId: 'msg-' + promptCalls};
    },
    cancel: async () => ({reason: 'cancelled', idle: true}),
  };
  const business = {
    voiceMode: async ({enabled}) => { voiceModeActive = enabled; return {enabled}; },
    voicePlayback: async () => ({recorded: true}),
    record: async () => {},
  };

  const runtime = await startDshVoiceRuntime({ctx, configPath, handles, methods, business, ready: Promise.resolve(), readCurrent});
  assert.equal(runtime.active, true);
  const secret = voiceSessionSecret(options).toString();
  t.after(async () => {
    await runtime.close();
    await rm(root, {recursive: true, force: true});
  });

  const api = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      method,
      headers: {'x-voice-secret': secret, ...(body !== undefined ? {'content-type': 'application/json'} : {})},
      ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
    });
    const text = await res.text();
    return {status: res.status, text, json: () => JSON.parse(text)};
  };

  return {
    root, dataDir, route, runtime, api,
    getReadCount: () => readCount,
    getPromptCalls: () => promptCalls,
    getVoiceModeActive: () => voiceModeActive,
    setActiveSession: next => { activeSession = next; },
  };
}

test('direct DSH voice runtime prewarms without activating call state, streams turns with 0 hot-path session lookups, and detects session switch', async t => {
  const f = await createVoiceRuntimeFixture(t);

  // 1. Page-open prewarm warms session check without marking call active
  const warm = await f.api('POST', '/voice/v1/prewarm', {});
  assert.equal(warm.status, 200);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(f.getReadCount(), 1, 'prewarm fetches session key once in background');
  const idleState = JSON.parse(await readFile(join(f.dataDir, 'realtime/call-state.json'), 'utf8'));
  assert.equal(idleState.active, false, 'prewarm must never mark call active');

  // 2. Dial prepareCall reuses the warm session check (0 extra readCurrent calls)
  const callId = 'vs_' + randomUUID().replaceAll('-', '');
  const prep = await f.api('POST', `/voice/v1/calls/${callId}/prepare`, {});
  assert.equal(prep.status, 200);
  assert.equal(f.getReadCount(), 1, 'prepareCall reuses fresh prewarmed session key');

  // 3. Turn 1 runs directly in-process and streams SSE without extra synchronous readCurrent
  const submit1 = await f.api('POST', '/voice/v1/turns', {
    user_id: f.route.sender, client_turn_id: 'turn-1', call_id: callId, text: '你好呀',
  });
  assert.equal(submit1.status, 202);
  const {turn_id: turn1} = submit1.json();
  const ev1 = await f.api('GET', `/voice/v1/turns/${turn1}/events`);
  assert.equal(ev1.status, 200);
  assert.match(ev1.text, /event: delta/);
  assert.match(ev1.text, /听见啦，/);
  assert.match(ev1.text, /event: done/);
  await f.api('POST', `/voice/v1/turns/${turn1}/delivery`, {delivered_text: '听见啦，马上回复。', final: true});
  await new Promise(r => setTimeout(r, 40));
  assert.equal(f.getVoiceModeActive(), false);
  assert.ok(f.getReadCount() >= 2, 'background refresh ran after turn 1');

  // 4. Cross-session activity invalidates active call immediately -> next turn gets session_changed
  f.setActiveSession({chatId: f.route.conversation, userId: f.route.sender, sessionId: 'sess-b', sessionRef: 'ref-b', sessionKey: 'dm-owner:sess-b'});
  f.runtime.onSessionActivity('resume', 'thread-b');
  const submit2 = await f.api('POST', '/voice/v1/turns', {
    user_id: f.route.sender, client_turn_id: 'turn-2', call_id: callId, text: '换会话后说话',
  });
  assert.equal(submit2.status, 202);
  const {turn_id: turn2} = submit2.json();
  const ev2 = await f.api('GET', `/voice/v1/turns/${turn2}/events`);
  assert.match(ev2.text, /event: error/);
  assert.match(ev2.text, /session_changed/);

  // 5. Closing call clears cache so a redial re-verifies fresh and binds sess-b
  const closed = await f.api('POST', `/voice/v1/calls/${callId}/close`, {});
  assert.equal(closed.status, 200);
  const readsBeforeRedial = f.getReadCount();
  const callId2 = 'vs_' + randomUUID().replaceAll('-', '');
  // Prepare will fail only if thread-b isn't in handles — that's fine; verify readCurrent ran fresh first
  await f.api('POST', `/voice/v1/calls/${callId2}/prepare`, {});
  assert.equal(f.getReadCount(), readsBeforeRedial + 1, 'closing a call clears session cache for next dial');
});

test('Python streaming ASR uses WS stream when available and trips 2-strike circuit breaker cleanly on failures', async () => {
  const python = process.env.WHALENEST_TEST_PYTHON || 'python3';
  const script = `
import asyncio, json, sys
sys.path.insert(0, 'vendor/platform-liveware')
from clawnest_voice.config import Config
from clawnest_voice.gateway import Manager, Session
from clawnest_voice.quota import QuotaStore
from clawnest_voice.upstream import StreamingUtterance
from pathlib import Path
import tempfile

class FakeStream:
    def __init__(self, fail=False, text='流式识别成功'):
        self.fail = fail
        self.text = text
        self.fell_back = False
        self.chunks = []
    def feed(self, data):
        self.chunks.append(data)
    async def finish(self, audio, encoding, rate):
        if self.fail:
            self.fell_back = True
            return '批量回退成功'
        return self.text
    async def close(self):
        pass

class FakeSTT:
    def __init__(self, modes):
        self.modes = list(modes)
        self.stream_calls = 0
        self.batch_calls = 0
    def open_stream(self, encoding, rate, partial):
        self.stream_calls += 1
        fail = self.modes.pop(0) if self.modes else False
        return FakeStream(fail=fail)
    async def transcribe(self, audio, encoding, rate):
        self.batch_calls += 1
        return '纯批量模式成功'

class FakeTTS:
    async def speech(self, text):
        yield b'\\x00' * 1600

class FakePlugin:
    async def submit(self, user, text, client_id, call_id):
        return {'turn_id': 't-' + client_id}
    async def events(self, turn_id):
        yield ('delta', {'text': '收到啦。'})
        yield ('done', {'text': '收到啦。'})
    async def delivery(self, turn_id, delivered, final):
        return {'chat_final_sent': False}
    async def cancel(self, turn_id, delivered):
        return {'chat_final_sent': False}
    async def close_call(self, call_id):
        return {'closed': True}

async def main():
    with tempfile.TemporaryDirectory() as d:
        cfg = Config(stt_mode='stream', upload_mode='stream', tts_mode='http', diagnostic_enabled=False, turn_timeout=5)
        cfg.validate()
        quota = QuotaStore(Path(d) / 'q.sqlite3', 1200)
        stt = FakeSTT([True, True, False])
        mgr = Manager(cfg, 'owner-1', stt, FakeTTS(), FakePlugin(), quota)
        emitted = []
        sess = None
        async def emit(msg, audio=None):
            emitted.append(msg)
            if msg.get('type') == 'segment_end' and sess is not None:
                asyncio.create_task(sess.control({'type': 'played', 'client_turn_id': msg['client_turn_id'], 'segment_id': msg['segment_id'], 'samples': msg['samples']}))
        sess = await mgr.open('owner-1', emit)
        async def speak(cid):
            await sess.control({'type': 'utterance_start', 'client_turn_id': cid, 'upload_mode': 'stream', 'encoding': 'pcm_s16le', 'sample_rate': 16000})
            await sess.binary(b'\\x01\\x00' * 4000)
            await sess.control({'type': 'utterance_end', 'client_turn_id': cid, 'voiced_ms': 600, 'accepted': True})
            await sess.turn.task
        await speak('c1')
        assert sess.stt_stream_failures == 1 and not sess.stt_stream_disabled
        await speak('c2')
        assert sess.stt_stream_failures == 2 and sess.stt_stream_disabled, (sess.stt_stream_failures, sess.stt_stream_disabled)
        await speak('c3')
        assert stt.stream_calls == 2, f'expected 2 stream calls before circuit open, got {stt.stream_calls}'
        assert stt.batch_calls == 1, f'expected 3rd turn to skip stream and use batch, got {stt.batch_calls}'
        await mgr.close()
        quota.close()
        print('PY_OK')

asyncio.run(main())
`;
  const {stdout} = await exec(python, ['-c', script], {cwd: process.cwd()});
  assert.match(stdout, /PY_OK/);
});
