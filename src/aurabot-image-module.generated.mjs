// Generated from pinned imagegen module; one original draw chain for both channels.
import {savePainting} from './aurabot-painting-save.generated.mjs'
// 内置模块：生图。她能画图发到聊天里（OpenAI 兼容的生图服务，或「本地接口」里接的 SD WebUI / ComfyUI）。

import { readFileSync } from 'node:fs'
import { createImageGen, drawResultBlocks, drawToolMessage, imageToolBlock, resolveDrawImage } from './aurabot-image.generated.mjs'
import { listPaintings, openPaintFolder, paintingPath, rememberPainting, removePainting } from '../vendor/aurabot/src/features/paintings.js'
import { defineTool, str } from '../vendor/aurabot/src/tools/tools.js'
import { dataDir } from '../vendor/aurabot/src/core/store.js'
import { mimeOf } from '../vendor/aurabot/src/chat/inbound.js'

export default {
  id: 'imagegen',
  name: '生图',
  version: '1.0.0',
  description: '画一张图发到聊天里（qq_draw_image）',
  tab: 'imagegen',
  files: ['features/imagegen.js', 'features/image-shape.js', 'features/paintings.js', 'features/codex-auth.js', 'features/codex-image.js'],
  setup(api) {
    const { hub, local } = api.core
    const memory = api.lazy('memory')
    const gen = createImageGen({ platform: api.imagePorts, getConfig: api.config, log: api.log, local })
    const auth = gen.codexAuth
    api.onDispose?.(() => gen.dispose())
    const accountAction = (fn) => async (req) => {
      if (req?.method !== 'POST' || !/^application\/json(?:\s*;|$)/i.test(String(req.headers?.['content-type'] || ''))) return { ok: false, message: '账号操作需要 POST JSON 请求' }
      return fn(req)
    }
    api.route('/image/codex/status', async () => ({ ok: true, ...auth.status(), login: auth.loginStatus() }))
    api.route('/image/codex/login', accountAction(async () => ({ ok: true, ...(await auth.startLogin()), ...auth.loginStatus() })))
    api.route('/image/codex/login/status', async () => ({ ok: true, ...auth.loginStatus(), ...auth.status() }))
    api.route('/image/codex/complete', accountAction(async (req) => {
      const body = await api.core.http.body(req)
      const credential = await auth.completeLogin(String(body?.input || ''))
      return { ok: true, email: credential.email || '', accountId: credential.accountId || '' }
    }))
    api.route('/image/codex/cancel', accountAction(async () => ({ ok: true, ...auth.cancelLogin('已取消') })))
    api.route('/image/codex/logout', accountAction(async () => ({ ok: true, ...auth.logout() })))

    // 她的画作：面板底下的图库（直接读存图目录，可以单张删、开文件夹）
    api.route('/image/gallery', async (req) => {
      const q = api.core.http.query(req)
      const limit = q && q.limit ? Number(q.limit) : api.config().imageGen.galleryShown
      return { ok: true, ...listPaintings({ limit }), dir: dataDir('imagegen') }
    })
    api.route('/image/gallery/image', async (req, res) => {
      const p = paintingPath(api.core.http.query(req).file)
      if (!p) return api.core.http.send(res, 404, '')
      const buf = readFileSync(p)
      api.core.http.send(res, 200, buf, String(mimeOf(buf) || 'image/png'))
    })
    api.route('/image/gallery/delete', async (req) => {
      const b = await api.core.http.body(req).catch(() => ({}))
      return removePainting(String((b && b.file) || ''))
    })
    api.route('/image/open-folder', async () => openPaintFolder())

    api.tool(({ chat, sessionId }) => (gen.enabled() && chat.kind !== 'system' ? defineTool({
      name: 'qq_draw_image',
      description: '画一张图并发到当前 QQ 聊天里。prompt 详细描述画面；可以用 image 参考当前聊天最近收到的图（last）、引用消息里的图（quote）或自己画作的文件名来改画；shape 可按用途选择方图、竖图、横图或宽幅；不填就沿用面板默认构图 / 图片尺寸。画好会直接发出去，并给你一个画作编号（换头像、收成表情时用这个编号）。回复里简单说一句就行。',
      properties: {
        prompt: str('画面描述'),
        image: str('可选参考图：last = 当前聊天最近收到的一张图；quote = 当前聊天引用消息里的图；或图库中的画作文件名。禁止本地路径、网址'),
        shape: { type: 'string', enum: ['square', 'portrait', 'landscape', 'wide'], description: 'square 方图 1:1；portrait 竖图 2:3；landscape 横图 3:2；wide 宽幅 16:9。可不填' },
      },
      required: ['prompt'],
      slow: '好，我这就去画，画好了发你。',
      // 能看图时把原图放进工具结果（image 块），她当轮就能看见自己画了什么
      render: drawResultBlocks,
      execute: async (args, exec) => api.imagePorts.execute(args, { chat, sessionId }, exec, async (request) => {
        const { prompt, shape, image } = request.parameters
        const ownerRequest = hub.turnSendersAllOwner(sessionId) || (chat.kind === 'group' && hub.turnDirectFromOwner?.(sessionId))
        if (api.config().imageGen.ownerOnly && !ownerRequest) return { ok: false, message: '画图只给主人画哦；群里请主人单独 @ 我或引用回复我提出请求，多人同时提出请求时请分开发送。' }
        if (image && api.config().imageGen.img2img === false) return { ok: false, message: '参考图功能已关闭' }
        const startedAt = Date.now()
        const reference = await resolveDrawImage(image, { hub: api.imagePorts.referenceHub(request), chat })
        const buf = await gen.generate(String(prompt || ''), { shape, image: reference, requestId: request.id, signal: exec.signal })
        const saved = savePainting(buf, String(prompt || ''), { requestId: request.id })
        api.imagePorts.saved(request, saved, buf)
        const sent = await api.imagePorts.send(request, buf, saved)
        if (sent.state !== 'confirmed') return { ok: false, generated: true, saved: true, file: request.record.file, operationId: request.id, ...sent, message: '作品已保存，消息尚未确认；查询或重发已有作品，不重新生成。' }
        if (saved) api.log.debug(`生图已存盘：${saved}`)
        try { api.imagePorts.note(request, () => memory.addEvent?.({ text: reference ? `参考了一张图画了：${String(prompt).slice(0, 120)}（提示词不一定等于实际画面）` : `按提示词画了一张图（不一定等于实际画面）：${String(prompt).slice(0, 120)}`, about: chat.kind === 'private' ? chat.userId : '', tags: ['画画'], importance: 0.4 })) }
        catch (error) { api.log.warn('生图已发送，但经历没记下来：', error.message) }
        let visual = (await hub.canSeeImages(chat)) === true
        // 「让她画完自己看一眼」是总开关：关掉就当没视觉能力处理 —— 不给图、也不给路径。
        const seeOwn = api.config().imageGen.seeOwn !== false
        // 只有明确能看图的模型才把图交给它；纯文本模型只拿文字，不会崩。
        // 图要先缩、再登记成 DSH 附件块 —— 直接塞 base64 会让下一轮请求整轮失败（实测）
        let img = null
        if (visual && seeOwn) {
          img = await imageToolBlock(api.dsh, buf, { ffmpegPath: api.config().bili && api.config().bili.ffmpegPath })
          if (!img) {
            // 图没给成：如实说看不了，别让她照着提示词编画面细节
            visual = false
            api.log.debug('这次生图没把图交给模型（缩图/登记失败），只给文字')
          }
        }
        const shown = Boolean(img)
        let message
        if (!visual) message = drawToolMessage({ visual: false })
        else if (!seeOwn) message = drawToolMessage({ visual: true, seeOwn: false })
        else if (!shown) message = drawToolMessage({ visual: false })
        else message = drawToolMessage({ visual: true, seeOwn: true })
        // 画作编号：换头像 / 收表情时用编号，别用路径（路径只在图真的交出去时才附带）
        const index = saved ? rememberPainting(api.imagePorts.paintingScope(request), saved) : 0
        const out = {
          ok: true,
          message,
          prompt: String(prompt || ''),
          bytes: buf.length,
          elapsedMs: Date.now() - startedAt,
          ...(saved ? { path: saved } : {}),
        }
        if (img) out.image = img
        if (index && saved) out.message += `\n画作编号 #${index}（想换头像、收成表情时用这个编号）`
        // 只有**图真的交给模型了**才把本地路径告诉她（#59）：收录表情包 / 存素材 / qq_add_sticker 用；
        // 看不了图或开关关着时不给路径，免得她知道路径就去读图，绕开「不给看」的判断。
        if (shown && saved) out.message += `\n已保存到作品库：${request.record.file}（要收成表情请用画作编号${index ? ' #' + index : ''} 或作品文件名配合 painting 参数，不要传本机路径）`
        return { ...out, generated: true, saved: true, file: request.record.file, operationId: request.id, state: sent.state, messageId: sent.messageId }
      }),
    }) : []))
    api.rule?.((kind, cfg = api.config()) => {
      if (kind !== 'private' || !gen.enabled()) return []
      const g = cfg?.imageGen || {}
      if ((g.enabled && g.baseUrl && g.model) || cfg?.local?.image) return []
      const owner = cfg?.ownerName || '主人'
      const who = g.ownerOnly ? `只给${owner}` : ''
      return `- 你会画画：${who}画，别人让你画图时用 qq_draw_image 工具画好直接发出去，别说自己不会画；也可以给 image 参数，照着对方最近发的图、引用消息里的图或自己的画作来改。`
    })
    return gen
  },
}
