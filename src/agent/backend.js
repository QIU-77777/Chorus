/**
 * Bridge（src/handler.js）使用的后端：把 AgentDriver 与会话索引包成 Bridge 熟悉的一组方法
 * （health / subscribe / createSession / prompt / interrupt / listSessions / …）。
 *
 * 会话索引与消息历史归 SessionIndex；ACP 会话 id 存在索引里，智能体重启后按它恢复。
 * prompt() 只负责把回合发出去就返回，进度与终态都经 subscribe 的事件送达（与卡片流式刷新的节奏一致）。
 */
import { createEventTranslator, toolContentText, toolNameOf } from './events.js'
import { modelRefOf } from './sessions.js'
import { TOOL_KINDS } from '../daemon/member-schema.js'

/** 权限卡片的三个决定 → ACP 选项种类，按优先顺序 */
const DECISION_KINDS = {
  once: ['allow_once', 'allow_always'],
  always: ['allow_always', 'allow_once'],
  reject: ['reject_once', 'reject_always'],
}

/** 一次运行的时间线最多留这么多条；后面的丢掉，运行详情看的是最近发生了什么 */
const MAX_RUN_EVENTS = 300
/** 单条事件文本的上限：思考与工具输出可能几千字，全文进 jsonl 会让运行详情打不开 */
const MAX_EVENT_TEXT = 4000

const nowIso = () => new Date().toISOString()

/** 工具参数或输出的人读摘要 */
function briefOf(value, max = 300) {
  if (value == null || value === '') return null
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s.length > max ? s.slice(0, max) + '…' : s
}

/** 往这次运行的时间线追加一条；连续的同类增量并进同一条，避免一行一条 */
function recordEvent(events, ev) {
  const d = ev.data || {}
  const push = (item) => {
    events.push(item)
    if (events.length > MAX_RUN_EVENTS) events.splice(0, events.length - MAX_RUN_EVENTS)
  }
  const append = (type, delta, messageId = null) => {
    const last = events.at(-1)
    if (last?.type === type && last.messageId === messageId) {
      last.text = (last.text + (delta || '')).slice(-MAX_EVENT_TEXT)
      return
    }
    push({ at: nowIso(), type, text: String(delta || '').slice(-MAX_EVENT_TEXT), messageId })
  }
  switch (ev.type) {
    case 'text':
      append('text', d.delta, d.messageId || null)
      break
    case 'thought':
      append('thought', d.delta)
      break
    case 'tool_call':
    case 'tool_update': {
      // 第一次出现记一条 tool_call（名称与参数）；跑完或失败再记一条 tool_update（结果摘要）
      const called = events.find((e) => e.type === 'tool_call' && e.id === d.id)
      if (!called) {
        push({ at: nowIso(), type: 'tool_call', id: d.id || null, name: toolNameOf(d.kind, d.title), title: d.title || null, kind: d.kind || null, input: briefOf(d.input) })
      } else if (!called.input && d.input) {
        called.input = briefOf(d.input)
      }
      if (d.status === 'completed' || d.status === 'failed') {
        push({ at: nowIso(), type: 'tool_update', id: d.id || null, status: d.status, output: briefOf(toolContentText(d.content), MAX_EVENT_TEXT) })
      }
      break
    }
    case 'permission_request':
      push({ at: nowIso(), type: 'permission', id: d.id || null, title: d.title || d.kind || null, kind: d.kind || null, description: d.description || null, decision: null })
      break
    case 'plan':
      push({ at: nowIso(), type: 'plan', entries: (d.entries || []).map((e) => briefOf(e, 200)) })
      break
    default:
      break
  }
}

