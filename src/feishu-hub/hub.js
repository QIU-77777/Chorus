/**
 * FeishuHub：Workspace（见 workspace.js）的飞书实现。契约见 docs/product/contract.md §6.3。
 *
 * 一个守护进程里每个智体一条独立长连接。智体之间互不共享任何状态：
 * 各自的 SDK 客户端、话题近况缓冲、同伴通讯录、身份缓存、放行闸门。
 *
 * @typedef {object} HubHandlers  由 Bridge（T1 的 agent.createBridge）提供
 * @property {(msg:import('./workspace.js').WorkspaceMessage) => Promise<void>} onMessage
 * @property {(a:import('./workspace.js').CardAction) => Promise<object|void>} onCardAction
 *
 * @typedef {object} HubStatus
 * @property {boolean} connected
 * @property {'disconnected'|'connecting'|'connected'|'error'} state
 * @property {{code:string, message:string}|null} error
 * @property {number|null} [lastEventAt]  最近一次收到飞书事件的时间（毫秒）
 *
 * @typedef {object} FeishuHub
 * @property {(member:import('../daemon/member-schema.js').Member, handlers:HubHandlers) => Promise<void>} connect
 *   为成员建立独立长连接；消息闸门（access、bots、@我、去重）在 hub 内完成。重复 connect 先断开旧连接。
 * @property {(memberId:string) => Promise<void>} disconnect  幂等
 * @property {(memberId:string) => import('./workspace.js').WorkspaceTransport} transport  connect 之前即可取，发送时才建立 REST 客户端
 * @property {(memberId:string) => HubStatus} status
 * @property {(memberId:string) => Promise<{chatId:string, name:string, avatar:string|null, memberCount:number|null}[]>} listChats
 * @property {(memberId:string, chatId:string) => Promise<{users:object[], bots:object[]}>} listChatMembers
 *   机器人不在该群时抛 ApiError(404, 'chat_not_found')
 * @property {(memberId:string) => object[]} botCandidates  Bot 候选：本机智体与已识别的外部智体
 */
import { join } from 'node:path'
import { FeishuTransport, normSenderType } from '../feishu.js'
import { contextKeyOf } from '../topic-context.js'
import { DEFAULTS } from '../config.js'
import * as cards from '../cards.js'
import { ApiError } from '../daemon/api-error.js'
import { PeerBook } from './peers.js'
import { BotIdBook } from './bot-ids.js'
import { ExternalBotBook } from './external-bots.js'
import { HandoffArbiter } from './handoff.js'
import { decide } from './gate.js'
import { resolveMentionText } from '../mention-resolution.js'

/** 卡片更新节流：飞书对单条消息的更新有频率限制 */
const PATCH_MIN_INTERVAL_MS = 1000

/**
 * 接手判定要读的飞书数据：群 Pin 列表、每条 Pin 消息的发送者、这个 Bot 还在不在群里。
 * 缓存与裁决在 HandoffArbiter 那边，这里只负责按本成员的身份取数。
 */
function handoffReader(entry) {
  return {
    listPins: (chatId) => entry.conn.listPins(chatId),
    fetchSender: (messageId) => entry.conn.fetchMessageSender(messageId),
    /**
     * 冷启动回填用：按话题拉最近消息，返回最后一条 Bot 发言的 app_id。
     * 只在裁决器内存表为空时才会被调用（守护进程刚启动），读失败返回空串。
     */
    lastBotInThread: async ({ chatId, threadId }) => {
      const list = await entry.conn.fetchRecent({ chatId, threadId, limit: 20 })
      for (let i = list.length - 1; i >= 0; i--) {
        const sender = list[i]?.sender
        if (sender?.isBot && sender.appId) return sender.appId
      }
      return ''
    },
    isBotInChat: async (chatId, appId) => {
      const bots = await entry.conn.listChatBots(chatId)
      // 机器人不在群、群已解散：发送者已经不在群里了
      if (!bots) return false
      if (bots.some((b) => entry.botIds.appIdOf(b.openId) === appId)) return true
      // 群机器人列表只给本应用视角的 open_id，还认不出的那些不能判成「已经不在群里」
      return bots.some((b) => !entry.botIds.appIdOf(b.openId))
    },
  }
}

