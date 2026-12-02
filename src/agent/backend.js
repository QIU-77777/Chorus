/**
 * Bridge（src/handler.js）使用的后端：把 AgentDriver 与会话索引包成 Bridge 熟悉的一组方法
 * （health / subscribe / createSession / prompt / interrupt / listSessions / …）。
 *
 * 会话索引与消息历史归 SessionIndex；ACP 会话 id 存在索引里，智能体重启后按它恢复。
 * prompt() 只负责把回合发出去就返回，进度与终态都经 subscribe 的事件送达（与卡片流式刷新的节奏一致）。
 */
import { createEventTranslator } from './events.js'
import { modelRefOf } from './sessions.js'
import { TOOL_KINDS } from '../daemon/member-schema.js'

/** 权限卡片的三个决定 → ACP 选项种类，按优先顺序 */
const DECISION_KINDS = {
  once: ['allow_once', 'allow_always'],
  always: ['allow_always', 'allow_once'],
  reject: ['reject_once', 'reject_always'],
}

export class AcpBackend {
  /**
   * @param {{driver:import('./driver.js').AgentDriver & {status():any}, sessions:import('./sessions.js').SessionIndex,
   *   defaultDirectory:string, registryId:string, label:string, getModel?:()=>string|null,
   *   getPermissions?:()=>({askKinds:string[]}|null), onSessionReset?:(sessionId:string)=>void, logger?:any}} o
   */
  constructor({ driver, sessions, defaultDirectory, registryId, label, getModel = () => null, getPermissions = () => null, onSessionReset = null, logger = console }) {
    this.driver = driver
    this.sessions = sessions
    this.defaultDirectory = defaultDirectory
    this.registryId = registryId
    this.label = label
    this.getModel = getModel
    this.getPermissions = getPermissions
    /** 会话没能续上、开了新上下文时通知上层（Bridge 用它清掉本会话的提示词块哈希） */
    this.onSessionReset = onSessionReset
    this.log = logger
    this.eventSink = null
    this.statusSink = null
    this.translate = createEventTranslator()
    /** 桥接会话 id → 当前回合的累计内容（写入消息历史用） */
    this.acc = new Map()
    this.busy = new Set()
    /** 权限请求 id → 选项列表 */
    this.permOptions = new Map()
    /** 桥接会话 id → 建立 ACP 会话之前索引里记着的 acpId（用于判断恢复是否成功） */
    this.priorAcp = new Map()
    this.onEvent = (ev) => this.#handle(ev)
    this.onExit = (info) => this.statusSink?.({ connected: false, reason: `智能体进程退出（${info.signal || `code ${info.code}`}）` })
  }

  // ---------- Bridge 接口 ----------

  async health() {
    const st = this.driver.status?.() || {}
    return { ok: st.running !== false, version: st.version || '', label: this.label }
  }

  async location() {
    return { directory: this.defaultDirectory }
  }

  subscribe(onEvent, onStatus) {
    this.eventSink = onEvent
    this.statusSink = onStatus
    this.driver.events.on('event', this.onEvent)
    this.driver.events.on('exit', this.onExit)
    queueMicrotask(() => this.statusSink?.({ connected: true }))
    return () => {
      this.driver.events.off('event', this.onEvent)
      this.driver.events.off('exit', this.onExit)
      this.eventSink = null
      this.statusSink = null
    }
  }

  async createSession({ title, directory, model } = {}) {
    return this.sessions.create({ title, directory: directory || this.defaultDirectory, model: model ?? this.getModel(), registryId: this.registryId })
  }

  async getSession(id) {
    const s = this.sessions.get(id)
    if (!s) throw new Error(`会话 ${id} 不存在`)
    return s
  }

  async listSessions({ limit = '100', search } = {}) {
    let all = this.sessions.list()
    if (search) all = all.filter((s) => (s.title || '').includes(search))
    return all.slice(0, Number(limit) || 100)
  }

  async renameSession(id, title) {
    const s = this.sessions.update(id, { title })
    if (!s) throw new Error(`会话 ${id} 不存在`)
    return s
  }

  async deleteSession(id) {
    if (!this.sessions.get(id)) throw new Error(`会话 ${id} 不存在`)
    if (this.busy.has(id)) throw new Error('有任务正在跑，等它结束再删会话')
    this.sessions.remove(id)
    return true
  }

  async listAgents() {
    return []
  }
  async switchAgent() {
    throw new Error('当前智能体没有 agent 切换概念；行为由它自己的配置决定')
  }

  async interrupt(id) {
    return this.driver.cancel(id)
  }

