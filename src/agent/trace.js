/** 统一执行轨迹：ACP 驱动事件 → TraceTurn，并按运行原子落盘。 */
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson } from '../platform/common.js'

export const TRACE_RETENTION_DAYS = 30
export const TRACE_FLUSH_MS = 650
const DEFAULT_LIMITS = { maxEvents: 1000, maxTextChars: 4 * 1024 * 1024, maxEventChars: 512 * 1024 }
const RUN_ID_RE = /^[a-zA-Z0-9_-]+$/
const copy = (value) => structuredClone(value)
const iso = (now) => new Date(now()).toISOString()

function textOf(value) {
  if (typeof value === 'string') return value
  if (value == null) return ''
  try { return JSON.stringify(value) } catch { return String(value) }
}

function clipped(value, max) {
  const text = textOf(value)
  return text.length > max ? { text: text.slice(-max), truncated: true } : { text, truncated: false }
}

/** 持久化大小按 UTF-8 字节计算，JSON 的字段名与结构也计入。 */
function persistedSize(value) {
  return Buffer.byteLength(JSON.stringify(value) || '', 'utf8')
}

/** 保留最近内容：字符串保尾部，数组与对象保后写入的字段。 */
function fitValue(value, maxBytes) {
  if (persistedSize(value) <= maxBytes) return value
  if (typeof value === 'string') {
    let low = 0
    let high = value.length
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (persistedSize(value.slice(-middle)) <= maxBytes) low = middle
      else high = middle - 1
    }
    return low ? value.slice(-low) : ''
  }
  if (Array.isArray(value)) {
    const kept = []
    for (let i = value.length - 1; i >= 0; i--) {
      const candidate = [value[i], ...kept]
      if (persistedSize(candidate) <= maxBytes) kept.unshift(value[i])
    }
    return kept
  }
  if (value && typeof value === 'object') {
    const kept = []
    for (const [key, item] of Object.entries(value).reverse()) {
      const candidate = [...kept, [key, item]]
      if (persistedSize(Object.fromEntries(candidate)) <= maxBytes) kept.push([key, item])
    }
    return Object.fromEntries(kept.reverse())
  }
  return value
}

function fieldOf(object, path) {
  let value = object
  for (const key of path) value = value?.[key]
  return value
}

function setField(object, path, value) {
  const parent = path.slice(0, -1).reduce((item, key) => item[key], object)
  parent[path.at(-1)] = value
}

/** 一次运行对应一个 recorder；内存是实时读取来源，磁盘每 650ms 更新一次。 */
export class TraceRecorder {
  constructor(store, options) {
    this.store = store
    this.file = store.fileOf(options.memberId, options.runId)
    this.limits = { ...DEFAULT_LIMITS, ...options.limits }
    this.timer = null
    this.finished = false
    this.tools = new Map()
    this.permissions = new Map()
    this.sequence = 0
    // 续写已有轨迹（例如给已收尾的运行补记迟到文字）时复用磁盘上的 turn，不再重造用户与提示词事件
    const existing = options.turn || null
    this.turn = existing ? copy(existing) : {
      runId: options.runId,
      index: options.index || 0,
      sessionKey: options.sessionKey,
      userMessage: copy(options.userMessage || { text: '', senderName: null, at: options.startedAt }),
      startedAt: options.startedAt || iso(store.now),
      endedAt: null,
      status: 'running',
      metadata: {},
      events: [],
    }
    this.truncated = Boolean(options.truncated)
    if (existing) {
      for (const item of this.turn.events || []) {
        const n = Number(String(item?.id || '').split(':').at(-1))
        if (Number.isFinite(n) && n > this.sequence) this.sequence = n
      }
      if (!this.sequence) this.sequence = (this.turn.events || []).length
      return
    }
    this.#event('user', { role: 'user', startAt: this.turn.startedAt, title: '用户消息', content: this.turn.userMessage.text })
    if (options.prompt) {
      this.#event('context', { role: 'system', startAt: this.turn.startedAt, endAt: this.turn.startedAt, title: '完整提示词', content: options.prompt })
    }
  }