/**
 * @param {import('../daemon/context.js').DaemonContext} ctx
 * @param {{patchMinIntervalMs?:number, clientFactory?:Function, wsFactory?:Function}} [deps] 测试注入
 * @returns {FeishuHub & {inspect(memberId:string):object|null}}
 */
export function createFeishuHub(ctx, deps = {}) {
  /**
   * 未 @ 接手的裁决器：全守护进程共用一份。同一个群里本机每个 Bot 都有自己的
   * 长连接，开了 im:message.group_msg 的会各自收到同一条消息，必须由同一个裁决器
   * 按 message_id 只算一次，否则一条消息会被几个 Bot 同时抢答（§10.7）。
   */
  const arbiter = deps.handoff || new HandoffArbiter({ logger: ctx.logger })
  /** @type {Map<string, {conn:FeishuTransport, peers:PeerBook, externalBots:ExternalBotBook, handlers:HubHandlers|null, logged:Set<string>, connectError:object|null, started:boolean}>} */
  const entries = new Map()
  /** 并发的 ensure 合并成一次，避免同一成员建出两个连接对象 */
  const pending = new Map()
  /** 最近一次连接失败的原因：条目已回收，页面仍要能看到错误 */
  const lastErrors = new Map()
  /** 名单注入与 mention 解析共用缓存；应用换绑后不复用旧连接的数据。 */
  const mentionChats = new Map()
  const MENTION_CHAT_CACHE_MS = deps.mentionChatCacheMs ?? 60_000
  const MENTION_CHAT_STALE_MS = 5 * 60_000
  const MENTION_REFRESH_INTERVAL_MS = 5000

  const log = (id) => ({
    info: (m) => ctx.logger.info(`[飞书 ${id}] ${m}`),
    warn: (m) => ctx.logger.warn(`[飞书 ${id}] ${m}`),
    error: (m) => ctx.logger.error(`[飞书 ${id}] ${m}`),
  })

  function liveMember(id) {
    const m = ctx.members.get(id)
    if (!m) throw new ApiError(404, 'member_not_found', `成员不存在：${id}`)
    return m
  }

  /** 本机成员的 app_id：同伴通讯录里只有 memberId，接手判定要按 app_id 记发言者 */
  function appIdOfPeer(memberId) {
    return memberId ? ctx.members.get(memberId)?.feishu?.appId || '' : ''
  }

  /**
   * 显示名解析，发送者标注与话题近况共用：
   *   1. 同伴通讯录 / 身份缓存按 open_id 查（本机同伴与群里认过的 Bot）；
   *   2. `cli_` 前缀的 app_id（重启回填的机器人行只有它）：本机成员按 appId 对
   *      botName，外部 Bot 反查身份缓存；
   *   3. 都没有返回空串，调用方退回显示 id。
   */
  function resolveName(entry, id) {
    if (!id) return ''
    const known = entry.peers.get(id)?.name || entry.botIds.nameOf(id)
    if (known) return known
    if (id.startsWith('cli_')) {
      const local = ctx.members.list().find((mem) => mem.feishu?.appId === id)
      if (local) return local.feishu?.botName || local.name
      return entry.botIds.nameOfApp(id)
    }
    return ''
  }

  /** 本智体视角下可 @ 的本地同伴：冷启动用合成 key */
  function peerNames(id, peers) {
    const out = {}
    for (const o of ctx.members.list()) {
      if (o.id === id || !o.feishu?.appId) continue
      const openId = peers.idOf(o.id) || `member:${o.id}`
      out[openId] = o.feishu?.botName || o.name
    }
    return out
  }

  function mentionTargets(entry, chatId, bots, members) {
    const targets = []
    if (bots) {
      // 群机器人名单直接提供当前应用视角下的 name/open_id，本机与外部 Bot 同规则。
      for (const bot of bots) {
        if (!bot.openId || !bot.name) continue
        entry.botIds.rememberName(bot.openId, bot.name)
        targets.push({ name: bot.name, openId: bot.openId })
      }
    } else {
      // 接口不可用时只使用已经在当前群确认过的映射；旧数据没有 chatId 时不猜群范围。
      for (const openId of entry.peers.idsInChat(chatId)) {
        const peer = entry.peers.get(openId)
        if (peer?.name) targets.push({ name: peer.name, openId })
      }
    }
    for (const member of members || []) {
      if (member.openId && member.name) targets.push({ name: member.name, openId: member.openId })
    }
    return targets
  }

  function clearMentionChats(id) {
    for (const key of mentionChats.keys()) if (key.startsWith(`${id}:`)) mentionChats.delete(key)
  }

  async function readChatList(id, entry, chatId, kind, refresh = false) {
    const key = `${id}:${chatId}`
    const now = Date.now()
    let cached = mentionChats.get(key)
    if (!cached || cached.entry !== entry) {
      const list = () => ({ at: null, refreshAt: null, successAt: null, value: null, pending: null })
      cached = { entry, bots: list(), members: list() }
      mentionChats.set(key, cached)
      if (mentionChats.size > 500) mentionChats.delete(mentionChats.keys().next().value)
    }
    // Bot 与成员各自缓存、合并请求，Bot 名单注入无需等待成员接口。
    const slot = cached[kind]
    if (slot.pending) return { value: await slot.pending, refreshed: true }
    if (slot.successAt !== null && now - slot.successAt > MENTION_CHAT_STALE_MS) slot.value = null
    const fresh = slot.at !== null && now - slot.at < MENTION_CHAT_CACHE_MS
    const limited = refresh && slot.refreshAt !== null && now - slot.refreshAt < MENTION_REFRESH_INTERVAL_MS
    if ((fresh && !refresh) || limited) return { value: slot.value, refreshed: false }
    if (refresh) slot.refreshAt = now
    slot.at = now
    const request = kind === 'bots' ? entry.conn.listChatBots(chatId) : entry.conn.listChatMembers(chatId)
    const pending = request.catch((err) => {
      const label = kind === 'bots' ? 'bot' : 'member'
      log(id).warn(`[warn] mention_${label}_list_failed chat=${chatId}: ${err.message}`)
      return null
    }).then((list) => {
      const at = Date.now()
      if (list !== null) {
        slot.successAt = at
        slot.value = list
      } else if (slot.successAt === null || at - slot.successAt > MENTION_CHAT_STALE_MS) {
        slot.value = null
      }
      return slot.value
    })
    slot.pending = pending
    try {
      return { value: await pending, refreshed: true }
    } finally {
      if (slot.pending === pending) slot.pending = null
    }
  }

  async function readChatNames(id, entry, chatId, { refreshBots = false, refreshMembers = false } = {}) {
    const [bots, members] = await Promise.all([
      readChatList(id, entry, chatId, 'bots', refreshBots),
      readChatList(id, entry, chatId, 'members', refreshMembers),
    ])
    return {
      value: { bots: bots.value, members: members.value },
      botsRefreshed: bots.refreshed,
      membersRefreshed: members.refreshed,
      refreshed: bots.refreshed && members.refreshed,
    }
  }

  async function peersInChat(id, entry, chatId, self) {
    const { value: bots } = await readChatList(id, entry, chatId, 'bots')
    if (entry.appId !== ctx.members.get(id)?.feishu?.appId) return '（名单暂不可用）'
    if (bots !== null) {
      for (const bot of bots) if (bot.openId && bot.name) entry.botIds.rememberName(bot.openId, bot.name)
      const own = bots.find((bot) => bot.openId === self?.open_id)
      if (own?.name) {
        self.name = own.name
        const member = ctx.members.get(id)
        if (member.feishu.botName !== own.name) {
          try {
            ctx.members.update(id, { feishu: { botName: own.name } })
          } catch (err) {
            log(id).warn(`保存机器人名字失败：${err.message}`)
          }
        }
      }
      return [...new Set(bots.filter((bot) => bot.openId !== self?.open_id && bot.name).map((bot) => bot.name))].sort().join('，') || '[]'
    }
    const names = entry.peers.idsInChat(chatId).map((openId) => entry.peers.get(openId)?.name).filter(Boolean)
    return [...new Set(names)].sort().join('，') || '（名单暂不可用）'
  }

  async function resolveMentions(id, chatId, text) {
    if (!String(text || '').includes('@')) return text
    const entry = await ensure(id)
    let lookup = await readChatNames(id, entry, chatId)
    if (entry.appId !== ctx.members.get(id)?.feishu?.appId) return text
    let warnings = []
    const resolve = () => resolveMentionText(text, mentionTargets(entry, chatId, lookup.value.bots, lookup.value.members), (warning) => warnings.push(warning))
    let result = resolve()
    // 改名可能发生在缓存有效期内；只重查未匹配名字，代码示例与同名歧义不触发查询。
    if (!lookup.refreshed && warnings.some((warning) => warning.reason === 'unknown_mention')) {
      lookup = await readChatNames(id, entry, chatId, {
        refreshBots: !lookup.botsRefreshed,
        refreshMembers: !lookup.membersRefreshed,
      })
      if (entry.appId !== ctx.members.get(id)?.feishu?.appId) return text
      warnings = []
      result = resolve()
    }
    const me = ctx.members.get(id)
    for (const warning of warnings) {
      log(id).warn(`[warn] ${warning.reason} bot=${me?.feishu?.botName || me?.name || id} member=${id} chat=${chatId} name=${warning.name}`)
    }
    return result
  }

  async function build(id) {
    const member = liveMember(id)
    const secret = await ctx.platform.secrets.get(member.feishu.appSecretRef)
    if (!secret) {
      throw Object.assign(new Error('找不到这个成员的飞书 appSecret，请在成员详情里重新填写'), { code: 'secret_missing' })
    }
    const peers = new PeerBook({ file: join(ctx.layout.memberDir(id), 'peers.json') })
    const externalBots = new ExternalBotBook({ file: join(ctx.layout.memberDir(id), 'external-bots.json') })
    const botIds = new BotIdBook({ file: join(ctx.layout.memberDir(id), 'bot-ids.json') })
    const logger = log(id)
    const entry = { conn: null, peers, externalBots, botIds, appId: member.feishu.appId, handlers: null, logged: new Set(), started: false }

    // 热生效字段用 getter 现读 member.json 的内存副本；appId/secret/domain 变化走重启
    const feishu = {
      appId: member.feishu.appId,
      appSecret: secret,
      domain: member.feishu.domain,
      // 群里一律要 @ 我才响应：@ 到别人的消息与我无关
      requireMention: true,
      get botOpenId() {
        return ctx.members.get(id)?.feishu?.botOpenId || ''
      },
      get botName() {
        return ctx.members.get(id)?.feishu?.botName || ''
      },
      get names() {
        return peerNames(id, peers)
      },
    }
    const config = { feishu, behavior: DEFAULTS.behavior }

    const gate = async (p) => {
      const m = ctx.members.get(id)
      if (!m) return false
      let peer = null
      let senderAppId = ''
      if (p.isBot && p.isGroup) {
        // 身份缓存仍供接手判定与 Bot 候选使用，但不参与 Bot 唤醒门禁。
        senderAppId = botIds.appIdOf(p.userId)
        peer = peers.get(p.userId)
        if (!peer && !senderAppId) {
          let s = null
          let failed = false
          try {
            s = await entry.conn.fetchMessageSender(p.m.message_id)
          } catch {
            failed = true
          }
          if (failed) {
            logger.warn(`[warn] sender_lookup_failed sender=${p.userId} msg=${p.m.message_id}`)
          } else if (s?.idType === 'app_id' && String(s.id).startsWith('cli_')) {
            senderAppId = s.id
            botIds.learn(p.userId, senderAppId)
          }
        }
        // 认出了 app_id 就是「这个话题最后一次发言的 Bot」的一次记录（§10.7）
        if (senderAppId) arbiter.noteSpeaker({ chatId: p.m.chat_id, threadKey: contextKeyOf(p.m), appId: senderAppId })
        const other = senderAppId ? ctx.members.list().find((x) => x.id !== id && x.feishu?.appId === senderAppId) : null
        if (other) {
          peers.learn(p.userId, other.id, other.feishu?.botName || other.name, p.m.chat_id)
          peer = { memberId: other.id, appId: senderAppId }
        } else if (senderAppId) {
          // 认不出是本机智体的，登记为外部 Bot，名字从身份缓存里取
          entry.externalBots.learn(senderAppId, botIds.nameOf(p.userId))
        }
      }
      const verdict = decide({ feishu: m.feishu, userId: p.userId, selfOpenId: p.self?.open_id || null, isBot: p.isBot, isGroup: p.isGroup })
      if (verdict.allow) {
        // 默认互通之后，谁在唤醒它必须看得见
        if (p.isBot) logger.info(`[allow] ${verdict.reason} app=${senderAppId || '?'} msg=${p.m.message_id}`)
      } else if (verdict.reason !== 'self') {
        // 每个发送者每种原因只记一次，防止群里刷屏时日志爆量；open_id 抄错是最常见的静默失败，必须看得见
        const k = `${p.userId}|${verdict.reason}`
        if (!entry.logged.has(k)) {
          entry.logged.add(k)
          logger.info(`[skip] ${verdict.reason} sender=${p.userId} msg=${p.m.message_id}`)
        }
      }
      return verdict.allow
    }
    const gateAction = async ({ userId }) => {
      const m = ctx.members.get(id)
      if (!m) return false
      return decide({ feishu: m.feishu, userId, selfOpenId: entry.conn?.self?.open_id || null, isBot: false, isGroup: true }).allow
    }
    const observe = ({ m, mentions, self, data }) => {
      // 群里的 Bot 发言一律记一笔：本话题最后一次发言的 Bot 是接手判定的第一顺位（§10.7）
      if (m?.chat_type === 'group' && normSenderType(data?.sender?.sender_type) === 'app') {
        const openId = data?.sender?.sender_id?.open_id || ''
        const appId = openId && openId === self?.open_id
          ? entry.appId
          : botIds.appIdOf(openId) || appIdOfPeer(peers.get(openId)?.memberId)
        if (appId) arbiter.noteSpeaker({ chatId: m.chat_id, threadKey: contextKeyOf(m), appId })
      }
      // 被 @ 的名字等于某个成员的机器人名，该 mention 的 id 就是它在我视角下的 open_id
      for (const x of mentions) {
        const openId = x?.id?.open_id
        if (!openId || openId === self?.open_id || !x.name) continue
        const other = ctx.members.list().find((o) => o.id !== id && (o.feishu?.botName === x.name || o.name === x.name))
        if (other) peers.learn(openId, other.id, other.feishu?.botName || other.name, m.chat_id)
      }
    }

    /** 一条消息里 @ 的是本机认得出的 Bot（同伴、已识别的外部智体）吗；认不出的 @ 按人处理 */
    const mentionsKnownBot = (mentions, self) => mentions.some((x) => {
      const openId = x?.id?.open_id
      if (!openId || openId === self?.open_id) return false
      if (peers.get(openId) || botIds.get(openId)) return true
      return ctx.members.list().some((o) => o.id !== id && o.feishu?.botOpenId === openId)
    })

    /**
     * 没 @ 我时该不该由我接手（§10.7）。四条适用条件逐条判：群消息（调用处保证）、
     * 发送者是用户、没 @ 任何一个认得出的 Bot、发送者在这个 Bot 的派活范围内。
     * 都通过之后再问裁决器「这条消息是不是轮到我」，选中别人时这里返回 false。
     *
     * 选中但不接的三种情况都不顺延：选中本机另一个成员、选中别的机器上的 Bot、
     * 选中的 Bot 没开 im:message.group_msg（它压根收不到这条消息，也就不会来问）。
     */
    const handoff = async ({ m, data, mentions, self, isBot, userId }) => {
      const mem = ctx.members.get(id)
      if (!mem || isBot) return false
      if (mentionsKnownBot(mentions || [], self)) return false
      const allowed = decide({
        feishu: mem.feishu, userId, selfOpenId: self?.open_id || null,
        isBot: false, isGroup: true, peer: null, senderAppId: '',
      }).allow
      if (!allowed) return false
      const threadKey = contextKeyOf(m)
      const chosen = await arbiter.choose({
        messageId: m.message_id, chatId: m.chat_id, threadKey,
        threadId: m.thread_id || null, reader: handoffReader(entry),
      })
      const isMe = Boolean(chosen.appId) && chosen.appId === mem.feishu?.appId
      // 诊断用：未 @ 时谁被选中、我是不是最后一个发言的 Bot。判定不接手时上游是静默丢弃的，
      // 没有这一行就没法解释「用户没 @ 我，我也没回」到底卡在哪一步
      logger.info(
        `[handoff] msg=${m.message_id} thread=${threadKey} source=${chosen.source || '-'} ` +
        `last=${arbiter.lastSpeaker({ chatId: m.chat_id, threadKey }) || '-'} ` +
        `chosen=${chosen.appId || '-'} me=${mem.feishu?.appId || '-'} take=${isMe}`,
      )
      return isMe
    }

    entry.conn = new FeishuTransport(config, {
      onMessage: (msg) => {
        if (!entry.handlers) throw new Error('成员尚未装配好，消息无法处理')
        let senderMemberId = null
        if (msg.isBot && msg.sender?.id) {
          const peer = peers.get(msg.sender.id)
          const appId = peer?.appId || botIds.appIdOf(msg.sender.id)
          senderMemberId = peer?.memberId || ctx.members.list().find((member) => member.id !== id && member.feishu?.appId === appId)?.id || null
        }
        return entry.handlers.onMessage({ ...msg, senderMemberId })
      },
      onCardAction: (a) => {
        if (!entry.handlers) throw new Error('成员尚未装配好，卡片回调无法处理')
        return entry.handlers.onCardAction(a)
      },
      nameOf: (id) => resolveName(entry, id),
      backendType: 'acp',
      logger,
      gate,
      gateAction,
      observe,
      handoff,
      // 本机 Bot 自己的发言也是「这个话题最后一次发言的 Bot」的一处来源
      onBotSpoke: ({ chatId, threadKey, appId }) => arbiter.noteSpeaker({ chatId, threadKey, appId }),
      peersInChat: (chatId, self) => peersInChat(id, entry, chatId, self),
      membersInChat: async (chatId) => {
        const { value } = await readChatList(id, entry, chatId, 'members')
        return entry.appId === ctx.members.get(id)?.feishu?.appId ? value : null
      },
      memberId: id,
      client: deps.clientFactory?.({ appId: feishu.appId, appSecret: secret, domain: feishu.domain }),
      wsFactory: deps.wsFactory,
      patchMinIntervalMs: deps.patchMinIntervalMs ?? PATCH_MIN_INTERVAL_MS,
      // 长连接掉线、重连会改变成员状态页上的飞书状态，让监督器重新发一次状态事件
      onState: () => {
        try {
          ctx.events.emit('member.status', { id, status: ctx.supervisor.status(id) })
        } catch {
          /* 守护进程停止过程中忽略 */
        }
      },
    })
    return entry
  }

  function ensure(id) {
    const e = entries.get(id)
    if (e) return Promise.resolve(e)
    if (pending.has(id)) return pending.get(id)
    const p = build(id)
      .then((entry) => {
        entries.set(id, entry)
        return entry
      })
      .finally(() => pending.delete(id))
    pending.set(id, p)
    return p
  }

  async function disconnect(id) {
    await pending.get(id)?.catch(() => {})
    const e = entries.get(id)
    if (!e) return
    entries.delete(id)
    clearMentionChats(id)
    await e.conn.stop().catch((err) => log(id).warn(`关闭长连接失败：${err.message}`))
  }

  /** @type {FeishuHub & {inspect(memberId:string):object|null}} */
  const hub = {
    async connect(member, handlers) {
      const id = member.id
      const appId = member.feishu?.appId
      if (!appId) throw new ApiError(409, 'feishu_not_connected', '这个 Bot 没有配置飞书连接')
      // 历史数据可能保留重复绑定；同一应用只允许一条已启动长连接，第二个 Bot 启动失败
      for (const [otherId, other] of entries) {
        if (otherId !== id && other.started && other.appId === appId) {
          throw new ApiError(409, 'feishu_app_in_use', `飞书应用已被运行中的 Bot「${ctx.members.get(otherId)?.name || otherId}」使用`, { appId, memberId: otherId })
        }
      }
      // 重复 connect 先断开旧连接；transport() 提前建出来的、尚未启动的连接对象直接复用
      if (entries.get(id)?.started) await disconnect(id)
      const e = await ensure(id)
      e.handlers = handlers
      lastErrors.delete(id)
      try {
        const self = await e.conn.resolveSelf()
        // 拿不到机器人自身 open_id 时不能退化成「@ 谁都算」：同群多个机器人会互相抢答
        if (!self?.open_id) {
          throw Object.assign(new Error('取不到机器人身份，请检查应用是否启用了「机器人」能力、凭证是否正确'), { code: 'bot_identity_unknown' })
        }
        if (e.appId !== member.feishu.appId) {
          // 换绑飞书应用后 open_id 全部失效：同伴表与身份缓存是「我这个视角」的派生数据，整表丢弃
          e.peers.clear()
          e.botIds.clear()
          clearMentionChats(id)
          e.appId = member.feishu.appId
        }
        const cur = ctx.members.get(id)
        if (cur && (cur.feishu.botOpenId !== self.open_id || (self.name && cur.feishu.botName !== self.name))) {
          ctx.members.update(id, { feishu: { botOpenId: self.open_id, botName: self.name && self.name !== '我' ? self.name : cur.feishu.botName } })
        }
        await e.conn.start()
        e.started = true
      } catch (err) {
        lastErrors.set(id, { code: err.code || 'connect_failed', message: err.message || String(err) })
        await disconnect(id)
        throw err
      }
    },

    disconnect,

    transport(id) {
      const via = async (fn) => fn((await ensure(id)).conn)
      return {
        workspace: 'feishu',
        label: '飞书',
        cards,
        sendCard: (chatId, card, o) => via((c) => c.sendCard(chatId, card, o)),
        patchCard: (cardId, card) => via((c) => c.patchCard(cardId, card)),
        sendText: (chatId, text, o) => via((c) => c.sendText(chatId, text, o)),
        sendDirectText: (openId, text, o) => via((c) => c.sendDirectText(openId, text, o)),
        sendDirectCard: (openId, card, o) => via((c) => c.sendDirectCard(openId, card, o)),
        taskIdentity: () => ({ ownerId: entries.get(id)?.appId || ctx.members.get(id)?.feishu?.appId, memberId: id }),
        setTaskStatus: (messageId, status) => via((c) => c.setTaskStatus(messageId, status)),
        clearTaskStatus: (messageId, reactionId) => via((c) => c.clearTaskStatus(messageId, reactionId)),
        findTaskStatus: (messageId, status) => via((c) => c.findTaskStatus(messageId, status)),
        splitText: (text) => FeishuTransport.splitText(text),
        fetchRecent: (o) => via((c) => c.fetchRecent(o)),
        listChats: () => hub.listChats(id),
        listChatMembers: (chatId) => hub.listChatMembers(id, chatId),
        nameOf: (openId) => {
          const e = entries.get(id)
          return e ? resolveName(e, openId) : ''
        },
        resolveMentions: (chatId, text) => resolveMentions(id, chatId, text),
      }
    },

    status(id) {
      const e = entries.get(id)
      const failed = lastErrors.get(id)
      if (!e) {
        return failed
          ? { connected: false, state: 'error', error: failed, lastEventAt: null }
          : { connected: false, state: 'disconnected', error: null, lastEventAt: null }
      }
      const s = e.conn.status()
      return { connected: s.connected, state: s.state, error: s.error, lastEventAt: s.lastEventAt ?? null }
    },

    async listChats(id) {
      const { conn } = await ensure(id)
      try {
        return await conn.listChats()
      } catch (err) {
        throw new ApiError(502, 'feishu_api_error', `读取群列表失败：${err.message}`, { feishuCode: err.feishuCode })
      }
    },

    /**
     * 群列表加上每个群当前的默认接手人（`GET /api/members/:id/chats` 用）。
     * 默认接手人取自群 Pin（§10.7），按群缓存 60 秒；读不到按没有处理。
     */
    async listChatsWithHandoff(id) {
      const chats = await hub.listChats(id)
      const e = await ensure(id)
      const reader = handoffReader(e)
      for (const c of chats) {
        const appId = await arbiter.defaultOf(c.chatId, reader)
        // 本机就有这个飞书应用 = 本机 Bot；否则是别的机器上的
        const local = appId ? ctx.members.list().find((m) => m.feishu?.appId === appId) : null
        c.defaultHandoff = appId
          ? { appId, name: local ? local.feishu?.botName || local.name : e.botIds.nameOfApp(appId), local: Boolean(local) }
          : null
      }
      return chats
    },

    async listChatMembers(id, chatId) {
      const e = await ensure(id)
      let users
      let bots
      try {
        users = await e.conn.listChatMembers(chatId)
        bots = await e.conn.listChatBots(chatId).catch(() => [])
      } catch (err) {
        throw new ApiError(502, 'feishu_api_error', `读取群成员失败：${err.message}`, { feishuCode: err.feishuCode })
      }
      if (!users) throw new ApiError(404, 'chat_not_found', '机器人不在这个群里，或群已解散')
      // 用户与智体分成两桶：用户按 open_id 识别，智体按 app_id 识别
      for (const b of bots || []) {
        // 这里是唯一拿得到「Bot 名字」的地方，顺手记进身份缓存
        if (b.openId && b.name) e.botIds.rememberName(b.openId, b.name)
      }
      return {
        users: users.map((m) => ({ openId: m.openId, name: m.name, avatar: m.avatar || null })),
        bots: (bots || []).map((b) => ({
          openId: b.openId,
          name: b.name,
          avatar: b.avatar || null,
          // 群机器人列表接口只给该应用视角下的 open_id 与名字，app_id 要等它发过言才知道
          appId: e.botIds.appIdOf(b.openId) || null,
        })),
      }
    },

    /** Bot 候选：本机智体 + 认到的外部智体，按 app_id 去重，本机来源优先（名字更准） */
    botCandidates(id) {
      const e = entries.get(id)
      const out = new Map()
      for (const m of ctx.members.list()) {
        if (m.id === id || !m.feishu?.appId) continue
        out.set(m.feishu.appId, { appId: m.feishu.appId, name: m.feishu.botName || m.name, source: 'member', memberId: m.id })
      }
      for (const b of e?.externalBots.list() || []) {
        if (out.has(b.appId)) continue
        out.set(b.appId, { appId: b.appId, name: b.name || e?.botIds.nameOfApp(b.appId) || '', source: 'external' })
      }
      return [...out.values()]
    },

    /** 未 @ 接手的裁决器：全守护进程共用一份，测试直接读它 */
    handoff: arbiter,

    /** 测试与诊断用：取成员当前的连接对象 */
    inspect(id) {
      const e = entries.get(id)
      return e ? { conn: e.conn, peers: e.peers, botIds: e.botIds } : null
    },
  }
  return hub
}
