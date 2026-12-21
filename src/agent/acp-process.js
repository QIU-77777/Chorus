/**
 * 一个 ACP 智能体子进程与它的 JSON-RPC 连接（官方 @agentclientprotocol/sdk）。
 *
 * 只负责「进程 + 协议握手 + 请求转发」；会话编排、事件翻译在 driver.js。
 * 客户端能力：不声明 fs 与 terminal（智能体用自己的工具读写文件、执行命令），
 * 声明 auth.terminal 以便智能体给出终端登录方式。
 */
import { EventEmitter } from 'node:events'
import { Readable, Transform, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { BRAND } from '../brand.js'
import { spawn } from '../platform/common.js'

export const AUTH_REQUIRED = -32000
const MAX_STDERR_LINES = 60

/** 只把 JSON 行交给协议层：npx 的提示、智能体启动横幅等非 JSON 行转到 onNoise，避免被当成协议错误 */
function jsonLineFilter(onNoise) {
  let buf = ''
  return new Transform({
    transform(chunk, _enc, cb) {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        const t = line.trim()
        if (t) {
          if (t[0] === '{' || t[0] === '[') this.push(line + '\n')
          else onNoise(t)
        }
        idx = buf.indexOf('\n')
      }
      cb()
    },
  })
}

export function isAuthRequired(err) {
  return Boolean(err) && (err.code === AUTH_REQUIRED || /auth(entication)?[ _-]?required/i.test(String(err.message || '')))
}

/**
 * @typedef {object} AcpHandlers
 * @property {(n:any)=>void} sessionUpdate  session/update 通知
 * @property {(req:any)=>Promise<any>} requestPermission  session/request_permission 请求
 */
export class AcpProcess extends EventEmitter {
  /**
   * @param {{command:string, args?:string[], env:Record<string,string>, cwd?:string, handlers:AcpHandlers, logger?:any,
   *   redact?:(s:string)=>string, platform?:any, clientName?:string, clientVersion?:string}} o
   */
  constructor({ command, args = [], env, cwd, handlers, logger, redact = (s) => s, platform, clientName = BRAND.command, clientVersion = '0' }) {
    super()
    this.command = command
    this.args = args
    this.env = env
    this.cwd = cwd
    this.handlers = handlers
    this.log = logger || console
    this.redact = redact
    this.platform = platform
    this.clientInfo = { name: clientName, version: clientVersion }
    this.child = null
    this.conn = null
    /** @type {any} initialize 的响应 */
    this.init = null
    this.exited = false
    this.stderrTail = []
  }

  get pid() {
    return this.child?.pid
  }
  get capabilities() {
    return this.init?.agentCapabilities || {}
  }
  get authMethods() {
    return normalizeAuthMethods(this.init?.authMethods)
  }

