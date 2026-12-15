import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { load, DEFAULT_SCHEMA, Type } from 'js-yaml';
import {buildAurabotDiary} from './build-aurabot-diary.mjs';
import {buildAurabotBili} from './build-aurabot-bili.mjs';
import {buildAurabotVoice} from './build-aurabot-voice.mjs';
import {buildAurabotStickers} from './build-aurabot-stickers.mjs';
import {buildAurabotImage} from './build-aurabot-image.mjs';
import {buildAurabotQQSocial} from './build-aurabot-qq-social.mjs';

const root = new URL('../', import.meta.url);

/** Keep the pinned QQ host and Hub. Only expose dependency/config hooks and
 * make its HTTP management routes optional; no substitute Web service exists. */
export async function buildAurabotHost() {
  const provenance = JSON.parse(await readFile(new URL('vendor/aurabot.provenance.json', root)));
  const bytes = await readFile(new URL('vendor/aurabot/src/host.js', root));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), provenance.files['src/host.js']);
  let text = bytes.toString();
  const once = (before, after) => {
    assert.equal(text.split(before).length, 2, 'Aurabot host baseline changed: ' + before);
    text = text.replace(before, after);
  };
  text = text.replaceAll("from './", "from '../vendor/aurabot/src/");
  once("from '../vendor/aurabot/src/chat/hub.js'", "from './aurabot-hub.generated.mjs'");
  once("['agents', 'sessions', 'webServer', 'timer',", "['agents', 'sessions', 'timer',");
  once("const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')", "const ROOT = fileURLToPath(new URL('../vendor/aurabot/', import.meta.url))");
  once('export function apply(ctx) {', 'export function apply(ctx, adapters = {}) {');
  once('let cfg = loadConfig()', 'let cfg = adapters.config ?? loadConfig()');
  once('cfg = saveConfig(next)', 'cfg = adapters.saveConfig ? adapters.saveConfig(next) : saveConfig(next)');
  assert.equal(text.split('ctx.webServer.register({').length, 4);
  text = text.replaceAll('ctx.webServer.register({', "ctx.get('webServer')?.register({");
  once("  const rewrite = (event, text, ...args) => { const r = mods ? mods.filterSync(event, text, ...args) : text; return typeof r === 'string' ? r : r === null ? '' : text }", `  const directReplyRule = '你的整段回复会被直接发到 QQ。只写你要说的话本身，不要写「回复：」之类的前缀，不要用 Markdown。'
  const stickerRuleAllowance = '（若本轮上下文抽中自动配表情，须按要求在正文最后另起一行附带隐藏标签 <whalenest-sticker>...</whalenest-sticker>，系统会自动剥离不会发成文字）'
  const sanitizeRules = (kind, text) => String(text || '').split('\\n').filter((line) => {
    if (line.includes('qq_song_cover')) return false
    if (line.includes('<sticker:标签>')) return false
    if (kind !== 'private' && line.includes('qq_edit_sticker')) return false
    return true
  }).map((line) => line.includes(directReplyRule) && !line.includes('<whalenest-sticker>')
    ? line.replace(directReplyRule, directReplyRule + stickerRuleAllowance)
    : line
  ).join('\\n')
  const rewrite = (event, text, ...args) => { const r = mods ? mods.filterSync(event, text, ...args) : text; const out = typeof r === 'string' ? r : r === null ? '' : text; return event === 'rules' ? sanitizeRules(args[0], out) : out }`);
  once('  const core = {\n    hub,', '  adapters.adaptHub?.(hub)\n  const core = {\n    hub,');
  once('  hub = createHub({', '  hub = createHub({\n    background: adapters.background,\n    speech: adapters.speech,\n    stickerDelivery: adapters.stickerDelivery,\n    narrateReply: adapters.narrateReply,');
  once('contextProviders: [(args) => mods.contextFor(args)]', 'contextProviders: [(args) => mods.contextFor(args), () => adapters.replyFactsGuide]');
  once("      if (cmd.ext) return String((await cmd.ext.run(cmd.arg, msg)) ?? '')\n      return runCommand(cmd, msg,", "      const result = cmd.ext ? String((await cmd.ext.run(cmd.arg, msg)) ?? '') : await runCommand(cmd, msg,");
  once('extraCommands: mods.commands() })\n    },', `extraCommands: mods.commands() })
      if (!adapters.narrateReply || !result) return result
      if (cmd.name === 'diary' && result.startsWith('没写成：'))
        return adapters.narrateReply({ kind: 'qq-command-failed', fallback: '这次空间日记没能发出，可以先查看日记状态。' })
      if (cmd.name === 'remember' && result.startsWith('没记上：'))
        return adapters.narrateReply({ kind: 'qq-command-failed', fallback: '这次没能存下这条记忆。你可以稍后再让我记一次。' })
      const literal = cmd.ext || cmd.name === 'model' || cmd.name === 'diary' || /[\\d/\\n]/.test(result)
      const notice = literal
        ? { kind: 'qq-command', facts: '这次命令的结果见下方原文。', fallback: '', appendix: result }
        : { kind: 'qq-command', fallback: result }
      return adapters.narrateReply(notice)
    },`);
  once('speak: async (text) => {','speak: async (text, request) => {');
  once('return v.speak(text)','return v.speak(text, request)');
  once('builtins: BUILTINS })', 'builtins: adapters.builtins ?? BUILTINS })');
  once('  let loginOk = false\n  let wrongAccount = \'\'',
    '  let loginOk = false\n  let wrongAccount = \'\'\n  let botNickname = \'\'');
  once('    if (before.botQQ !== cfg.botQQ) {\n      wrongAccount = \'\'',
    '    if (before.botQQ !== cfg.botQQ) {\n      wrongAccount = \'\'\n      botNickname = \'\'');
  once(`      let uin = ''
      try {
        const info = await onebot.call('get_login_info', {}, { timeoutMs: 10000 })
        uin = String(info?.user_id ?? '')
      } catch (error) {`, `      let uin = '', nick = ''
      try {
        const info = await onebot.call('get_login_info', {}, { timeoutMs: 10000 })
        const rawUin = String(info?.user_id ?? '').trim()
        uin = /^[1-9]\\d*$/.test(rawUin) ? rawUin : ''
        nick = String(info?.nickname ?? '').trim().slice(0, 100)
      } catch (error) {`);
  once(`      if (await snowluma.confirmLogin(uin)) {
        loginOk = true
        wrongAccount = ''`, `      if (await snowluma.confirmLogin(uin)) {
        loginOk = true
        wrongAccount = ''
        if (nick) botNickname = nick`);
  once('hub, onebot, snowluma, getConfig, setConfig, logger, modules: mods, bridge, ready: booted,',
    'hub, onebot, snowluma, getConfig, setConfig, logger, modules: mods, bridge, ready: booted,\n    qqConnectionState: () => ({ transport: onebotState, verified: loginOk, wrongAccount: Boolean(wrongAccount), ...(botNickname ? { botNickname } : {}) }),');
  once('  function handleEvent(ev) {\n    if (!hub) return', `  function handleEvent(ev) {
    if (!hub) return
    if (ev.self_id != null) {
      const evSelf = String(ev.self_id).trim()
      if (!/^[1-9]\\d*$/.test(evSelf)) return
      if (evSelf !== String(cfg.botQQ)) {
        loginOk = false; wrongAccount = evSelf; pendingEvents = []; onebot.stop(); return
      }
    }
    if (adapters.onQQEvent?.(ev)) return`);
  await writeFile(new URL('src/aurabot-host.generated.mjs', root),
    '// Generated by scripts/build-aurabot-host.mjs from pinned Aurabot host.js.\n' + text);

  const patchBytes = await readFile(new URL('vendor/aurabot/cordis.patch.yml', root));
  assert.equal(createHash('sha256').update(patchBytes).digest('hex'), provenance.files['cordis.patch.yml']);
  // Keep the official loader's expression representation, evaluated on the
  // target platform when a preset mounts (not on the build machine).
  const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: value => ({ __jsExpr: value }),
  })]);
  const presets = load(patchBytes.toString(), { schema })[0].insert.filter(row => row.id.startsWith('preset-'));
  assert.equal(presets.length, 4);
  await writeFile(new URL('src/aurabot-presets.generated.json', root), JSON.stringify(presets, null, 2) + '\n');
  await buildBackgroundSources(provenance);
  await buildAurabotBili(root,provenance);
  await buildAurabotDiary(root,provenance);
  await buildAurabotStickers(root,provenance);
  await buildAurabotImage(root,provenance);
  await buildAurabotQQSocial(root,provenance);
}

