/**
 * AgentDriver：一个成员的 ACP 智能体子进程与它的会话。契约全文见 docs/product/contract.md §6.1。
 *
 * 一个成员一个子进程，进程内多个会话（每个飞书话题一个）。进程意外退出时，进行中的回合以 error 事件收尾，
 * 下一次 prompt 自动重启进程并按 resume / load 把会话接回来；接不回来就开新会话（返回 resumed:false）。
 *
 * @typedef {object} AgentProbeResult
 * @property {string} registryId
 * @property {'ready'|'needs_login'|'not_installed'|'error'} state
 * @property {boolean} installed
 * @property {boolean|null} loggedIn  无法判断时为 null
 * @property {string|null} version
 * @property {string|null} binPath
 * @property {{id:string, name:string, type:string}[]} authMethods  ACP initialize 返回的登录方式
 * @property {string|null} error
 *
 * @typedef {object} AgentEvent  driver.events 上的事件（EventEmitter 'event'）
 * @property {'turn_started'|'session'|'model'|'text'|'thought'|'tool_call'|'tool_update'|'plan'|'usage'|'done'|'error'|'permission_request'} type
 * @property {string} sessionId  桥接会话 id（prompt 的 sessionKey）
 * @property {object} data
 *
 * @typedef {object} PromptRequest
 * @property {string} sessionKey  桥接会话 id
 * @property {string} text
 * @property {string} [cwd]
 * @property {boolean} [resume]  true 且给了 acpSessionId 时先尝试接回原会话
 * @property {string|null} [acpSessionId]
 * @property {string|null} [model]  member.agent.model；会话建立后经 session/set_config_option 设置
 * @property {'queue'|'cancel'} [onBusy]  该会话上一回合未结束时：排队（默认）或取消后重发
 *
 * @typedef {object} AgentDriver
 * @property {import('node:events').EventEmitter} events  事件名固定 'event'，载荷 AgentEvent；另有 'exit'、'auth_required'
 * @property {() => Promise<AgentProbeResult>} probe
 * @property {(opts?:{methodId?:string, signal?:AbortSignal, onInteraction?:(i:{url?:string, code?:string, command?:string, message?:string})=>void}) => Promise<{loggedIn:boolean}>} login
 * @property {(member:import('../daemon/member-schema.js').Member, opts:{env:Record<string,string>, redactions?:string[]}) => Promise<void>} start
 * @property {() => Promise<void>} stop
 * @property {(req:PromptRequest) => Promise<{stopReason:string, acpSessionId:string, resumed:boolean}>} prompt
 * @property {(sessionKey:string) => Promise<boolean>} cancel
 * @property {(permissionRequestId:string, optionId:string|null) => boolean} answerPermission  null 表示拒绝/取消
 */
import { EventEmitter } from 'node:events'
import { ApiError } from '../daemon/api-error.js'
import { AcpProcess, isAuthRequired } from './acp-process.js'
import { modelsFromConfig, probeLaunch } from './probe.js'
import { runLogin } from './login.js'

/** 取消后智能体迟迟不回应时，等多久强制结束进程 */
const CANCEL_GRACE_MS = 15_000

/** 值看起来像密钥的环境变量：日志里抹掉 */
const SECRET_KEY_RE = /(TOKEN|SECRET|PASSWORD|PRIVATE|API_?KEY|CREDENTIAL)/i

export function buildRedactor(env = {}, extra = []) {
  const values = new Set(extra.filter((v) => typeof v === 'string' && v.length >= 6))
  for (const [k, v] of Object.entries(env)) if (SECRET_KEY_RE.test(k) && typeof v === 'string' && v.length >= 6) values.add(v)
  const list = [...values].sort((a, b) => b.length - a.length)
  return (s) => list.reduce((acc, v) => acc.split(v).join('***'), String(s))
}

/**
 * @param {object} o
 * @param {string} o.registryId
 * @param {() => import('./detect.js').LaunchSpec|null} o.resolveLaunch  本机启动方式；null = 未安装
 * @param {string} o.probeCwd  探测与登录使用的临时目录
 * @param {object} [o.platform]
 * @param {object} [o.logger]
 * @param {() => Record<string,string>} [o.baseEnv]  探测与登录用的环境（真实环境，用于读取用户已有的登录状态）
 * @param {string} [o.clientVersion]
 * @returns {AgentDriver}
 */
