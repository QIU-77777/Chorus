import * as Lark from '@larksuiteoapi/node-sdk'
import { PROMPT_TEMPLATES, deepMerge } from './config.js'
import { TopicLog, contextKeyOf, flattenContent, renderTopicContext } from './topic-context.js'
import { render } from './template.js'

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
const sdkTimeoutMs = () => Number(process.env.OCB_SDK_TIMEOUT_MS) || 20_000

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
   *   memberId        写进标准化消息，handler 用它区分成员
   *   client / wsFactory   注入 SDK 客户端与长连接（离线测试用）
   *   patchMinIntervalMs   同一张卡片两次更新的最小间隔，期间的更新合并成最新一份
   */
  constructor(config, {
    onMessage, onCardAction, nameOf, backendType = '', logger = console,
    gate = null, gateAction = null, memberId = '', client = null, wsFactory = null,
    patchMinIntervalMs = 0, observe = null, onState = null,
  }) {
    /** 每条群/私聊事件在任何闸门之前先过一遍，用来认出同伴机器人（不改变放行结果） */
    this.observe = observe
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
    // prompt 前缀配置（src/config.js 的 prompt 段）：来源标注是每条消息都带的
    // 动态数据，协作规则这类静态说明走 once 模式，每个会话只带一次
    this.promptCfg = config.prompt || {}
    // 发给模型的文案模板。默认来自 prompts.json，按 always / once 分组，组内
    // 字典是互斥选项。测试与探针直接构造时 config 里没有 templates，这里兜底。
    // 深合并让实例只覆盖一个选项也能保留同组其余选项。
    this.tpl = deepMerge(PROMPT_TEMPLATES, config.prompt?.templates || {})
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
    /** 成员接口被拒过一次就不再试，免得每条消息都撞 403 */
    this.membersDenied = false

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
   * 配置里写了 feishu.botOpenId 就直接用，省掉一次网络请求（也方便接口取不到时兜底）。
   */
  async resolveSelf() {
    if (this.self) return this.self
    if (this.cfg.botOpenId) {
      this.self = { open_id: this.cfg.botOpenId, name: this.cfg.botName || '我' }
    } else {
      try {
        const res = await this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })
        const bot = res?.bot || res?.data?.bot || {}
        if (!bot.open_id) throw new Error('返回里没有 open_id')
        this.self = { open_id: bot.open_id, name: bot.app_name || '我' }
        this.log.info(`机器人身份: ${this.self.name} (${this.self.open_id})`)
      } catch (err) {
        // 拿不到就退化成「@ 了谁都算」，多机器人同群时会抢答，必须让用户看见
        this.self = { open_id: null, name: this.cfg.botName || '我' }
        this.log.warn(
          `拿不到机器人自身 open_id（${err.message}），已退化为「@ 到任何人都会响应」。` +
          '多机器人同群请把 feishu.botOpenId 写进配置，否则会互相抢答。',
        )
      }
    }
    return this.self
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

    if (!chatId || this.membersDenied) return ''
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
          const atMe = self?.open_id
            ? mentions.some((x) => x?.id?.open_id === self.open_id)
            : mentions.length > 0
          this.topicLog.push(contextKeyOf(m), {
            messageId: m.message_id,
            // 飞书 im.message.receive_v1 的 message.create_time 是**毫秒**级
            // 时间戳字符串（13 位）。buildPrefix 的 when 与 probe-msg 都直接
            // new Date(Number(...))，这里必须同口径。写成 *1000 会把毫秒再乘
            // 一千倍，近况行的 [HH:MM] 落到公元五万年——实测探针抓到的
            ts: Number(m.create_time) || Date.now(),
            senderId,
            senderType: normSenderType(data?.sender?.sender_type),
            kind: flat.kind,
            text: flat.text,
            atMe,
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

    if (isGroup && this.cfg.requireMention && !selfMention) {
      // 只在「@ 了别人」时记一行。纯聊天不记，否则多人群里每句话都刷日志。
      if (mentions.length > 0) {
        this.log.info(
          `[skip] @ 的不是我 names=${mentions.map((x) => x?.name).filter(Boolean).join(',')} msg=${m.message_id}`,
        )
      }
      return
    }

    // 放行闸门（谁能派活、机器人互通）。放在「暂不支持」提示之前：
    // 不被放行的人发图片，也不该收到机器人的任何回复
    if (this.gate) {
      const senderId = data?.sender?.sender_id?.open_id || data?.sender?.sender_id?.user_id || ''
      const pass = await this.gate({
        m, data, self, mentions, selfMention, isGroup,
        userId: senderId,
        isBot: normSenderType(data?.sender?.sender_type) === 'app',
      })
      if (!pass) return
    }

    if (m.message_type !== 'text') {
      const replyTo = isGroup ? m.root_id || m.message_id : null
      await this.sendText(m.chat_id, `暂不支持 ${m.message_type} 类型消息，请发送文本。`, { replyTo })
      return
    }

    let raw = ''
    try {
      raw = JSON.parse(m.content || '{}').text || ''
    } catch {
      raw = ''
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
    if (!text) return

    // 命令判定文本：先在原文里剥掉开头的 @ 占位符（@_user_N），再还原剩余的 @。
    // 不能在还原成名字之后再剥：机器人名带空格（如「Alice Bot」）时，按空白切分会把名字剥一半，
    // 「@Alice Bot /help」就认不出命令
    let cmdRaw = raw.trim()
    for (let prev = ''; prev !== cmdRaw; ) {
      prev = cmdRaw
      const lead = mentions.find((mt) => mt?.key && cmdRaw.startsWith(mt.key))
      if (lead) cmdRaw = cmdRaw.slice(lead.key.length).trimStart()
    }
    let cmdText = cmdRaw
    for (const mt of mentions) {
      if (!mt?.key) continue
      cmdText = cmdText.split(mt.key).join(`@${mt.name || '某人'}`)
    }
    cmdText = cmdText.trim().replace(/^(@\S+\s+)+/, '')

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

    const userId = data?.sender?.sender_id?.open_id || data?.sender?.sender_id?.user_id || ''
    const isBot = normSenderType(data?.sender?.sender_type) === 'app'

    /**
     * 给模型拼前缀。
     *
     * 以前只发正文，模型看到的就是一句光秃秃的中文，于是它得靠 `ls` / 读仓库
     * 反推「我在哪儿、谁在跟我说话」—— 实测一次打招呼花了 9 分 12 秒、48 步。
     * 名字只来自配置里的 feishu.names（人工声明）或群成员接口，攒不到就只给
     * id —— id 必须完整，截断了就 @ 不回去。
     *
     * 四行：来源标注（在哪、谁说的）→ 协作 id → 身份 → 可@的同伴，最后拼配置里
     * 的 always 前缀。拼装在 buildPrefix 里，纯函数，测试直接喂事件字段。
     */
    const chatName = isGroup ? await this.resolveChatName(m.chat_id) : ''
    const nick = (await this.resolveSenderName(m.chat_id, userId)) || ''
    // 配置里的 prompt 前缀，按模式分两路。always 的（含用户自定义）并进本条
    // 消息的前缀；once 的（协作规则）单独交给上层——它只在该会话的第一条消息
    // 拼，之后靠上下文记住，每轮重复只是白烧 token
    const { always, once } = this.prefixTexts(isGroup)
    const originBlock = this.buildPrefix({ m, self, userId, isBot, chatName, nick, always })
    // 话题近况：群消息被 @ 唤醒时带上盲区原文（本条自身排除，它就是 prompt）。
    // 拆出 header / lines / count：plain 要拼成一块字符串，xml 要单独的原文行
    if (isGroup && this.topicContextOn()) await this.backfillTopic(m, self).catch(() => {})
    const tcp = isGroup ? this.topicContextParts(m) : { header: '', lines: '', count: 0 }
    const topicContext = tcp.lines ? `${tcp.header}\n${tcp.lines}` : ''
    // origin / oncePrefix / topicContext 三个字段两种模式都照旧生成：它们是
    // msg 的稳定契约（排队快照、命令分流、既有测试都靠它们）。xml 只是额外
    // 带一份结构化 layout，由 runPrompt 决定最终用哪套拼 body。
    const layout = this.promptLayout() === 'xml'
      ? {
          mode: 'xml',
          xml: this.tpl.layout.xml,
          parts: this.buildLayoutParts({
            m, self, userId, isBot, chatName, nick,
            rules: [always, once].filter(Boolean).join('\n'),
            topicLines: tcp.lines,
            topicCount: tcp.count,
          }),
        }
      : null

    await this.onMessage({
      memberId: this.memberId,
      workspace: 'feishu',
      // 标准化发送者与「@ 的是我」：handler 只认这两个字段，不碰飞书事件结构
      sender: { id: userId, name: nick, isBot },
      mentionedMe: Boolean(selfMention),
      chatName,
      chatId: m.chat_id,
      key,
      rootId,
      threadId,
      isGroup,
      userId,
      isBot,
      origin: originBlock,
      oncePrefix: once,
      topicContext,
      layout,
      text,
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
   * 把配置里的 prompt 前缀按模式分成两堆。
   *
   * always：每条消息都拼，静态文本并进来源标注那段。
   * once：每个会话的第一条消息拼一次，由上层决定要不要拼。
   *
   * id 为 rules 的条目：text 留空用 templates.once.rules（prompts.json），
   * 填写则用你的版本。只在群里拼，私聊没有同伴。删掉条目即关闭该前缀。
   */
  /**
   * 话题近况的开关与限额。默认开：这是「话题内失忆」的直接补法，关掉的人
   * 自己知道为什么。条数 / 字数都留了配置口。
   */
  topicContextOn() {
    return this.behaviorCfg.topicContext !== false
  }

  /**
   * body 结构开关：xml = 三段 XML 键值，plain = 旧的方括号线性拼装。
   * 只认这两个值；写错配置按 xml 处理，不静默退回旧行为。
   */
  promptLayout() {
    return this.behaviorCfg.promptLayout === 'plain' ? 'plain' : 'xml'
  }

  /**
   * 话题近况拆成 header / lines / count：plain 要「头 + 行」一整块字符串，
   * xml 要单独的原文行与条数去填「话题近况」键。快照是纯读，一次算完共用。
   */
  topicContextParts(m) {
    const empty = { header: '', lines: '', count: 0 }
    if (!this.topicContextOn()) return empty
    const limit = Number(this.behaviorCfg.topicContextMessages) || 20
    const maxChars = Number(this.behaviorCfg.topicContextChars) || 2500
    const items = this.topicLog.snapshot(contextKeyOf(m), { excludeId: m.message_id, limit })
    if (!items.length) return empty
    const { text, count } = renderTopicContext(items, (id) => this.nameOf?.(id) || '', { maxChars })
    if (!text) return empty
    return { header: render(this.tpl.always.topicContext, { n: count }), lines: text, count }
  }

  /** 兼容旧调用：拼成 plain 模式要的「头 + 行」一块 */
  buildTopicContext(m) {
    const { header, lines } = this.topicContextParts(m)
    return lines ? `${header}\n${lines}` : ''
  }

  prefixTexts(isGroup) {
    const list = this.promptCfg?.prefixes || []
    let always = ''
    let once = ''
    const append = (bucket, text) => {
      if (bucket) bucket += '\n'
      return bucket + text
    }
    for (const p of list) {
      if (!p || typeof p !== 'object') continue
      let text
      if (p.id === 'rules') {
        if (!isGroup) continue // 协作规则只在群里有意义
        text = p.text || this.tpl.once.rules
      } else {
        text = p.text
      }
      if (!text) continue
      if (p.mode === 'once') once = append(once, text)
      else always = append(always, text)
    }
    return { always, once }
  }

  /**
   * 把一条消息的事实算成一组变量：来源标注、协作 id、身份、可@的同伴。
   * plain 与 xml 两套布局共用同一份事实，避免「方括号版本说在话题内、
   * XML 版本说在主聊天流」这类分叉。
   *
   * 为什么把 id 全给出来：飞书里 agent 之间的每一次互动都要落到具体的
   * chat / thread / message 上——@ 唤醒别人要 chat_id，拉话题历史要
   * thread_id，回话题里发言要 root 消息 id，精确回复本条要 msg id。这些 id
   * 事件里全都有，以前只往下传了一个 thread，于是每次协作都得先去
   * logs/bridge.log 里翻剩下的（真实事故：回复话题前满仓库找 root 消息 id）。
   *
   * 纯函数、不碰网络：测试直接喂事件字段（scripts/test-prompt-ids.mjs）。
   */
  prefixVars({ m, self, userId = '', isBot = false, chatName = '', nick = '' }) {
    const a = this.tpl.always
    const isGroup = m.chat_type === 'group'
    const sender = nick
      ? render(a.sender.named, { name: nick, id: userId })
      : userId
        ? render(a.sender.idOnly, { id: userId })
        : a.sender.unknown
    // 可@的同伴：来源只有配置里的 feishu.names。open_id 按应用隔离——我眼里
    // Lil_O 的 id 和 Lil_O 眼里自己的 id 不是同一个值，所以这里给的必须是
    // 「本应用视角」的那一个，也正是 @ 唤醒时要传的值。按 id 排自己；自身
    // open_id 没拿到时（bot/v3/info 失败且没配 botOpenId）退一级按名字排，
    // 否则名单里会有自己，@ 自己会直接起循环
    const peers = Object.entries(this.cfg.names || {})
      .filter(([id, name]) => id && id !== self?.open_id && name !== self?.name)
      .map(([id, name]) => `${name || '?'}=${id}`)
      .join(' · ')
    // 在可@名单之后补一句使用规矩：智体之间靠 mention 通信，回一条话不等于
    // 要 @ 对方；这句话缺了，两边容易互相唤醒到停不下来
    const peersHint = peers ? (a.peers.hint || '') : ''
    // 变量一次备齐，每个模板自己取所需：实例覆盖了某个模板时，不会因为
    // 「代码只给那一版传了变量」而渲染出空占位符
    const vars = {
      name: chatName,
      chat: m.chat_id || '',
      thread: m.thread_id || '',
      root: m.root_id || '',
      msg: m.message_id || '',
      self: self?.open_id || '未知',
      peers,
      peersHint,
      sender,
      senderType: isBot ? a.senderType.bot : a.senderType.user,
      when: new Date(Number(m.create_time) || Date.now()).toLocaleString('zh-CN', { hour12: false }),
    }
    const where = isGroup
      ? chatName
        ? render(a.where.groupNamed, vars)
        : a.where.groupFallback
      : a.where.private
    // 会话 id 是溯源主键：只有真话题消息才带 thread_id。root_id 在任何回复
    // 场景都会返回——主聊天流里一句普通的引用回复也带 root_id（指向被引用的
    // 那条），拿它当「在话题里」的判据会把主聊天流的回复误标成话题内，thread
    // 一行还会拿到 om_ 消息 id，模型照着跑 msg thread-messages 必然失败。所以
    // 位置与 id 的判定一律看 thread_id；id 本身在下面的 ids 行
    const inThread = isGroup && Boolean(m.thread_id)
    vars.where = where
    vars.scope = isGroup ? render(inThread ? a.scope.thread : a.scope.main, vars) : ''
    return { a, isGroup, inThread, peers, vars }
  }

  /** plain 布局：来源标注 + 协作 id + 身份 + 可@的同伴 + 自定义前缀 */
  buildPrefix({ m, self, userId = '', isBot = false, chatName = '', nick = '', always = '' }) {
    const { a, isGroup, inThread, peers, vars } = this.prefixVars({ m, self, userId, isBot, chatName, nick })
    const origin = isGroup ? render(a.origin.group, vars) : render(a.origin.private, vars)
    const ids = isGroup
      ? inThread
        ? render(a.ids.thread, vars)
        : render(a.ids.main, vars)
      : render(a.ids.private, vars)
    // 私聊里没有群可 @，同伴行是死信息，不拼
    const peersLine = isGroup && peers ? render(a.peers.list, vars) : a.peers.empty || ''
    const peersRule = isGroup && peers ? (a.peers.hint || '') : ''
    // 身份行：告诉模型「你是谁」。两个后端都注入了本实例凭证，只是注入点
    // 不同（pi 起子进程时、opencode 起 serve 时），文案按后端选一句；
    // opencode 那句额外提醒「serve 若不是由桥接脚本启动则未注入」。
    // 修的就是「Lil_P 的代理发出的问候以 Lil_O 的应用到达群里」那次事故
    const identity = this.identityLine(self)

    return [origin, ids, identity, peersLine, peersRule, always].filter(Boolean).join('\n')
  }

  /**
   * xml 布局要填的字段。所有文案仍在 prompts.json：where / scope / sender /
   * senderType 复用 always 组的模板值，身份句用 layout.xml.identityLine，
   * 这里只做取值和分隔符转换，不写任何发给模型的句子。
   *
   * rules = 配置里的 always + once 前缀，一并放进 <profile>：它们本来就是
   * 静态说明，首条发过之后靠会话历史记住，与 once 的省 token 契约一致。
   */
  buildLayoutParts({ m, self, userId = '', isBot = false, chatName = '', nick = '', rules = '', topicLines = '', topicCount = 0 }) {
    const { isGroup, inThread, peers, vars } = this.prefixVars({ m, self, userId, isBot, chatName, nick })
    const { who, app, key } = this.identityParts(self)
    return {
      ...vars,
      isGroup,
      inThread,
      peers: isGroup && peers ? peers.split(' · ').join('，') : '',
      who,
      app,
      identityKey: key,
      rules,
      topicLines,
      topicCount,
    }
  }

  /** 身份文案的变量：两个后端注入点不同，文案按后端选一句 */
  identityParts(self) {
    const a = this.tpl.always
    return {
      who: self?.name || this.cfg.botName || '',
      app: this.cfg.appId ? render(a.identityApp, { appId: this.cfg.appId }) : '',
      // acp：成员子进程的环境由守护进程按成员注入飞书凭证，文案与 pi 一致
      key: this.backendType === 'pi' || this.backendType === 'acp' ? 'pi' : this.backendType === 'oar' ? 'oar' : 'opencode',
    }
  }

  /**
   * 身份声明行（plain 用）：本机器人是谁、飞书应用是哪个、飞书 CLI 的身份
   * 从哪来。拿不到名字时返回空串（不加行），老行为不变。
   * xml 用的是 layout.xml.identityLine，不带方括号。
   */
  identityLine(self) {
    const { who, app, key } = this.identityParts(self)
    if (!who) return ''
    return render(this.tpl.always.identityLine[key], { who, app })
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
  async _send(chatId, msgType, content, replyTo, { uuid, requireMessageId = false, attemptedAt } = {}) {
    const send = () => replyTo
      ? this.client.im.v1.message.reply({ path: { message_id: replyTo }, data: { msg_type: msgType, content, reply_in_thread: true, ...(uuid ? { uuid } : {}) } })
      : this.client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chatId, msg_type: msgType, content, ...(uuid ? { uuid } : {}) } })
    const res = await this._taskRequest(send, replyTo ? 'reply' : 'create', {
      retry: Boolean(uuid), attemptedAt,
      validate: (r) => !requireMessageId || (typeof r?.data?.message_id === 'string' && Boolean(r.data.message_id.trim())),
    })
    return res?.data?.message_id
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

  async setTaskStatus(messageId, status) {
    const emoji = { accepted: 'Get', done: 'DONE', failed: 'CrossMark' }[status]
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
    const emoji = { accepted: 'Get', done: 'DONE', failed: 'CrossMark' }[status]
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
        atMe: Boolean(this.self?.open_id && mentions.some((x) => x.id.open_id === this.self.open_id)),
      })
    }
    return out.reverse()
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
        atMe: it.atMe,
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
