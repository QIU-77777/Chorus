import * as Lark from '@larksuiteoapi/node-sdk'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicLog, contextKeyOf, flattenContent, renderTopicContext } from './topic-context.js'
import { envValue } from './brand.js'

/**
 * 飞书侧传输层：长连接收事件 + 发/改卡片。
 * 长连接模式不需要公网 IP、不需要内网穿透。
 */
/**
 * 给 SDK 调用加超时。
 *
 * 为什么必须加：SDK 底层 HTTP 请求没有默认超时。长驻进程里，静默死亡的
 * keep-alive socket（笔记本合盖、切换 Wi-Fi）会让请求永挂——await 永远
 * 不返回，调用方整个卡死。实测代价：一次终态卡片 patch 挂住，run 卡在
 * 终态出不去，看门狗只认 running 也收不了殓，飞书上那张卡片永远停在
 * 「执行中」。超时后抛错，上层（flushRun 的 try/catch）记录后继续走
 * 终态收尾，状态不卡死。
 */
/** 调用时读取，测试可以调小 */
const sdkTimeoutMs = () => Number(envValue('SDK_TIMEOUT_MS')) || 20_000

/**
 * 发送者类型归一。飞书两处口径不一致：im.message.receive_v1 的 WS 事件报
 * "bot"，消息读取 API 报 "app"（2026-11-13 灰度实测两种都抓到）。两种都认，
 * 归一成 "app"，下游（isBot、话题近况的「（机器人）」标注）只判一种值。
 * 判错的后果：bot 之间的 @ 被当成人类消息，忙时不走 steer 自动注入而是
 * 排队——灰度第二轮就是这么暴露的（事件里是 "bot"，代码只认 "app"）。
 */
function normSenderType(t) {
  return t === 'bot' || t === 'app' ? 'app' : t || ''
}
/** 归一后的发送者类型也给飞书层以外的调用方用（同伴发言、接手判定） */
export { normSenderType }

/** 剥开命令开头的 @ 占位符或已还原的 @姓名；姓名含空格时也按完整前缀匹配。 */
function stripLeadingMentions(text, mentions) {
  const prefixes = mentions
    .flatMap((mt) => [mt?.key, mt?.name ? `@${mt.name}` : ''])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  let out = String(text || '').trim()
  for (let prev = ''; prev !== out; ) {
    prev = out
    for (const prefix of prefixes) {
      if (!out.startsWith(prefix)) continue
      const rest = out.slice(prefix.length)
      if (!rest || /^\s/.test(rest)) {
        out = rest.trimStart()
        break
      }
    }
  }
  return out
}
/** 单张图片上限：超过就拒绝，避免把超大 base64 塞进 ACP 请求拖垮智能体 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }

/** 按文件头判断图片格式；不信任响应头，也避免把伪装成图片的任意数据传给模型 */
function imageMimeOf(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return ''
}

/**
 * 取出飞书消息里的图片 image_key：独立 image 消息与 post 富文本里的 img 元素。
 * 去重且保序，后续按同样的顺序下载并作为 ACP ImageContent 传给智能体。
 */
export function extractImageKeys(messageType, rawContent) {
  let parsed
  try {
    parsed = JSON.parse(rawContent || '{}')
  } catch {
    return []
  }
  if (messageType === 'image') return parsed?.image_key ? [String(parsed.image_key)] : []
  if (messageType !== 'post') return []
  const keys = []
  for (const para of parsed?.content || []) {
    if (!Array.isArray(para)) continue
    for (const el of para) {
      if (el?.tag === 'img' && el.image_key) keys.push(String(el.image_key))
    }
  }
  return [...new Set(keys)]
}

