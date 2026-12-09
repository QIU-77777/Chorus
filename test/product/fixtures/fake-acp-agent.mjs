#!/usr/bin/env node
/**
 * 假 ACP 智能体：用官方 SDK 说 ACP 协议，行为由环境变量与提示词里的关键字控制。
 *
 * 环境变量
 *   FAKE_STATE_DIR      会话持久化目录（跨进程重启时 loadSession / resumeSession 靠它）
 *   FAKE_REQUIRE_AUTH   =1：未认证时 session/new 返回 AUTH_REQUIRED；认证状态存在 FAKE_AUTH_FILE（缺省 FAKE_STATE_DIR/authed）
 *   FAKE_AUTH           agent（默认，authMethods 为 agent 类型）| terminal（终端类型）| none
 *   FAKE_RESUME         =1：声明 sessionCapabilities.resume；否则只声明 loadSession
 *   FAKE_BANNER         =1：启动时往 stdout 打印一行非 JSON 横幅
 *   FAKE_BACKGROUND_FOLLOWUP_DELAY_MS  后台续接文字延迟（默认 80ms）
 *   FAKE_LOG            把收到的关键请求以 JSON 行追加到这个文件（测试断言用）
 * 提示词关键字
 *   slow     分 20 块慢速输出，期间响应 session/cancel
 *   prompt-only  立即返回 prompt_only，随后继续发送工具更新与最终文字
 *   prompt-only-perm  立即返回 prompt_only，随后请求权限并输出最终文字
 *   empty-followup  立即返回 end_turn 且不输出文字，随后自动发送工具更新与最终文字
 *   background-followup  发已完成的子代理工具调用后返回 end_turn，随后延迟发送最终文字
 *   background-pending   发未完成的子代理工具调用后返回 prompt_only，随后延迟发送最终文字
 *   background-update    发子代理工具调用及启动完成更新后返回 prompt_only，随后延迟发送最终文字
 *   tool     先发 tool_call，再发 tool_call_update(completed)
 *   perm     发 session/request_permission，按用户选择继续或拒绝
 *   crash    直接以退出码 7 退出
 *   error    prompt 返回内部错误
 *   mcp      回复 session/new 时收到的 mcpServers（JSON）
 *   model    回复当前模型
 *   thought  回复当前思考强度
 *   whoami   回复进程看到的身份相关环境（JSON：pid、cwd、HOME 等），用于断言成员之间的隔离
 *   其他     回复 "echo: <原文>"，分两块流式输出
 */
import { Readable, Writable } from 'node:stream'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'

const stateDir = process.env.FAKE_STATE_DIR || ''
const requireAuth = process.env.FAKE_REQUIRE_AUTH === '1'
const authMode = process.env.FAKE_AUTH || 'agent'
const log = (o) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const configuredBackgroundFollowupDelay = Number(process.env.FAKE_BACKGROUND_FOLLOWUP_DELAY_MS)
const backgroundFollowupDelayMs = Number.isFinite(configuredBackgroundFollowupDelay) ? configuredBackgroundFollowupDelay : 80

if (process.env.FAKE_BANNER === '1') process.stdout.write('fake-acp-agent starting up (not json)\n')

// 登录状态独立于会话目录：真实智能体的登录目录由所有成员共享，会话目录按成员隔离
const authedFile = process.env.FAKE_AUTH_FILE || (stateDir && join(stateDir, 'authed'))
const isAuthed = () => !requireAuth || (authedFile && existsSync(authedFile))
const sessFile = (id) => join(stateDir, `session-${id}.json`)
const MODELS = [
  { value: 'fake-small', name: 'Fake Small' },
  { value: 'fake-large', name: 'Fake Large' },
]
const THOUGHT_LEVELS = [
  { value: 'low', name: '低' },
  { value: 'high', name: '高' },
]

class FakeAgent {
  constructor(conn) {
    this.conn = conn
    this.sessions = new Map()
    this.seq = 0
  }