  async replyPermission(sessionId, requestId, decision) {
    const options = this.permOptions.get(requestId) || []
    this.permOptions.delete(requestId)
    const kinds = DECISION_KINDS[decision] || DECISION_KINDS.reject
    const opt = kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean)
    // 拒绝但智能体没给拒绝选项：按取消处理
    return this.driver.answerPermission(requestId, opt ? opt.optionId : null)
  }

  /**
   * 发出一个回合，不等它结束。
   * @param {string} sessionId
   * @param {string} body 发给模型的完整正文（含来源前缀）
   * @param {{userText?:string, senderName?:string|null}} [opts] 写入历史的原文与发言人
   */
  async prompt(sessionId, body, opts = {}) {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`会话 ${sessionId} 不存在`)
    this.sessions.appendMessage(sessionId, { role: 'user', text: opts.userText ?? body, senderName: opts.senderName || null })
    this.priorAcp.set(sessionId, entry.acpId)
    this.busy.add(sessionId)
    this.acc.set(sessionId, { text: '', tools: [], lastMessageId: null, turnId: opts.turnId })
    this.driver
      .prompt({
        sessionKey: sessionId,
        turnId: opts.turnId,
        text: body,
        cwd: entry.location?.directory || this.defaultDirectory,
        resume: Boolean(entry.acpId),
        acpSessionId: entry.acpId,
        model: this.getModel(),
        onBusy: 'queue',
      })
      .catch((err) => this.log.warn?.(`回合失败（${sessionId}）: ${err.message}`))
    return 'prompted'
  }

  /** /login：交给驱动走 ACP authenticate 或终端登录 */
  login(opts) {
    return this.driver.login(opts)
  }

  noteRunEnded() {}

  async close() {
    this.driver.events.off('event', this.onEvent)
    this.driver.events.off('exit', this.onExit)
  }

  // ---------- 驱动事件 ----------

  #emit(type, data) {
    this.eventSink?.({ type, data })
  }

  #handle(ev) {
    const sid = ev.sessionId
    const d = ev.data || {}
    const acc = this.acc.get(sid)
    if (ev.turnId && ev.turnId !== acc?.turnId) return
    switch (ev.type) {
      case 'session': {
        const prior = this.priorAcp.get(sid)
        this.sessions.update(sid, { acpId: d.acpSessionId })
        if (prior && !d.resumed && prior !== d.acpSessionId) {
          // 新上下文里没有任何历史，包括上一次发过的提示词块：记录作废，下个回合全部重发
          this.onSessionReset?.(sid)
          this.#emit('session.text.delta', { sessionID: sid, delta: '_（原会话无法恢复，这条消息在新的上下文里处理）_\n\n' })
        }
        return
      }
      case 'model': {
        const ref = modelRefOf(d.model)
        if (ref) this.sessions.update(sid, { model: ref })
        break
      }
      case 'text':
        if (acc) {
          if (d.messageId && acc.lastMessageId && d.messageId !== acc.lastMessageId && acc.text) acc.text += '\n\n'
          if (d.messageId) acc.lastMessageId = d.messageId
          acc.text += d.delta || ''
        }
        break
      case 'tool_call':
        if (acc && d.title) acc.tools.push(d.title)
        break
      case 'permission_request': {
        // 成员设置每次现读（热生效）：默认全部放行，只有勾中的高风险类别才发卡片。
        // 认不出类别的按 other 处理，跟界面上的「其他未知操作」对齐。
        // 没有「允许一次」选项（只给 allow_always）时不替用户做永久授权，仍然发卡片
        const pm = this.getPermissions?.()
        const once = (d.options || []).find((o) => o.kind === 'allow_once')
        const kind = TOOL_KINDS.includes(d.kind) ? d.kind : 'other'
        if (!(pm?.askKinds || []).includes(kind) && once) {
          this.log.info?.(`权限请求按成员设置自动放行（${kind}）：${d.title || d.id}`)
          this.driver.answerPermission(d.id, once.optionId)
          return
        }
        this.permOptions.set(d.id, d.options || [])
        break
      }
      case 'done':
      case 'error':
        this.#finishTurn(sid, ev.type === 'error' ? d.message : null)
        break
      default:
        break
    }
    for (const b of this.translate(ev)) this.#emit(b.type, b.data)
  }

  #finishTurn(sid, errorMessage) {
    const acc = this.acc.get(sid)
    this.acc.delete(sid)
    this.busy.delete(sid)
    this.priorAcp.delete(sid)
    if (!acc) return
    const text = acc.text.trim() || (errorMessage ? `（执行失败）${errorMessage}` : '')
    if (!text) return
    this.sessions.appendMessage(sid, {
      role: 'assistant',
      text,
      toolSummary: acc.tools.length ? acc.tools.slice(-8).join('；') : null,
    })
  }
}
