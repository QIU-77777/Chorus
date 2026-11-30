/**
 * FeishuHub：Workspace（见 workspace.js）的飞书实现。契约见 docs/product/contract.md §6.3。
 *
 * 一个守护进程里每个成员一条独立长连接。成员之间互不共享任何状态：
 * 各自的 SDK 客户端、话题近况缓冲、同伴通讯录、放行闸门。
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
 *   为成员建立独立长连接；消息闸门（allowFrom、@我、visibleToMembers、去重）在 hub 内完成。重复 connect 先断开旧连接。
 * @property {(memberId:string) => Promise<void>} disconnect  幂等
 * @property {(memberId:string) => import('./workspace.js').WorkspaceTransport} transport  connect 之前即可取，发送时才建立 REST 客户端
 * @property {(memberId:string) => HubStatus} status
 * @property {(memberId:string) => Promise<{chatId:string, name:string, avatar:string|null, memberCount:number|null}[]>} listChats
 * @property {(memberId:string, chatId:string) => Promise<{openId:string, name:string, avatar:string|null, isBot:boolean}[]>} listChatMembers
 *   机器人不在该群时抛 ApiError(404, 'chat_not_found')
 */
import { join } from 'node:path'
import { FeishuTransport } from '../feishu.js'
import { DEFAULTS } from '../config.js'
import * as cards from '../cards.js'
import { ApiError } from '../daemon/api-error.js'
import { PeerBook } from './peers.js'
import { decide } from './gate.js'

/** 卡片更新节流：飞书对单条消息的更新有频率限制 */
const PATCH_MIN_INTERVAL_MS = 1000

/**
 * @param {import('../daemon/context.js').DaemonContext} ctx
 * @param {{patchMinIntervalMs?:number, clientFactory?:Function, wsFactory?:Function}} [deps] 测试注入
 * @returns {FeishuHub & {inspect(memberId:string):object|null}}
 */