  /** 启动子进程并完成 initialize。失败时进程已被清理 */
  async start({ timeoutMs = 30_000 } = {}) {
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // 新进程组：停止时可以连同 npx 拉起的孙进程一起结束
      detached: process.platform !== 'win32',
    })
    this.child = child
    const spawned = new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.on('error', (err) => this.log.warn?.(`智能体进程错误: ${err.message}`))
    child.stdin.on('error', () => {})
    child.stderr.on('data', (d) => this.#onStderr(d))
    this.exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.exited = true
        resolve({ code, signal })
        this.emit('exit', { code, signal })
      })
    })

    try {
      await spawned
    } catch (err) {
      this.exited = true
      throw Object.assign(new Error(`无法启动智能体：${err.message}`), { code: 'spawn_failed' })
    }

    const filtered = child.stdout.pipe(jsonLineFilter((line) => this.log.debug?.(`智能体输出（非协议）: ${this.redact(line).slice(0, 200)}`)))
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(filtered))
    const handlers = this.handlers
    this.conn = new acp.ClientSideConnection(
      () => ({
        sessionUpdate: (n) => handlers.sessionUpdate(n),
        requestPermission: (r) => handlers.requestPermission(r),
      }),
      stream,
    )
    const initP = this.conn.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { auth: { terminal: true }, subagents: {} },
      clientInfo: this.clientInfo,
    })
    let timer
    try {
      // 握手阶段进程退出或超时：转成带 stderr 尾部的可读错误
      this.init = await Promise.race([
        initP,
        this.exitPromise.then(({ code, signal }) => {
          throw Object.assign(new Error(`智能体在初始化时退出（${signal || `code ${code}`}）${this.#stderrHint()}`), { code: 'exited_early' })
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Object.assign(new Error(`智能体初始化超时（${Math.round(timeoutMs / 1000)} 秒）${this.#stderrHint()}`), { code: 'init_timeout' })),
            timeoutMs,
          )
        }),
      ])
    } catch (err) {
      initP.catch(() => {})
      // SDK 在进程死掉时只会报「ACP connection closed」，真实原因（比如残缺缓存的 import
      // 失败）在 stderr 里。等一下退出信息，换成带退出码与 stderr 尾部的 exited_early，
      // 上层（driver 的残缺缓存清理）才能把它与普通连接问题区分开。
      if (!err.code && /connection closed/i.test(String(err.message)) && !this.exited) {
        const info = await Promise.race([this.exitPromise, new Promise((r) => setTimeout(() => r(null), 250))])
        if (info) {
          err = Object.assign(new Error(`智能体在初始化时退出（${info.signal || `code ${info.code}`}）${this.#stderrHint()}`), { code: 'exited_early' })
        }
      }
      await this.close()
      throw err
    } finally {
      clearTimeout(timer)
    }
    return this.init
  }

  #onStderr(d) {
    for (const line of d.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      const t = this.redact(line)
      this.emit('stderr', t)
      this.stderrTail.push(t)
      if (this.stderrTail.length > MAX_STDERR_LINES) this.stderrTail.shift()
      this.log.debug?.(`智能体 stderr: ${t.slice(0, 300)}`)
    }
  }
  #stderrHint() {
    const last = this.stderrTail.slice(-3).join(' | ')
    return last ? `：${last.slice(0, 400)}` : ''
  }

  // ---------- 协议请求（SDK 方法的薄封装） ----------

  newSession(params) {
    return this.conn.newSession(params)
  }
  /**
   * 把一个已有会话接回来：优先 resume（不重放历史），其次 load（会重放历史，调用方负责屏蔽重放事件）。
   * 智能体两者都不支持返回 null。
   */
  async restoreSession({ sessionId, cwd, mcpServers }) {
    const caps = this.capabilities
    if (caps.sessionCapabilities?.resume) {
      const response = await this.conn.resumeSession({ sessionId, cwd, mcpServers })
      return { how: 'resume', response: response || {} }
    }
    if (caps.loadSession) {
      const response = await this.conn.loadSession({ sessionId, cwd, mcpServers })
      return { how: 'load', response: response || {} }
    }
    return null
  }
  prompt(params) {
    return this.conn.prompt(params)
  }
  cancel(sessionId) {
    return this.conn.cancel({ sessionId })
  }
  authenticate(methodId) {
    return this.conn.authenticate({ methodId })
  }
  setConfigOption(params) {
    return this.conn.setSessionConfigOption(params)
  }
  /** 探测用的临时会话用完即清；清理失败不影响探测结果 */
  async dropSession(sessionId) {
    const sc = this.capabilities.sessionCapabilities || {}
    try {
      if (sc.delete) await this.conn.deleteSession({ sessionId })
      else if (sc.close) await this.conn.closeSession({ sessionId })
    } catch {
      /* 忽略 */
    }
  }

  /** 结束进程。先关 stdin 让智能体自行退出，超时后按进程组终止 */
  async close({ graceMs = 1500 } = {}) {
    const child = this.child
    if (!child) return
    try {
      child.stdin.end()
    } catch {
      /* 已关闭 */
    }
    if (!this.exited) {
      const done = await Promise.race([this.exitPromise.then(() => true), new Promise((r) => setTimeout(() => r(false), graceMs))])
      if (!done && child.pid) {
        if (this.platform?.process?.terminate) await this.platform.process.terminate(child.pid, { graceMs: 2000 }).catch(() => {})
        else child.kill('SIGKILL')
        await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, 2500))])
      }
    }
    this.exited = true
  }
}

/** ACP 的 authMethods → 对外统一形状。无 type 视为 agent；保留 terminal 的运行参数供终端登录使用 */
export function normalizeAuthMethods(list) {
  return (Array.isArray(list) ? list : []).map((m) => ({
    id: String(m.id),
    name: String(m.name || m.id),
    type: m.type === 'terminal' ? 'terminal' : m.type === 'env_var' ? 'env_var' : 'agent',
    ...(m.description ? { description: String(m.description) } : {}),
    ...(m.type === 'terminal' ? { args: m.args || [], env: m.env || {} } : {}),
  }))
}
