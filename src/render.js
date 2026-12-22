/**
 * 把智能体事件聚合成可渲染的运行态。
 * 事件来源：src/agent/events.js 把 AgentDriver 的 ACP 事件翻译成 session.* 一族。
 */

const TOOL_LABEL = {
  shell: '执行命令',
  bash: '执行命令',
  read: '读取文件',
  write: '写入文件',
  edit: '修改文件',
  patch: '修改文件',
  glob: '查找文件',
  grep: '搜索内容',
  list: '列目录',
  webfetch: '抓取网页',
  websearch: '联网搜索',
  task: '子任务',
  delete: '删除文件',
  move: '移动文件',
  think: '思考',
}

export class RunState {
  constructor(sessionId) {
    this.sessionId = sessionId
    this.assistantMessageID = null
    this.startedAt = Date.now()
    this.updatedAt = Date.now()
    this.reasoning = ''
    this.text = ''
    this.finalText = ''
    this.endedAt = null
    // 当前这一段的文本缓冲（delta 往这里累加，text.ended 用它做整段替换）
    this.seg = ''
    // 下一段文本要另起一段：前面已有内容就先空一行
    this.pendingBreak = false
    // 最终文字只属于最新边界。旧消息的 ended 事件不能覆盖新消息。
    this.boundary = 0
    this.segmentBoundary = null
    this.segmentFinalOffset = 0
    this.messageText = ''
    this.messageSegOffset = 0
    this.tools = []
    this.status = 'running'
    this.error = null
    /** 结束原因（done.stopReason）：没有最终文字时用来解释兜底文案 */
    this.stopReason = null
    this.cost = 0
    this.tokens = null
    this.steps = 0
    this.finish = null
    this.turnState = null
  }

  get elapsed() {
    return Date.now() - this.startedAt
  }

  /**
   * 开一段新叙述：前面已有内容就先空一行。
   *
   * 空行由 `\n\n` 表达，渲染层按 markdown 段落处理，两张段之间就是一行空白。
   */
  _breakLine() {
    if (!this.pendingBreak) return
    this.pendingBreak = false
    this.seg = ''
    if (this.text) this.text += '\n\n'
  }

  /** 新助手消息、新文本段或工具调用都建立新的最终文字边界。 */
  _newBoundary() {
    this.boundary += 1
    this.segmentBoundary = null
    this.finalText = ''
  }

  /** 开始当前边界的一段文字；只有 text.ended 时也要应用分段空行。 */
  _startSegment() {
    this._breakLine()
    this.seg = ''
    this.segmentBoundary = this.boundary
    this.segmentFinalOffset = this.finalText.length
    this.messageSegOffset = this.messageText.length
  }

  /** 文本增量：累加进当前这一段 */
  _pushText(s) {
    if (!s) return
    if (this.segmentBoundary !== this.boundary) this._startSegment()
    this.seg += s
    this.text += s
    if (this.assistantMessageID) {
      this.messageText += s
      this.finalText = this.messageText
    } else {
      this.finalText += s
    }
  }

  /**
   * 一段叙述的权威全文（`session.text.ended`）。
   *
   * 用它替换掉 delta 累加出来的同一段，避免同一段答案在正文里出现两遍。
   * 比当前段还短的全文忽略：那是残包，覆盖上去会丢内容。
   */
  _endSegment(full) {
    if (this.segmentBoundary !== this.boundary || full.length < this.seg.length) return
    this.text = this.text.slice(0, this.text.length - this.seg.length) + full
    this.seg = full
    if (this.assistantMessageID) {
      this.messageText = this.messageText.slice(0, this.messageSegOffset) + full
      this.finalText = this.messageText
    } else {
      this.finalText = this.finalText.slice(0, this.segmentFinalOffset) + full
    }
  }