  #event(type, fields) {
    const at = iso(this.store.now)
    const event = { id: `${this.turn.runId}:${++this.sequence}`, runId: this.turn.runId, type, role: 'assistant', startAt: at, endAt: at, title: null, summary: null, content: null, tool: null, tokens: null, metadata: {}, ...fields }
    if (event.content != null) {
      const value = clipped(event.content, this.limits.maxEventChars)
      event.content = value.text
      this.truncated ||= value.truncated
      event.summary = value.text.slice(0, 200)
    }
    this.turn.events.push(event)
    this.#enforceLimits()
    return event
  }

  #limitEvent(event, maxBytes) {
    if (persistedSize(event) <= maxBytes) return true
    this.truncated = true
    event.metadata ||= {}
    event.metadata.truncated = true
    const fields = [
      ['content'], ['summary'], ['tool', 'input'], ['tool', 'output'], ['metadata', 'outputContent'],
      ['metadata', 'entries'], ['metadata', 'locations'], ['metadata', 'options'], ['metadata', 'context'],
      ['tool'], ['metadata'], ['title'], ['tokens'],
    ]
    for (const path of fields) {
      const overflow = persistedSize(event) - maxBytes
      if (overflow <= 0) break
      const value = fieldOf(event, path)
      if (value == null) continue
      const allowed = Math.max(0, persistedSize(value) - overflow - 8)
      setField(event, path, fitValue(value, allowed))
    }
    return persistedSize(event) <= maxBytes
  }

  #dropOldest() {
    const event = this.turn.events.shift()
    for (const [id, item] of this.tools) if (item === event) this.tools.delete(id)
    for (const [id, item] of this.permissions) if (item === event) this.permissions.delete(id)
    this.truncated = true
  }

  #enforceLimits() {
    for (const event of this.turn.events) this.#limitEvent(event, this.limits.maxEventChars)
    this.turn.events = this.turn.events.filter((event) => {
      if (persistedSize(event) <= this.limits.maxEventChars) return true
      for (const [id, item] of this.tools) if (item === event) this.tools.delete(id)
      for (const [id, item] of this.permissions) if (item === event) this.permissions.delete(id)
      this.truncated = true
      return false
    })
    while (this.turn.events.length > this.limits.maxEvents) this.#dropOldest()
    while (persistedSize(this.turn) > this.limits.maxTextChars && this.turn.events.length > 1) this.#dropOldest()
    if (persistedSize(this.turn) > this.limits.maxTextChars && this.turn.events.length) {
      const event = this.turn.events[0]
      const overflow = persistedSize(this.turn) - this.limits.maxTextChars
      if (!this.#limitEvent(event, Math.max(0, this.limits.maxEventChars - overflow))) {
        this.turn.events = this.turn.events.filter((item) => item !== event)
        this.truncated = true
      }
    }
    while (persistedSize(this.turn) > this.limits.maxTextChars) {
      const before = persistedSize(this.turn)
      if (this.turn.userMessage?.text) this.turn.userMessage.text = fitValue(this.turn.userMessage.text, Math.max(0, persistedSize(this.turn.userMessage.text) - (before - this.limits.maxTextChars) - 8))
      else if (this.turn.userMessage?.senderName) this.turn.userMessage.senderName = fitValue(this.turn.userMessage.senderName, Math.max(0, persistedSize(this.turn.userMessage.senderName) - (before - this.limits.maxTextChars) - 8))
      else if (Object.keys(this.turn.metadata || {}).length) this.turn.metadata = fitValue(this.turn.metadata, Math.max(0, persistedSize(this.turn.metadata) - (before - this.limits.maxTextChars) - 8))
      else break
      this.truncated = true
      if (persistedSize(this.turn) >= before) break
    }
  }

  #changed() {
    if (this.finished) return
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.#flush()
    }, this.store.flushMs)
    this.timer.unref?.()
  }

  #flush() {
    this.#enforceLimits()
    const doc = this.snapshot()
    this.store.write(this.file, doc)
    this.store.emit('trace.updated', { memberId: this.turn.memberId, runId: this.turn.runId, sessionKey: this.turn.sessionKey, at: iso(this.store.now) })
  }

  snapshot() {
    return { turn: copy(this.turn), truncated: this.truncated }
  }

  recordDriverEvent(ev) {
    if (this.finished || this.turn.status !== 'running') return
    const d = ev.data || {}
    switch (ev.type) {
      case 'text':
      case 'thought': {
        const type = ev.type === 'text' ? 'message' : 'thought'
        let event = this.turn.events.at(-1)
        if (event?.type !== type || event.metadata?.closed) {
          event = this.#event(type, { title: type === 'message' ? '助手文本' : '模型思考', content: '' })
        }
        const value = clipped((event.content || '') + (d.delta || ''), this.limits.maxEventChars)
        event.content = value.text
        event.summary = value.text.slice(0, 200)
        event.endAt = iso(this.store.now)
        if (d.messageId) event.metadata.messageId = d.messageId
        this.truncated ||= value.truncated
        break
      }
      case 'tool_call':
      case 'tool_update': {
        let event = this.tools.get(d.id)
        if (!event) {
          event = this.#event('tool_call', {
            title: d.title || d.kind || '工具调用',
            content: d.title || null,
            tool: { name: d.title || d.kind || 'tool', kind: d.kind || null, input: d.rawInput ?? d.input ?? null, output: null, status: d.status || 'pending' },
            metadata: { toolCallId: d.id || null, locations: copy(d.locations || []) },
          })
          if (d.id) this.tools.set(d.id, event)
        } else {
          if (d.title) { event.title = d.title; event.tool.name = d.title }
          if (d.kind) event.tool.kind = d.kind
          if (d.rawInput ?? d.input) event.tool.input = d.rawInput ?? d.input
          if (d.status) event.tool.status = d.status
          if (d.locations) event.metadata.locations = copy(d.locations)
        }
        if (d.content) {
          const outputText = Array.isArray(d.content)
            ? d.content.map((item) => item?.type === 'content' ? item.content?.text || '' : item?.type === 'diff' ? `修改 ${item.path || ''}` : textOf(item)).filter(Boolean).join('\n')
            : textOf(d.content)
          const value = clipped(outputText, this.limits.maxEventChars)
          event.tool.output = value.text
          event.metadata.outputContent = copy(d.content)
          this.truncated ||= value.truncated
          event.summary = value.text.slice(0, 200)
        }
        if (d.status === 'completed' || d.status === 'failed') event.endAt = iso(this.store.now)
        break
      }
      case 'permission_decision':
        this.recordPermissionDecision(d.id, d.decision)
        return
      case 'permission_request':
        this.permissions.set(d.id, this.#event('permission', {
          title: d.title || d.kind || '权限申请',
          content: d.description || d.title || null,
          metadata: { permissionId: d.id || null, options: copy(d.options || []), locations: copy(d.locations || []), decision: null },
        }))
        break
      case 'plan':
        this.#event('plan', { title: '计划更新', content: textOf(d.entries || []), metadata: { entries: copy(d.entries || []) } })
        break
      case 'usage':
        this.turn.tokens = { input: d.tokens?.input || 0, output: d.tokens?.output || 0, cacheRead: d.tokens?.cacheRead || 0 }
        this.#event('usage', { title: '用量', tokens: copy(d.tokens || this.turn.tokens), metadata: { context: copy(d.context || null), cost: copy(d.cost || null) } })
        break
      case 'model':
        if (d.model) this.turn.metadata.model = d.model
        break
      case 'error':
        this.#event('error', { title: '执行错误', content: d.message || '执行失败', metadata: { code: d.code || null } })
        break
      case 'done':
        if (d.stopReason) this.turn.metadata.stopReason = d.stopReason
        break
      default:
        return
    }
    const last = this.turn.events.at(-1)
    if (last) this.#limitEvent(last, this.limits.maxEventChars)
    this.#changed()
  }

  /**
   * 迟到文字：回合收尾后才到达的助手正文（followup_text）。admin 运行详情读的是
   * 这份轨迹，不能因为 turn 已经收尾就丢掉；按一条新的助手文本事件补记。
   */
  recordLateText(text, { at = null, messageId = null, incomplete = false } = {}) {
    const value = clipped(String(text || ''), this.limits.maxEventChars)
    if (!value.text) return
    const when = at != null ? new Date(at).toISOString() : iso(this.store.now)
    this.#event('message', {
      title: '助手文本',
      content: value.text,
      startAt: when,
      endAt: when,
      metadata: { late: true, ...(messageId ? { messageId } : {}), ...(incomplete ? { incomplete: true } : {}) },
    })
    if (value.truncated) this.truncated = true
    if (this.finished) {
      this.turn.metadata ||= {}
      this.turn.metadata.truncated = this.truncated
      this.#flush()
    } else {
      this.#changed()
    }
  }

  recordPermissionDecision(requestId, decision) {
    const event = this.permissions.get(requestId)
    if (!event || this.finished) return
    event.metadata.decision = decision
    event.endAt = iso(this.store.now)
    event.summary = `权限决定：${decision}`
    const last = this.turn.events.at(-1)
    if (last) this.#limitEvent(last, this.limits.maxEventChars)
    this.#changed()
  }

  finish({ status = 'succeeded', endedAt = null, error = null } = {}) {
    if (this.finished) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.finished = true
    this.turn.status = status
    this.turn.endedAt = endedAt || iso(this.store.now)
    if (error && !this.turn.events.some((event) => event.type === 'error')) {
      this.#event('error', { title: '执行错误', content: error })
    }
    for (const event of this.turn.events) if (!event.endAt) event.endAt = this.turn.endedAt
    this.#enforceLimits()
    this.turn.metadata.truncated = this.truncated
    this.#enforceLimits()
    this.#flush()
    this.store.finish(this.turn.runId)
  }

  abort() {
    this.finish({ status: 'cancelled' })
  }
}