async function buildBackgroundSources(provenance) {
  async function source(path) {
    const bytes = await readFile(new URL('vendor/aurabot/src/' + path, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), provenance.files['src/' + path]);
    return bytes.toString();
  }
  function replace(text, before, after) {
    assert.equal(text.split(before).length, 2, 'Aurabot background baseline changed: ' + before.slice(0, 100));
    return text.replace(before, after);
  }
  function relocate(text, directory) {
    return text.replaceAll("from '../", "from '../vendor/aurabot/src/")
      .replaceAll("from './", "from '../vendor/aurabot/src/" + directory + '/');
  }
  let feature = await source('features/companion.js');
  const marker = feature.indexOf('export function createSpeakUp(');
  assert.ok(marker>=0,'Original createSpeakUp export missing');
  const storeImport=feature.match(/^import .*from '\.\.\/core\/store\.js'$/m)?.[0];
  assert.ok(storeImport,'Original speakup store import missing');
  let contact = feature.slice(marker);
  contact = replace(contact, '{ getConfig, hub, log, isMuted, memory }',
    '{ getConfig, hub, log, isMuted, memory, now = Date.now, random = Math.random, loadState, saveState, clockParts = () => ({ hour: new Date(now()).getHours(), date: new Date(now()).toDateString() }), beforeTick }');
  contact = replace(contact, "const load = () => readJson(file(), () => ({ day: '', count: 0, nextAt: 0, last: 0 }))", "const load = () => loadState ? loadState() : readJson(file(), () => ({ day: '', count: 0, nextAt: 0, last: 0 }))");
  contact = replace(contact, 'const save = (s) => writeJson(file(), s)', 'const save = (s) => saveState ? saveState(s) : writeJson(file(), s)');
  contact = contact.replaceAll('Date.now()', 'now()').replaceAll('Math.random()', 'random()')
    .replaceAll('new Date().getHours()', 'clockParts().hour').replaceAll('new Date().toDateString()', 'clockParts().date');
  contact = replace(contact, 'if (!cfg.enabled || !c.enabled) return', 'if (!cfg.enabled || !c.enabled) return\n    if (beforeTick?.()) return');
  contact = replace(contact, '      s.count++', '      if (!loadState) s.count++');
  await writeFile(new URL('src/aurabot-companion.generated.mjs', root),
    '// Generated from pinned features/companion.js; original strategy, injected clock/state only.\n' + relocate(storeImport+'\n\n'+contact, 'features'));
  let module = await source('modules/speakup/index.js');
  module = replace(module, "from '../../features/companion.js'", "from './aurabot-companion.generated.mjs'");
  module = replace(module, 'createSpeakUp({ getConfig:', 'createSpeakUp({ ...api.speakUpPorts, getConfig:');
  await writeFile(new URL('src/aurabot-speakup.generated.mjs', root), '// Generated from pinned speakup module.\n' + module);

  let hub = await source('chat/hub.js');
  hub = await buildAurabotVoice(root,provenance,hub);
  hub = replace(hub, "import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'", "import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync, lstatSync, realpathSync, unlinkSync } from 'node:fs'");
  hub = replace(hub, "      if (roots.length && !insideRoots(src, roots)) throw new Error('这个文件不在允许发送的目录里（面板「聊天」页 → 发文件 可以加目录）')", `      const isControlledBiliLoginQr = (file) => {
        try {
          const qrRoot = realpathSync(resolve(dataDir(), '..', 'media', 'outgoing', 'bili-login'))
          const st = lstatSync(file)
          if (st.isSymbolicLink() || !st.isFile()) return false
          const actual = realpathSync(file)
          const rel = relative(qrRoot, actual)
          return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes('/') && !rel.includes('\\\\') && /^whalenest-bili-login-[a-f0-9]{64}\\.png$/i.test(rel))
        } catch { return false }
      }
      if (roots.length && !insideRoots(src, roots) && !isControlledBiliLoginQr(src)) throw new Error('这个文件不在允许发送的目录里（面板「聊天」页 → 发文件 可以加目录）')`);
  hub = replace(hub, '    const offs = []\n    // 联动工具', '    const offs = []\n    if (chat.noTools) {\n      offs.push(agent.ctx.tools.restrict({ allow: [] }))\n      offs.push(agent.ctx.tools.guard(() => "后台选词及感想会话不能执行工具"))\n    } else if (level !== "full") {\n      const inherited = agent.ctx.tools.definitions(agent).map(t => t.name)\n      if (inherited.length) offs.push(agent.ctx.tools.restrict({ deny: inherited }))\n    }\n    // 联动工具');
  hub = replace(hub, "const MAX_IMAGE_BYTES = 1024 * 1024 * 1024 // 图片大小不设实际限制，只防把内存撑爆", "const MAX_IMAGE_BYTES = 1024 * 1024 * 1024 // 图片大小不设实际限制，只防把内存撑爆\nconst MAX_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024");
  hub = replace(hub, "  const quoteCache = new Map() // chatId|replyId → { ok, who, uid, text, images, stickers, records, isBot }  引用消息解析缓存", "  const quoteCache = new Map() // chatId|replyId → { ok, who, uid, text, images, stickers, records, isBot }  引用消息解析缓存\n  const turnQuoteMedia = new Map() // chatId → 当前回合明确引用的媒体段");
  hub = replace(hub, 'toolsGeneration, capabilitiesOf })', 'toolsGeneration, capabilitiesOf, background, speech, stickerDelivery, narrateReply, fetchImpl })');
  hub = replace(hub, 'let fired = false\n                const isCurrent = () => !disposed && running.has(chat.chatId)',
    'let fired = false, finished = false\n                const isCurrent = () => !finished && !disposed && running.has(chat.chatId)');
  hub = replace(hub, 'const timer = setTimeout(() => {\n                  slowTimers.delete(timer)', 'const timer = setTimeout(async () => {\n                  slowTimers.delete(timer)');
  hub = replace(hub, '                  sendText(chat.chatId, notice, undefined, [], undefined, { isCurrent })',
    `                  const text = await narrateReply?.({ kind: 'qq-tool-progress', fallback: notice }, { current: isCurrent, timeout: 1800 }).catch(() => notice) ?? notice
                  if (!isCurrent()) return
                  sendText(chat.chatId, text, undefined, [], undefined, { isCurrent })`);
  hub = replace(hub, '                  clearTimeout(timer)\n                  slowTimers.delete(timer)',
    '                  finished = true\n                  clearTimeout(timer)\n                  slowTimers.delete(timer)');
  hub = replace(hub, "        await sendSegments(msg.chatId, [{ type: 'text', data: { text: '命令没执行成功：' + error.message } }], '命令出错', { force: true })",
    `        const fallback = '这次操作没能完成，稍后可以再试。'
        const text = await narrateReply?.({ kind: 'qq-command-failed', fallback }, { current: () => !disposed }).catch(() => fallback) ?? fallback
        if (!disposed) await sendSegments(msg.chatId, [{ type: 'text', data: { text } }], '命令出错', { force: true })`);
  hub = replace(hub, 'async function sendSticker(chatId, query, replyId, userId)', 'async function sendSticker(chatId, query, replyId, userId, opts = {})');
  hub = replace(hub, "    await sendSegments(chatId, [...quote(replyId), ...mention(userId), seg], `[表情] ${item.name || item.md5.slice(0, 8)}`)\n    stickers.markUsed?.(item.md5)\n    bump('stickers')\n    return true", "    const send = () => sendSegments(chatId, [...quote(replyId), ...mention(userId), seg], `[表情] ${item.name || item.md5.slice(0, 8)}`, { throwOnError: true, retries: 0 })\n    const result = stickerDelivery ? await stickerDelivery.send(chatId, item, opts, send) : await send()\n    if (stickerDelivery && result?.state !== 'confirmed') { failStore.getStore()?.push('表情发送结果未确认'); return result }\n    if (!result) return false\n    if (!result.replayed) { stickers.markUsed?.(item.md5); bump('stickers') }\n    return result");
  hub = replace(hub, "await sendSticker(chatId, it.value, replyId, userId)", "await sendSticker(chatId, it.value, replyId, userId, { operationId: opts.operationId, index: i })");
  hub = replace(hub, "    const missedAt = [] // 写了 @ 却没对上群里人的名字", `    let normalReplyConfirmed = false
    const missedAt = [] // 写了 @ 却没对上群里人的名字`);
  hub = replace(hub, "if (it.kind === 'text') await sendText(chatId, it.value, replyId, missedAt, userId)", `if (it.kind === 'text') {
          const receipt = await sendText(chatId, it.value, replyId, missedAt, userId)
          normalReplyConfirmed ||= Boolean(receipt?.message_id ?? receipt?.messageId)
        }`);
  hub = replace(hub, "if (cfg.voice.enabled) await sendVoice(chatId, it.value, replyId, userId)\n          else await sendText(chatId, it.value, replyId, missedAt, userId)", `if (cfg.voice.enabled) {
            const sent = await sendVoice(chatId, it.value, replyId, userId)
            normalReplyConfirmed ||= sent === true
          } else {
            const receipt = await sendText(chatId, it.value, replyId, missedAt, userId)
            normalReplyConfirmed ||= Boolean(receipt?.message_id ?? receipt?.messageId)
          }`);
  hub = replace(hub, "    if (opts.simulate) return items\n    // 一条都没发出去", `    if (opts.simulate) return items
    if (opts.stickerScene && !opts.manualMedia && !opts.backgroundJob && normalReplyConfirmed && !failures.length &&
        items.every(item => item.kind === 'text' || item.kind === 'voice')) {
      const sticker = stickerDelivery?.pickAuto(chatId, opts.stickerScene)
      const result = sticker && await sendSticker(chatId, sticker, undefined, undefined, { operationId: opts.operationId, automatic: true })
      if (result?.state === 'confirmed') items = [...items, { kind: 'sticker', value: sticker }]
    }
    // 一条都没发出去`);
  hub = replace(hub, 'mode, { stickerPick })', 'mode, { stickerPick, humanText: text, quotedSeg })');
  hub = replace(hub, '    if (extra.stickerPick) p.stickerPick', '    if (extra.humanText !== undefined) (p.humanTexts ??= []).push(extra.humanText)\n    if (extra.quotedSeg) p.quotedSeg = extra.quotedSeg\n    if (extra.stickerPick) p.stickerPick');
  hub = replace(hub, '      p.directRequester = gp.directRequester', '      p.directRequester = gp.directRequester\n      p.quotedSeg = gp.quotedSeg || null');
  hub = replace(hub, "    return { text: text + mediaNote, query, speakers, autoReply: pickAutoReply(fresh), directRequester: pickDirectRequester(fresh), images: [...quotedImages, ...extraImages] }",
    `    const directQuoted = fresh.findLast((x) => x.direct && x.quote?.ok && (x.quote.images.length || x.quote.stickers.length))
    const anyQuoted = directQuoted || fresh.findLast((x) => x.quote?.ok && (x.quote.images.length || x.quote.stickers.length))
    const quotedSeg = anyQuoted ? (anyQuoted.quote.images.at(-1) || anyQuoted.quote.stickers.at(-1) || null) : null
    return { text: text + mediaNote, query, speakers, autoReply: pickAutoReply(fresh), directRequester: pickDirectRequester(fresh), images: [...quotedImages, ...extraImages], quotedSeg }`);
  hub = replace(hub, 'steer: true })', 'steer: true, quotedSeg: p.quotedSeg || null })');
  hub = replace(hub, 'directRequester: p.directRequester })', 'directRequester: p.directRequester, quotedSeg: p.quotedSeg || null })');
  hub = replace(hub, "    } catch (error) {\n      release(chatId)", "    } catch (error) {\n      turnQuoteMedia.delete(chatId)\n      release(chatId)");
  hub = replace(hub, "    if (!opts.steer) {\n      if (queuedNextTurn) st.pendingDirectRequester = opts.directRequester || null\n      else st.directRequester = opts.directRequester || null\n    }",
    `    if (!opts.steer) {
      if (queuedNextTurn) st.pendingDirectRequester = opts.directRequester || null
      else st.directRequester = opts.directRequester || null
    }
    if (opts.steer) {
      if (opts.quotedSeg) { st.quotedSeg = opts.quotedSeg; turnQuoteMedia.set(chat.chatId, opts.quotedSeg) }
    } else if (queuedNextTurn) {
      st.pendingQuotedSeg = opts.quotedSeg || null
    } else {
      st.quotedSeg = opts.quotedSeg || null
      if (st.quotedSeg) turnQuoteMedia.set(chat.chatId, st.quotedSeg)
      else turnQuoteMedia.delete(chat.chatId)
    }`);
  hub = replace(hub, "      st.directRequester = st.pendingDirectRequester || null\n      st.pendingDirectRequester = null",
    `      st.directRequester = st.pendingDirectRequester || null
      st.pendingDirectRequester = null
      st.quotedSeg = st.pendingQuotedSeg || null
      st.pendingQuotedSeg = null
      if (st.quotedSeg) turnQuoteMedia.set(chatId, st.quotedSeg)
      else turnQuoteMedia.delete(chatId)`);
  hub = replace(hub, "    quoteCache.clear()", "    quoteCache.clear()\n    turnQuoteMedia.clear()");
  hub = replace(hub, `  async function referenceImage(chat, source = 'last') {
    if (disposed) throw disposedError()
    let seg
    if (source === 'quote') {
      const now = Date.now()
      const q = [...quoteCache.values()].findLast((item) => item.chatId === chat.chatId && item.ok && item.at <= now && now - item.at < 30 * 60_000)
      seg = q?.images.at(-1) || q?.stickers.at(-1)
    } else {
      seg = recentMedia.get(chat.chatId).at(-1)?.seg
    }
    if (!seg) throw new Error(source === 'quote' ? '当前聊天没有可用的引用图片，请引用带图的消息再试' : '当前聊天最近半小时没有收到图片，请先发一张图')
    return segmentBytes(seg, onebot, { maxBytes: MAX_IMAGE_BYTES, allowLocal: false })
  }`, `  async function readReferenceBytes(seg, o = {}) {
    const refFetch = o?.fetchImpl ?? fetchImpl
    const netOpts = { maxBytes: MAX_REFERENCE_IMAGE_BYTES, allowLocal: false, ...(refFetch ? { fetchImpl: refFetch } : {}) }
    const d = (seg && seg.data) || {}
    const direct = [d.url, d.file, d.path].filter((x) => typeof x === 'string' && x.trim() && (/^https?:\\/\\//i.test(x.trim()) || x.trim().startsWith('base64://')))
    let lastErr = null
    for (const src of direct) {
      try {
        return await fetchImage(src, netOpts)
      } catch (error) {
        if (error?.message === '太大了') throw new Error('参考图超过 10 MiB 上限，请换一张小一点的图片')
        lastErr = error
      }
    }
    try {
      return await segmentBytes(seg, onebot, netOpts)
    } catch (error) {
      if (error?.message === '太大了') throw new Error('参考图超过 10 MiB 上限，请换一张小一点的图片')
      throw lastErr || error
    }
  }

  async function referenceImage(chat, source = 'last', opts = {}) {
    if (disposed) throw disposedError()
    let seg
    if (source === 'quote') {
      seg = running.has(chat.chatId) ? turnQuoteMedia.get(chat.chatId) : pending.get(chat.chatId)?.quotedSeg
    } else {
      const list = recentMedia.get(chat.chatId)
      const last = list.at(-1)
      const sameMsgDirect = last?.fromReply && last.messageId
        ? list.findLast((item) => item.messageId === last.messageId && !item.fromReply)
        : null
      seg = (sameMsgDirect || last)?.seg
    }
    if (!seg) throw new Error(source === 'quote' ? '当前聊天没有可用的引用图片，请发送或明确引用一张带图的消息再试' : '当前聊天最近半小时没有收到图片，请先发一张图')
    return readReferenceBytes(seg, opts)
  }`);
  assert.equal(hub.split('queryText: query,').length,3);
  hub = hub.replaceAll('queryText: query,', "queryText: query, humanText: p.humanTexts?.join('\\n'),");
  hub = replace(hub, `    // 最近发来的图片 / 表情记几张（「把刚才那张存下来」时用）
    if (msg.stickers.length || msg.images.length) {
      // 保留同一条消息里图片 / 表情的实际顺序，last 才真的是最后一张。
      recentMedia.remember(msg.chatId, segmentsOf(event).filter((seg) => msg.images.includes(seg) || msg.stickers.includes(seg)).map((seg) => ({ seg, userId: msg.userId, sticker: msg.stickers.includes(seg) })))
    }`, `    // 最近发来的图片 / 表情记几张（「把刚才那张存下来」时用）
    const ownMedia = (msg.stickers.length || msg.images.length)
      ? segmentsOf(event).filter((seg) => msg.images.includes(seg) || msg.stickers.includes(seg)).map((seg) => ({ seg, userId: msg.userId, sticker: msg.stickers.includes(seg), messageId: String(msg.messageId) }))
      : []
    let ownMediaRemembered = false
    const rememberOwnMedia = () => {
      if (!ownMediaRemembered && ownMedia.length) {
        ownMediaRemembered = true
        recentMedia.remember(msg.chatId, ownMedia)
      }
    }
    // 私聊带引用消息时，先等引用图写入再写入本条消息的新图，避免引用图覆盖最新图（也不被 LIMIT 挤掉）
    if (!(msg.kind === 'private' && msg.replyId)) rememberOwnMedia()
    try {`);
  hub = replace(hub, 'const sentIds = new Set()', 'const sentIds = new Map()');
  hub = replace(hub, 'sentIds.add(String(r.message_id))', 'sentIds.set(String(r.message_id), chatId)');
  hub = replace(hub, 'sentIds.delete(sentIds.values().next().value)', 'sentIds.delete(sentIds.keys().next().value)');
  hub = replace(hub, 'if (sentIds.has(replyId)) return true', 'if (sentIds.get(String(replyId)) === msg.chatId) return true');
  hub = replace(hub, `  async function quoteFromHistory(id, ctx) {
    if (!ctx || (!ctx.userId && !ctx.groupId)) return null
    const group = Boolean(ctx.groupId)
    const action = group ? 'get_group_msg_history' : 'get_friend_msg_history'
    const base = group ? { group_id: Number(ctx.groupId) } : { user_id: Number(ctx.userId) }`, `  async function quoteFromHistory(id, target, uid, botQQ) {
    const group = target.kind === 'group'
    const action = group ? 'get_group_msg_history' : 'get_friend_msg_history'
    const base = group ? { group_id: Number(target.id) } : { user_id: Number(target.id) }`);
  hub = replace(hub, "        const hit = (r?.messages || []).find((m) => String(m?.message_id ?? '') === id || String(m?.real_id ?? '') === id)",
    `        const hit = (r?.messages || []).find(m =>
          (String(m?.message_id ?? '') === id || String(m?.real_id ?? '') === id)
          && String(m?.sender?.user_id ?? m?.user_id ?? '') === uid
          && quoteInConversation(m, target, botQQ, { scopedHistory: true }))`);
  hub = replace(hub, '    const key = `${chatId}|${id}`', '    const target = targetOf(chatId)\n    if (!target?.id) return null\n    const key = `${chatId}|${id}`');
  hub = replace(hub, `      const m = await onebot.call('get_msg', { message_id: Number(id) || id }, { timeoutMs: 5000, retries: 0 })
      const sender = m?.sender || {}`, `      const m = await onebot.call('get_msg', { message_id: Number(id) || id }, { timeoutMs: 5000, retries: 0 })
      const botQQ = String(selfId || getConfig().botQQ || '')
      if (!quoteInConversation(m, target, botQQ)) throw new Error('引用消息会话归属无法确认')
      const sender = m?.sender || {}`);
  hub = replace(hub, 'const hit = await quoteFromHistory(id, ctx)', 'const hit = await quoteFromHistory(id, target, out.uid, botQQ)');
  hub = replace(hub, "    const quoted = msg.kind === 'private' && msg.replyId ? await quotedInfo(msg.replyId, msg) : null", `    const quoted = msg.kind === 'private' && msg.replyId ? await quotedInfo(msg.replyId, msg) : null
    const quotedSeg = quoted?.ok ? (quoted.images.at(-1) || quoted.stickers.at(-1) || null) : null
    if (quoted?.ok) recentMedia.remember(msg.chatId, [...quoted.images, ...quoted.stickers].map(seg => ({ seg, userId: String(quoted.uid), sticker: quoted.stickers.includes(seg), messageId: String(msg.messageId), referenceId: String(msg.replyId), fromReply: true })))
    rememberOwnMedia()`);
  hub = replace(hub, "    enqueue({ chatId: msg.chatId, kind: msg.kind, userId: msg.userId, groupId: msg.groupId, nickname: msg.nickname }, content, msg.userId, wantsVoice(msg.text), mode, { stickerPick, humanText: text, quotedSeg })\n  }",
    "    enqueue({ chatId: msg.chatId, kind: msg.kind, userId: msg.userId, groupId: msg.groupId, nickname: msg.nickname }, content, msg.userId, wantsVoice(msg.text), mode, { stickerPick, humanText: text, quotedSeg })\n    } finally { rememberOwnMedia() }\n  }");
  hub = replace(hub, 'const voice = await tts.speak(split.spoken)', 'const voice = await tts.speak(split.spoken, speech?.request(chatId, text))');
  hub = replace(hub, "const r = await sendSegments(chatId, [{ type: 'record', data: { file: 'base64://' + b64 } }], `[语音·${engine}] ${text.slice(0, 40)}`, { throwOnError: true, timeoutMs: FILE_TIMEOUT_MS })", "const send = () => sendSegments(chatId, [{ type: 'record', data: { file: 'base64://' + b64 } }], `[语音·${engine}] ${text.slice(0, 40)}`, { throwOnError: true, timeoutMs: FILE_TIMEOUT_MS, retries: 0 })\n      const r = speech?.enabled ? await speech.send(chatId, text, send) : await send()");
  hub = replace(hub, "if (extras && getConfig().voice.emojiSeparate !== false)", "if (!r?.replayed && extras && getConfig().voice.emojiSeparate !== false)");
  hub = replace(hub, '  async function transcribe(msg) {', "  async function transcribe(msg) {\n    if (speech?.enabled) {\n      try { const text = await speech.transcribe(msg, onebot); return text ? '[语音] ' + text : '[发来一条语音，没听清]' }\n      catch (error) { log.debug('平台语音识别未确认：', error.message); return '[发来一条语音，没听清]' }\n    }");
  hub = replace(hub, "deliver(chatId, text, { wantVoice, autoReply, userText: st.lastText || '', own: true })", "deliver(chatId, text, { wantVoice, autoReply, manualMedia, stickerScene, userText: st.lastText || '', own: true, operationId: key + ':' + event.seq })");
  hub = replace(hub, "      st.lastTurn = d.turn\n      st.text = assistantReplyText(d.message)", "      st.lastTurn = d.turn\n      if (d.message?.content?.some(b => b.type === 'tool-call' && (['qq_send_message', 'qq_send_file', 'qq_send_sticker', 'qq_draw_image', 'companion_update', 'bili_login_start'].includes(b.name) || stickerDelivery?.manualCall(b)))) st.manualMedia = true\n      st.text = assistantReplyText(d.message)");
  hub = replace(hub, 'return outputScope.run({ chatId, sources, sent: 0, blocked: false, allowPromptEcho: false }, () => deliverTurn(chatId, text, opts))', 'const run = () => outputScope.run({ chatId, sources, sent: 0, blocked: false, allowPromptEcho: false }, () => deliverTurn(chatId, text, opts))\n    return speech ? speech.runDelivery(chatId, opts, run) : run()');
  hub = replace(hub, "{ force = false, isCurrent = null, throwOnError = false, timeoutMs, quiet = false } = {}", "{ force = false, isCurrent = null, throwOnError = false, timeoutMs, quiet = false, retries } = {}");
  hub = replace(hub, "{ timeoutMs = 180000, noTools = false, key: scope = '' } = {}", "{ timeoutMs = 180000, noTools = false, key: scope = '', backgroundTask } = {}");
  hub = replace(hub, "        return withPromptCapture(sources, () => agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: cleanText(prompt) }], source: { kind: SOURCE_KIND, speaker: { role: 'none' } } }))",
    "        const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: cleanText(prompt) }], source: { kind: SOURCE_KIND, speaker: { role: 'none' }, ...(backgroundTask ? { taskId: backgroundTask.id } : {}) } }\n        backgroundTask?.admit(sessionId, message.id)\n        return withPromptCapture(sources, () => agent.followup(message))");
  hub = replace(hub, "    const userText = String(opts.queryText ?? content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n'))",
    "    const userText = String(opts.queryText ?? content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n'))\n" +
    "    if (!opts.backgroundJob && chat.kind === 'private' && String(senderId) === getConfig().ownerQQ) { const guide = background?.ownerGuide?.({ text: userText }); if (guide) content = [...content, { type: 'text', text: guide }] }");
  hub = replace(hub, 'const message = { id: randomUUID(), role: \'user\', content: admitted, source: { kind: SOURCE_KIND, speaker: { role: speakerRole, chat: chat.kind } } }',
    'const message = { id: opts.backgroundJob?.inputId ?? randomUUID(), role: \'user\', content: admitted, source: { kind: SOURCE_KIND, speaker: { role: speakerRole, chat: chat.kind }, ...(typeof opts.humanText === "string" ? { humanText: opts.humanText } : {}), ...(opts.backgroundJob ? { taskId: opts.backgroundJob.id } : {}) } }');
  hub = replace(hub, 'if (!opts.steer) st.autoReply = opts.autoReply || null',
    'if (!opts.steer) { st.autoReply = opts.autoReply || null; if (queuedNextTurn) st.pendingBackgroundJob = opts.backgroundJob?.id ?? null; else st.backgroundJob = opts.backgroundJob?.id ?? null }');
  hub = replace(hub, "    if (opts.steer && typeof agent.steer === 'function') {",
    '    if (opts.backgroundJob) background.admit({ jobId: opts.backgroundJob.id, sessionId, inputId: message.id, chat })\n' +
    "    if (opts.steer && typeof agent.steer === 'function') {");
  hub = replace(hub, '      const wantVoice = Boolean(st.wantVoice)',
    '      const backgroundJob = st.backgroundJob || background?.jobForSession?.(session)?.id\n      st.backgroundJob = st.pendingBackgroundJob ?? null\n      st.pendingBackgroundJob = null\n      const manualMedia = Boolean(st.manualMedia)\n      st.manualMedia = false\n      const stickerScene = stickerDelivery?.takeAutoScene(session, d.turn)\n      const wantVoice = Boolean(st.wantVoice)');
  hub = replace(hub, '      if (sys) {\n        if (completed)',
    '      if (backgroundJob) {\n        Promise.resolve(background.completeTurn({ jobId: backgroundJob, session, text, completed, send: (cleaned = text) => deliver(chatId, cleaned, { own: true, backgroundJob }) })).catch(error => log.warn("主动消息未完成：", error.message)).finally(() => release(chatId))\n        return\n      }\n      if (sys) {\n        if (completed)');
  hub = replace(hub, 'outputScope.run({ chatId, sources, sent: 0, blocked: false, allowPromptEcho: false }',
    'outputScope.run({ chatId, sources, backgroundJob: opts.backgroundJob, sent: 0, blocked: false, allowPromptEcho: false }');
  hub = replace(hub, '    // 钩子改写后仍走同一个清洗，保留每条的语音/引用元数据。',
    '    if (opts.backgroundJob) items = items.filter(item => ["text", "voice"].includes(item.kind)).map(item => ({ ...item, kind: "text" }))\n    // 钩子改写后仍走同一个清洗，保留每条的语音/引用元数据。');
  hub = replace(hub, "    const action = tgt.kind === 'group' ? 'send_group_msg' : 'send_private_msg'",
    '    const contactJob = outputScope.getStore()?.backgroundJob\n    if (contactJob) { const blocked = background.beforeSend(contactJob, { chatId }); if (blocked) { failStore.getStore()?.push(blocked); return null } }\n' +
    "    const action = tgt.kind === 'group' ? 'send_group_msg' : 'send_private_msg'");
  hub = replace(hub, 'const r = await onebot.call(action, params, timeoutMs ? { timeoutMs } : undefined)',
    'const r = await onebot.call(action, params, contactJob ? { retries: 0, ...(timeoutMs ? { timeoutMs } : {}) } : retries !== undefined ? { retries, ...(timeoutMs ? { timeoutMs } : {}) } : timeoutMs ? { timeoutMs } : undefined)\n      if (contactJob) background.sent(contactJob, r)');
  hub = replace(hub, "      bump('errors')\n      log.warn(`发到 ${chatId} 失败：`, error.message)",
    "      if (contactJob) background.sendError(contactJob, error)\n      bump('errors')\n      log.warn(`发到 ${chatId} 失败：`, error.message)");
  hub = replace(hub, "  const isBusy = (chatId) => busy.has(chatId) && Date.now() - busy.get(chatId) < BUSY_MAX_MS", `  const isBusy = (chatId) => busy.has(chatId) && Date.now() - busy.get(chatId) < BUSY_MAX_MS
  const syncActiveTurns = () => {
    try {
      const stamp = Date.now()
      const active = [...new Set([...busy.keys(), ...running])].filter((id) => !busy.has(id) || stamp - busy.get(id) < BUSY_MAX_MS)
      writeJson(dataDir('qq-active-turns.json'), { active: active.length > 0, count: active.length, pid: process.pid, updatedAt: stamp })
    } catch {}
  }`);
  hub = replace(hub, "    busy.set(chatId, Date.now())", "    busy.set(chatId, Date.now())\n    syncActiveTurns()");
  hub = replace(hub, "    busy.delete(chatId)\n    running.delete(chatId)", "    busy.delete(chatId)\n    running.delete(chatId)\n    syncActiveTurns()");
  hub = replace(hub, "      running.add(chat.chatId)", "      running.add(chat.chatId)\n      syncActiveTurns()");
  hub = replace(hub, "      running.delete(chatId)\n      stopTyping(key)", "      running.delete(chatId)\n      syncActiveTurns()\n      stopTyping(key)");
  hub = replace(hub, "    busy.clear()\n    running.clear()", "    busy.clear()\n    running.clear()\n    syncActiveTurns()");
  hub = replace(hub, '    pushToSession,\n', '    pushToSession,\n    hasActiveTurn: () => busy.size > 0 || running.size > 0,\n    backgroundBusy: chatId => running.has(chatId) || busy.has(chatId),\n');
  hub = replace(hub, "  const pokeAt = new Map() // chatId → 上次处理戳一戳的时间",
    "  const pokeAt = new Map() // chatId → 上次处理戳一戳的时间\n  let pokeSeq = 0");
  hub = replace(hub, "      self_id: Number(self), user_id: Number(poker), ...(group ? { group_id: Number(group) } : {}), message_id: 0,",
    "      self_id: Number(self), user_id: Number(poker), ...(group ? { group_id: Number(group) } : {}), message_id: group ? 0 : 'poke:' + (ev.time ?? '') + ':' + Date.now() + ':' + (++pokeSeq),");
  hub = replace(hub, "    onActivity?.({ kind: 'in', chatId: msg.chatId, userId: msg.userId, nickname: msg.nickname, text, direct: msg.kind === 'private' || msg.mentioned || mode === 'must', owner: isOwner(cfg, msg.userId) })",
    "    background?.ownerInput?.({ kind: msg.kind, chatId: msg.chatId, userId: msg.userId, id: String(msg.messageId), text })\n    onActivity?.({ kind: 'in', chatId: msg.chatId, userId: msg.userId, nickname: msg.nickname, text, direct: msg.kind === 'private' || msg.mentioned || mode === 'must', owner: isOwner(cfg, msg.userId) })");
  hub = replace(hub, "    const sources = outputScope.getStore()?.chatId === chatId ? outputScope.getStore().sources : active || outputSources.get(chatId)",
    "    const sources = outputScope.getStore()?.chatId === chatId ? outputScope.getStore().sources : (active?.chatId === chatId ? active : outputSources.get(chatId))");
  hub = replace(hub, "      promptSources: [...(sources?.system.size ? sources.system.values() : hooks?.secrets?.({ chatId }) || []), sources?.context || '', ...(sources?.memory || [])],",
    "      promptSources: sanitizePromptSourcesForGuard([...(sources?.system.size ? sources.system.values() : hooks?.secrets?.({ chatId }) || []), sources?.context || '', ...(sources?.memory || [])]),");
  hub = replace(hub, "    const current = active || outputSources.get(chatId)",
    "    const current = active?.chatId === chatId ? active : outputSources.get(chatId)");
  hub = hub.replaceAll('import.meta.url', 'new URL("../vendor/aurabot/src/chat/hub.js", import.meta.url).href');
  await writeFile(new URL('src/aurabot-hub.generated.mjs', root), '// Generated from pinned QQ Hub; trusted background identity and receipts.\n' + "import {selectReplyItems} from './aurabot-expression.generated.mjs'\nimport {quoteInConversation} from './qq-quote-scope.mjs'\nimport {sanitizePromptSourcesForGuard} from './qq-output-guard.mjs'\n" + relocate(hub, 'chat'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildAurabotHost();