/** 读图片响应流并限制大小；超限及时销毁流，不把整张大图读进内存 */
async function readStreamLimited(stream, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      stream?.destroy?.()
      throw new Error(`图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function withTimeout(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        const ms = sdkTimeoutMs()
        timer = setTimeout(() => reject(new Error(`飞书 ${label} 请求超过 ${ms / 1000} 秒未响应`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 域名归一：'lark' 走国际版，http(s) 开头的字符串原样当自定义域名（离线测试指向本地 mock），
 * 其余一律飞书国内版。
 */
export function larkDomainOf(domain) {
  if (typeof domain === 'string' && /^https?:\/\//.test(domain)) return domain
  return domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu
}

/** 飞书「请求太频繁」类错误码：卡片更新遇到时退避重试，不当失败 */
const RATE_LIMIT_CODES = new Set([230020, 11232, 99991400])

export class FeishuTransport {
  /**
   * 扩展项（FeishuHub 使用，旧入口不传则行为不变）：
   *   gate({m, data, self, mentions, selfMention, userId, isBot, isGroup}) -> boolean | Promise<boolean>
   *       放行闸门，在「@ 我」判定之后、任何回复之前执行。返回 false 直接丢弃该消息。
   *   gateAction({chatId, userId, action, messageId}) -> boolean | Promise<boolean>   卡片回调闸门
   *   handoff({m, data, mentions, self, isBot, userId}) -> boolean | Promise<boolean>
   *       没 @ 我时该不该由我接手（docs/product/bot-admin.md §10.7）。判定在飞书层之外做：
   *       要查同伴、身份缓存、派活范围，还要按 message_id 只算一次。返回 true 表示这一轮由我接手
   *   onBotSpoke({chatId, threadKey, appId}) -> void
   *       本机 Bot 自己的发言确认送达。接手判定要知道「本话题最后一次发言的 Bot 是谁」
   *   memberId        写进标准化消息，handler 用它区分成员
   *   client / wsFactory   注入 SDK 客户端与长连接（离线测试用）
   *   patchMinIntervalMs   同一张卡片两次更新的最小间隔，期间的更新合并成最新一份
   *   peersInChat(chatId, self)  当前群同伴名字，由协作空间提供与发送端一致的名单
   *   membersInChat(chatId)  群成员名单，发送者昵称解析与发送端复用缓存
   */
  constructor(config, {
    onMessage, onCardAction, nameOf, backendType = '', logger = console,
    gate = null, gateAction = null, memberId = '', client = null, wsFactory = null,
    patchMinIntervalMs = 0, observe = null, onState = null, handoff = null, onBotSpoke = null, peersInChat = null, membersInChat = null, imageDir = null,
  }) {
    /** 每条群/私聊事件在任何闸门之前先过一遍，用来认出同伴机器人（不改变放行结果） */
    this.observe = observe
    /** 没 @ 我时谁是接手者（判定在飞书层之外，见 hub.js） */
    this.handoff = handoff
    /** 本机 Bot 自己的发言：接手判定要算上它 */
    this.onBotSpoke = onBotSpoke
    this.peersInChat = peersInChat
    this.membersInChat = membersInChat
    /** 长连接状态变化通知（守护进程据此刷新成员状态） */
    this.onState = onState
    this.gate = gate
    this.gateAction = gateAction
    this.memberId = memberId
    this.wsFactory = wsFactory
    this.patchMinIntervalMs = patchMinIntervalMs
    /** 最近一次收到飞书事件的时间，状态页用它判断「订阅是否真的通了」 */
    this.lastEventAt = 0
    /** 长连接状态：由 SDK 的 onReady/onError/onReconnecting 回调维护 */
    this.wsState = 'disconnected'
    this.wsError = null
    /** @type {Map<string, {card:object, waiters:Array<{resolve:Function, reject:Function}>, timer:any}>} */
    this.patchQueue = new Map()
    this.patchLast = new Map()
    this.recentFetched = new Set()
    this.cfg = config.feishu
    this.log = logger
    this.onMessage = onMessage
    this.onCardAction = onCardAction
    /** open_id -> 显示名；拿不到就空串，标注里退回只显示 id */
    this.nameOf = nameOf
    /** 后端类型（opencode / pi）。pi 后端的桥接会把本实例凭证注入子进程，
     *  身份声明据此给不同文案 */
    this.backendType = backendType

    /**
     * 话题近况：群消息的近况缓冲（见 src/topic-context.js）。采集点在 @ 闸门
     * 之前——没 @ 我的轮次正是要替模型留着的。behavior.topicContext=false 关闭。
     */
    this.behaviorCfg = config.behavior || {}
    this.topicLog = new TopicLog()
    /** 已收到但还在处理的消息：事件回调立即应答，处理异步进行，等待它们结束靠 whenIdle() */
    this.inflightMessages = new Set()

    /** 机器人自己的身份，start() 时取一次并缓存 */
    this.self = null
    /** chat_id -> 群名，取不到就记空串，避免每来一条消息打一次接口 */
    this.chatNames = new Map()
    /** chat_id -> Map<open_id, 名字>，开了 im:chat.members:read 才有 */
    this.members = new Map()
    /** senderId -> 显示名，话题近况渲染用。渲染是同步的，名字须先异步解析好放这里 */
    this.topicNames = new Map()
    /** 成员接口被拒过一次就不再试，免得每条消息都撞 403 */
    this.membersDenied = false
    /** 图片落盘目录：队列会把消息序列化进 store.json，图片只存路径不存 base64 */
    this.imageDir = imageDir || join(tmpdir(), 'chorus-feishu-images')
    this.imageDirPruned = false

    this.client =
      client ||
      new Lark.Client({
        appId: this.cfg.appId,
        appSecret: this.cfg.appSecret,
        domain: larkDomainOf(this.cfg.domain),
        loggerLevel: Lark.LoggerLevel.warn,
      })
  }

  /**
   * 拿机器人自己的 open_id / 名字。
   *
   * 为什么必须知道「我是谁」：一个群里可以同时躺着好几个机器人，飞书会把
   * im.message.receive_v1 推给**每一个**在群里的机器人。只判断「mentions 非空」
   * 的话，用户 @A 时 A 和 B 会一起抢答。要靠 open_id 精确比对，才能做到
   * 「只响应 @ 我的」。
   *
   * 每次建立连接查询最新身份；已保存的身份只在查询失败时使用。
   */
  async resolveSelf() {
    if (this.self) return this.self
    try {
      const res = await this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info', timeout: 3000 })
      const bot = res?.bot || res?.data?.bot || {}
      if (!bot.open_id) throw new Error('返回里没有 open_id')
      this.self = { open_id: bot.open_id, name: bot.app_name || this.cfg.botName || '我' }
      this.log.info(`机器人身份: ${this.self.name} (${this.self.open_id})`)
    } catch (err) {
      this.self = { open_id: this.cfg.botOpenId || null, name: this.cfg.botName || '我' }
      this.log.warn(this.self.open_id
        ? `读取最新机器人身份失败（${err.message}），使用已保存的身份。`
        : `无法取得机器人身份（${err.message}），请检查应用凭证与机器人能力。`)
    }
    return this.self
  }

  /**
   * 下载飞书消息里的图片到本地临时目录。
   * 存文件而不是把 base64 塞进消息对象：队列与运行记录会被 JSON 序列化，
   * 大段 base64 会把 store.json 撑爆；不支持图片块的智能体也能拿到本地路径兜底。
   * @returns {Promise<{path:string, mimeType:string, size:number}>}
   */
  async downloadImage({ messageId, imageKey }) {
    const api = this.client?.im?.v1?.messageResource
    if (typeof api?.get !== 'function') throw new Error('飞书客户端没有 messageResource.get')
    const res = await withTimeout(
      Promise.resolve(api.get({ path: { message_id: messageId, file_key: imageKey }, params: { type: 'image' } })),
      '下载图片',
    )
    const stream = typeof res?.getReadableStream === 'function' ? res.getReadableStream() : null
    if (!stream) throw new Error('飞书没有返回图片数据')
    const buf = await readStreamLimited(stream, MAX_IMAGE_BYTES)
    if (!buf.length) throw new Error('图片内容为空')
    const mimeType = imageMimeOf(buf)
    if (!mimeType) throw new Error('不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）')
    await mkdir(this.imageDir, { recursive: true })
    // 文件名只由随机串组成，不拿 image_key 拼路径，避免路径穿越
    const path = join(this.imageDir, `feishu-image-${Date.now()}-${randomBytes(4).toString('hex')}.${IMAGE_MIME_EXT[mimeType]}`)
    await writeFile(path, buf)
    void this.pruneImages()
    return { path, mimeType, size: buf.length }
  }

  /** 顺手清理 24 小时前的图片文件；每个传输实例只扫一次，失败不影响收消息 */
  async pruneImages(maxAgeMs = 24 * 60 * 60 * 1000) {
    if (this.imageDirPruned) return
    this.imageDirPruned = true
    try {
      const now = Date.now()
      for (const name of await readdir(this.imageDir)) {
        if (!name.startsWith('feishu-image-')) continue
        try {
          const p = join(this.imageDir, name)
          if (now - (await stat(p)).mtimeMs > maxAgeMs) await unlink(p)
        } catch { /* 单个文件被占用或已删除，忽略 */ }
      }
    } catch { /* 目录不存在或不可读，忽略 */ }
  }

  async start() {
    // 先把自己是谁搞清楚，再开始收消息，避免头几条按「@ 谁都算」误判
    await this.resolveSelf()

    const dispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        this.lastEventAt = Date.now()
        // 飞书要求 3 秒内响应，这里立即返回，真正的处理异步跑
        // （message_id 去重在 Bridge 里做，重推不会重复执行）
        const p = Promise.resolve()
          .then(() => this.handleImMessage(data))
          .catch((err) => this.log.error('处理消息失败: ' + (err?.stack || err)))
          .finally(() => this.inflightMessages.delete(p))
        this.inflightMessages.add(p)
      },
      'card.action.trigger': async (data) => {
        this.lastEventAt = Date.now()
        try {
          return await this.handleCardAction(data)
        } catch (err) {
          this.log.error('处理卡片回调失败: ' + (err?.stack || err))
          return { toast: { type: 'error', content: '处理失败: ' + err.message } }
        }
      },
    })
    this.dispatcher = dispatcher

    const wsOpts = {
      appId: this.cfg.appId,
      appSecret: this.cfg.appSecret,
      domain: larkDomainOf(this.cfg.domain),
      loggerLevel: Lark.LoggerLevel.info,
      // 状态回调：守护进程的成员状态页据此显示「已连接 / 重连中 / 出错」
      onReady: () => this._setWs('connected'),
      onReconnecting: () => this._setWs('connecting'),
      onReconnected: () => this._setWs('connected'),
      onError: (err) => this._setWs('error', { code: 'ws_error', message: err?.message || String(err) }),
    }
    this.ws = this.wsFactory ? this.wsFactory(wsOpts) : new Lark.WSClient(wsOpts)

    this._setWs('connecting')
    try {
      await this.ws.start({ eventDispatcher: dispatcher })
    } catch (err) {
      this._setWs('error', { code: 'ws_start_failed', message: err?.message || String(err) })
      throw err
    }
    if (this.wsState === 'connecting') this._setWs('connected')
    this.log.info('飞书长连接已启动')
  }

  /**
   * 群名，用于给模型标注消息来源。
   *
   * 拿不到不算错：成员/群信息接口要 im:chat 系列权限，没开就退回「群聊」。
   * 取到一次就缓存，一条消息一个接口太浪费。
   */
  async resolveChatName(chatId) {
    if (!chatId) return ''
    if (this.chatNames.has(chatId)) return this.chatNames.get(chatId)
    let name = ''
    try {
      const res = await this.client.request({ method: 'GET', url: `/open-apis/im/v1/chats/${chatId}` })
      name = res?.data?.name || ''
    } catch {
      /* 没权限，静默降级 */
    }
    this.chatNames.set(chatId, name)
    return name
  }

  /**
   * 发送者名字：先问上层缓存（配置 / 之前 @ 攒的），没有再去拉群成员列表。
   *
   * 群成员列表要 im:chat.members:read。没开就置 membersDenied，之后不再重试，
   * 名字退回「从 @ 提及里攒」——两条路都走不通时标注里只有 open_id，不影响功能。
   */
  async resolveSenderName(chatId, openId) {
    if (!openId) return ''
    const known = this.nameOf?.(openId) || ''
    if (known) return known

    if (!chatId) return ''
    if (this.membersInChat) {
      const members = await this.membersInChat(chatId)
      return members?.find((member) => member.openId === openId)?.name || ''
    }
    if (this.membersDenied) return ''
    if (!this.members.has(chatId)) {
      const map = new Map()
      try {
        let pageToken = ''
        for (let page = 0; page < 5; page++) {
          const url =
            `/open-apis/im/v1/chats/${chatId}/members?member_id_type=open_id&page_size=100` +
            (pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '')
          const res = await this.client.request({ method: 'GET', url })
          const items = res?.data?.items || []
          for (const m of items) if (m?.member_id && m?.name) map.set(m.member_id, m.name)
          pageToken = res?.data?.page_token || ''
          if (!res?.data?.has_more || !pageToken) break
        }
      } catch (err) {
        this.membersDenied = true
        this.log.warn(
          '群成员列表不可用（大概是缺 im:chat.members:read），名字改为从 @ 提及里攒: ' +
          (err?.message || err),
        )
      }
      this.members.set(chatId, map)
    }
    return this.members.get(chatId)?.get(openId) || ''
  }

  /** 所有已收到的消息处理完毕（含放行闸门、近况补取与 handler 回调）。测试与优雅停机用，不依赖固定等待时间 */
  async whenIdle() {
    while (this.inflightMessages.size) await Promise.allSettled([...this.inflightMessages])
  }

  async handleImMessage(data) {
    const m = data?.message
    if (!m) return

    const isGroup = m.chat_type === 'group'
    const self = await this.resolveSelf()
    const mentions = Array.isArray(m.mentions) ? m.mentions : []
    try {
      this.observe?.({ m, mentions, self, data })
    } catch {
      /* 观察钩子出错不能影响收消息 */
    }

    /**
     * 话题近况采集。必须在 @ 闸门**之前**：这里丢掉的没 @ 轮次，正是被 @ 唤醒
     * 时要替模型带上的盲区。只记群消息；自己发的（卡片 / 回复回流）不记——
     * 模型知道自己说过什么，记了反而是噪声。
     *
     * 主聊天流按 chat:<群> 聚（那里每次 @ 都是新会话，近况是唯一上下文来源），
     * 话题内按 root:<根> 聚，键语义见 src/topic-context.js。
     */
    if (isGroup && this.topicContextOn()) {
      const senderId = data?.sender?.sender_id?.open_id || data?.sender?.sender_id?.user_id || ''
      const isOwn = self?.open_id && senderId === self.open_id
      if (!isOwn) {
        const flat = flattenContent(m.message_type, m.content, mentions)
        if (flat) {
          this.topicLog.push(contextKeyOf(m), {
            messageId: m.message_id,
            // 飞书 im.message.receive_v1 的 message.create_time 是**毫秒**级
            // 时间戳字符串（13 位）。buildFacts 的 when 与 probe-msg 都直接
            // new Date(Number(...))，这里必须同口径。写成 *1000 会把毫秒再乘
            // 一千倍，近况行的 [HH:MM] 落到公元五万年——实测探针抓到的
            ts: Number(m.create_time) || Date.now(),
            senderId,
            senderType: normSenderType(data?.sender?.sender_type),
            kind: flat.kind,
            text: flat.text,
          })
        }
      }
    }

    /**
     * 只认「@ 我本人」。
     *
     * 一个群里可以同时躺着好几个机器人，飞书会把 im.message.receive_v1 推给
     * **每一个**在群里的机器人。只判断「mentions 非空」的话，用户 @A 的时候
     * B 也会跟着抢答 —— 所以必须按 open_id 精确比对，@ 的是别人就跟我无关。
     *
     * 闸门放在最前面，连「暂不支持图片」这类提示也一并挡住：多 agent 同群时，
     * 别人发张图不该收到五个机器人的催稿。
     */
    const selfMention = self.open_id
      ? mentions.find((x) => x?.id?.open_id === self.open_id)
      : mentions[0] // 退化：拿不到自身 open_id 时按「@ 了任何一个人」算

    // 消息最基础的两个事实，给闸门与接手判定用；后面还会按需重算一次
    const rawUserId = data?.sender?.sender_id?.open_id || data?.sender?.sender_id?.user_id || ''
    const rawIsBot = normSenderType(data?.sender?.sender_type) === 'app'

    /**
     * 没 @ 我的群消息：按群约定判断该不该由我接手（docs/product/bot-admin.md §10.7）。
     *
     * 判定必须在下面那个 return 之前——原来没 @ 的轮次到这里就丢了，只留下话题近况。
     * 规则本身不在这里：谁知道「本话题最后发言的 Bot」「本群的默认接手人」，谁去算
     * （hub.js 的 HandoffArbiter），这里只认「这一轮由我接手」这一个结论。
     * 判定出错按不接手处理：接错了比不接更糟——同一条消息被多个 Bot 抢答。
     */
    let handoff = false
    if (isGroup && !selfMention && this.handoff) {
      try {
        handoff = Boolean(await this.handoff({
          m, data, mentions, self, userId: rawUserId, isBot: rawIsBot,
        }))
      } catch (err) {
        this.log.warn(`接手判定失败，按不接手处理 msg=${m.message_id}: ${err?.message || err}`)
      }
    }

    if (isGroup && this.cfg.requireMention && !selfMention && !handoff) {
      // 只在「@ 了别人」时记一行。纯聊天不记，否则多人群里每句话都刷日志。
      if (mentions.length > 0) {
        this.log.info(
          `[skip] @ 的不是我 names=${mentions.map((x) => x?.name).filter(Boolean).join(',')} msg=${m.message_id}`,
        )
      } else if (m.thread_id) {
        // 话题里的纯聊天：正常也是静默丢弃，但排查「没 @ 为什么没回」时这是唯一的线索。
        // 用 thread_id 判断而不是 root_id：主聊天流里的引用回复也带 root_id，那边不记
        this.log.info(`[skip] 未 @ 且不接手 thread=${m.thread_id} msg=${m.message_id}`)
      }
      return
    }

    // 放行闸门（谁能派活、机器人互通）。放在「暂不支持」提示之前：
    // 不被放行的人发图片，也不该收到机器人的任何回复
    if (this.gate) {
      const pass = await this.gate({
        m, data, self, mentions, selfMention, isGroup,
        userId: rawUserId,
        isBot: rawIsBot,
      })
      if (!pass) return
    }

    if (m.message_type !== 'text' && m.message_type !== 'post' && m.message_type !== 'image') {
      const replyTo = isGroup ? m.root_id || m.message_id : null
      await this.sendText(m.chat_id, `暂不支持 ${m.message_type} 类型消息，请发送文本或图片。`, { replyTo })
      return
    }

    const replyTo = isGroup ? m.root_id || m.message_id : null
    const imageKeys = extractImageKeys(m.message_type, m.content)
    const flat = flattenContent(m.message_type, m.content, mentions)
    if (!flat) return
    let raw = flat.text
    if (m.message_type === 'text') {
      try {
        raw = JSON.parse(m.content || '{}').text || ''
      } catch {
        raw = ''
      }
    }

    // 所有 @ 占位符都还原成 @姓名，包括 @我自己的。
    // 抹掉自己的那份会让语义断裂：人类说「@Lil_O @Lil_P 你们三个」，
    // 而模型只看到「@Lil_P 你们三个」——既不知道被点的有自己，
    // 也数不清这句话冲几个人说。名字取飞书事件里 mentions 的 name
    let text = raw
    for (const mt of mentions) {
      if (!mt?.key) continue
      text = text.split(mt.key).join(`@${mt.name || '某人'}`)
    }
    text = text.trim()
    if (!text && !imageKeys.length) return

    // 命令判定文本：先剥开开头的 @，再还原其余占位符。
    let cmdText = stripLeadingMentions(raw, mentions)
    for (const mt of mentions) {
      if (!mt?.key) continue
      cmdText = cmdText.split(mt.key).join(`@${mt.name || '某人'}`)
    }
    cmdText = cmdText.trim()

    /**
     * 群里一条话题 = 一个会话。话题的「根」就是那条被回复的消息：
     *   - 已经在话题里的消息：root_id 指向话题根
     *   - 主聊天流里新 @ 的消息：root_id 为空，它自己就成为新话题的根
     * 两种情况的键用同一个公式，所以开完话题不需要再改绑定。
     */
    const rootId = isGroup ? m.root_id || m.message_id : null
    const key = isGroup ? `root:${rootId}` : m.chat_id
    const threadId = m.thread_id || null

    // 群消息记一行原始上下文：话题绑定要看 thread_id / root_id，
    // 出了问题先看这行，不用再去翻飞书后台的事件原始包。
    if (isGroup) {
      this.log.info(
        `[group] chat=${String(m.chat_id).slice(-6)} key=${key} thread=${threadId || '-'} ` +
        `root=${m.root_id || '-'} parent=${m.parent_id || '-'} msg=${m.message_id}`,
      )
    }

    const userId = rawUserId
    const isBot = rawIsBot
    /**
     * 话题里从最后一条用户消息之后连续由 Bot 发起的条数（不含这一条）。
     * Bot 之间的接力上限用它算（§10.3）：两个 Bot 礼貌互谢就能把额度烧完。
     */
    const chainCount = isGroup ? this.consecutiveAppCount(m) : 0

    /**
     * 给模型的事实与 id。
     *
     * 以前只发正文，模型看到的就是一句光秃秃的中文，于是它得靠 `ls` / 读仓库
     * 反推「我在哪儿、谁在跟我说话」—— 实测一次打招呼花了 9 分 12 秒、48 步。
     * 名字只来自配置里的 feishu.names（人工声明）或群成员接口，攒不到就只给
     * id —— id 必须完整，截断了就 @ 不回去。
     *
     * 这里只算事实，不拼句子：哪一段、哪一行、发不发，全在 prompts.json 的块里。
     */
    const imageResultsP = imageKeys.length
      ? Promise.allSettled(imageKeys.map((imageKey) => this.downloadImage({ messageId: m.message_id, imageKey })))
      : Promise.resolve([])
    const [chatName, nick, , peers, imageResults] = await Promise.all([
      isGroup ? this.resolveChatName(m.chat_id) : '',
      this.resolveSenderName(m.chat_id, userId),
      // 回填先落缓冲，再解析近况里全部发言人的名字；都完成后才渲染 facts
      isGroup && this.topicContextOn() ? this.backfillTopic(m, self).then(() => this.resolveTopicNames(m)).catch(() => {}) : null,
      isGroup && this.peersInChat ? this.peersInChat(m.chat_id, self) : null,
      imageResultsP,
    ])
    const images = []
    for (const r of imageResults) {
      if (r.status === 'fulfilled') images.push(r.value)
      else this.log.warn(`图片下载失败 msg=${m.message_id}: ${r.reason?.message || r.reason}`)
    }
    if (imageKeys.length && !images.length && !text) {
      const reason = imageResults.find((r) => r.status === 'rejected')?.reason?.message || '未知错误'
      await this.sendText(m.chat_id, `图片读取失败：${reason}。请重新发送，或换用 PNG / JPEG 图片。`, { replyTo })
      return
    }
    const facts = this.buildFacts({ m, self, userId, isBot, chatName, nick, handoff, peers })

    await this.onMessage({
      memberId: this.memberId,
      workspace: 'feishu',
      // 标准化发送者与「@ 的是我」：handler 只认这两个字段，不碰飞书事件结构
      sender: { id: userId, name: nick, isBot },
      mentionedMe: Boolean(selfMention),
      botMentions: mentions
        .filter((x) => x?.id?.open_id && x.id.open_id !== self?.open_id)
        .map((x) => ({ id: x.id.open_id, name: x.name || '' })),
      mentionsBefore: self?.open_id ? mentions.findIndex((x) => x?.id?.open_id === self.open_id) : -1,
      chatName,
      chatId: m.chat_id,
      key,
      rootId,
      threadId,
      isGroup,
      userId,
      isBot,
      // 这一轮是因为没 @ 我、按群约定由我接手才进来的，运行记录据此标 trigger.addressed=false
      handoff,
      // 接力上限的计数由飞书层算：只有这里看得见话题缓冲
      chainCount,
      facts,
      text,
      images,
      // 命令判定用剥掉开头 @ 的版本。@ 占位符全部还原之后，群里
      // 「@Lil_P /help」的 text 不再以 / 开头，handler 的命令分流认不出它，
      // 命令会被当普通消息发给模型。text 给模型看（保留 @，语义完整），
      // cmdText 专供 startsWith('/') 判定，两处各取所需
      cmdText,
      messageId: m.message_id,
      chatType: m.chat_type,
    })
  }

  /**
   * 话题近况的开关与限额。默认开：这是「话题内失忆」的直接补法，关掉的人
   * 自己知道为什么。条数 / 字数都留了配置口。
   */
  topicContextOn() {
    return this.behaviorCfg.topicContext !== false
  }

  /**
   * 话题近况的原文行与条数。快照是纯读，一次算完交给 buildFacts。
   * 不给 header：标题在 prompts.json 的 system.topic 块里，模型看到的那句
   * 「最近 N 条，按时间序」由文件里的模板拼。
   */
  topicContextParts(m) {
    const empty = { lines: '', count: 0 }
    if (!this.topicContextOn()) return empty
    const limit = Number(this.behaviorCfg.topicContextMessages) || 5
    const maxChars = Number(this.behaviorCfg.topicContextChars) || 2500
    const items = this.topicLog.snapshot(contextKeyOf(m), { excludeId: m.message_id, limit })
    if (!items.length) return empty
    // 渲染是同步的：名字只能来自 nameOf（同伴/身份缓存）或预解析好的 memo（resolveTopicNames）
    const { text, count } = renderTopicContext(items, (id) => this.nameOf?.(id) || this.topicNames.get(id) || '', { maxChars })
    if (!text) return empty
    return { lines: text, count }
  }

  /**
   * 话题近况的发言人名字。渲染（topicContextParts）不碰网络，名字得先在这里
   * 异步解析好：nameOf 已知的（本机同伴、群里认过的 Bot）直接跳过；其余按群成员
   * 名单解析（主要是用户 open_id）。解析成功记进 memo，之后的渲染直接命中；
   * 失败不记，显示退回 id，下一条消息再试（底层有缓存，重试很便宜）。
   * 在 backfillTopic 之后串行调用：回填进来的机器人行只有 cli_ 前缀的 app_id，
   * 也要一并解析。
   */
  async resolveTopicNames(m) {
    if (!this.topicContextOn()) return
    const limit = Number(this.behaviorCfg.topicContextMessages) || 5
    const items = this.topicLog.snapshot(contextKeyOf(m), { excludeId: m.message_id, limit })
    const ids = [...new Set(items.map((it) => it.senderId).filter(Boolean))]
    await Promise.all(ids.map(async (id) => {
      if (this.nameOf?.(id) || this.topicNames.has(id)) return
      try {
        const name = await this.resolveSenderName(m.chat_id, id)
        if (name) {
          if (this.topicNames.size > 512) this.topicNames.delete(this.topicNames.keys().next().value)
          this.topicNames.set(id, name)
        }
      } catch {
        /* 名字解析失败：渲染退回显示 id */
      }
    }))
  }

  /**
   * 可 @ 的同伴：来源只有配置里的 feishu.names，只展示名字。
   * open_id 由桥接按当前群解析，模型不需要查找或传递。按 id 排自己；自身
   * open_id 没拿到时（bot/v3/info 失败且没配 botOpenId）退一级按名字排，
   * 否则名单里会有自己，@ 自己会直接起循环。
   */
  peerList(self) {
    return Object.entries(this.cfg.names || {})
      .filter(([id, name]) => id && id !== self?.open_id && name !== self?.name)
      .map(([, name]) => name || '?')
      .join('，')
  }

  /**
   * 把一条消息的事实算成一组变量：谁、在哪、谁说的、什么时候、协作 id、近况。
   *
   * chat / thread / message id 用于读取历史、定位话题与排查交付。
   * 这些 id 事件里全都有，以前只往下传了一个 thread，于是每次协作都得先去
   * logs/bridge.log 里翻剩下的（真实事故：回复话题前满仓库找 root 消息 id）。
   *
   * 纯函数、不碰网络：测试直接喂事件字段（scripts/test-prompt-ids.mjs）。
   * 这里只描述事实，不排版面：哪条落到哪一段、什么时候发，全由
   * prompts.json 的块决定（src/prompt-blocks.js）。
   */
  buildFacts({ m, self, userId = '', isBot = false, chatName = '', nick = '', handoff = false, peers = null }) {
    const isGroup = m.chat_type === 'group'
    // 会话 id 是溯源主键：只有真话题消息才带 thread_id。root_id 在任何回复
    // 场景都会返回——主聊天流里一句普通的引用回复也带 root_id（指向被引用的
    // 那条），拿它当「在话题里」的判据会把主聊天流的回复误标成话题内，thread
    // 一行还会拿到 om_ 消息 id，模型照着跑 msg thread-messages 必然失败。所以
    // 位置与 id 的判定一律看 thread_id
    const inThread = isGroup && Boolean(m.thread_id)
    const { lines, count } = this.topicContextParts(m)
    return {
      who: self?.name || this.cfg.botName || '',
      app: this.cfg.appId ? `（飞书应用 ${this.cfg.appId}）` : '',
      appKind: this.backendType || '',
      where: isGroup ? (chatName ? `群「${chatName}」` : '群聊') : '私聊',
      scope: isGroup ? (inThread ? '话题内' : '主聊天流') : '',
      sender: nick ? `${nick} · ${userId}` : userId || '未知',
      senderType: isBot ? '机器人' : '用户',
      when: new Date(Number(m.create_time) || Date.now()).toLocaleString('zh-CN', { hour12: false }),
      chat: m.chat_id || '',
      thread: m.thread_id || '',
      root: m.root_id || '',
      msg: m.message_id || '',
      self: self?.open_id || '未知',
      peers: isGroup ? peers ?? this.peerList(self) : '',
      isGroup,
      inThread,
      topicLines: lines,
      topicCount: count,
      // 发送者是同伴时，答复去向那句话才出现（块里用它当整行的开关）
      peerOnly: isBot ? '1' : '',
      // 没 @ 我、按群约定接手：任务正文里多一行「接手方式」，有 @ 时那一行不出现
      handoff: Boolean(handoff),
    }
  }

  /**
   * 本话题缓冲里从最后一条用户消息之后连续 senderType === 'app' 的条数，
   * 不含这一条自己（它在缓冲里，但计数要算「这之前的连续轮次」）。
   * @param {object} m 飞书事件里的 message 对象
   */
  consecutiveAppCount(m) {
    if (!this.topicContextOn()) return 0
    const items = this.topicLog.snapshot(contextKeyOf(m), { excludeId: m.message_id })
    let n = 0
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].senderType !== 'app') break
      n++
    }
    return n
  }

  async handleCardAction(data) {
    const ev = data?.event || data
    const action = ev?.action?.value || {}
    const chatId = ev?.context?.open_chat_id
    const userId = ev?.operator?.open_id || ''
    const messageId = ev?.context?.open_message_id
    if (!chatId) return { toast: { type: 'error', content: '缺少 chat 上下文' } }
    this.log.info(`卡片回调 ${JSON.stringify(action)} chat=${chatId.slice(-6)} msg=${messageId || '?'}`)
    if (this.gateAction && !(await this.gateAction({ chatId, userId, action, messageId }))) {
      return { toast: { type: 'error', content: '无权限' } }
    }
    return this.onCardAction({ memberId: this.memberId, chatId, userId, action, messageId })
  }

  /**
   * 发送消息。replyTo 有值就进话题（reply_in_thread），否则发到会话主聊天流。
   * 群里的所有输出都应该带 replyTo，否则卡片会散落在主群、和话题对不上。
   */
  async _send(chatId, msgType, content, replyTo, { uuid, requireMessageId = false, attemptedAt, receiveIdType = 'chat_id' } = {}) {
    const send = () => replyTo
      ? this.client.im.v1.message.reply({ path: { message_id: replyTo }, data: { msg_type: msgType, content, reply_in_thread: true, ...(uuid ? { uuid } : {}) } })
      : this.client.im.v1.message.create({ params: { receive_id_type: receiveIdType }, data: { receive_id: chatId, msg_type: msgType, content, ...(uuid ? { uuid } : {}) } })
    const res = await this._taskRequest(send, replyTo ? 'reply' : 'create', {
      retry: Boolean(uuid), attemptedAt,
      validate: (r) => !requireMessageId || (typeof r?.data?.message_id === 'string' && Boolean(r.data.message_id.trim())),
    })
    const messageId = res?.data?.message_id
    /**
     * 本机 Bot 自己的发言确认送达，也是「这个话题最后一次发言的 Bot」的一处来源
     * （§10.7）。进话题的回复记话题根；主聊天流里新发的一条自己就是新话题的根，
     * 别人引用回复它时话题里就有 Bot 发过言了。
     */
    if (this.onBotSpoke) {
      const threadKey = replyTo ? `root:${replyTo}` : messageId ? `root:${messageId}` : ''
      try {
        if (threadKey) this.onBotSpoke({ chatId, threadKey, appId: this.cfg.appId })
      } catch {
        /* 记不上不影响发送 */
      }
    }
    return messageId
  }

  /** 请求次数有界；明确拒绝和交付结果不明分别传给持久化交付层。 */
  async _taskRequest(request, label, { retry = true, attemptedAt, validate = () => true } = {}) {
    let unknown = false
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await withTimeout(request(), label)
        if (res?.code !== 0 && res?.code !== undefined) {
          throw Object.assign(new Error(`飞书 ${label} 失败 code=${res.code} msg=${res.msg || ''}`), { apiResponse: res })
        }
        if (!validate(res)) throw new Error(`飞书 ${label} 未返回有效消息 ID`)
        return res
      } catch (err) {
        const res = err.apiResponse || err.response?.data
        const code = res?.code
        const rateLimited = RATE_LIMIT_CODES.has(Number(code))
        const explicit = code !== undefined && Number(code) !== 0
        unknown ||= !explicit
        err.deliveryUnknown = unknown
        err.sourceGone = !unknown && [230002, 230011, 230110, 231005].includes(Number(code))
        err.permanent = explicit && !rateLimited
        const wait = Number(err.response?.headers?.['retry-after'] ?? res?.retry_after ?? res?.data?.retry_after ?? 0.05 * (attempt + 1)) * 1000
        if (!retry || attempt >= 2 || (explicit && !rateLimited) || wait > 30_000 ||
          (unknown && attemptedAt && Date.now() + wait - attemptedAt >= 60 * 60_000)) throw err
        await new Promise((r) => setTimeout(r, Math.max(0, wait)))
      }
    }
  }

  taskIdentity() {
    return { ownerId: this.cfg.appId, memberId: this.memberId }
  }

  /** 任务状态 → 飞书表情：收到/处理中=敲键盘（Typing），完成=DONE，失败=CrossMark，
   * 收活回执处理完成=比心（FINGERHEART）。emoji key 出自开放平台「表情文案说明」，大小写敏感 */
  async setTaskStatus(messageId, status) {
    const emoji = { accepted: 'Typing', receipt: 'Typing', done: 'DONE', failed: 'CrossMark', receiptDone: 'FINGERHEART' }[status]
    if (!emoji) return null
    const res = await this._taskRequest(() => this.client.im.v1.messageReaction.create({
      path: { message_id: messageId }, data: { reaction_type: { emoji_type: emoji } },
    }), 'reaction.create', { validate: (r) => typeof r?.data?.reaction_id === 'string' && Boolean(r.data.reaction_id.trim()) })
    return res.data.reaction_id
  }

  async clearTaskStatus(messageId, reactionId) {
    await this._taskRequest(() => this.client.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }), 'reaction.delete')
  }

  async findTaskStatus(messageId, status) {
    const emoji = { accepted: 'Typing', receipt: 'Typing', done: 'DONE', failed: 'CrossMark', receiptDone: 'FINGERHEART' }[status]
    let pageToken
    // 获取本应用的表情，只取有界页数；页数耗尽时保留待清理记录。
    for (let page = 0; page < 10; page++) {
      const res = await this._taskRequest(() => this.client.im.v1.messageReaction.list({
        path: { message_id: messageId }, params: { reaction_type: emoji, page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
      }), 'reaction.list')
      const own = res?.data?.items?.find((x) => x.operator?.operator_type === 'app' && x.operator.operator_id === this.cfg.appId)
      if (own?.reaction_id) return own.reaction_id
      if (!res?.data || !Array.isArray(res.data.items)) throw new Error('飞书表情列表缺少数据')
      if (!res.data.has_more) return null
      pageToken = res.data.page_token
      if (!pageToken) break
    }
    throw new Error('飞书表情列表超出读取范围')
  }

  /** 保守限制双重 JSON 序列化后的消息内容，给寻址与 uuid 留出空间。 */
  splitText(text) {
    return FeishuTransport.splitText(text)
  }

  static splitText(text) {
    const limit = 140 * 1024
    const overhead = Buffer.byteLength(JSON.stringify(JSON.stringify({ text: '' })))
    const units = String(text).match(/<at\b[^>]*>[\s\S]*?<\/at>|[\s\S]/gu) || []
    const cost = (s) => Buffer.byteLength(JSON.stringify(JSON.stringify({ text: s }))) - overhead
    const parts = []
    let pending = [], used = 0, boundary = 0
    for (const unit of units) {
      const size = cost(unit)
      if (size > limit) throw new Error('单个 mention 标签超过消息大小限制')
    while (used + size > limit) {
        const cut = boundary || pending.length
        parts.push(pending.slice(0, cut).join(''))
        pending = pending.slice(cut)
        used = pending.reduce((n, s) => n + cost(s), 0)
        boundary = 0
      }
      pending.push(unit)
      used += size
      if (unit === '\n') boundary = pending.length
    }
    if (pending.length) parts.push(pending.join(''))
    return parts.length ? parts : ['']
  }

  async sendCard(chatId, card, { replyTo = null } = {}) {
    return this._send(chatId, 'interactive', JSON.stringify(card), replyTo)
  }

  /**
   * 更新卡片。同一张卡片两次更新之间至少隔 patchMinIntervalMs：飞书对单条消息的
   * 更新有频率限制，流式刷新撞上限会丢帧。间隔内到达的更新合并成最新一份，
   * 所有等待者在那份真正发出后一起返回，终态卡片因此不会被中间帧覆盖或丢弃。
   */
  patchCard(messageId, card) {
    if (!this.patchMinIntervalMs) return this._patchNow(messageId, card)
    return new Promise((resolve, reject) => {
      const pending = this.patchQueue.get(messageId)
      if (pending) {
        pending.card = card
        pending.waiters.push({ resolve, reject })
        return
      }
      const wait = Math.max(0, (this.patchLast.get(messageId) || 0) + this.patchMinIntervalMs - Date.now())
      const entry = { card, waiters: [{ resolve, reject }], timer: null }
      this.patchQueue.set(messageId, entry)
      entry.timer = setTimeout(async () => {
        this.patchQueue.delete(messageId)
        this.patchLast.set(messageId, Date.now())
        if (this.patchLast.size > 500) {
          const cutoff = Date.now() - 10 * 60_000
          for (const [k, v] of this.patchLast) if (v < cutoff) this.patchLast.delete(k)
        }
        try {
          const ok = await this._patchNow(messageId, entry.card)
          for (const w of entry.waiters) w.resolve(ok)
        } catch (err) {
          for (const w of entry.waiters) w.reject(err)
        }
      }, wait)
    })
  }

  async _patchNow(messageId, card) {
    for (let attempt = 0; ; attempt++) {
      let res
      try {
        res = await withTimeout(
          this.client.im.v1.message.patch({
            path: { message_id: messageId },
            data: { content: JSON.stringify(card) },
          }),
          'patch',
        )
      } catch (err) {
        const code = err?.response?.data?.code
        if (RATE_LIMIT_CODES.has(code) && attempt < 2) {
          await new Promise((r) => setTimeout(r, (this.patchMinIntervalMs || 500) * (attempt + 1)))
          continue
        }
        throw err
      }
      if (res?.code !== 0 && res?.code !== undefined) {
        if (RATE_LIMIT_CODES.has(res.code) && attempt < 2) {
          await new Promise((r) => setTimeout(r, (this.patchMinIntervalMs || 500) * (attempt + 1)))
          continue
        }
        throw new Error(`更新卡片失败 code=${res.code} msg=${res.msg}`)
      }
      return true
    }
  }

  async sendText(chatId, text, { replyTo = null, ...options } = {}) {
    return this._send(chatId, 'text', JSON.stringify({ text }), replyTo, options)
  }

  async sendDirectText(openId, text, options = {}) {
    return this._send(openId, 'text', JSON.stringify({ text }), null, { ...options, receiveIdType: 'open_id' })
  }

  async sendDirectCard(openId, card, options = {}) {
    return this._send(openId, 'interactive', JSON.stringify(card), null, { ...options, receiveIdType: 'open_id' })
  }

  _setWs(state, error = null) {
    const changed = this.wsState !== state
    this.wsState = state
    this.wsError = error
    if (changed) {
      try {
        this.onState?.(state)
      } catch {
        /* 通知失败不影响连接 */
      }
    }
  }

  /** @returns {{connected:boolean, state:string, error:object|null, lastEventAt:number|null}} */
  status() {
    return {
      connected: this.wsState === 'connected',
      state: this.wsState,
      error: this.wsError,
      lastEventAt: this.lastEventAt || null,
    }
  }

  /** 调飞书 REST：HTTP 4xx 时 SDK 抛 axios 错误，这里统一还原成响应体，调用方只看 code */
  async api(opts) {
    try {
      return await withTimeout(this.client.request(opts), opts.url)
    } catch (err) {
      const data = err?.response?.data
      if (data && typeof data === 'object' && data.code !== undefined) return data
      throw err
    }
  }

  /** 机器人所在的群（分页取完，最多 10 页） */
  async listChats() {
    const out = []
    let pageToken = ''
    for (let page = 0; page < 10; page++) {
      const res = await this.api({
        method: 'GET',
        url: '/open-apis/im/v1/chats',
        params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      })
      if (res?.code !== 0) throw Object.assign(new Error(`读取群列表失败 code=${res?.code} msg=${res?.msg}`), { code: 'feishu_api_error', feishuCode: res?.code })
      for (const c of res.data?.items || []) {
        out.push({
          chatId: c.chat_id,
          name: c.name || '',
          avatar: c.avatar || null,
          memberCount: null,
          joinedAt: null,
        })
      }
      pageToken = res.data?.page_token || ''
      if (!res.data?.has_more || !pageToken) break
    }
    return out
  }

  /**
   * 群成员（人员选择器数据源）。机器人不在群里或群已解散返回 null，
   * 路由据此回 404 chat_not_found。
   */
  async listChatMembers(chatId) {
    const out = []
    let pageToken = ''
    for (let page = 0; page < 20; page++) {
      const res = await this.api({
        method: 'GET',
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`,
        timeout: 3000,
        params: { member_id_type: 'open_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      })
      if (res?.code !== 0) {
        // 230002 机器人不在群；232009 群已解散；232011 操作者不在群；232033 无权限查看
        if ([230002, 232009, 232011, 232033].includes(res?.code) || res?.code === 99991672) return null
        throw Object.assign(new Error(`读取群成员失败 code=${res?.code} msg=${res?.msg}`), { code: 'feishu_api_error', feishuCode: res?.code })
      }
      for (const m of res.data?.items || []) {
        if (!m?.member_id) continue
        out.push({ openId: m.member_id, name: m.name || '', avatar: null, isBot: false })
      }
      pageToken = res.data?.page_token || ''
      if (!res.data?.has_more || !pageToken) break
    }
    return out
  }

  /**
   * 群内机器人列表。飞书的用户桶不含机器人，机器人要走 /members/bots；
   * 这里只拿得到该应用视角下的 open_id 与名字，app_id 要等它发过消息才能解析。
   * 机器人不在群里返回 null。
   */
  async listChatBots(chatId) {
    const out = []
    let pageToken = ''
    for (let page = 0; page < 20; page++) {
      const res = await this.api({
        method: 'GET',
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`,
        timeout: 3000,
        params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      })
      if (res?.code !== 0) {
        if ([230002, 232009, 232011, 232033].includes(res?.code) || res?.code === 99991672) return null
        throw Object.assign(new Error(`读取群机器人失败 code=${res?.code} msg=${res?.msg}`), { code: 'feishu_api_error', feishuCode: res?.code })
      }
      for (const b of res.data?.items || []) {
        const openId = b?.bot_id || b?.member_id || ''
        if (!openId) continue
        out.push({ openId, name: b.bot_name || b.name || '', avatar: null })
      }
      pageToken = res.data?.page_token || ''
      if (!res.data?.has_more || !pageToken) break
    }
    return out
  }

  /** 查一条消息的发送者（机器人发送者给 app_id）。取不到返回 null */
  async fetchMessageSender(messageId) {
    const res = await this.api({ method: 'GET', url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}` })
    if (res?.code !== 0) return null
    const s = res.data?.items?.[0]?.sender
    return s ? { id: s.id || '', idType: s.id_type || '', senderType: normSenderType(s.sender_type) } : null
  }

  /**
   * 拉话题或主聊天流的最近消息，标准化成 {messageId, ts, sender:{id,name,isBot,appId}, kind, text}。
   * threadId 有值按话题取，否则按群取。接口失败返回空数组，近况是辅助信息，不阻塞主流程。
   */
  async fetchRecent({ chatId, threadId = null, limit = 20 } = {}) {
    if (!chatId && !threadId) return []
    const res = await this.api({
      method: 'GET',
      url: '/open-apis/im/v1/messages',
      params: {
        container_id_type: threadId ? 'thread' : 'chat',
        container_id: threadId || chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: Math.min(50, Math.max(1, limit)),
      },
    }).catch(() => null)
    if (res?.code !== 0) return []
    const out = []
    for (const it of res.data?.items || []) {
      if (it.deleted) continue
      // 事件里 mentions 是 {key, id:{open_id}, name}，接口里是 {key, id, id_type, name}，归一成事件形状
      const mentions = (it.mentions || []).map((x) => ({ key: x.key, name: x.name, id: { open_id: x.id_type === 'open_id' ? x.id : '', user_id: x.id_type === 'user_id' ? x.id : '' } }))
      const flat = flattenContent(it.msg_type, it.body?.content, mentions)
      if (!flat) continue
      const isApp = normSenderType(it.sender?.sender_type) === 'app'
      out.push({
        messageId: it.message_id,
        ts: Number(it.create_time) || 0,
        sender: { id: it.sender?.id || '', name: '', isBot: isApp, appId: isApp ? it.sender?.id || '' : '' },
        kind: flat.kind,
        text: flat.text,
      })
    }
    return out.reverse()
  }

  /**
   * 群里的 Pin 列表：[{messageId, createTime}]，按 Pin 的创建时间从新到旧。
   * 接手判定用它找默认接手人（§10.7）。这里不读发送者：列表接口不返回，要按
   * 消息 id 再查一次。分页取完，有界 5 页。
   */
  async listPins(chatId) {
    const out = []
    let pageToken = ''
    for (let page = 0; page < 5; page++) {
      const res = await this.api({
        method: 'GET',
        url: '/open-apis/im/v1/pins',
        params: { chat_id: chatId, page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
      })
      if (res?.code !== 0) {
        throw Object.assign(new Error(`读取群 Pin 失败 code=${res?.code} msg=${res?.msg}`), { code: 'feishu_api_error', feishuCode: res?.code })
      }
      for (const p of res.data?.items || []) {
        if (p?.message_id) out.push({ messageId: p.message_id, createTime: Number(p.create_time) || 0 })
      }
      pageToken = res.data?.page_token || ''
      if (!res.data?.has_more || !pageToken) break
    }
    return out.sort((a, b) => b.createTime - a.createTime)
  }

  /**
   * 重启后内存里的近况是空的：首次被 @ 时从接口补一次，每个上下文键只补一次。
   * 自己发的消息（发送者 app_id 等于本应用）不记，与事件路径同口径。
   */
  async backfillTopic(m, self) {
    const key = contextKeyOf(m)
    if (this.recentFetched.has(key)) return
    this.recentFetched.add(key)
    if (this.recentFetched.size > 512) this.recentFetched.delete(this.recentFetched.values().next().value)
    if (this.topicLog.snapshot(key, { excludeId: m.message_id, limit: 1 }).length) return
    const items = await this.fetchRecent({ chatId: m.chat_id, threadId: m.root_id ? m.thread_id || null : null, limit: 20 })
    if (m.root_id && !m.thread_id) return // 引用回复链没有 thread 容器可查，不拿主聊天流冒充
    for (const it of items) {
      if (it.sender.appId && it.sender.appId === this.cfg.appId) continue
      if (it.messageId === m.message_id) continue
      this.topicLog.push(key, {
        messageId: it.messageId,
        ts: it.ts || Date.now(),
        senderId: it.sender.id,
        senderType: it.sender.isBot ? 'app' : 'user',
        kind: it.kind,
        text: it.text,
      })
    }
    void self
  }

  async stop() {
    for (const e of this.patchQueue.values()) clearTimeout(e.timer)
    this.patchQueue.clear()
    this.wsState = 'disconnected'
    this.onState = null
    await this.ws?.close?.()
  }
}