/** 成员轨迹目录的读写、游标分页与 30 天清理。 */
export class TraceStore {
  constructor({ membersDir, now = () => Date.now(), flushMs = TRACE_FLUSH_MS, emit = () => {} }) {
    this.membersDir = membersDir
    this.now = now
    this.flushMs = flushMs
    this.emit = emit
    this.active = new Map()
  }

  dirOf(memberId) { return join(this.membersDir, memberId, 'traces') }
  fileOf(memberId, runId) { return join(this.dirOf(memberId), `${runId}.json`) }

  write(file, doc) { atomicWriteJson(file, doc, { mode: 0o600 }) }

  start(options) {
    if (!RUN_ID_RE.test(options.runId)) throw new Error('非法运行 ID')
    const recorder = new TraceRecorder(this, { ...options, index: options.index ?? this.#sessionTurns(options.memberId, options.sessionKey).length })
    recorder.turn.memberId = options.memberId
    this.active.set(options.runId, recorder)
    this.write(recorder.file, recorder.snapshot())
    return recorder
  }

  finish(runId) { this.active.delete(runId) }

  get(memberId, runId) {
    if (!RUN_ID_RE.test(runId)) return { turn: null, truncated: false }
    const live = this.active.get(runId)
    if (live && live.turn.memberId === memberId) return live.snapshot()
    try { return JSON.parse(readFileSync(this.fileOf(memberId, runId), 'utf8')) } catch { return { turn: null, truncated: false } }
  }

  #sessionTurns(memberId, sessionKey) {
    const turns = []
    try {
      for (const file of readdirSync(this.dirOf(memberId))) {
        if (!file.endsWith('.json')) continue
        const runId = file.slice(0, -5)
        const doc = this.get(memberId, runId)
        if (doc.turn?.sessionKey === sessionKey) turns.push(doc.turn)
      }
    } catch { /* 没有目录就是空会话 */ }
    return turns.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)) || String(b.runId).localeCompare(String(a.runId)))
  }

  listSession(memberId, sessionKey, { limit = 20, before = null } = {}) {
    const turns = this.#sessionTurns(memberId, sessionKey)
    const anchor = before ? turns.findIndex((turn) => turn.runId === before) : -1
    const start = anchor >= 0 ? anchor + 1 : 0
    const count = Math.min(Math.max(1, Number(limit) || 20), 200)
    const page = turns.slice(start, start + count)
    const nextCursor = start + count < turns.length ? page.at(-1)?.runId || null : null
    return { turns: page.reverse(), nextCursor }
  }

  /**
   * 给一次运行补记迟到的助手文本（followup_text）。运行还在内存中时交给 recorder，
   * 已经收尾的从磁盘读回 turn 续写并覆盖文件；找不到轨迹时返回 false。
   */
  appendLateText(memberId, runId, text, opts = {}) {
    if (!RUN_ID_RE.test(runId || '')) return false
    const live = this.active.get(runId)
    if (live) {
      if (live.turn.memberId !== memberId) return false
      live.recordLateText(text, opts)
      return true
    }
    const file = this.fileOf(memberId, runId)
    let doc
    try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { return false }
    if (!doc?.turn) return false
    const recorder = new TraceRecorder(this, { memberId, runId, turn: doc.turn, truncated: Boolean(doc.truncated) })
    recorder.finished = true
    recorder.recordLateText(text, opts)
    return true
  }

  /** 与运行明细一致：按文件修改时间保留最近 30 天。 */
  sweep() {
    const cutoff = this.now() - TRACE_RETENTION_DAYS * 24 * 60 * 60 * 1000
    let members = []
    try { members = readdirSync(this.membersDir) } catch { return }
    for (const memberId of members) {
      try {
        for (const file of readdirSync(this.dirOf(memberId))) {
          if (!file.endsWith('.json')) continue
          const path = join(this.dirOf(memberId), file)
          if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true })
        }
      } catch { /* 目录不存在或已被删除 */ }
    }
  }

  close() {
    for (const recorder of this.active.values()) recorder.abort()
    this.active.clear()
  }
}
