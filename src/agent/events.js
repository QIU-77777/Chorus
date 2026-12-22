/**
 * AgentDriver 事件 → 桥接运行态事件（src/render.js 的 RunState 消费的 session.* 一族）。
 *
 * 这一层只做形状翻译，聚合归 RunState。驱动事件见 src/agent/driver.js 的 AgentEvent。
 */

/** ACP 工具类别 → RunState 的工具名（决定卡片上的中文标签）。未知类别沿用工具标题 */
const KIND_TO_NAME = {
  execute: 'bash',
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  search: 'grep',
  fetch: 'webfetch',
  think: 'think',
}

export function toolNameOf(kind, title) {
  return KIND_TO_NAME[kind] || String(title || 'tool').slice(0, 40)
}

/** 工具输入：智能体给了结构化参数就用它，否则退回人读的标题 */
function toolInputOf(data) {
  const raw = data.input
  if (raw && typeof raw === 'object' && Object.keys(raw).length) return raw
  if (typeof raw === 'string' && raw) return { raw }
  return data.title ? { title: data.title } : null
}

/** 工具产出文本：ACP 的 content 是 {type:'content', content:{type:'text',text}} / diff / terminal 的混合数组 */
export function toolContentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => {
      if (c?.type === 'content' && c.content?.type === 'text') return c.content.text || ''
      if (c?.type === 'diff') return `修改 ${c.path || ''}`
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * 建一个翻译器。会话内的状态（上一条消息 id、已登记的工具）放在闭包里。
 * @returns {(ev:{type:string, sessionId:string, data:any}) => {type:string, data:object}[]}
 */
export function createEventTranslator() {
  const lastMessage = new Map()
  const tools = new Map()
  const afterTool = new Set()
  const firstText = new Set()

  return (ev) => {
    const sid = ev.sessionId
    const d = ev.data || {}
    const base = { sessionID: sid, ...(ev.turnId ? { turnId: ev.turnId } : {}) }

    switch (ev.type) {
      case 'turn_started':
        lastMessage.delete(sid)
        tools.delete(sid)
        afterTool.delete(sid)
        firstText.add(sid)
        return [{ type: 'session.execution.started', data: base }]

      case 'text': {
        const out = []
        // 智能体换了一条消息：RunState 据此在两段叙述之间空一行
        if (d.messageId && lastMessage.get(sid) !== d.messageId) {
          lastMessage.set(sid, d.messageId)
          out.push({ type: 'session.step.started', data: { ...base, assistantMessageID: d.messageId } })
        } else if (afterTool.has(sid) || firstText.has(sid)) {
          // ACP 常省略 messageId；工具调用是实际可观测的助手答复边界。
          out.push({ type: 'session.text.segment.started', data: base })
        }
        afterTool.delete(sid)
        firstText.delete(sid)
        out.push({ type: 'session.text.delta', data: { ...base, delta: d.delta || '' } })
        return out
      }

      case 'thought':
        return [{ type: 'session.reasoning.delta', data: { ...base, delta: d.delta || '' } }]

      case 'tool_call': {
        afterTool.add(sid)
        const set = tools.get(sid) || new Set()
        tools.set(sid, set)
        const name = toolNameOf(d.kind, d.title)
        const input = toolInputOf(d)
        const out = []
        if (!set.has(d.id)) {
          set.add(d.id)
          out.push({ type: 'session.tool.input.started', data: { ...base, id: d.id, name } })
        }
        out.push({ type: 'session.tool.called', data: { ...base, id: d.id, name, input } })
        if (d.status === 'completed' || d.status === 'failed') out.push(toolEnd(base, d))
        return out
      }

      case 'tool_update': {
        const set = tools.get(sid) || new Set()
        tools.set(sid, set)
        const out = []
        if (!set.has(d.id)) {
          set.add(d.id)
          out.push({ type: 'session.tool.input.started', data: { ...base, id: d.id, name: toolNameOf(d.kind, d.title) } })
        }
        if (d.status === 'completed' || d.status === 'failed') {
          const input = toolInputOf(d)
          if (input) out.push({ type: 'session.tool.called', data: { ...base, id: d.id, name: toolNameOf(d.kind, d.title), input } })
          out.push(toolEnd(base, d))
        } else {
          const input = toolInputOf(d)
          if (input) out.push({ type: 'session.tool.called', data: { ...base, id: d.id, input } })
        }
        return out
      }

      case 'usage': {
        const t = d.tokens
        const data = { ...base }
        if (t) data.tokens = { input: t.input || 0, output: t.output || 0, ...(t.reasoning ? { reasoning: t.reasoning } : {}), ...(t.cacheRead ? { cacheRead: t.cacheRead } : {}) }
        if (d.cost && typeof d.cost.amount === 'number') data.cost = d.cost.amount
        return data.tokens || data.cost !== undefined ? [{ type: 'session.usage.updated', data }] : []
      }

      case 'turn_state':
        return [{ type: 'session.turn.state', data: { ...base, state: d.state || null, reason: d.reason || null } }]

      case 'done': {
        const reason = d.stopReason
        if (reason === 'cancelled') return [{ type: 'session.execution.aborted', data: base }]
        if (reason === 'refusal') return [{ type: 'session.execution.failed', data: { ...base, error: { message: '模型拒绝了这次请求（refusal）' } } }]
        if (reason === 'background_timeout') return [{ type: 'session.execution.failed', data: { ...base, error: { message: '后台任务等待超时，未能确认最终输出。' } } }]
        if (reason === 'unknown_timeout') return [{ type: 'session.execution.failed', data: { ...base, error: { message: '会话状态等待超时，未能确认最终输出。' } } }]
        const out = []
        let notice = ''
        if (reason === 'max_tokens' || reason === 'max_turn_requests') {
          const why = reason === 'max_tokens' ? '输出长度达到上限' : '步数达到上限'
          notice = `\n\n_（${why}，回答可能不完整）_`
          out.push({ type: 'session.text.delta', data: { ...base, delta: notice } })
        }
        const finalText = reason === 'empty_answer' ? '' : typeof d.finalText === 'string' ? d.finalText + notice : undefined
        out.push({ type: 'session.execution.succeeded', data: { ...base, ...(reason ? { stopReason: reason } : {}), ...(finalText !== undefined ? { finalText } : {}) } })
        return out
      }

      case 'error':
        return [{ type: 'session.execution.failed', data: { ...base, error: { message: d.message || '执行失败', code: d.code } } }]

      case 'permission_request':
        return [{ type: 'session.permission.asked', data: { ...base, request: permissionRequestOf(sid, d) } }]

      case 'model':
        return d.model ? [{ type: 'backend.meta', data: { ...base, model: d.model } }] : []

      default:
        // plan 等暂无展示位置
        return []
    }
  }
}

function toolEnd(base, d) {
  const type = d.status === 'completed' ? 'session.tool.success' : 'session.tool.failed'
  return { type, data: { ...base, id: d.id, content: toolContentText(d.content) } }
}

/** 权限请求 → 权限卡片需要的形状。kinds 记录智能体实际给了哪几类选项，卡片据此隐藏不存在的按钮 */
function permissionRequestOf(sid, d) {
  return {
    id: d.id,
    sessionID: sid,
    // 工具类别（ACP ToolKind）：待办里要说清在等的是哪一类操作
    kind: d.kind || null,
    action: d.title || d.kind || '工具调用',
    resources: (d.locations || []).map((l) => l.path).filter(Boolean),
    message: d.description || '',
    kinds: (d.options || []).map((o) => o.kind),
  }
}