export class AcpBackend {
  /**
   * @param {{driver:import('./driver.js').AgentDriver & {status():any}, sessions:import('./sessions.js').SessionIndex,
   *   defaultDirectory:string, registryId:string, label:string, getModel?:()=>string|null,
   *   getPermissions?:()=>({kinds:Record<string,'allow'|'ask'|'deny'>}|null), onSessionReset?:(sessionId:string)=>void, logger?:any}} o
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
    this.routineApprovals = new Map()
    /** 桥接会话 id → 建立 ACP 会话之前索引里记着的 acpId（用于判断恢复是否成功） */
    this.priorAcp = new Map()
    this.onEvent = (ev) => this.#handle(ev)
    this.onExit = (info) => this.statusSink?.({ connected: false, reason: `智能体进程退出（${info.signal || `code ${info.code}`}）` })
  }

  // ---------- Bridge 接口 ----------

  /** Bridge 订阅原始驱动事件，用于统一轨迹；卡片时间线仍走 translate。 */
  setDriverEventSink(sink) {
    this.driverEventSink = sink || null
  }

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

  async createSession({ title, directory, model, kind, routineId } = {}) {
    return this.sessions.create({ title, directory: directory || this.defaultDirectory, model: model ?? this.getModel(), registryId: this.registryId, kind, routineId })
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
    const asked = this.acc.get(sessionId)?.events.find((e) => e.type === 'permission' && e.id === requestId)
    if (asked) asked.decision = opt?.kind || 'cancelled'
    const chosenDecision = opt?.kind || 'cancelled'
    // 权限决定写进轨迹；回复失败时保留已作出的决定。
    this.driverEventSink?.({ type: 'permission_decision', sessionId, data: { id: requestId, decision: chosenDecision } })
    // 拒绝但智能体没给拒绝选项：按取消处理
    return this.driver.answerPermission(requestId, opt ? opt.optionId : null)
  }

  /**
   * 发出一个回合，不等它结束。
   * @param {string} sessionId
   * @param {string} body 发给模型的完整正文（含来源前缀）
   * @param {{userText?:string, senderName?:string|null, turnId?:string, runId?:string|null, images?:Array<{path:string, mimeType:string, size?:number}>}} [opts]
   *   写入历史的原文与发言人；runId 记在这一轮的消息上（规格 §9.5）；images 是飞书层下载好的图片
   */
  async prompt(sessionId, body, opts = {}) {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`会话 ${sessionId} 不存在`)
    this.sessions.appendMessage(sessionId, { role: 'user', text: opts.userText ?? body, senderName: opts.senderName || null, runId: opts.runId || null })
    this.priorAcp.set(sessionId, entry.acpId)
    this.busy.add(sessionId)
    this.acc.set(sessionId, { text: '', tools: [], lastMessageId: null, turnId: opts.turnId, runId: opts.runId || null, events: [] })
    this.driver
      .prompt({
        sessionKey: sessionId,
        turnId: opts.turnId,
        text: body,
        images: Array.isArray(opts.images) ? opts.images : [],
        cwd: entry.location?.directory || this.defaultDirectory,
        resume: Boolean(entry.acpId),
        acpSessionId: entry.acpId,
        onBusy: 'queue',
      })
      .catch((err) => this.log.warn?.(`回合失败（${sessionId}）: ${err.message}`))
    return 'prompted'
  }

  /** /login：交给驱动走 ACP authenticate 或终端登录 */
  login(opts) {
    return this.driver.login(opts)
  }

  /** 正在跑的这一轮的事件时间线（运行详情用）；runId 对不上说明这一轮已经结束 */
  runEvents(sessionId, runId) {
    const acc = this.acc.get(sessionId)
    return acc && acc.runId === runId ? acc.events.map((e) => ({ ...e })) : null
  }

  async close() {
    this.driverEventSink = null
    this.driver.events.off('event', this.onEvent)
    this.driver.events.off('exit', this.onExit)
  }

  clearSessionContinuation(sessionId) {
    this.driver.clearSessionContinuation?.(sessionId)
  }

  clearContinuationState() {
    this.driver.clearContinuationState?.()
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
    if (ev.runId && ev.runId !== acc?.runId) return
    this.driverEventSink?.(ev)
    if (acc) recordEvent(acc.events, ev)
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
        // 档案里的三态策略每次申请现读（热生效）：未出现的类别按「放行」。
        // 放行：直接选「允许一次」。智能体只给 allow_always 时不替用户做永久授权，仍然发卡片。
        // 拒绝：选它的拒绝选项；连拒绝选项都没有就按取消回答，回合以 cancelled 收尾。
        // 确认：发卡片等人点。
        const kinds = this.getPermissions?.()?.kinds || {}
        const kind = TOOL_KINDS.includes(d.kind) ? d.kind : 'other'
        const routineApproval = this.routineApprovals?.get(sid)
        const decision = routineApproval === 'allow-all' ? 'allow' : routineApproval === 'ask-all' ? 'ask' : kinds[kind] || 'allow'
        const once = (d.options || []).find((o) => o.kind === 'allow_once')
        if (decision === 'allow' && once) {
          this.log.info?.(`权限请求按档案策略自动放行（${kind}）：${d.title || d.id}`)
          this.driver.answerPermission(d.id, once.optionId)
          const asked = acc?.events.findLast((e) => e.type === 'permission' && e.id === d.id)
          if (asked) asked.decision = 'auto_allow'
          this.driverEventSink?.({ type: 'permission_decision', sessionId: sid, data: { id: d.id, decision: 'auto_allow' } })
          return
        }
        if (decision === 'deny') {
          const reject = (d.options || []).find((o) => o.kind === 'reject_once') || (d.options || []).find((o) => o.kind === 'reject_always')
          const outcome = reject ? reject.kind : 'cancelled'
          this.log.info?.(`权限请求按档案策略拒绝（${kind}）：${d.title || d.id}`)
          this.driver.answerPermission(d.id, reject ? reject.optionId : null)
          const asked = acc?.events.findLast((e) => e.type === 'permission' && e.id === d.id)
          if (asked) asked.decision = outcome
          this.driverEventSink?.({ type: 'permission_decision', sessionId: sid, data: { id: d.id, decision: outcome } })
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
      runId: acc.runId,
      events: acc.events,
    })
  }
}