export function createFeishuHub(ctx, deps = {}) {
  /** @type {Map<string, {conn:FeishuTransport, peers:PeerBook, handlers:HubHandlers|null, logged:Set<string>, connectError:object|null, started:boolean}>} */
  const entries = new Map()
  /** 并发的 ensure 合并成一次，避免同一成员建出两个连接对象 */
  const pending = new Map()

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

  /** 本成员视角下可 @ 的同伴：对其他成员可见、且已认出 open_id 的成员 */
  function peerNames(id, peers) {
    const out = {}
    for (const o of ctx.members.list()) {
      if (o.id === id || !o.feishu.visibleToMembers) continue
      const openId = peers.idOf(o.id)
      if (openId) out[openId] = o.feishu.botName || o.name
    }
    return out
  }

  async function build(id) {
    const member = liveMember(id)
    const secret = await ctx.platform.secrets.get(member.feishu.appSecretRef)
    if (!secret) {
      throw Object.assign(new Error('找不到这个成员的飞书 appSecret，请在成员详情里重新填写'), { code: 'secret_missing' })
    }
    const peers = new PeerBook({ file: join(ctx.layout.memberDir(id), 'peers.json') })
    const logger = log(id)
    const entry = { conn: null, peers, handlers: null, logged: new Set(), connectError: null, started: false }

    // 热生效字段用 getter 现读 member.json 的内存副本；appId/secret/domain 变化走重启
    const feishu = {
      appId: member.feishu.appId,
      appSecret: secret,
      domain: member.feishu.domain,
      // 群里一律要 @ 我才响应：@ 到别人的消息与我无关
      requireMention: true,
      get botOpenId() {
        return ctx.members.get(id)?.feishu.botOpenId || ''
      },
      get botName() {
        return ctx.members.get(id)?.feishu.botName || ''
      },
      get names() {
        return peerNames(id, peers)
      },
    }
    const config = { feishu, prompt: DEFAULTS.prompt, behavior: DEFAULTS.behavior }

    const gate = async (p) => {
      const m = ctx.members.get(id)
      if (!m) return false
      let peer = null
      if (p.isBot && p.isGroup) {
        peer = peers.get(p.userId)
        if (!peer) {
          // 机器人发送者的 open_id 对不上任何已知同伴：查消息拿它的 app_id，再对成员表
          const s = await entry.conn.fetchMessageSender(p.m.message_id).catch(() => null)
          const other = s?.idType === 'app_id' ? ctx.members.list().find((x) => x.id !== id && x.feishu.appId === s.id) : null
          if (other) {
            peers.learn(p.userId, other.id, other.feishu.botName || other.name)
            peer = { memberId: other.id }
          }
        }
      }
      const verdict = decide({ feishu: m.feishu, userId: p.userId, selfOpenId: p.self?.open_id || null, isBot: p.isBot, isGroup: p.isGroup, peer })
      if (!verdict.allow && verdict.reason !== 'self') {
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
      return decide({ feishu: m.feishu, userId, selfOpenId: entry.conn?.self?.open_id || null, isBot: false, isGroup: true, peer: null }).allow
    }
    const observe = ({ mentions, self }) => {
      // 被 @ 的名字等于某个成员的机器人名，该 mention 的 id 就是它在我视角下的 open_id
      for (const x of mentions) {
        const openId = x?.id?.open_id
        if (!openId || openId === self?.open_id || !x.name) continue
        const other = ctx.members.list().find((o) => o.id !== id && (o.feishu.botName === x.name || o.name === x.name))
        if (other) peers.learn(openId, other.id, other.feishu.botName || other.name)
      }
    }

    entry.conn = new FeishuTransport(config, {
      onMessage: (msg) => {
        if (!entry.handlers) throw new Error('成员尚未装配好，消息无法处理')
        return entry.handlers.onMessage(msg)
      },
      onCardAction: (a) => {
        if (!entry.handlers) throw new Error('成员尚未装配好，卡片回调无法处理')
        return entry.handlers.onCardAction(a)
      },
      nameOf: (openId) => peers.get(openId)?.name || '',
      backendType: 'acp',
      logger,
      gate,
      gateAction,
      observe,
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
    await e.conn.stop().catch((err) => log(id).warn(`关闭长连接失败：${err.message}`))
  }

  /** @type {FeishuHub & {inspect(memberId:string):object|null}} */
  const hub = {
    async connect(member, handlers) {
      const id = member.id
      // 重复 connect 先断开旧连接；transport() 提前建出来的、尚未启动的连接对象直接复用
      if (entries.get(id)?.started) await disconnect(id)
      const e = await ensure(id)
      e.handlers = handlers
      e.connectError = null
      try {
        const self = await e.conn.resolveSelf()
        // 拿不到机器人自身 open_id 时不能退化成「@ 谁都算」：同群多个机器人会互相抢答
        if (!self?.open_id) {
          throw Object.assign(new Error('取不到机器人身份，请检查应用是否启用了「机器人」能力、凭证是否正确'), { code: 'bot_identity_unknown' })
        }
        const cur = ctx.members.get(id)
        if (cur && (cur.feishu.botOpenId !== self.open_id || (self.name && cur.feishu.botName !== self.name))) {
          ctx.members.update(id, { feishu: { botOpenId: self.open_id, botName: self.name && self.name !== '我' ? self.name : cur.feishu.botName } })
        }
        await e.conn.start()
        e.started = true
      } catch (err) {
        e.connectError = { code: err.code || 'connect_failed', message: err.message || String(err) }
        await disconnect(id)
        // disconnect 删掉了条目，错误信息要在状态里留一会儿供页面显示
        entries.set(id, { ...e, started: false, conn: { status: () => ({ connected: false, state: 'error', error: e.connectError, lastEventAt: null }), stop: async () => {} } })
        throw err
      }
    },

    disconnect,

    transport(id) {
      const via = async (fn) => fn((await ensure(id)).conn)
      return {
        workspace: 'feishu',
        cards,
        sendCard: (chatId, card, o) => via((c) => c.sendCard(chatId, card, o)),
        patchCard: (cardId, card) => via((c) => c.patchCard(cardId, card)),
        sendText: (chatId, text, o) => via((c) => c.sendText(chatId, text, o)),
        fetchRecent: (o) => via((c) => c.fetchRecent(o)),
        listChats: () => hub.listChats(id),
        listChatMembers: (chatId) => hub.listChatMembers(id, chatId),
        nameOf: (openId) => entries.get(id)?.peers.get(openId)?.name || '',
      }
    },

    status(id) {
      const e = entries.get(id)
      if (!e) return { connected: false, state: 'disconnected', error: null, lastEventAt: null }
      const s = e.conn.status()
      return { connected: s.connected, state: s.state, error: s.error || e.connectError, lastEventAt: s.lastEventAt ?? null }
    },

    async listChats(id) {
      const { conn } = await ensure(id)
      try {
        return await conn.listChats()
      } catch (err) {
        throw new ApiError(502, 'feishu_api_error', `读取群列表失败：${err.message}`, { feishuCode: err.feishuCode })
      }
    },

    async listChatMembers(id, chatId) {
      const e = await ensure(id)
      let list
      try {
        list = await e.conn.listChatMembers(chatId)
      } catch (err) {
        throw new ApiError(502, 'feishu_api_error', `读取群成员失败：${err.message}`, { feishuCode: err.feishuCode })
      }
      if (!list) throw new ApiError(404, 'chat_not_found', '机器人不在这个群里，或群已解散')
      const self = ctx.members.get(id)?.feishu.botOpenId
      return list.map((m) => ({ ...m, isBot: m.openId === self || Boolean(e.peers.get(m.openId)) }))
    },

    /** 测试与诊断用：取成员当前的连接对象 */
    inspect(id) {
      const e = entries.get(id)
      return e ? { conn: e.conn, peers: e.peers } : null
    },
  }
  return hub
}
