#!/usr/bin/env node
/**
 * 假 ACP 智能体：用官方 SDK 说 ACP 协议，行为由环境变量与提示词里的关键字控制。
 *
 * 环境变量
 *   FAKE_STATE_DIR      会话持久化目录（跨进程重启时 loadSession / resumeSession 靠它）
 *   FAKE_REQUIRE_AUTH   =1：未认证时 session/new 返回 AUTH_REQUIRED；认证状态存在 FAKE_AUTH_FILE（缺省 FAKE_STATE_DIR/authed）
 *   FAKE_AUTH           agent（默认，authMethods 为 agent 类型）| terminal（终端类型）| none
 *   FAKE_PROMPT_AUTH_ERROR  =1：session/new 照常成功，但 prompt 返回 AUTH_REQUIRED（issue #116 的
 *                            「握手自报已登录、实际调用 401」软性失效；FAKE_PROMPT_AUTH_ERROR_ONCE
 *                            给标记文件，文件存在时才生效，删掉即恢复）
 *   FAKE_RESUME         =1：声明 sessionCapabilities.resume；否则只声明 loadSession
 *   FAKE_BANNER         =1：启动时往 stdout 打印一行非 JSON 横幅
 *   FAKE_INIT_DELAY_MS   延迟 initialize 的响应（模拟 npx 冷装慢启动）
 *   FAKE_INIT_EXIT       =1：读到 initialize 前就退出（模拟残缺缓存导致适配器 import 失败）
 *   FAKE_INIT_EXIT_ONCE  标记文件路径：文件存在时退出一次并删除标记（测试「清理后重试成功」）
 *   FAKE_BACKGROUND_FOLLOWUP_DELAY_MS  后台续接文字延迟（默认 80ms）
 *   FAKE_CANCEL_RESIDUAL_MS  取消后残余文字延迟（默认 80ms）
 *   FAKE_TOOL_FINAL_DELAY_MS  普通工具完成后的最终文字延迟（默认 120ms）
 *   FAKE_TOOL_PROMPT_RETURN_MS  普通工具完成后 prompt 返回延迟（默认 100ms）
 *   FAKE_LOG            把收到的关键请求以 JSON 行追加到这个文件（测试断言用）
 * 提示词关键字
 *   slow     分 20 块慢速输出，期间响应 session/cancel
 *   cancel-residual  等待取消，取消后延迟发送残余文字
 *   prompt-only  立即返回 prompt_only，随后继续发送工具更新与最终文字
 *   prompt-only-perm  立即返回 prompt_only，随后请求权限并输出最终文字
 *   empty-followup  立即返回 end_turn 且不输出文字，随后自动发送工具更新与最终文字
 *   late-answer   立即返回 end_turn 且不输出文字，随后延迟发送同一 messageId 的长回答（迟到文字）
 *   late-activity 立即返回 end_turn 且不输出文字，稍后发 usage_update，再延迟发送最终文字
 *   no-answer     立即返回 end_turn 且不输出任何文字，也不再有后续更新
 *   background-followup  发已完成的子代理工具调用后返回 end_turn，随后延迟发送最终文字
 *   background-pending   发未完成的子代理工具调用后返回 prompt_only，随后延迟发送最终文字
 *   background-update    发子代理工具调用及启动完成更新后返回 prompt_only，随后延迟发送最终文字
 *   lifecycle-progress   v2 后台子代理启动，父会话输出进度，子代理完成后输出最终汇总
 *   lifecycle-pass        v2 后台子代理启动，父会话分块输出 [PASS]，子代理完成后输出最终汇总
 *   lifecycle-multi       v2 两个后台子代理乱序完成，全部完成后输出最终汇总
 *   lifecycle-late        v2 父会话 idle 后延迟输出迟到文字
 *   lifecycle-unknown     v2 父会话报告 unknown，用于验证有界超时
 *   lifecycle-requires-action  v2 父会话报告 requires_action，随后恢复 running
 *   lifecycle-stagger     v2 两个后台子代理错峰启动、错峰完成
 *   plain-pass           分块输出恰好 [PASS] 的普通最终文字；任务正文恰好为 [PASS] 时同样生效
 *   FAKE_V1_BACKGROUND=1  强制 lifecycle-* 使用 ACP v1 工具状态，不发送状态更新
 *   FAKE_LIFECYCLE_LATE_DELAY_MS  迟到文字延迟（默认 150ms）
 *   tool     先发 tool_call，再发 tool_call_update(completed)
 *   tool-late-final  普通工具完成后延迟返回最终文字，验证空回答窗口
 *   tool-stale-final 普通工具一直不更新（会被清理）后延迟返回最终文字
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
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'

// 模拟 npx 适配器因残缺缓存 import 失败：没响应 initialize 就退出。
// FAKE_INIT_EXIT_ONCE 给出标记文件：只在文件还在时退出一次（并删掉标记），之后正常启动。
if (process.env.FAKE_INIT_EXIT === '1' || (process.env.FAKE_INIT_EXIT_ONCE && existsSync(process.env.FAKE_INIT_EXIT_ONCE))) {
  if (process.env.FAKE_INIT_EXIT_ONCE) rmSync(process.env.FAKE_INIT_EXIT_ONCE, { force: true })
  process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '@anthropic-ai/claude-agent-sdk/sdk.mjs'\n")
  process.exit(1)
}

const stateDir = process.env.FAKE_STATE_DIR || ''
const requireAuth = process.env.FAKE_REQUIRE_AUTH === '1'
const authMode = process.env.FAKE_AUTH || 'agent'
const log = (o) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const later = (ms, fn) => { setTimeout(() => { fn().catch(() => {}) }, ms) }
const configuredBackgroundFollowupDelay = Number(process.env.FAKE_BACKGROUND_FOLLOWUP_DELAY_MS)
const backgroundFollowupDelayMs = Number.isFinite(configuredBackgroundFollowupDelay) ? configuredBackgroundFollowupDelay : 80

if (process.env.FAKE_BANNER === '1') process.stdout.write('fake-acp-agent starting up (not json)\n')

// 登录状态独立于会话目录：真实智能体的登录目录由所有成员共享，会话目录按成员隔离
const authedFile = process.env.FAKE_AUTH_FILE || (stateDir && join(stateDir, 'authed'))
const isAuthed = () => !requireAuth || (authedFile && existsSync(authedFile))
// issue #116 的软性认证失效：握手（session/new）照常成功，真实调用（prompt）才报认证错误。
// 只在标记文件存在时生效，删掉文件即「修好凭证」，用于验证状态回卷能恢复。
const promptAuthFail = () => {
  if (process.env.FAKE_PROMPT_AUTH_ERROR !== '1') return false
  const once = process.env.FAKE_PROMPT_AUTH_ERROR_ONCE
  return once ? existsSync(once) : true
}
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

  async initialize(params) {
    // 模拟冷装慢启动：initialize 响应前先等一段时间
    const initDelay = Number(process.env.FAKE_INIT_DELAY_MS)
    if (Number.isFinite(initDelay) && initDelay > 0) await sleep(initDelay)
    log({ m: 'initialize', params })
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

  #state(sessionId, state) {
    return this.conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'state_update', state: { state } } })
  }

  #subagent(sessionId, childSessionId, state) {
    return this.conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'subagent_update', sessionId: childSessionId, state: state ? { state } : null } })
  }

  #legacyBackgroundTerminal(sessionId, toolCallId, finalText, messageId) {
    setTimeout(() => {
      Promise.resolve().then(async () => {
        await this.conn.sessionUpdate({
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', _meta: { backgroundTaskTerminal: true } },
        })
        await this.#say(sessionId, finalText, 'agent_message_chunk', messageId)
      }).catch(() => {})
    }, backgroundFollowupDelayMs)
  }

  async #lifecycle(sessionId, text) {
    const v1 = process.env.FAKE_V1_BACKGROUND === '1'
    if (text.includes('lifecycle-late')) {
      if (!v1) await this.#state(sessionId, 'running')
      if (!v1) await this.#state(sessionId, 'idle')
      const delay = Number(process.env.FAKE_LIFECYCLE_LATE_DELAY_MS)
      const messageId = process.env.FAKE_LIFECYCLE_LATE_OMIT_MESSAGE_IDS === '1' ? null : 'late-final'
      later(Number.isFinite(delay) ? delay : 150, async () => {
        await this.#say(sessionId, 'lifecycle-late ', 'agent_message_chunk', messageId)
        await sleep(10)
        await this.#say(sessionId, 'final', 'agent_message_chunk', messageId)
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('lifecycle-unknown')) {
      await this.#state(sessionId, 'running')
      await this.#state(sessionId, 'unknown')
      return { stopReason: 'end_turn' }
    }

    if (text.includes('lifecycle-requires-action')) {
      await this.#state(sessionId, 'running')
      await this.#state(sessionId, 'requires_action')
      later(80, async () => {
        await this.#state(sessionId, 'running')
        await this.#say(sessionId, 'lifecycle-requires-action final', 'agent_message_chunk', 'requires-action-final')
        await this.#state(sessionId, 'idle')
      })
      return { stopReason: 'prompt_only' }
    }

    if (text.includes('lifecycle-stagger')) {
      const first = `${sessionId}:stagger-a`
      const second = `${sessionId}:stagger-b`
      await this.#state(sessionId, 'running')
      for (const [index, child] of [first, second].entries()) {
        if (index) await sleep(50)
        await this.conn.sessionUpdate({
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: `ses_fake:call_stagger_${index}`, title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { childSessionId: child } },
        })
        await this.#subagent(sessionId, child, 'running')
      }
      await this.#state(sessionId, 'idle')
      later(0, async () => {
        await sleep(40)
        await this.#subagent(sessionId, first, 'idle')
        await sleep(30)
        await this.#subagent(sessionId, second, 'idle')
        await this.#state(sessionId, 'running')
        await this.#say(sessionId, 'lifecycle-stagger final', 'agent_message_chunk', 'stagger-final')
        await this.#state(sessionId, 'idle')
      })
      return { stopReason: 'prompt_only' }
    }

    if (v1) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_v1', title: 'Agent', kind: 'other', status: 'pending' },
      })
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_v1', status: 'in_progress', rawInput: { task: 'background', run_in_background: true } },
      })
      if (process.env.FAKE_V1_LAUNCH_COMPLETED === '1') {
        await this.conn.sessionUpdate({
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_v1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '子代理已启动' } }] },
        })
      }
      const omitMessageIds = process.env.FAKE_V1_OMIT_MESSAGE_IDS === '1'
      if (text.includes('lifecycle-pass')) {
        await this.#say(sessionId, '[', 'agent_message_chunk', omitMessageIds ? null : 'v1-pass')
        await this.#say(sessionId, 'PASS]', 'agent_message_chunk', omitMessageIds ? null : 'v1-pass')
      } else await this.#say(sessionId, '正在检查后台结果。', 'agent_message_chunk', omitMessageIds ? null : 'v1-progress')
      later(backgroundFollowupDelayMs, async () => {
        if (process.env.FAKE_V1_USAGE_END !== '1') {
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_v1', status: 'completed', _meta: { backgroundTaskTerminal: true } },
          })
        }
        if (process.env.FAKE_V1_SUPPRESS_FINAL !== '1') {
          await this.#say(sessionId, `${text} final`, 'agent_message_chunk', omitMessageIds ? null : 'v1-final')
          if (process.env.FAKE_V1_USAGE_END === '1') {
            await this.conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 1234, size: 100000 } })
          }
        }
      })
      return { stopReason: 'end_turn' }
    }

    await this.#state(sessionId, 'running')
    const children = text.includes('lifecycle-multi') ? [`${sessionId}:child-a`, `${sessionId}:child-b`] : [`${sessionId}:child`]
    for (const child of children) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: `ses_fake:call_${children.indexOf(child) + 1}`, title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { childSessionId: child } },
      })
      await this.#subagent(sessionId, child, 'running')
    }
    await this.#state(sessionId, 'idle')
    if (text.includes('lifecycle-pass')) {
      await this.#say(sessionId, '[', 'agent_message_chunk', 'lifecycle-pass-progress')
      await this.#say(sessionId, 'PASS]', 'agent_message_chunk', 'lifecycle-pass-progress')
    } else if (!text.includes('lifecycle-multi')) await this.#say(sessionId, '正在检查后台结果。', 'agent_message_chunk', 'lifecycle-progress')
    later(text.includes('lifecycle-multi') ? 120 : 70, async () => {
      // 第二个子代理先完成，验证多个后台任务必须全部结束。
      for (const child of [...children].reverse()) {
        if (children.length > 1) {
          await this.conn.sessionUpdate({ sessionId: child, update: { sessionUpdate: 'state_update', state: { state: 'idle' } } })
        } else await this.#subagent(sessionId, child, 'idle')
      }
      await this.#state(sessionId, 'running')
      if (children.length > 1) await this.#say(sessionId, '中间整理', 'agent_message_chunk', 'multi-intermediate')
      await this.#say(sessionId, `${text} final`, 'agent_message_chunk', `${text}-final`)
      await this.#state(sessionId, 'idle')
    })
    return { stopReason: 'prompt_only' }
  }

  async prompt({ sessionId, prompt }) {
    const s = this.sessions.get(sessionId)
    if (!s) throw acp.RequestError.resourceNotFound(sessionId)
    s.cancelled = false
    // 软性认证失效要放在关键字匹配之前：任何 prompt 都被拒，模拟真实模型调用 401
    if (promptAuthFail()) throw acp.RequestError.authRequired({ provider: 'fake' }, 'Invalid credential')
    const full = prompt.map((b) => (b.type === 'text' ? b.text : '')).join('')
    // 真实桥接给模型的正文带 <profile>/<context> 说明段，里面有 tool、error 等普通词；关键字只在 <task> 段里匹配
    const task = /<task>([\s\S]*?)<\/task>/.exec(full)
    const text = task ? task[1] : full
    log({ m: 'prompt', text })
    const usage = { totalTokens: 15, inputTokens: 10, outputTokens: 5 }

    if (text.includes('crash')) process.exit(7)
    if (text.includes('error')) throw acp.RequestError.internalError(undefined, '假智能体内部错误')
    if (/^lifecycle-(progress|pass|multi|late|unknown|requires-action|stagger)$/.test(text)) return this.#lifecycle(sessionId, text)
    if (text.includes('plain-pass') || text.trim() === '[PASS]') {
      await this.#say(sessionId, '[', 'agent_message_chunk', 'plain-pass')
      await this.#say(sessionId, 'PASS]', 'agent_message_chunk', 'plain-pass')
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('background-update')) {
      this.#legacyBackgroundTerminal(sessionId, 'ses_fake:call_update', 'background-update final', 'bg-update-final')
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

    if (text.includes('execute-background')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'call_exec_bg', name: 'shell', title: 'shell', kind: 'execute', status: 'pending', rawInput: { cwd: s.cwd } },
      })
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_exec_bg', kind: 'execute', status: 'in_progress', rawInput: { background: true, command: 'sleep 5' } },
      })
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_exec_bg', kind: 'execute', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'moved to background' } }] },
      })
      await this.#say(sessionId, 'FIRST_REPLY', 'agent_message_chunk', 'exec-bg-first')
      const delay = Number(process.env.FAKE_EXECUTE_BG_WAKE_MS)
      later(Number.isFinite(delay) ? delay : 120, async () => {
        await this.#say(sessionId, 'SECOND_AFTER_BG', 'agent_message_chunk', 'exec-bg-second')
      })
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('background-answer-post-progress')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_answer_post', title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { task: 'background' } },
      })
      await this.#say(sessionId, '真实答复', 'agent_message_chunk', 'bg-post-real')
      setTimeout(() => {
        Promise.resolve().then(async () => {
          await sleep(20)
          await this.#say(sessionId, '正在检查后台结果。', 'agent_message_chunk', 'bg-post-progress')
          await sleep(20)
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_answer_post', status: 'completed', _meta: { backgroundTaskTerminal: true } },
          })
          await sleep(5)
          await this.#say(sessionId, '[PASS]', 'agent_message_chunk', 'bg-post-pass')
        }).catch(() => {})
      }, backgroundFollowupDelayMs)
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('background-prompt-only-pass')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_prompt_only', title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { task: 'background' } },
      })
      await this.#say(sessionId, '正在检查后台结果。', 'agent_message_chunk', 'bg-prompt-only-progress')
      setTimeout(() => {
        Promise.resolve().then(async () => {
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_prompt_only', status: 'completed', _meta: { backgroundTaskTerminal: true } },
          })
          await sleep(5)
          await this.#say(sessionId, '[PASS]', 'agent_message_chunk', 'bg-prompt-only-pass')
        }).catch(() => {})
      }, backgroundFollowupDelayMs)
      return { stopReason: 'prompt_only' }
    }

    if (text.includes('background-progress-pass')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_progress_pass', title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { task: 'background' } },
      })
      await this.#say(sessionId, '正在检查后台结果。', 'agent_message_chunk', 'bg-progress')
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_progress_pass', status: 'completed', _meta: { backgroundTaskTerminal: true } },
      })
      await this.#say(sessionId, '[PASS]', 'agent_message_chunk', 'bg-progress-pass')
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('background-answer-pass')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_answer_pass', title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { task: 'background' } },
      })
      await this.#say(sessionId, '后台前的真实答复', 'agent_message_chunk', 'bg-answer-real')
      setTimeout(() => {
        Promise.resolve().then(async () => {
          await this.conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'ses_fake:call_answer_pass', status: 'completed', _meta: { backgroundTaskTerminal: true } },
          })
          await sleep(5)
          await this.#say(sessionId, '[PASS]', 'agent_message_chunk', 'bg-answer-pass')
        }).catch(() => {})
      }, backgroundFollowupDelayMs)
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('background-pass-followup')) {
      this.#legacyBackgroundTerminal(sessionId, 'ses_fake:call_pass', 'background-pass-followup final', 'bg-pass-final')
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_fake:call_pass', title: '启动后台子代理', kind: 'other', status: 'completed', rawInput: { task: 'background' } },
      })
      await this.#say(sessionId, '[', 'agent_message_chunk', 'bg-pass')
      await this.#say(sessionId, 'PASS]', 'agent_message_chunk', 'bg-pass')
      return { stopReason: 'end_turn' }
    }

    if (text.includes('background-followup') || text.includes('background-pending')) {
      const pending = text.includes('background-pending')
      this.#legacyBackgroundTerminal(sessionId, pending ? 'ses_fake:call_pending' : 'ses_fake:call_bg', pending ? 'background-pending final' : 'background-followup final', 'bg-followup-final')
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

    if (text.includes('tool-title-false-positive')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'fp-bg-title',
          title: 'rg -n "backgroundTools|subagent_update" src',
          kind: 'execute',
          status: 'completed',
          rawInput: { command: 'rg -n "backgroundTools|subagent_update" src' },
        },
      })
      await this.#say(sessionId, 'tool-title-false-positive final', 'agent_message_chunk', 'tool-title-false-positive')
      return { stopReason: 'end_turn', usage }
    }

    // 同一回合先给真实答复、再由后台续接触发一条 [PASS]：整轮不能因此变成静默。
    if (text.includes('answer-then-pass')) {
      await this.#say(sessionId, '真实答复', 'agent_message_chunk', 'answer-then-pass-real')
      await this.#say(sessionId, '[PASS]', 'agent_message_chunk', 'answer-then-pass-pass')
      return { stopReason: 'end_turn', usage }
    }

    // 迟到的长回答：prompt 先返回 end_turn，之后同一 messageId 分块推文字。
    if (text.includes('late-answer')) {
      const startMs = Number(process.env.FAKE_LATE_ANSWER_START_MS)
      const gapMs = Number(process.env.FAKE_LATE_ANSWER_GAP_MS)
      const messageId = process.env.FAKE_LATE_OMIT_MESSAGE_IDS === '1' ? null : 'late-answer'
      later(Number.isFinite(startMs) ? startMs : 120, async () => {
        await this.#say(sessionId, '迟到的', 'agent_message_chunk', messageId)
        await sleep(Number.isFinite(gapMs) ? gapMs : 20)
        await this.#say(sessionId, '长回答', 'agent_message_chunk', messageId)
      })
      return { stopReason: 'end_turn' }
    }

    // 空回答窗口内的活动：end_turn 之后先来一条 usage_update，再来最终文字；
    // 驱动必须把收尾窗口按最后一次活动重新计时，不能提前按空回答结束。
    if (text.includes('late-activity')) {
      const activityMs = Number(process.env.FAKE_LATE_ACTIVITY_MS)
      const answerMs = Number(process.env.FAKE_LATE_ANSWER_MS)
      later(Number.isFinite(activityMs) ? activityMs : 120, async () => {
        await this.conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 1234, size: 100000 } })
      })
      later(Number.isFinite(answerMs) ? answerMs : 260, async () => {
        await this.#say(sessionId, 'late-activity final', 'agent_message_chunk', 'late-activity')
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('no-answer')) return { stopReason: 'end_turn' }

    if (text.includes('stale-tool')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'po1', title: '继续执行', kind: 'execute', status: 'in_progress', rawInput: { command: 'continue' } },
      })
      return { stopReason: 'prompt_only' }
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

    if (text.includes('cancel-residual')) {
      await this.#state(sessionId, 'running')
      const delay = Number(process.env.FAKE_CANCEL_RESIDUAL_MS)
      later(Number.isFinite(delay) ? delay : 80, async () => {
        await this.#say(sessionId, 'residual', 'agent_message_chunk', 'residual')
      })
      while (!s.cancelled) await sleep(10)
      return { stopReason: 'cancelled' }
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

    if (text.includes('tool-long-pause')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tool-long', title: '运行耗时命令', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 999' } },
      })
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-long', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] },
      })
      const pauseMs = Number(process.env.FAKE_TOOL_LONG_PAUSE_MS)
      await sleep(Number.isFinite(pauseMs) ? pauseMs : 120)
      await this.#say(sessionId, 'tool-long-pause final', 'agent_message_chunk', 'tool-long-pause')
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('tool-stale-final')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tool-stale', title: '运行 long-task', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 999' } },
      })
      const staleAnswerDelay = Number(process.env.FAKE_TOOL_FINAL_DELAY_MS)
      later(Number.isFinite(staleAnswerDelay) ? staleAnswerDelay : 120, async () => {
        await this.#say(sessionId, 'tool-stale-final answer', 'agent_message_chunk', 'tool-stale-final')
      })
      return { stopReason: 'end_turn', usage }
    }

    if (text.includes('tool-late-final')) {
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tool-late', title: '运行 pwd', kind: 'execute', status: 'in_progress', rawInput: { command: 'pwd' } },
      })
      await this.conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-late', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '/work' } }] },
      })
      const answerDelay = Number(process.env.FAKE_TOOL_FINAL_DELAY_MS)
      const returnDelay = Number(process.env.FAKE_TOOL_PROMPT_RETURN_MS)
      later(Number.isFinite(answerDelay) ? answerDelay : 120, async () => {
        await this.#say(sessionId, 'tool-late-final answer', 'agent_message_chunk', 'tool-late-final')
      })
      await sleep(Number.isFinite(returnDelay) ? returnDelay : 100)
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