export function createAcpDriver({ registryId, resolveLaunch, probeCwd, platform, logger, baseEnv = () => ({ ...process.env }), clientVersion = '0' }) {
  const log = logger || console
  const events = new EventEmitter()
  events.setMaxListeners(50)

  /** @type {AcpProcess|null} */
  let proc = null
  let starting = null
  let stopping = false
  let member = null
  let env = null
  let redact = (s) => s
  let permSeq = 0
  /** @type {Map<string, {acpId:string, cwd:string, loading:boolean, proc:AcpProcess}>} */
  const live = new Map()
  /** ACP 会话 id → 桥接会话 id */
  const byAcp = new Map()
  /** 回合：sessionKey → {done:Promise, cancelled:boolean, abort:(err)=>void} */
  const turns = new Map()
  /** 权限请求：id → {resolve, sessionKey} */
  const perms = new Map()

  const emit = (type, sessionId, data = {}, turn = turns.get(sessionId)) => events.emit('event', { type, sessionId, data, ...(turn?.turnId ? { turnId: turn.turnId } : {}) })

  // ---------- 来自智能体的通知与请求 ----------

  function onSessionUpdate(n) {
    const key = byAcp.get(n.sessionId)
    const s = key && live.get(key)
    // 恢复会话时智能体会重放历史：那不是新内容，丢弃
    if (!s || s.loading || !turns.has(key) || turns.get(key).ended) return
    const u = n.update || {}
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && u.content.text) {
          // 智能体启动时可能把「环境/技能/扩展」清单当一条消息推下来（pi-acp 就是）。
          // 那是 harness 的启动信息，不是模型的话；照抄进最终答复会变成开头一大段噪音。
          // session/new 的响应里有 _meta.piAcp.startupInfo，文本与它完全相同就丢掉。
          // 用整段相等而不是「第一块」「前缀」，因为这段推送是 setTimeout 排的，
          // 可能落在回合第一块之后，按位置判断会漏。
          if (s.startupText && u.content.text === s.startupText) break
          emit('text', key, { delta: u.content.text, messageId: u.messageId || null })
        }
        break
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && u.content.text) emit('thought', key, { delta: u.content.text })
        break
      case 'tool_call':
        emit('tool_call', key, toolData(u))
        break
      case 'tool_call_update':
        emit('tool_update', key, toolData(u))
        break
      case 'plan':
        emit('plan', key, { entries: u.entries || [] })
        break
      case 'usage_update':
        emit('usage', key, { context: { used: u.used, size: u.size }, cost: u.cost || null })
        break
      default:
        break
    }
  }

  function toolData(u) {
    return {
      id: u.toolCallId,
      title: u.title || null,
      kind: u.kind || null,
      status: u.status || null,
      input: u.rawInput ?? null,
      content: u.content || null,
      locations: u.locations || [],
    }
  }

  function onRequestPermission(req) {
    const key = byAcp.get(req.sessionId)
    if (!key) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    const id = `perm-${++permSeq}`
    return new Promise((resolve) => {
      perms.set(id, { resolve, sessionKey: key })
      const tc = req.toolCall || {}
      emit('permission_request', key, {
        id,
        title: tc.title || null,
        kind: tc.kind || null,
        locations: tc.locations || [],
        description: tc.rawInput?.command || null,
        options: (req.options || []).map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      })
    })
  }

  function cancelPermissions(sessionKey) {
    for (const [id, p] of [...perms]) {
      if (sessionKey && p.sessionKey !== sessionKey) continue
      perms.delete(id)
      p.resolve({ outcome: { outcome: 'cancelled' } })
    }
  }

  // ---------- 进程 ----------

  function launchFor() {
    const base = resolveLaunch()
    if (!base) {
      throw new ApiError(409, 'agent_not_installed', '这个本地智能体没有安装，请先在「本地智能体」页面安装', { owner: 'T1' })
    }
    const extra = member?.agent?.extraArgs || []
    return { ...base, args: [...base.args, ...extra] }
  }

  async function ensureProc() {
    if (proc && !proc.exited) return proc
    if (starting) return starting
    starting = (async () => {
      const launch = launchFor()
      const p = new AcpProcess({
        command: launch.command,
        args: launch.args,
        env: { ...(env || baseEnv()), ...launch.env },
        cwd: member?.agent?.cwd,
        handlers: { sessionUpdate: onSessionUpdate, requestPermission: onRequestPermission },
        logger: log,
        redact,
        platform,
        clientVersion,
      })
      p.on('exit', (info) => onProcExit(p, info))
      try {
        await p.start()
      } catch (err) {
        throw new ApiError(500, 'agent_start_failed', `本地智能体启动失败：${err.message}`, { owner: 'T1' })
      }
      proc = p
      return p
    })().finally(() => {
      starting = null
    })
    return starting
  }

  function onProcExit(p, info) {
    if (proc !== p) return
    proc = null
    for (const [key, s] of [...live]) {
      if (s.proc === p) {
        live.delete(key)
        byAcp.delete(s.acpId)
      }
    }
    cancelPermissions()
    const err = Object.assign(new Error(`智能体进程退出（${info.signal || `code ${info.code}`}）`), { code: 'process_exit' })
    for (const t of turns.values()) {
      t.exitError = err
      t.abort(err)
    }
    events.emit('exit', info)
  }

  // ---------- 会话 ----------

  async function ensureSession(p, { sessionKey, cwd, resume, acpSessionId, model }) {
    const existing = live.get(sessionKey)
    if (existing && existing.proc === p) return { s: existing, resumed: true }

    const mcpServers = []
    let s = null
    let resumed = false
    let configOptions = null
    if (resume && acpSessionId) {
      s = { acpId: acpSessionId, cwd, loading: true, proc: p }
      live.set(sessionKey, s)
      byAcp.set(acpSessionId, sessionKey)
      try {
        const r = await p.restoreSession({ sessionId: acpSessionId, cwd, mcpServers })
        if (r) {
          resumed = true
          configOptions = r.response?.configOptions || null
        }
      } catch (err) {
        if (isAuthRequired(err)) {
          live.delete(sessionKey)
          byAcp.delete(acpSessionId)
          throw err
        }
        log.warn?.(`恢复会话失败，改开新会话: ${err.message}`)
      }
      s.loading = false
      if (!resumed) {
        live.delete(sessionKey)
        byAcp.delete(acpSessionId)
        s = null
      }
    }
    if (!s) {
      const res = await p.newSession({ cwd, mcpServers })
      const startupInfo = res?._meta?.piAcp?.startupInfo
      s = { acpId: res.sessionId, cwd, loading: false, proc: p, startupText: typeof startupInfo === 'string' && startupInfo ? startupInfo : null }
      configOptions = res.configOptions || null
      live.set(sessionKey, s)
      byAcp.set(s.acpId, sessionKey)
    }
    emit('session', sessionKey, { acpSessionId: s.acpId, resumed })

    // 成员指定了模型：经会话配置项设置。设置失败不拖垮整次任务，沿用智能体的默认模型
    const m = modelsFromConfig(configOptions)
    let current = m.current
    if (model && m.configId && model !== current && m.models.some((x) => x.id === model)) {
      try {
        await p.setConfigOption({ sessionId: s.acpId, configId: m.configId, value: model })
        current = model
      } catch (err) {
        log.warn?.(`设置模型 ${model} 失败，沿用默认: ${err.message}`)
      }
    }
    if (current) emit('model', sessionKey, { model: current })
    return { s, resumed }
  }

  // ---------- 对外接口 ----------

  async function runTurn(req, turn) {
    const { sessionKey, text } = req
    emit('turn_started', sessionKey, {})
    try {
      const p = await ensureProc()
      const { s, resumed } = await ensureSession(p, { ...req, cwd: req.cwd || member?.agent?.cwd, model: req.model ?? member?.agent?.model })
      const res = await Promise.race([p.prompt({ sessionId: s.acpId, prompt: [{ type: 'text', text }] }), turn.aborted])
      cancelPermissions(sessionKey)
      const u = res.usage
      if (u) {
        emit('usage', sessionKey, {
          tokens: { input: u.inputTokens || 0, output: u.outputTokens || 0, reasoning: u.thoughtTokens || 0, cacheRead: u.cachedReadTokens || 0 },
        })
      }
      const stopReason = turn.cancelled ? 'cancelled' : res.stopReason
      turn.ended = true
      emit('done', sessionKey, { stopReason }, turn)
      return { stopReason, acpSessionId: s.acpId, resumed }
    } catch (rawErr) {
      cancelPermissions(sessionKey)
      // 进程退出时连接先于退出事件关闭，SDK 报的是「连接已关闭」；统一成进程退出的说明
      const closed = /connection closed/i.test(rawErr.message || '')
      if (closed && proc) await Promise.race([proc.exitPromise, new Promise((r) => setTimeout(r, 2000))])
      const err = turn.exitError || (closed ? Object.assign(new Error('智能体进程退出'), { code: 'process_exit' }) : rawErr)
      if (turn.cancelled) {
        turn.ended = true
        emit('done', sessionKey, { stopReason: 'cancelled' }, turn)
        return { stopReason: 'cancelled', acpSessionId: live.get(sessionKey)?.acpId || req.acpSessionId || null, resumed: false }
      }
      turn.ended = true
      if (isAuthRequired(err)) {
        events.emit('auth_required', { methods: proc?.authMethods || [] })
        emit('error', sessionKey, { code: 'auth_required', message: '这个本地智能体还没有登录。到「本地智能体」页面点「去登录」，或在群里发送 /login。' })
      } else {
        emit('error', sessionKey, { code: err.code || 'agent_error', message: redact(err.message || String(err)) })
      }
      throw err
    }
  }

  const driver = {
    events,

    async probe() {
      const launch = resolveLaunch()
      if (!launch) return { registryId, state: 'not_installed', installed: false, loggedIn: null, version: null, binPath: null, authMethods: [], error: null }
      const r = await probeLaunch({ launch, env: env || baseEnv(), probeCwd, platform, logger: log })
      const state = !r.ok ? 'error' : r.loggedIn === false ? 'needs_login' : 'ready'
      return { registryId, state, installed: true, loggedIn: r.loggedIn, version: r.version, binPath: launch.command, authMethods: r.authMethods, error: r.error }
    },

    async login({ methodId, signal, onInteraction } = {}) {
      const launch = resolveLaunch()
      if (!launch) throw Object.assign(new Error('这个本地智能体没有安装'), { code: 'agent_not_installed' })
      // 成员运行中用成员的环境（登录目录经白名单指向同一份凭据），否则用真实环境
      return runLogin({ launch, env: env || baseEnv(), probeCwd, platform, logger: log, methodId, signal, onInteraction })
    },

    async start(m, o = {}) {
      stopping = false
      member = m
      env = o.env
      redact = buildRedactor(o.env || {}, o.redactions || [])
      await ensureProc()
    },

    async stop() {
      stopping = true
      for (const [key, t] of turns) {
        t.cancelled = true
        t.abort(Object.assign(new Error('成员已停止'), { code: 'stopped' }))
        void key
      }
      cancelPermissions()
      const p = proc
      proc = null
      live.clear()
      byAcp.clear()
      if (p) await p.close()
    },

    async prompt(req) {
      // 同一会话同一时刻只跑一个回合：排队等上一回合，或取消它
      for (let cur = turns.get(req.sessionKey); cur; cur = turns.get(req.sessionKey)) {
        if (req.onBusy === 'cancel') await driver.cancel(req.sessionKey)
        await cur.done.catch(() => {})
      }
      let abort
      const turn = {
        cancelled: false,
        turnId: req.turnId,
        ended: false,
        done: null,
        aborted: new Promise((_, reject) => {
          abort = reject
        }),
        abort: (err) => abort(err),
      }
      turn.aborted.catch(() => {})
      turns.set(req.sessionKey, turn)
      turn.done = runTurn(req, turn).finally(() => {
        if (turns.get(req.sessionKey) === turn) turns.delete(req.sessionKey)
      })
      return turn.done
    },

    async cancel(sessionKey) {
      const turn = turns.get(sessionKey)
      const s = live.get(sessionKey)
      if (!turn) return false
      turn.cancelled = true
      cancelPermissions(sessionKey)
      if (s && proc) {
        try {
          await proc.cancel(s.acpId)
        } catch (err) {
          log.warn?.(`发送取消失败: ${err.message}`)
        }
      }
      // 智能体不响应取消：强制结束进程，回合以 cancelled 收尾，下次 prompt 自动重启
      const t = setTimeout(() => {
        if (turns.get(sessionKey) === turn && proc) {
          log.warn?.(`取消后 ${CANCEL_GRACE_MS / 1000} 秒无响应，强制结束智能体进程`)
          proc.close({ graceMs: 100 }).catch(() => {})
        }
      }, CANCEL_GRACE_MS)
      t.unref?.()
      turn.done.finally(() => clearTimeout(t)).catch(() => {})
      return true
    },

    answerPermission(id, optionId) {
      const p = perms.get(id)
      if (!p) return false
      perms.delete(id)
      p.resolve({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } })
      return true
    },

    /** 进程当前是否在运行（健康检查用） */
    status() {
      return { running: Boolean(proc && !proc.exited), version: proc?.init?.agentInfo?.version || null, name: proc?.init?.agentInfo?.title || proc?.init?.agentInfo?.name || null, stopping }
    },

    /** 当前进程的 ACP 能力 */
    capabilities() {
      return proc?.capabilities || {}
    },
    authMethods() {
      return proc?.authMethods || []
    },
  }
  return driver
}
