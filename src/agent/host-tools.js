/**
 * 宿主工具：让智能体以本成员的飞书身份说话。通过 MCP 注入 ACP 会话。
 *
 * 结构：守护进程内起一个只监听 127.0.0.1 的 MCP 服务（JSON-RPC over HTTP），每个成员的桥接注册一个随机令牌路径。
 *  - 智能体声明支持 http 类型 MCP：直接把 URL 交给它；
 *  - 否则交给它一个 stdio 的转发脚本（host-mcp-stdio.js），脚本把请求转到同一个 HTTP 服务。
 * 令牌只存在于本次进程内，路径即凭据；服务不接受带 Origin 头的浏览器请求。
 *
 * 取舍：每个会话多挂三个工具会让每轮多出几百 token。需要关闭时设置环境变量 OCB_AGENT_HOST_TOOLS=0。
 */
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER_NAME = 'feishu'
const STDIO_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'host-mcp-stdio.js')
const MCP_VERSION = '2025-03-26'

const TOOLS = [
  {
    name: 'send_message',
    description: '给一个飞书会话发消息，以本成员这个飞书应用的身份发出。用来把结论、进度或需要人知道的事告诉群里。只往 list_chats 列出的会话发。',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: '目标飞书会话 id（oc_ 开头）' },
        text: { type: 'string', description: '要发的内容，markdown 子集' },
        reply_to: { type: 'string', description: '可选，回复这条消息（带它的 id 就落在同一话题下）' },
      },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'list_chats',
    description: '列出这个成员知道的飞书会话：绑定键、会话 id、目录、当前会话。用来找到该往哪里发消息。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ask_human',
    description: '向一个飞书会话里的人提一个问题，等到回答或超时。需要人做决定、给确认、补信息时用。',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: '要问哪个飞书会话' },
        question: { type: 'string', description: '问题本身' },
        thread_id: { type: 'string', description: '可选，问在哪个话题下；不给就是主聊天流' },
        timeout_ms: { type: 'number', description: '等回答的毫秒数，默认 300000，上限 3600000' },
      },
      required: ['chat_id', 'question'],
    },
  },
]

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

/**
 * 工具实现。host = {transport, store, askHuman}，由桥接在飞书连上之后提供。
 */
export async function callTool(host, name, input = {}) {
  if (!host?.transport) return text('飞书连接还没有就绪', true)
  switch (name) {
    case 'send_message': {
      const chatId = String(input.chat_id || '')
      const body = String(input.text || '')
      if (!chatId || !body) return text('chat_id 与 text 都不能为空', true)
      const id = await host.transport.sendText(chatId, body, { replyTo: input.reply_to ? String(input.reply_to) : null })
      return text(`已发送，消息 id ${id}`)
    }
    case 'list_chats': {
      const chats = host.store?.all?.() || []
      if (!chats.length) return text('还没有任何会话绑定。')
      return text(chats.map((c) => `${c.key} | ${c.chatId} | 目录 ${c.directory || '未定'} | 会话 ${c.sessionId || '未绑定'}`).join('\n'))
    }
    case 'ask_human': {
      const chatId = String(input.chat_id || '')
      const question = String(input.question || '')
      if (!chatId || !question) return text('chat_id 与 question 都不能为空', true)
      if (typeof host.askHuman !== 'function') return text('这个成员不支持向人提问', true)
      const raw = Number(input.timeout_ms)
      const timeoutMs = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 3_600_000) : 300_000
      // 回答只收问题所在的 chat 与话题，别处的消息不会被吞
      const scopeKey = `chat:${chatId}|thread:${input.thread_id ? String(input.thread_id) : ''}`
      const answer = await host.askHuman(scopeKey, question, timeoutMs)
      return answer === null ? text('超时，没有人回答。', true) : text(answer)
    }
    default:
      return text(`未知工具 ${name}`, true)
  }
}

/** 处理一条 JSON-RPC 请求；通知返回 null */
export async function handleRpc(host, msg) {
  const { id, method, params } = msg || {}
  const ok = (result) => ({ jsonrpc: '2.0', id, result })
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (id === undefined || id === null) return null
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: params?.protocolVersion || MCP_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: '1' },
        instructions: '这些工具让你以这个飞书应用的身份在飞书里说话：send_message 发结论，list_chats 找会话，ask_human 向人提问。',
      })
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call':
      try {
        return ok(await callTool(host, params?.name, params?.arguments || {}))
      } catch (e) {
        return ok(text(`工具执行失败：${e.message}`, true))
      }
    default:
      return err(-32601, `不支持的方法 ${method}`)
  }
}

export function createHostToolsServer({ logger } = {}) {
  /** @type {Map<string, any>} token → host */
  const hosts = new Map()
  let server = null
  let port = 0

  async function start() {
    if (server) return
    server = createServer((req, res) => {
      const reply = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(body === undefined ? '' : JSON.stringify(body))
      }
      const m = /^\/mcp\/([a-f0-9]{32})$/.exec(req.url || '')
      const host = m && hosts.get(m[1])
      if (req.method !== 'POST' || !host || req.headers.origin) return reply(404, { error: 'not_found' })
      let raw = ''
      req.on('data', (c) => {
        raw += c
        if (raw.length > 2_000_000) req.destroy()
      })
      req.on('end', async () => {
        try {
          const msg = JSON.parse(raw)
          const out = Array.isArray(msg) ? (await Promise.all(msg.map((x) => handleRpc(host, x)))).filter(Boolean) : await handleRpc(host, msg)
          if (out === null || (Array.isArray(out) && !out.length)) {
            res.writeHead(202)
            res.end()
          } else reply(200, out)
        } catch (e) {
          logger?.warn?.(`宿主工具请求处理失败: ${e.message}`)
          reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        }
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    port = server.address().port
    server.unref()
  }

  return {
    start,
    async stop() {
      hosts.clear()
      if (server) await new Promise((r) => server.close(r))
      server = null
    },
    /** 登记一个成员的宿主；返回 {token, release()}。host 是可变对象，桥接之后可补充字段 */
    register(host) {
      const token = randomBytes(16).toString('hex')
      hosts.set(token, host)
      return { token, release: () => hosts.delete(token) }
    },
    /** 给会话挂载的 MCP 服务条目；智能体能力决定走 http 还是 stdio */
    mcpServersFor(token, caps) {
      if (!server) return []
      const url = `http://127.0.0.1:${port}/mcp/${token}`
      if (caps?.mcpCapabilities?.http) return [{ type: 'http', name: SERVER_NAME, url, headers: [] }]
      return [{ name: SERVER_NAME, command: process.execPath, args: [STDIO_SCRIPT], env: [{ name: 'OCB_HOST_MCP_URL', value: url }] }]
    },
  }
}

export const hostToolsEnabled = () => process.env.OCB_AGENT_HOST_TOOLS !== '0'
