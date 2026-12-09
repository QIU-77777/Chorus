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
 * @property {'turn_started'|'turn_state'|'session'|'model'|'text'|'thought'|'tool_call'|'tool_update'|'plan'|'usage'|'done'|'error'|'permission_request'} type
 *   model 每回合一条：{model, thoughtLevel} 是这一回合实际生效的取值
 * @property {string} sessionId  桥接会话 id（prompt 的 sessionKey）
 * @property {object} data
 *
 * @typedef {object} PromptRequest
 * @property {string} sessionKey  桥接会话 id
 * @property {string} text
 * @property {string} [cwd]
 * @property {boolean} [resume]  true 且给了 acpSessionId 时先尝试接回原会话
 * @property {string|null} [acpSessionId]
 * @property {'queue'|'cancel'} [onBusy]  该会话上一回合未结束时：排队（默认）或取消后重发
 *
 * @typedef {object} AgentDriver
 * @property {import('node:events').EventEmitter} events  事件名固定 'event'，载荷 AgentEvent；另有 'exit'、'auth_required'
 * @property {() => Promise<AgentProbeResult>} probe
 * @property {(opts?:{methodId?:string, signal?:AbortSignal, onInteraction?:(i:{url?:string, code?:string, command?:string, message?:string})=>void}) => Promise<{loggedIn:boolean}>} login
 * @property {(member:import('../daemon/member-schema.js').Member, opts:{env:Record<string,string>, redactions?:string[], vars?:Record<string,string>}) => Promise<void>} start
 *   vars：MCP 条目里 {{env.KEY}} 可以引用的变量（成员专属与环境共享），缺省为空
 * @property {() => Promise<void>} stop
 * @property {(req:PromptRequest) => Promise<{stopReason:string, acpSessionId:string, resumed:boolean}>} prompt
 * @property {(sessionKey:string) => Promise<boolean>} cancel
 * @property {(permissionRequestId:string, optionId:string|null) => boolean} answerPermission  null 表示拒绝/取消
 */
import { EventEmitter } from 'node:events'
import { ApiError } from '../daemon/api-error.js'
import { AcpProcess, isAuthRequired } from './acp-process.js'
import { optionsFromConfig, probeLaunch } from './probe.js'
import { runLogin } from './login.js'

/** 取消后智能体迟迟不回应时，等多久强制结束进程 */
const CANCEL_GRACE_MS = 15_000

/** 值看起来像密钥的环境变量：日志里抹掉 */
const SECRET_KEY_RE = /(TOKEN|SECRET|PASSWORD|PRIVATE|API_?KEY|CREDENTIAL)/i

/** 档案里的 MCP 值可以写 {{env.KEY}}，运行时从这里取变量值 */
const ENV_TEMPLATE_RE = /\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/**
 * 把档案里的 MCP 服务器条目里的 {{env.KEY}} 换成变量值。
 * 只认成员专属变量与所引用环境的共享变量（IdentityEnv.buildEnv 的 vars）：
 * 飞书密钥、GitHub 令牌这些身份层变量不能被档案引用出去。
 * 变量不存在时抛 mcp_env_missing：档案可以先存后补变量，启动时才失败。
 * @param {object[]} servers
 * @param {Record<string,string>} vars 可引用的变量
 */
export function resolveMcpServers(servers, vars = {}) {
  const fill = (value, where) =>
    String(value).replace(ENV_TEMPLATE_RE, (_m, key) => {
      const v = vars[key]
      if (v === undefined) throw new ApiError(409, 'mcp_env_missing', `MCP 服务器「${where}」引用的变量不存在：${key}`, { field: 'mcpServers', key })
      return v
    })
  const pairs = (obj, where) => Object.entries(obj || {}).map(([name, value]) => ({ name, value: fill(value, where) }))
  // 档案里用对象写请求头与环境变量（好读好改），ACP 要的是 [{name, value}] 数组；stdio 条目在 ACP 里不带 type
  return (servers || []).map((s) => {
    const where = s.name || '未命名'
    if (s.type === 'http') return { type: 'http', name: s.name, url: fill(s.url, where), headers: pairs(s.headers, where) }
    return { name: s.name, command: fill(s.command, where), args: (s.args || []).map((a) => fill(a, where)), env: pairs(s.env, where) }
  })
}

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
 * @param {() => object|null} [o.getProfile]  每回合现取当前档案（模型、思考强度、启动参数、MCP 列表）；null 表示没有档案
 * @param {string} [o.clientVersion]
 * @param {number} [o.promptOnlyIdleMs] prompt_only 后等待会话闲置的时长
 * @param {number} [o.emptyAnswerIdleMs] end_turn 没有文字时等待智能体自动续接的闲置时长
 * @param {number} [o.followupIdleMs] 最终文字出现后的收尾宽限期
 * @param {number} [o.backgroundWaitMs] 后台任务最长等待时间
 * @param {number} [o.pendingToolIdleMs] 普通工具调用未更新超时
 * @returns {AgentDriver}
 */