  /** 只处理属于本 session 的事件，返回是否命中 */
  apply(event) {
    const d = event.data || {}
    if (d.sessionID !== this.sessionId || this.status !== 'running') return false
    this.updatedAt = Date.now()

    switch (event.type) {
      case 'session.execution.started':
        this.status = 'running'
        this.startedAt = this.startedAt || Date.now()
        break

      case 'session.step.started':
        this.steps += 1
        // 新的一段助手叙述开始：它产出的文本接在旧段后面，中间空一行。
        // 人类要求看到每一步的中间回复，挤在一起分不清哪句是哪步的，
        // 所以段与段之间空一行。思考过程仍然只保留最新一段——它默认不
        // 显示，开了也截断到尾部，攒起来没有意义
        if (d.assistantMessageID && d.assistantMessageID !== this.assistantMessageID) {
          this.assistantMessageID = d.assistantMessageID
          this.messageText = ''
          this.pendingBreak = true
          this._newBoundary()
          this.reasoning = ''
        }
        break

      case 'session.text.segment.started':
        this.pendingBreak = true
        this.boundary += 1
        this.segmentBoundary = null
        // 有消息 ID 时，工具后的文本段仍属于同一条助手消息。
        if (!this.assistantMessageID) this.finalText = ''
        break

      case 'session.reasoning.delta':
        this.reasoning += d.delta || ''
        break

      case 'session.text.delta':
        this._pushText(d.delta || '')
        break

      case 'session.text.ended':
        if (typeof d.text === 'string') {
          if (this.segmentBoundary !== this.boundary) this._startSegment()
          this._endSegment(d.text)
        }
        break

      // 工具名在 input.started 里给，参数在 called 里给，要分两步拼
      case 'session.tool.input.started': {
        this._newBoundary()
        if (this.assistantMessageID) this.finalText = this.messageText
        if (d.id && !this.tools.some((t) => t.id === d.id)) {
          this.tools.push({ id: d.id, name: d.name || 'tool', input: null, status: 'running', output: '' })
        }
        break
      }

      case 'session.tool.input.ended': {
        const t = this.tools.find((x) => x.id === d.id)
        if (t && !t.input && typeof d.text === 'string') {
          try {
            t.input = JSON.parse(d.text)
          } catch {
            t.input = { raw: d.text }
          }
        }
        break
      }

      case 'session.tool.called': {
        const id = d.id
        const existing = this.tools.find((t) => t.id === id)
        if (existing) {
          if (d.input) existing.input = d.input
          if (d.name && existing.name === 'tool') existing.name = d.name
        } else if (id) {
          this.tools.push({
            id,
            name: d.name || 'tool',
            input: d.input || null,
            status: 'running',
            output: '',
          })
        }
        break
      }

      case 'session.tool.success':
      case 'session.tool.failed':
      case 'session.tool.error': {
        const t = this.tools.find((x) => x.id === d.id)
        if (t) {
          t.status = event.type === 'session.tool.success' ? 'ok' : 'error'
          t.output = extractToolOutput(d)
        }
        break
      }

      case 'session.step.ended':
        this.finish = d.finish || null
        if (d.cost !== undefined) this.cost = d.cost
        if (d.tokens) this.tokens = d.tokens
        break

      case 'session.turn.state':
        this.turnState = d.state || null
        break

      case 'session.usage.updated':
        if (d.cost !== undefined) this.cost = d.cost
        if (d.tokens) this.tokens = d.tokens
        break

      case 'session.execution.succeeded':
        if (typeof d.stopReason === 'string') this.stopReason = d.stopReason
        if (typeof d.finalText === 'string') this.finalText = d.finalText
        this.status = 'done'
        break

      case 'session.execution.failed':
        this.status = 'failed'
        this.error = d.error || { message: '未知错误' }
        break

      case 'session.execution.interrupted':
      case 'session.execution.aborted':
        this.status = 'aborted'
        break

      default:
        break
    }
    if (this.status !== 'running') this.endedAt ??= this.updatedAt
    return true
  }

  toolSummary(limit = 6) {
    if (!this.tools.length) return ''
    const shown = this.tools.slice(-limit)
    const lines = shown.map((t) => {
      const label = TOOL_LABEL[t.name] || t.name
      const detail = describeToolInput(t.name, t.input)
      const mark = t.status === 'ok' ? '✓' : t.status === 'error' ? '✗' : '…'
      return `${mark} **${label}** ${detail ? '`' + truncate(detail, 60) + '`' : ''}`
    })
    const more = this.tools.length > limit ? `\n_…另有 ${this.tools.length - limit} 个工具调用_` : ''
    return lines.join('\n') + more
  }
}

function extractToolOutput(d) {
  if (Array.isArray(d.content)) {
    return d.content
      .map((c) => (typeof c === 'string' ? c : c?.text || ''))
      .join('\n')
  }
  if (typeof d.content === 'string') return d.content
  if (d.error) return typeof d.error === 'string' ? d.error : d.error.message || ''
  return ''
}

export function describeToolInput(name, input) {
  if (!input) return ''
  if (typeof input === 'string') return input
  if (input.command) return input.command
  if (input.filePath) return input.filePath
  if (input.path) return input.path
  if (input.pattern) return input.pattern
  if (input.query) return input.query
  if (input.url) return input.url
  if (input.title) return input.title
  const first = Object.values(input).find((v) => typeof v === 'string')
  return first || ''
}

export function truncate(str, n) {
  if (!str) return ''
  const s = String(str)
  return s.length <= n ? s : s.slice(0, n) + '…'
}

/** 超长文本保留尾部（流式输出最重要的内容在后面） */
export function clampBody(text, max) {
  if (!text) return ''
  if (text.length <= max) return text
  return `_（前 ${text.length - max} 字已省略）_\n…` + text.slice(-max)
}