  async initialize() {
    const authMethods =
      authMode === 'none'
        ? []
        : authMode === 'terminal'
          ? [{ id: 'fake-terminal', name: '终端登录', type: 'terminal', args: ['--login'], env: {} }]
          : [{ id: 'fake-login', name: '假登录' }]
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: 'fake-acp-agent', title: 'Fake Agent', version: '9.9.9' },
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: process.env.FAKE_HTTP_MCP === '1' },
        sessionCapabilities: { ...(process.env.FAKE_RESUME === '1' ? { resume: {} } : {}), delete: {} },
      },
      authMethods,
    }
  }

  async authenticate({ methodId }) {
    log({ m: 'authenticate', methodId })
    if (authedFile) {
      mkdirSync(dirname(authedFile), { recursive: true })
      writeFileSync(authedFile, '1')
    }
    return {}
  }

  #open(id, params) {
    const s = { id, cwd: params.cwd, model: 'fake-small', thought: 'low', cancelled: false, mcpServers: params.mcpServers || [] }
    this.sessions.set(id, s)
    if (stateDir) {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(sessFile(id), JSON.stringify({ id, cwd: params.cwd }))
    }
    return s
  }

  #configOptions(s) {
    return [
      { id: 'model', name: '模型', category: 'model', type: 'select', currentValue: s.model, options: MODELS },
      { id: 'thought_level', name: '思考强度', category: 'thought_level', type: 'select', currentValue: s.thought, options: THOUGHT_LEVELS },
    ]
  }

  async newSession(params) {
    if (!isAuthed()) throw acp.RequestError.authRequired()
    const id = `fake-${process.pid}-${++this.seq}`
    const s = this.#open(id, params)
    log({ m: 'newSession', cwd: params.cwd, mcpServers: params.mcpServers })
    // 模拟 pi-acp：建会话后在 _meta 里给出启动信息，并稍后把同一段文本当一条
    // agent 消息推下来（真实实现就是 setTimeout 之后整段发一次）
    const startupInfo = process.env.FAKE_STARTUP_INFO === '1' ? 'fake 1.0.0\n---\n\n## Extensions\n- demo.ts\n' : null
    if (startupInfo) setTimeout(() => { this.#say(id, startupInfo).catch(() => {}) }, 0)
    return { sessionId: id, configOptions: this.#configOptions(s), ...(startupInfo ? { _meta: { piAcp: { startupInfo } } } : {}) }
  }

  async #restore(params, replay) {
    if (!isAuthed()) throw acp.RequestError.authRequired()
    if (!stateDir || !existsSync(sessFile(params.sessionId))) throw acp.RequestError.resourceNotFound(params.sessionId)
    const s = this.#open(params.sessionId, params)
    if (replay) {
      // load 会把历史重放给客户端；客户端必须把它当作旧内容丢弃
      await this.conn.sessionUpdate({ sessionId: s.id, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'REPLAYED-USER' } } })
      await this.conn.sessionUpdate({ sessionId: s.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED-AGENT' } } })
    }
    return s
  }

  async loadSession(params) {
    log({ m: 'loadSession', sessionId: params.sessionId, mcpServers: params.mcpServers })
    const s = await this.#restore(params, true)
    return { configOptions: this.#configOptions(s) }
  }

  async resumeSession(params) {
    log({ m: 'resumeSession', sessionId: params.sessionId, mcpServers: params.mcpServers })
    const s = await this.#restore(params, false)
    return { configOptions: this.#configOptions(s) }
  }

  async setSessionConfigOption({ sessionId, configId, value }) {
    const s = this.sessions.get(sessionId)
    if (s && configId === 'model') s.model = value
    if (s && configId === 'thought_level') s.thought = value
    log({ m: 'setConfigOption', configId, value })
    return { configOptions: s ? this.#configOptions(s) : [] }
  }

  async deleteSession({ sessionId }) {
    this.sessions.delete(sessionId)
    return {}
  }

  async cancel({ sessionId }) {
    const s = this.sessions.get(sessionId)
    if (s) s.cancelled = true
    log({ m: 'cancel', sessionId })
  }

  #say(sessionId, text, kind = 'agent_message_chunk', messageId) {
    return this.conn.sessionUpdate({ sessionId, update: { sessionUpdate: kind, content: { type: 'text', text }, ...(messageId ? { messageId } : {}) } })
  }

  async prompt({ sessionId, prompt }) {
    const s = this.sessions.get(sessionId)
    if (!s) throw acp.RequestError.resourceNotFound(sessionId)
    s.cancelled = false
    const full = prompt.map((b) => (b.type === 'text' ? b.text : '')).join('')
    // 真实桥接给模型的正文带 <profile>/<context> 说明段，里面有 tool、error 等普通词；关键字只在 <task> 段里匹配
    const task = /<task>([\s\S]*?)<\/task>/.exec(full)
    const text = task ? task[1] : full
    log({ m: 'prompt', text })
    const usage = { totalTokens: 15, inputTokens: 10, outputTokens: 5 }

    if (text.includes('crash')) process.exit(7)
    if (text.includes('error')) throw acp.RequestError.internalError(undefined, '假智能体内部错误')

    if (text.includes('background-update')) {
      setTimeout(() => {
        this.#say(sessionId, 'background-update final').catch(() => {})
      }, backgroundFollowupDelayMs)
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_update', title: '启动后台子代理', kind: 'other', status: 'pending', rawInput: { task: 'background' } },
      })
      await sleep(10)
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_update', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '子代理已启动' } }] },
      })
      return { stopReason: 'prompt_only' }
    }

    if (text.includes('background-followup') || text.includes('background-pending')) {
      const pending = text.includes('background-pending')
      setTimeout(() => {
        this.#say(sessionId, pending ? 'background-pending final' : 'background-followup final').catch(() => {})
      }, backgroundFollowupDelayMs)
      if (pending) {
        await this.conn.sessionUpdate({
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_pending', title: '启动后台子代理', kind: 'other', status: 'pending', rawInput: { task: 'background' } },
        })
        return { stopReason: 'prompt_only' }
      }
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_bg', title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { task: 'background' } },
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('empty-followup')) {
      setTimeout(() => {
        Promise.resolve().then(async () => {
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call', toolCallId: 'ef1', title: '处理后台通知', kind: 'execute', status: 'in_progress', rawInput: { command: 'continue' } },
          })
          await sleep(20)
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'ef1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] },
          })
          await this.#say(sessionId, 'empty-followup final')
        }).catch(() => {})
      }, 10)
      return { stopReason: 'end_turn' }
    }

    if (text.includes('prompt-only-perm')) {
      setTimeout(() => {
        Promise.resolve().then(async () => {
          const r = await this.conn.requestPermission({
            sessionId,
            toolCall: { toolCallId: 'pop1', title: '写入 /tmp/x', kind: 'edit', locations: [{ path: '/tmp/x' }], rawInput: { command: 'echo hi > /tmp/x' } },
            options: [
              { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
              { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
            ],
          })
          await this.#say(sessionId, r.outcome.outcome === 'cancelled' ? 'cancelled' : `已授权:${r.outcome.optionId}`)
        }).catch(() => {})
      }, 10)
      return { stopReason: 'prompt_only' }
    }

    if (text.includes('prompt-only')) {
      setTimeout(() => {
        Promise.resolve().then(async () => {
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call', toolCallId: 'po1', title: '继续执行', kind: 'execute', status: 'in_progress', rawInput: { command: 'continue' } },
          })
          await sleep(250)
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'po1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] },
          })
          await sleep(20)
          await this.#say(sessionId, 'prompt-only final')
        }).catch(() => {})
      }, 10)
      return { stopReason: 'prompt_only' }
    }

    if (text.includes('slow')) {
      await this.#say(sessionId, '开始慢速输出。', 'agent_thought_chunk')
      for (let i = 0; i < 20; i++) {
        if (s.cancelled) return { stopReason: 'cancelled' }
        await this.#say(sessionId, `块${i} `)
        await sleep(60)
      }
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('tool')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: '运行 ls', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls -la' } },
      })
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'file-a\nfile-b' } }] },
      })
      await this.#say(sessionId, '工具已执行完毕。')
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('perm')) {
      const r = await this.conn.requestPermission({
        sessionId,
        toolCall: { toolCallId: 't2', title: '写入 /tmp/x', kind: 'edit', locations: [{ path: '/tmp/x' }], rawInput: { command: 'echo hi > /tmp/x' } },
        options: [
          { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
          { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
          { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
        ],
      })
      if (r.outcome.outcome === 'cancelled') return { stopReason: 'cancelled' }
      await this.#say(sessionId, r.outcome.optionId.startsWith('allow') ? `已授权:${r.outcome.optionId}` : `被拒绝:${r.outcome.optionId}`)
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('mcp')) {
      await this.#say(sessionId, JSON.stringify(s.mcpServers))
      return { stopReason: 'end_turn' }
    }
    if (text.includes('whoami')) {
      const keys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'LARKSUITE_CLI_CONFIG_DIR', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GH_TOKEN', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'E2E_TOOL_TOKEN', 'PATH']
      const seen = Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))
      await this.#say(sessionId, `WHOAMI${JSON.stringify({ pid: process.pid, cwd: s.cwd, env: seen, envKeys: Object.keys(process.env).sort() })}`)
      return { stopReason: 'end_turn' }
    }
    if (text.includes('model')) {
      await this.#say(sessionId, `model=${s.model}`)
      return { stopReason: 'end_turn' }
    }
    if (text.includes('thought')) {
      await this.#say(sessionId, `thought=${s.thought}`)
      return { stopReason: 'end_turn' }
    }

    await this.#say(sessionId, 'echo: ', 'agent_message_chunk', 'm1')
    await sleep(20)
    await this.#say(sessionId, text, 'agent_message_chunk', 'm1')
    return { stopReason: 'end_turn', usage }
  }
}

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
new acp.AgentSideConnection((conn) => new FakeAgent(conn), stream)