export function createAcpDriver({ registryId, resolveLaunch, probeCwd, platform, logger, baseEnv = () => ({ ...process.env }), getProfile = () => null, clientVersion = '0', promptOnlyIdleMs = 15_000, emptyAnswerIdleMs = 5_000, followupIdleMs = 5_000, backgroundWaitMs = 600_000, pendingToolIdleMs = 180_000 }) {
  const log = logger || console
  const events = new EventEmitter()
  events.setMaxListeners(50)

  /** @type {AcpProcess|null} */
  let proc = null
  let starting = null
  let stopping = false
  let member = null
  let env = null
  /** {{env.KEY}} 能引用的变量：只有成员专属与环境共享的那部分 */
  let mcpVars = {}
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

  const emit = (type, sessionId, data = {}, turn = turns.get(sessionId)) =>
    events.emit('event', { type, sessionId, data, ...(turn?.turnId ? { turnId: turn.turnId } : {}), ...(turn?.runId ? { runId: turn.runId } : {}) })

  function clearIdleTimer(turn) {
    if (!turn?.idleTimer) return
    clearTimeout(turn.idleTimer)
    turn.idleTimer = null
  }

  function setTurnState(turn, state, reason) {
    if (!turn || turn.ended || turn.cancelled || (turn.state === state && !reason)) return
    turn.state = state
    emit('turn_state', turn.sessionKey, reason ? { state, reason } : { state }, turn)
  }

  function finishTurn(turn, stopReason) {
    if (!turn || turn.ended) return
    turn.ended = true
    clearIdleTimer(turn)
    turn.backgroundUntil = null
    turn.finish({ stopReason })
  }

  function hasPendingOrdinaryTools(turn) {
    for (const id of turn.pendingTools.keys()) if (!turn.backgroundToolIds.has(id)) return true
    return false
  }

  function nextPendingToolExpiry(turn) {
    let earliest = null
    for (const [id, updatedAt] of turn.pendingTools) {
      if (turn.backgroundToolIds.has(id)) continue
      const expiry = updatedAt + pendingToolIdleMs
      if (earliest === null || expiry < earliest) earliest = expiry
    }
    return earliest
  }

  function cleanupExpiredTools(turn) {
    const now = Date.now()
    for (const [id, updatedAt] of turn.pendingTools) {
      if (turn.backgroundToolIds.has(id) || now - updatedAt < pendingToolIdleMs) continue
      turn.pendingTools.delete(id)
      log.warn?.(`普通工具 ${id} 长时间无更新，已清理`)
    }
  }

  function enterFinishing(turn) {
    turn.promptOnly = false
    turn.promptOnlyUntil = null
    turn.emptyUntil = null
    turn.finishAt = Date.now() + followupIdleMs
    setTurnState(turn, 'finishing')
  }

  function resumeFromBackground(turn) {
    if (turn.backgroundUntil === null) return
    turn.backgroundUntil = null
    setTurnState(turn, 'running')
    if (turn.promptOnly && !turn.sawAgentText) turn.promptOnlyUntil = Date.now() + turn.idleMs
  }

  function scheduleIdle(turn) {
    clearIdleTimer(turn)
    if (!turn || turn.ended || turn.cancelled) return
    const now = Date.now()
    const deadlines = []
    if (turn.backgroundUntil !== null && !turn.pendingPermissions.size) {
      deadlines.push({ at: turn.backgroundUntil, run: () => finishTurn(turn, 'background_timeout') })
    }
    const toolExpiry = nextPendingToolExpiry(turn)
    if (toolExpiry !== null) {
      deadlines.push({ at: toolExpiry, run: () => { cleanupExpiredTools(turn); scheduleIdle(turn) } })
    }
    if (!turn.pendingPermissions.size && turn.backgroundUntil === null) {
      if (turn.promptOnly) {
        if (!hasPendingOrdinaryTools(turn)) deadlines.push({ at: turn.promptOnlyUntil, run: () => finishTurn(turn, 'end_turn') })
      } else if (turn.promptDone) {
        if (!hasPendingOrdinaryTools(turn)) {
          if (turn.state === 'finishing' || turn.sawAgentText) deadlines.push({ at: turn.finishAt ?? now + followupIdleMs, run: () => finishTurn(turn, 'end_turn') })
          else if (turn.emptyUntil !== null) deadlines.push({ at: turn.emptyUntil, run: () => finishTurn(turn, 'end_turn') })
        }
      }
    }
    if (!deadlines.length) return
    deadlines.sort((a, b) => a.at - b.at)
    turn.idleTimer = setTimeout(() => {
      turn.idleTimer = null
      if (turn.ended || turn.cancelled) return
      deadlines[0].run()
    }, Math.max(0, deadlines[0].at - now))
    turn.idleTimer.unref?.()
  }

  function noteTurnActivity(turn) {
    if (!turn || turn.ended) return
    turn.lastActivityAt = Date.now()
    scheduleIdle(turn)
  }

  function isBackgroundTool(u) {
    const label = `${u.kind || ''} ${u.title || ''}`.toLowerCase()
    return /subagent|background|子代理|后台/.test(label) || /^ses_[^:]+:call_/.test(String(u.toolCallId || ''))
  }

  function markBackground(turn) {
    turn.backgroundUntil = Date.now() + backgroundWaitMs
    turn.finishAt = null
    turn.emptyUntil = null
    setTurnState(turn, 'waiting_background')
  }

  // ---------- 来自智能体的通知与请求 ----------

  function onSessionUpdate(n) {
    const key = byAcp.get(n.sessionId)
    const s = key && live.get(key)
    const turn = turns.get(key)
    // 恢复会话时智能体会重放历史：那不是新内容，丢弃
    if (!s || s.loading || !turn || turn.ended) return
    const u = n.update || {}
    const terminalTool = u.status === 'completed' || u.status === 'failed'
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && u.content.text) {
          // 智能体启动时可能把「环境/技能/扩展」清单当一条消息推下来（pi-acp 就是）。
          // 那是 harness 的启动信息，不是模型的话；照抄进最终答复会变成开头一大段噪音。
          // session/new 的响应里有 _meta.piAcp.startupInfo，文本与它完全相同就丢掉。
          // 用整段相等而不是「第一块」「前缀」，因为这段推送是 setTimeout 排的，
          // 可能落在回合第一块之后，按位置判断会漏。
          if (s.startupText && u.content.text === s.startupText) break
          turn.sawAgentText = true
          turn.lastTextAt = Date.now()
          resumeFromBackground(turn)
          if (turn.promptDone && !hasPendingOrdinaryTools(turn) && !turn.pendingPermissions.size) enterFinishing(turn)
          emit('text', key, { delta: u.content.text, messageId: u.messageId || null })
        }
        break
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && u.content.text) emit('thought', key, { delta: u.content.text })
        break
      case 'tool_call': {
        const background = isBackgroundTool(u)
        turn.lastToolAt = Date.now()
        if (!terminalTool) turn.pendingTools.set(u.toolCallId, Date.now())
        if (background) {
          turn.backgroundToolIds.add(u.toolCallId)
          markBackground(turn)
        } else {
          resumeFromBackground(turn)
          turn.finishAt = null
          if (turn.state === 'finishing') setTurnState(turn, 'running')
        }
        emit('tool_call', key, toolData(u))
        break
      }
      case 'tool_call_update': {
        const wasBackground = turn.backgroundToolIds.has(u.toolCallId)
        turn.lastToolAt = Date.now()
        if (terminalTool) {
          turn.pendingTools.delete(u.toolCallId)
          turn.backgroundToolIds.delete(u.toolCallId)
        } else if (turn.pendingTools.has(u.toolCallId)) {
          turn.pendingTools.set(u.toolCallId, Date.now())
        }
        if (!wasBackground) resumeFromBackground(turn)
        if (turn.promptDone && !hasPendingOrdinaryTools(turn) && !turn.pendingPermissions.size) {
          if (turn.sawAgentText) enterFinishing(turn)
          else if (turn.promptOnly) {
            turn.promptOnlyUntil = Date.now() + turn.idleMs
            setTurnState(turn, 'running')
          } else {
            turn.emptyUntil = Date.now() + emptyAnswerIdleMs
            setTurnState(turn, 'running')
          }
        }
        emit('tool_update', key, toolData(u))
        break
      }
      case 'subagent_update':
        markBackground(turn)
        break
      case 'state_update':
        if (/waiting_background|background|waiting/i.test(String(u.state || ''))) markBackground(turn)
        else resumeFromBackground(turn)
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
    noteTurnActivity(turn)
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
      const turn = turns.get(key)
      perms.set(id, { resolve, sessionKey: key, turn })
      if (turn && !turn.ended) {
        turn.pendingPermissions.add(id)
        resumeFromBackground(turn)
        noteTurnActivity(turn)
      }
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
      p.turn?.pendingPermissions.delete(id)
      p.resolve({ outcome: { outcome: 'cancelled' } })
    }
  }

  // ---------- 进程 ----------

  function launchFor() {
    const base = resolveLaunch()
    if (!base) {
      throw new ApiError(409, 'agent_not_installed', '这个本地智能体没有安装，请先在「本地智能体」页面安装', { owner: 'T1' })
    }
    // 启动参数属于档案，改了要重启成员才生效（与 registryId 同一条规则）
    const extra = getProfile()?.agent?.extraArgs ?? member?.agent?.extraArgs ?? []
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

  /** MCP 列表来自当前档案：新建会话时现取，改了列表下一个新会话生效。{{env.KEY}} 换成可引用的变量值 */
  function mcpServersNow() {
    const list = getProfile()?.mcpServers ?? member?.mcpServers ?? []
    return resolveMcpServers(list, mcpVars)
  }

  /**
   * 把档案里的模型与思考强度同步到会话：与该会话上次已知值不同才调用 set_config_option。
   * 失败只记日志，不中断本次任务——用一个默认模型的回合，好过一次跑不成的任务。
   */
  async function syncConfig(p, s, sessionKey) {
    const opts = s.configOptions
    if (!opts) return
    const cats = optionsFromConfig(opts)
    // 会话里上次已知的取值：建会话时取自智能体上报，之后每次设置成功就更新
    if (!s.known) s.known = { model: cats.model.current, thoughtLevel: cats.thoughtLevel?.current ?? null }
    const profile = getProfile()
    const desired = {
      model: profile?.agent?.model ?? member?.agent?.model ?? null,
      thoughtLevel: profile?.agent?.thoughtLevel ?? member?.agent?.thoughtLevel ?? null,
    }
    const apply = async (field, o, label) => {
      const want = desired[field]
      if (!o?.configId || !want || s.known[field] === want) return
      if (!o.options.some((x) => x.id === want)) {
        log.warn?.(`${label} ${want} 不在智能体上报的取值里，沿用 ${s.known[field]}`)
        return
      }
      try {
        await p.setConfigOption({ sessionId: s.acpId, configId: o.configId, value: want })
        s.known[field] = want
      } catch (err) {
        log.warn?.(`设置${label} ${want} 失败，沿用 ${s.known[field]}: ${err.message}`)
      }
    }
    await apply('model', cats.model, '模型')
    await apply('thoughtLevel', cats.thoughtLevel, '思考强度')
    // 每回合报一次实际生效的值：运行记录写的是这里，不是档案里的期望值
    if (s.known.model || s.known.thoughtLevel) emit('model', sessionKey, { model: s.known.model, thoughtLevel: s.known.thoughtLevel })
  }

  async function ensureSession(p, { sessionKey, cwd, resume, acpSessionId }) {
    const existing = live.get(sessionKey)
    if (existing && existing.proc === p) return { s: existing, resumed: true }

    const mcpServers = mcpServersNow()
    let s = null
    let resumed = false
    if (resume && acpSessionId) {
      s = { acpId: acpSessionId, cwd, loading: true, proc: p, configOptions: null }
      live.set(sessionKey, s)
      byAcp.set(acpSessionId, sessionKey)
      try {
        const r = await p.restoreSession({ sessionId: acpSessionId, cwd, mcpServers })
        if (r) {
          resumed = true
          s.configOptions = r.response?.configOptions || null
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
      s = {
        acpId: res.sessionId,
        cwd,
        loading: false,
        proc: p,
        startupText: typeof startupInfo === 'string' && startupInfo ? startupInfo : null,
        configOptions: res.configOptions || null,
      }
      live.set(sessionKey, s)
      byAcp.set(s.acpId, sessionKey)
    }
    emit('session', sessionKey, { acpSessionId: s.acpId, resumed })
    return { s, resumed }
  }

  // ---------- 对外接口 ----------

  async function runTurn(req, turn) {
    const { sessionKey, text } = req
    emit('turn_started', sessionKey, {})
    setTurnState(turn, 'running')
    try {
      const p = await ensureProc()
      const { s, resumed } = await ensureSession(p, { ...req, cwd: req.cwd || member?.agent?.cwd })
      // 档案改了下一条消息生效：每回合都把模型与思考强度对齐到当前档案
      await syncConfig(p, s, sessionKey)
      const outcome = await Promise.race([
        p.prompt({ sessionId: s.acpId, prompt: [{ type: 'text', text }] }).then((res) => ({ kind: 'prompt', res })),
        turn.finished.then((result) => ({ kind: 'finished', result })),
        turn.aborted,
      ])
      if (outcome.kind === 'prompt') {
        const res = outcome.res
        turn.promptDone = true
        const u = res.usage
        if (u) {
          emit('usage', sessionKey, {
            tokens: { input: u.inputTokens || 0, output: u.outputTokens || 0, reasoning: u.thoughtTokens || 0, cacheRead: u.cachedReadTokens || 0 },
          })
        }
        if (res.stopReason === 'prompt_only') {
          turn.promptOnly = !turn.sawAgentText
          turn.idleMs = promptOnlyIdleMs
          turn.promptOnlyUntil = Date.now() + promptOnlyIdleMs
        }
        if (res.stopReason !== 'end_turn' && res.stopReason !== 'prompt_only') {
          finishTurn(turn, res.stopReason)
        } else {
          if (turn.backgroundUntil === null && res.stopReason === 'end_turn' && !turn.sawAgentText && emptyAnswerIdleMs > 0) {
            turn.emptyUntil = Date.now() + emptyAnswerIdleMs
          }
          if (turn.backgroundUntil === null && !turn.promptOnly && turn.emptyUntil === null) {
            if (turn.sawAgentText) enterFinishing(turn)
            else finishTurn(turn, res.stopReason)
          } else if (turn.backgroundUntil !== null) {
            setTurnState(turn, 'waiting_background')
          }
        }
        scheduleIdle(turn)
      }
      const result = await Promise.race([turn.finished, turn.aborted])
      clearIdleTimer(turn)
      cancelPermissions(sessionKey)
      const stopReason = turn.cancelled ? 'cancelled' : result.stopReason
      turn.ended = true
      emit('done', sessionKey, { stopReason }, turn)
      return { stopReason, acpSessionId: s.acpId, resumed }
    } catch (rawErr) {
      clearIdleTimer(turn)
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
      mcpVars = o.vars || {}
      // 启动时就把 MCP 里的 {{env.KEY}} 解析一遍：缺变量要立刻以 mcp_env_missing 报出来，
      // 而不是等第一条消息开了会话才失败
      resolveMcpServers(getProfile()?.mcpServers ?? m?.mcpServers ?? [], mcpVars)
      redact = buildRedactor(o.env || {}, o.redactions || [])
      await ensureProc()
    },

    async stop() {
      stopping = true
      for (const [key, t] of turns) {
        t.cancelled = true
        clearIdleTimer(t)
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
      let finish
      const finished = new Promise((resolve) => { finish = resolve })
      const turn = {
        sessionKey: req.sessionKey,
        cancelled: false,
        turnId: req.turnId,
        runId: req.runId,
        ended: false,
        done: null,
        state: null,
        promptDone: false,
        promptOnly: false,
        idleMs: promptOnlyIdleMs,
        promptOnlyUntil: null,
        emptyUntil: null,
        finishAt: null,
        backgroundUntil: null,
        backgroundToolIds: new Set(),
        sawAgentText: false,
        lastTextAt: 0,
        lastToolAt: 0,
        lastActivityAt: Date.now(),
        pendingTools: new Map(),
        pendingPermissions: new Set(),
        idleTimer: null,
        finished,
        finish,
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
      turn.abort(Object.assign(new Error('已取消'), { code: 'cancelled' }))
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
      p.turn?.pendingPermissions.delete(id)
      if (p.turn?.promptOnly) p.turn.promptOnlyUntil = Date.now() + p.turn.idleMs
      noteTurnActivity(p.turn)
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
