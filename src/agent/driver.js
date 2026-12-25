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
 * @property {'turn_started'|'turn_state'|'session'|'model'|'text'|'thought'|'tool_call'|'tool_update'|'plan'|'usage'|'done'|'error'|'permission_request'|'followup_text'} type
 *   model 每回合一条：{model, thoughtLevel} 是这一回合实际生效的取值
 * @property {string} sessionId  桥接会话 id（prompt 的 sessionKey）
 * @property {object} data
 *
 * @typedef {object} PromptRequest
 * @property {string} sessionKey  桥接会话 id
 * @property {string} text
 * @property {{path:string, mimeType:string, size?:number}[]} [images]  飞书层下载到本地的图片，按 ACP 能力转成 ImageContent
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
import { existsSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { ApiError } from '../daemon/api-error.js'
import { AcpProcess, isAuthRequired } from './acp-process.js'
import { RUNNER_LAUNCH_TIMEOUT_MS } from './detect.js'
import { optionsFromConfig, probeLaunch } from './probe.js'
import { runLogin } from './login.js'

/** 取消后智能体迟迟不回应时，等多久强制结束进程 */
const CANCEL_GRACE_MS = 15_000

/**
 * 同一条 session/update 会同时经过 SDK 回调与 stdout 旁路（旁路用于读取 v1 SDK 不认的 v2 状态通知）。
 * 两条通道里内容与 messageId 都相同、来自不同通道且间隔很短的片段是同一行，不能重复累加。
 */
const LATE_DUPLICATE_WINDOW_MS = 2_000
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

/** 判断 target 是否位于 root 内（同盘符/同根时 relative 不以 .. 开头） */
function isInsideDir(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * 把桥接传来的本地图片组装成 ACP session/prompt 的 content blocks。
 * 智能体在 initialize 时声明 promptCapabilities.image 才发送 ImageContent（ACP 要求客户端按能力适配）；
 * 未声明时退化为在正文里附上本地文件路径，让有读文件工具的智能体至少能自己打开。
 * 单张图片读取失败不阻断整轮，只在正文末尾注明。
 * @param {string} text 完整提示词正文（含 <context>/<task> 布局）
 * @param {{path:string, mimeType:string}[]} [images]
 * @param {object|null} [capabilities] AcpProcess.capabilities（initialize 返回的 agentCapabilities）
 * @returns {Promise<object[]>} ACP ContentBlock 数组：首个是 Text，能力支持时后续为 Image
 */
export async function buildPromptBlocks(text, images = [], capabilities = null) {
  const list = Array.isArray(images) ? images.filter((img) => img && typeof img.path === 'string' && img.path) : []
  const blocks = [{ type: 'text', text: String(text ?? '') }]
  if (!list.length) return blocks
  const notes = []
  if (!capabilities?.promptCapabilities?.image) {
    notes.push('当前智能体未声明图片输入能力，图片已保存到本机：')
    notes.push(...list.map((img, i) => `${i + 1}. ${img.path}`))
    blocks[0].text += `\n\n[${notes.join('\n')}]`
    return blocks
  }
  for (const img of list) {
    try {
      if (!IMAGE_MIME_TYPES.has(img.mimeType)) throw new Error(`不支持的图片格式 ${img.mimeType || '未知'}`)
      const data = await readFile(img.path)
      if (!data.length) throw new Error('图片文件为空')
      blocks.push({ type: 'image', data: data.toString('base64'), mimeType: img.mimeType })
    } catch (err) {
      notes.push(`图片读取失败（${img.path}）：${err.message}`)
    }
  }
  if (notes.length) blocks[0].text += `\n\n[${notes.join('；')}]`
  return blocks
}

/** npx 的 _npx 缓存目录：按子进程自己的环境解析（成员沙盒的 HOME/LOCALAPPDATA 指向沙盒内，
 *  所以算出来的是成员自己的缓存，不碰真实用户的那份）。显式 npm_config_cache 也只有在沙盒内时才认，
 *  避免宿主进程继承来的 npm_config_cache 让清理误删真实用户的 npm 缓存。 */
export function npxCacheDirOf(env = {}) {
  const win = process.platform === 'win32'
  const sandboxBase = win ? env.LOCALAPPDATA : env.HOME || env.USERPROFILE
  const fallback = sandboxBase ? join(sandboxBase, win ? 'npm-cache' : '.npm', '_npx') : null
  const explicit = env.npm_config_cache
  if (explicit) {
    const dir = join(explicit, '_npx')
    return sandboxBase && isInsideDir(sandboxBase, dir) ? dir : fallback
  }
  return fallback
}

/**
 * 删除残缺的 _npx 缓存目录。npx 冷装被超时杀掉时可能留下写了一半的 _npx/<hash>，
 * 而 npx 复用该目录时不会补装缺失的包，适配器 import 失败直接早退——不清掉就永远起不来。
 * 只删 `_npx` 这一个子目录（npm 下次启动重建），不碰缓存里的其他内容；失败只记日志。
 * @returns {boolean} 目录存在且已删除时 true
 */
export function cleanNpxCache(env = {}, logger) {
  const dir = npxCacheDirOf(env)
  if (!dir) return false
  try {
    if (!existsSync(dir)) return false
    rmSync(dir, { recursive: true, force: true })
    logger?.info?.(`已清理可能残缺的 npx 缓存目录: ${dir}`)
    return true
  } catch (err) {
    logger?.warn?.(`清理 npx 缓存目录失败: ${err.message}`)
    return false
  }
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
 * @param {number} [o.emptyAnswerIdleMs] end_turn 没有文字时等待智能体自动续接的闲置时长（按最后一次活动起算）
 * @param {number} [o.backgroundWaitMs] 后台无活动及 unknown 状态的最长等待时间
 * @param {number} [o.pendingToolIdleMs] 普通工具调用未更新超时
 * @param {number} [o.finalizeDebounceMs] 状态完成后的输出防抖
 * @param {number} [o.lateFollowupMs] 已取消回合忽略残余输出的期限（正常结束后连接上的续接不按时间过期）
 * @param {number} [o.startTimeoutMs] 直启型成员的初始化超时
 * @param {number} [o.runnerStartTimeoutMs] npx/uvx 型成员的初始化超时（首次要冷装适配器，与探测对齐）
 * @returns {AgentDriver}
 */
export function createAcpDriver({ registryId, resolveLaunch, probeCwd, platform, logger, baseEnv = () => ({ ...process.env }), getProfile = () => null, clientVersion = '0', promptOnlyIdleMs = 15_000, emptyAnswerIdleMs = 15_000, backgroundWaitMs = 600_000, pendingToolIdleMs = 180_000, finalizeDebounceMs = 250, lateFollowupMs = 60_000, startTimeoutMs = 30_000, runnerStartTimeoutMs = RUNNER_LAUNCH_TIMEOUT_MS }) {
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
  /**
   * 运行期认证失败的回卷证据（issue #116）：{at, message}。握手层的 newSession 照常成功，
   * 只有真实调用会暴露凭证失效——记住它，probe 不再声称 ready，直到登录或成功回合清除。
   */
  let authFailure = null
  /** 最近结束的运行：sessionKey → { acpId, runId }，活到进程/成员停止或会话被替换，不按墙钟过期 */
  const endedSessions = new Map()
  /** 已取消的会话：删除回合后仍吞掉适配器补发的残余输出。 */
  const cancelledTurns = new Map()
  /** 连接上异步到达的助手正文按 messageId 聚合；只在消息块到达后做流式收尾，不等待后台任务时长。 */
  const lateMessages = new Map()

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

  /**
   * 记录一次会话活动（任何 session/update 都算）。
   * end_turn 后没有文字时，收尾窗口从最后一次活动起算：智能体稍后推进度/工具/用量，
   * 说明它还在干活，必须把窗口重新撑开，不能已经按空回答收尾。
   */
  function noteActivity(turn) {
    turn.lastActivityAt = Date.now()
    if (turn.emptyWait && turn.finalizeAt !== null) turn.finalizeAt = turn.lastActivityAt + emptyAnswerIdleMs
  }

  /** end_turn（或等价状态）没有任何文字时的空闲等待：从最后一次活动起算，活动到达会顺延 */
  function armEmptyAnswerWait(turn) {
    turn.emptyWait = true
    turn.finalizeAt = Math.max(Date.now(), turn.lastActivityAt) + emptyAnswerIdleMs
  }

  function finishTurn(turn, stopReason) {
    if (!turn || turn.ended) return
    turn.ended = true
    clearIdleTimer(turn)
    turn.finalizeAt = null
    turn.backgroundUntil = null
    turn.unknownUntil = null
    if (!turn.output.length && stopReason !== 'cancelled') {
      const message = `回合无输出收尾 run=${turn.runId || ''} stop=${stopReason} promptDone=${turn.promptDone} pendingTools=${turn.pendingTools.size} emptyWait=${turn.emptyWait}`
      if (stopReason === 'end_turn' || stopReason === 'empty_answer') log.info?.(message)
      else log.warn?.(message)
    }
    if (stopReason === 'background_timeout') {
      turn.lastBackgroundEndSequence = turn.output.length - 1
      turn.lastBackgroundEndPromptDone = false
    } else rememberEndedTurn(turn)
    turn.finish({ stopReason })
  }

  function hasPendingOrdinaryTools(turn) {
    for (const id of turn.pendingTools.keys()) if (!turn.backgroundTools.has(id)) return true
    return false
  }

  function hasBackgroundWork(turn) {
    for (const state of turn.backgroundChildren.values()) {
      if (state === 'running' || state === 'unknown' || state === 'requires_action') return true
    }
    // map 中只保留未确认后台工具；启动动作完成不会删除条目。
    return turn.backgroundTools.size > 0
  }

  function noteBackgroundWork(turn, activity = false) {
    const active = hasBackgroundWork(turn)
    if (!active) {
      if (turn.backgroundUntil !== null) {
        // 后台结束前的进度文字没有最终交付资格；必须出现更晚的消息。
        // 记录后台结束时 prompt 是否已经提交：只有 prompt 已返回时，先前文字才是该回合的提交答复；
        // 若后台先结束、prompt 后返回，先前文字仍是进度，不能回退交付。
        turn.lastBackgroundEndSequence = turn.output.length - 1
        turn.lastBackgroundEndPromptDone = turn.promptDone
        turn.startNewOutputMessage = true
      }
      turn.backgroundUntil = null
      return
    }
    if (activity || turn.backgroundUntil === null) turn.backgroundUntil = Date.now() + backgroundWaitMs
  }

  function nextPendingToolExpiry(turn) {
    let earliest = null
    for (const [id, updatedAt] of turn.pendingTools) {
      if (turn.backgroundTools.has(id)) continue
      const expiry = updatedAt + pendingToolIdleMs
      if (earliest === null || expiry < earliest) earliest = expiry
    }
    return earliest
  }

  function cleanupExpiredTools(turn) {
    const now = Date.now()
    for (const [id, updatedAt] of turn.pendingTools) {
      if (turn.backgroundTools.has(id) || now - updatedAt < pendingToolIdleMs) continue
      turn.pendingTools.delete(id)
      // 工具被清掉不等于智能体停工：仍按最后活动滑窗等待，不能用 250ms 防抖直接判空回答。
      if (turn.promptDone && !turn.output.length) armEmptyAnswerWait(turn)
      log.warn?.(`普通工具 ${id} 长时间无更新，已清理`)
    }
  }

  function reconcileLifecycle(turn, backgroundActivity = false) {
    if (!turn || turn.ended || turn.cancelled) return
    if (turn.backgroundCompletionInferred) {
      turn.foreground = 'idle'
      turn.finalizeAt ??= Date.now() + finalizeDebounceMs
      setTurnState(turn, 'finishing')
      scheduleIdle(turn)
      return
    }
    noteBackgroundWork(turn, backgroundActivity)
    if (turn.pendingPermissions.size) {
      turn.finalizeAt = null
      setTurnState(turn, 'requires_action')
    } else if (hasBackgroundWork(turn)) {
      turn.finalizeAt = null
      setTurnState(turn, 'waiting_background')
    } else if (turn.foreground === 'requires_action') {
      turn.finalizeAt = null
      setTurnState(turn, 'requires_action')
    } else if (turn.foreground === 'running') {
      turn.finalizeAt = null
      setTurnState(turn, 'running')
    } else if (turn.foreground === 'unknown') {
      turn.finalizeAt = null
      if (turn.promptDone && !turn.protocolState) {
        turn.foreground = 'idle'
        if (turn.output.length) turn.finalizeAt = Date.now() + finalizeDebounceMs
        else armEmptyAnswerWait(turn)
        setTurnState(turn, 'finishing')
      } else setTurnState(turn, 'waiting_background')
    } else {
      turn.foreground = 'idle'
      if (!turn.finalizeAt) {
        if (turn.output.length) turn.finalizeAt = Date.now() + finalizeDebounceMs
        else armEmptyAnswerWait(turn)
      }
      setTurnState(turn, 'finishing')
    }
    scheduleIdle(turn)
  }

  function scheduleIdle(turn) {
    clearIdleTimer(turn)
    if (!turn || turn.ended || turn.cancelled) return
    const now = Date.now()
    const deadlines = []
    if (turn.backgroundUntil !== null) deadlines.push({ at: turn.backgroundUntil, run: () => finishTurn(turn, 'background_timeout') })
    if (turn.foreground === 'unknown' && turn.protocolState && turn.unknownUntil !== null && !hasBackgroundWork(turn)) {
      deadlines.push({ at: turn.unknownUntil, run: () => finishTurn(turn, 'unknown_timeout') })
    }
    const toolExpiry = nextPendingToolExpiry(turn)
    if (toolExpiry !== null) deadlines.push({ at: toolExpiry, run: () => { cleanupExpiredTools(turn); reconcileLifecycle(turn) } })
    if (turn.finalizeAt !== null && !hasPendingOrdinaryTools(turn)) {
      deadlines.push({ at: turn.finalizeAt, run: () => {
        const finalOutput = turn.output.some((message) => message.sequence > turn.lastBackgroundEndSequence)
        finishTurn(turn, turn.lastBackgroundEndSequence >= 0 && !finalOutput ? 'empty_answer' : 'end_turn')
      } })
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

  function isBackgroundTool(u) {
    // execute 是普通 shell 命令：它的 background 标记只表示命令异步运行，结果由连接上的
    // 后续消息续接交付，不能把整个逻辑运行拖进后台等待。其余后台子代理/任务工具才改变生命周期。
    if (u.kind === 'execute') return false
    if (u.rawInput?.run_in_background === true || u.rawInput?.background === true || u.rawInput?.task === 'background') return true
    if (childSessionId(u)) return true
    if (/^ses_[^:]+:call_/.test(String(u.toolCallId || ''))) return true
    // execute 工具的 title 是命令全文；按子串匹配会把命令里提到 background/subagent 的普通工具误判成后台任务。
    if (String(u.kind || '').toLowerCase() === 'agent') return true
    const title = String(u.title || u.name || '').trim().toLowerCase()
    return /^(?:agent|subagent|sub-agent|background|background[\s_-]?task|启动后台子代理|后台任务|后台子代理|子代理)$/.test(title)
  }

  function childSessionId(u) {
    return u.rawInput?.childSessionId || u.rawInput?.subagentSessionId || u._meta?.childSessionId || u._meta?.subagentSessionId || null
  }

  function setChildState(turn, childId, state) {
    turn.backgroundChildren.set(childId, ['running', 'idle', 'cancelled', 'failed'].includes(state) ? state : 'unknown')
    if (['idle', 'cancelled', 'failed'].includes(turn.backgroundChildren.get(childId))) {
      for (const [toolId, childSessionId] of turn.backgroundTools) {
        if (childSessionId === childId) turn.backgroundTools.delete(toolId)
      }
    }
  }

  function rememberEndedTurn(turn) {
    const acpId = turn.acpSessionId
    if (!acpId) return
    endedSessions.set(turn.sessionKey, { acpId, runId: turn.runId, endedAt: Date.now() })
  }

  function rememberCancelledTurn(sessionKey, acpId) {
    const entry = { acpId: acpId || null, until: Date.now() + lateFollowupMs }
    cancelledTurns.set(sessionKey, entry)
    const timer = setTimeout(() => {
      if (cancelledTurns.get(sessionKey) === entry) cancelledTurns.delete(sessionKey)
    }, lateFollowupMs)
    timer.unref?.()
  }

  function isCancelledTurn(sessionKey, acpId) {
    const entry = cancelledTurns.get(sessionKey)
    return Boolean(entry && entry.until > Date.now() && (!entry.acpId || !acpId || entry.acpId === acpId))
  }

  function flushLatePending(key, pending) {
    if (lateMessages.get(key) === pending) lateMessages.delete(key)
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    if (!pending.text) return
    events.emit('event', {
      type: 'followup_text',
      sessionId: pending.session.key,
      data: { sessionID: pending.session.key, text: pending.text, messageId: pending.id, runId: pending.runId, at: pending.at },
    })
  }

  function clearLateState() {
    for (const pending of lateMessages.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    lateMessages.clear()
    endedSessions.clear()
  }

  function emitLateText(session, delta, messageId, source = 'sdk') {
    if (isCancelledTurn(session.key, session.acpId)) return
    const now = Date.now()
    // ACP 的无请求 session/update 无法携带历史 prompt 身份，续接按会话归属：
    // 没有活动回合时归到该会话最近一次结束的运行（有新回合时文字进入当前回合输出）。
    const target = endedSessions.get(session.key)
    if (!target || target.acpId !== session.acpId) {
      log.warn?.(`会话 ${session.key} 没有可归属的已结束回合，已忽略异步文字 messageId=${messageId || 'unknown'}`)
      return
    }
    const id = messageId || null
    const prefix = `${session.key}\0${session.acpId}\0`
    const key = `${prefix}${id || ''}`
    // 同一会话进入下一条助手消息时，上一条已完整，立即收尾，不等下一条的防抖。
    for (const [k, p] of [...lateMessages]) {
      if (k !== key && k.startsWith(prefix) && p.id !== id) flushLatePending(k, p)
    }
    let pending = lateMessages.get(key)
    if (!pending) {
      pending = { session, runId: target.runId, id, text: '', at: now, timer: null, recent: [] }
      lateMessages.set(key, pending)
    } else {
      pending.runId = target.runId
    }
    // 同一行更新会同时经 SDK 回调与 stdout 旁路各到达一次，两条通道的到达顺序还可能是
    // raw1/raw2/sdk1/sdk2。按「内容相同、来自另一条通道、尚未被配对」逐条抵消，避免文字翻倍；
    // 同一通道连续重复的片段仍按原文累加。
    if (pending.recent.length) {
      pending.recent = pending.recent.filter((c) => now - c.at <= LATE_DUPLICATE_WINDOW_MS)
    }
    const paired = pending.recent.findIndex((c) => c.source !== source && c.delta === delta)
    if (paired >= 0) {
      pending.recent.splice(paired, 1)
    } else {
      pending.text += delta
      pending.recent.push({ source, delta, at: now })
      if (pending.recent.length > 64) pending.recent.splice(0, pending.recent.length - 64)
    }
    pending.at = now
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = setTimeout(() => {
      pending.timer = null
      flushLatePending(key, pending)
    }, finalizeDebounceMs)
    pending.timer.unref?.()
  }

  function finalOutputText(turn, stopReason) {
    if (stopReason === 'empty_answer') return ''
    const isPass = (item) => item.text.trim().toLowerCase() === '[pass]'
    const messages = turn.output.filter((item) => item.sequence > turn.lastBackgroundEndSequence && String(item.text || '').trim())
    const meaningful = messages.findLast((item) => !isPass(item))
    if (meaningful) return meaningful.text
    // 后台结束后的续接只追加了 [PASS]：仅当 prompt 以 end_turn 正常提交，且回退候选产生于
    // prompt 返回之前时，它才是已提交答复；prompt 返回后的进度或 prompt_only 不能回退交付。
    if (stopReason === 'end_turn' && turn.lastBackgroundEndPromptDone && turn.promptStopReason === 'end_turn') {
      const boundary = turn.promptEndOutputSequence
      const whole = turn.output.findLast((item) => (boundary < 0 || item.sequence < boundary)
        && String(item.text || '').trim() && !isPass(item))
      if (whole) return whole.text
    }
    return messages.at(-1)?.text || ''
  }

  function appendOutput(turn, delta, messageId) {
    const id = messageId || null
    let message = id ? turn.output.find((m) => m.messageId === id) : turn.output.at(-1)
    if (!id && turn.startNewOutputMessage) message = null
    if (!message || (id && message.messageId !== id)) {
      message = { messageId: id, text: '', sequence: turn.output.length }
      turn.output.push(message)
    }
    turn.startNewOutputMessage = false
    message.text += delta
    // 已经有正文，空回答等待不再适用
    turn.emptyWait = false
  }

  // ---------- 来自智能体的通知与请求 ----------

  function onSessionUpdate(n) {
    const key = byAcp.get(n.sessionId)
    const s = key && live.get(key)
    // 子代理状态既可能镜像到父会话，也可能直接发在子会话上。
    const owner = [...turns.values()].find((t) => !t.ended && t.backgroundChildren.has(n.sessionId))
    const turn = turns.get(key) || owner
    if ((!s && !owner) || s?.loading || !turn) return
    const u = n.update || {}
    // 回合已经收尾（例如 end_turn 后按空回答结束）但智能体还在继续输出：文字按迟到答复交付，
    // 其余更新类型仍然忽略——它们没有可以归属的回合。
    if (turn.ended) {
      // 取消后的残余输出属于被掐掉的回合：静默丢弃，不当作迟到答复补发，也不刷 warning。
      if (turn.cancelled) return
      if (s && u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text
        && u.content.text !== s.startupText) {
        emitLateText({ key, acpId: s.acpId }, u.content.text, u.messageId, 'sdk')
      }
      return
    }
    // 任何更新都算活动时间：空回答收尾窗口按最后一次活动滑动
    noteActivity(turn)
    if (u.sessionUpdate !== 'usage_update') turn.backgroundCompletionInferred = false
    if (turn.promptDone && hasBackgroundWork(turn) && u.sessionUpdate !== 'usage_update' && !turn.continuationBoundarySet) {
      turn.startNewOutputMessage = true
      turn.continuationBoundarySet = true
    }
    const terminalTool = u.status === 'completed' || u.status === 'failed'
    if (!s) {
      if (owner && u.sessionUpdate === 'state_update') {
        const state = u.state?.state
        setChildState(turn, n.sessionId, state)
        reconcileLifecycle(turn, true)
      }
      return
    }
    let backgroundActivity = false
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && u.content.text) {
          // 启动清单与模型文字完全相同时丢弃，避免 harness 信息进入最终输出。
          if (s.startupText && u.content.text === s.startupText) break
          appendOutput(turn, u.content.text, u.messageId)
          // ACP v1 的 prompt 可能已返回；无后台任务时，文字只用于启动最终输出防抖。
          // prompt 还没返回说明流还在继续（模型可能中途停顿超过防抖窗口），此时不能按
          // 单块文字间隔收尾，否则同一消息的后续块会变成迟到文字，被拆成多条飞书消息。
          if ((turn.protocolState ? turn.foreground === 'idle' : turn.promptDone) && !hasBackgroundWork(turn) && !turn.pendingPermissions.size) {
            turn.foreground = 'idle'
            turn.finalizeAt = Date.now() + finalizeDebounceMs
          }
          emit('text', key, { delta: u.content.text, messageId: u.messageId || null })
        }
        break
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && u.content.text) emit('thought', key, { delta: u.content.text })
        break
      case 'tool_call': {
        const background = isBackgroundTool(u)
        if (!terminalTool) turn.pendingTools.set(u.toolCallId, Date.now())
        if (background) {
          turn.backgroundTools.set(u.toolCallId, childSessionId(u))
          backgroundActivity = true
        } else if (!turn.protocolState) {
          turn.foreground = 'running'
        }
        emit('tool_call', key, toolData(u))
        break
      }
      case 'tool_call_update': {
        const known = turn.backgroundTools.has(u.toolCallId)
        if (!known && isBackgroundTool(u)) turn.backgroundTools.set(u.toolCallId, childSessionId(u))
        const background = turn.backgroundTools.has(u.toolCallId)
        if (background && (u.rawInput?.run_in_background === false || u.rawInput?.background === false)) {
          turn.backgroundTools.delete(u.toolCallId)
        }
        if (terminalTool) turn.pendingTools.delete(u.toolCallId)
        else if (turn.pendingTools.has(u.toolCallId)) turn.pendingTools.set(u.toolCallId, Date.now())
        if (background && turn.backgroundTools.has(u.toolCallId)) {
          // 启动动作完成不能证明后台业务结束；只有显式终态元数据才能清除等待。
          backgroundActivity = true
          if (terminalTool && u._meta?.backgroundTaskTerminal === true) turn.backgroundTools.delete(u.toolCallId)
        } else if (!turn.protocolState && terminalTool) {
          // 工具终态不等于回合结束：prompt 尚未返回说明模型可能还在思考或准备调用下一个工具，
          // 此时若按空回答窗口提前收尾，后续正文会变成迟到文字，甚至先发出空回答占位。
          if (turn.promptDone) {
            turn.foreground = 'idle'
            // 工具完成后模型仍可能生成最终文字；没有输出时使用空回答窗口，不能用防抖时间提前收尾。
            if (!turn.output.length) armEmptyAnswerWait(turn)
          }
        }
        emit('tool_update', key, toolData(u))
        break
      }
      case 'subagent_update': {
        const childId = u.sessionId
        if (!childId) break
        backgroundActivity = true
        const state = u.state?.state
        setChildState(turn, childId, state)
        break
      }
      case 'state_update': {
        turn.protocolState = true
        const state = u.state?.state
        if (state === 'running') {
          turn.foreground = 'running'
          turn.unknownUntil = null
          turn.finalizeAt = null
        } else if (state === 'idle' || state === 'cancelled' || state === 'failed') {
          turn.foreground = 'idle'
          turn.unknownUntil = null
        } else if (state === 'requires_action') {
          turn.foreground = 'requires_action'
          turn.unknownUntil = null
          turn.finalizeAt = null
        } else {
          // unknown 或未来状态不能结束运行；用独立截止时间保证等待有界。
          turn.foreground = 'unknown'
          turn.unknownUntil ??= Date.now() + backgroundWaitMs
        }
        break
      }
      case 'plan':
        emit('plan', key, { entries: u.entries || [] })
        break
      case 'usage_update':
        emit('usage', key, { context: { used: u.used, size: u.size }, cost: u.cost || null })
        // 部分 ACP v1 适配器会流式转发自动续接回合，并在回合结束发送 usage_update，
        // 但不提供后台终态或 v2 state_update。只有续接回合已产生新输出时才据此收敛。
        if (!turn.protocolState && turn.promptDone && hasBackgroundWork(turn)
          && turn.output.length > turn.promptEndOutputSequence
          && !hasPendingOrdinaryTools(turn) && !turn.pendingPermissions.size) {
          turn.backgroundCompletionInferred = true
          turn.lastBackgroundEndSequence = turn.promptEndOutputSequence - 1
          turn.lastBackgroundEndPromptDone = turn.promptDone
          turn.finalizeAt = Date.now() + finalizeDebounceMs
        }
        turn.continuationBoundarySet = false
        break
      default:
        break
    }
    reconcileLifecycle(turn, backgroundActivity)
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
        turn.foreground = 'requires_action'
        turn.unknownUntil = null
        reconcileLifecycle(turn)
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
      const childEnv = { ...(env || baseEnv()), ...launch.env }
      // npx/uvx 型首次启动要冷装适配器（分钟级），超时与探测侧对齐；直启维持默认值
      const timeoutMs = launch.via === 'npx' || launch.via === 'uvx' ? runnerStartTimeoutMs : startTimeoutMs
      // 当前 SDK 的 v1 ClientSideConnection 会拒绝 v2 状态通知。旁路读取这两类通知，
      // 其余更新仍由 SDK 校验；重复快照由状态机幂等处理。
      let pending = Buffer.alloc(0)
      const readV2States = (chunk) => {
        pending = Buffer.concat([pending, chunk])
        let index
        while ((index = pending.indexOf(10)) >= 0) {
          const line = pending.subarray(0, index).toString('utf8').trim()
          pending = pending.subarray(index + 1)
          if (!line) continue
          let n
          try { n = JSON.parse(line) } catch { continue }
          const kind = n?.params?.update?.sessionUpdate
          if (n.method !== 'session/update') continue
          if (kind === 'state_update' || kind === 'subagent_update') onSessionUpdate(n.params)
          else if (kind === 'agent_message_chunk') {
            const key = byAcp.get(n.params.sessionId)
            const turn = turns.get(key)
            const session = key && live.get(key)
            const update = n.params.update
            // 回合已删除或已收尾时，SDK 回调不会再收下这段文字，必须由旁路接住。
            // 已取消的回合除外：那是被掐掉的输出，补发会让用户以为取消没生效。
            if (!isCancelledTurn(key, session?.acpId) && !turn?.cancelled && (!turn || turn.ended) && session && update.content?.type === 'text' && update.content.text && update.content.text !== session.startupText) {
              emitLateText({ key, acpId: session.acpId }, update.content.text, update.messageId, 'raw')
            }
          }
        }
      }
      const boot = () => {
        const p = new AcpProcess({
          command: launch.command,
          args: launch.args,
          env: childEnv,
          cwd: member?.agent?.cwd,
          handlers: { sessionUpdate: onSessionUpdate, requestPermission: onRequestPermission },
          logger: log,
          redact,
          platform,
          clientVersion,
        })
        p.on('exit', (info) => onProcExit(p, info))
        return p.start({ timeoutMs }).then(() => {
          p.child?.stdout.on('data', readV2States)
          return p
        })
      }
      let p = null
      try {
        p = await boot()
      } catch (err) {
        // npx 冷装超时被杀、或适配器因残缺 _npx 缓存 import 失败早退：清掉成员自己的
        // _npx 残留（childEnv 的 HOME/LOCALAPPDATA 指向成员沙盒），让下一次启动全新安装，
        // 不再复用写了一半的 _npx/<hash>。env 为空说明跑在真实环境里（没有沙盒），不动真实用户的缓存。
        const staleNpx = launch.via === 'npx' && env && (err.code === 'init_timeout' || err.code === 'exited_early')
        if (staleNpx) cleanNpxCache(childEnv, log)
        // 早退多半是残缺缓存：清理后立刻重试一次；仍失败按原错误上报（下次启动也会全新安装）
        if (staleNpx && err.code === 'exited_early') {
          try {
            p = await boot()
            log.info?.('清理 npx 缓存后重试启动成功')
          } catch { /* 沿用第一次的错误 */ }
        }
        if (!p) throw new ApiError(500, 'agent_start_failed', `本地智能体启动失败：${err.message}`, { owner: 'T1' })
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
    clearLateState()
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
      turn.acpSessionId = s.acpId
      // 档案改了下一条消息生效：每回合都把模型与思考强度对齐到当前档案
      await syncConfig(p, s, sessionKey)
      const blocks = await buildPromptBlocks(text, req.images, p.capabilities)
      const outcome = await Promise.race([
        p.prompt({ sessionId: s.acpId, prompt: blocks }).then((res) => ({ kind: 'prompt', res })),
        turn.finished.then((result) => ({ kind: 'finished', result })),
        turn.aborted,
      ])
      if (outcome.kind === 'prompt') {
        const res = outcome.res
        turn.promptDone = true
        turn.promptStopReason = res.stopReason || null
        turn.promptEndOutputSequence = turn.output.length
        const u = res.usage
        if (u) {
          emit('usage', sessionKey, {
            tokens: { input: u.inputTokens || 0, output: u.outputTokens || 0, reasoning: u.thoughtTokens || 0, cacheRead: u.cachedReadTokens || 0 },
          })
        }
        if (res.stopReason !== 'end_turn' && res.stopReason !== 'prompt_only') {
          finishTurn(turn, res.stopReason)
        } else if (!turn.protocolState) {
          // ACP v1 的 prompt 返回只补充兼容视图；后台工具始终保持未确认等待。
          turn.foreground = 'idle'
          if (res.stopReason === 'prompt_only' && !turn.output.length && !hasPendingOrdinaryTools(turn) && !hasBackgroundWork(turn)) {
            turn.finalizeAt = Date.now() + promptOnlyIdleMs
          } else if (res.stopReason === 'end_turn' && !turn.output.length && !hasBackgroundWork(turn)) {
            armEmptyAnswerWait(turn)
          }
          reconcileLifecycle(turn)
        }
      }
      const result = await Promise.race([turn.finished, turn.aborted])
      // prompt 完整返回说明真实模型调用跑通了：凭证又可用了，清掉运行期认证失败的回卷标记
      if (turn.promptDone) authFailure = null
      clearIdleTimer(turn)
      cancelPermissions(sessionKey)
      const stopReason = turn.cancelled ? 'cancelled' : result.stopReason
      turn.ended = true
      emit('done', sessionKey, { stopReason, finalText: finalOutputText(turn, stopReason) }, turn)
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
        emit('done', sessionKey, { stopReason: 'cancelled', finalText: finalOutputText(turn, 'cancelled') }, turn)
        return { stopReason: 'cancelled', acpSessionId: live.get(sessionKey)?.acpId || req.acpSessionId || null, resumed: false }
      }
      turn.ended = true
      if (isAuthRequired(err)) {
        // raw 错误原文透传给用户与事件（issue #116）：笼统的「还没登录」会把过期 key、
        // 激活槽位错误折叠成同一句，掩盖真实病因。err 即触发本回合的 session 执行错误。
        const raw = redact(err.message || String(err))
        authFailure = { at: Date.now(), message: raw }
        events.emit('auth_required', { methods: proc?.authMethods || [], error: raw })
        emit('error', sessionKey, {
          code: 'auth_required',
          message: `这个本地智能体的认证被拒绝：${raw}——凭证可能已过期、不是当前激活的，或登录已失效。到「本地智能体」页面点「去登录」重新验证，或在群里发送 /login。`,
        })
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
      // 状态回卷（issue #116）：运行期真实调用被拒过的凭证，握手再顺利也不能声称 ready；
      // needs_login 与原始错误一直保留，直到登录流程（含实调验证）或成功回合把它清掉
      if (authFailure && r.ok && r.loggedIn !== false) {
        return { registryId, state: 'needs_login', installed: true, loggedIn: false, version: r.version, binPath: launch.command, authMethods: r.authMethods, error: authFailure.message }
      }
      const state = !r.ok ? 'error' : r.loggedIn === false ? 'needs_login' : 'ready'
      return { registryId, state, installed: true, loggedIn: r.loggedIn, version: r.version, binPath: launch.command, authMethods: r.authMethods, error: r.error }
    },

    async login({ methodId, signal, onInteraction } = {}) {
      const launch = resolveLaunch()
      if (!launch) throw Object.assign(new Error('这个本地智能体没有安装'), { code: 'agent_not_installed' })
      // 成员运行中用成员的环境（登录目录经白名单指向同一份凭据），否则用真实环境
      const result = await runLogin({ launch, env: env || baseEnv(), probeCwd, platform, logger: log, methodId, signal, onInteraction })
      // 登录流程自带真实调用验证：成功即证明凭证可用，清掉运行期失败的回卷标记
      authFailure = null
      return result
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
      clearLateState()
      live.clear()
      byAcp.clear()
      if (p) await p.close()
    },

    /** 会话被删除/切换时，丢弃该会话已结束回合与尚未交付的异步续接缓冲。 */
    clearSessionContinuation(sessionKey) {
      if (!sessionKey) return
      for (const [key, pending] of [...lateMessages]) {
        if (pending.session?.key !== sessionKey && !key.startsWith(`${sessionKey}\0`)) continue
        if (pending.timer) clearTimeout(pending.timer)
        lateMessages.delete(key)
      }
      endedSessions.delete(sessionKey)
      cancelledTurns.delete(sessionKey)
    },

    /** 成员停止/连接断开/重启清理：丢弃整条连接的异步续接状态。 */
    clearContinuationState() {
      clearLateState()
    },

    async prompt(req) {
      // 同一会话同一时刻只跑一个回合：排队等上一回合，或取消它
      for (let cur = turns.get(req.sessionKey); cur; cur = turns.get(req.sessionKey)) {
        if (req.onBusy === 'cancel') await driver.cancel(req.sessionKey)
        await cur.done.catch(() => {})
      }
      // cancel() 会为旧回合留下残余输出标记；旧回合结束后再清除，避免误吞新回合的迟到文字。
      cancelledTurns.delete(req.sessionKey)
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
        foreground: 'unknown',
        protocolState: false,
        promptDone: false,
        promptStopReason: null,
        promptEndOutputSequence: -1,
        continuationBoundarySet: false,
        backgroundCompletionInferred: false,
        finalizeAt: null,
        emptyWait: false,
        lastActivityAt: Date.now(),
        backgroundUntil: null,
        unknownUntil: null,
        lastBackgroundEndSequence: -1,
        lastBackgroundEndPromptDone: false,
        startNewOutputMessage: false,
        backgroundChildren: new Map(),
        backgroundTools: new Map(),
        output: [],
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
      rememberCancelledTurn(sessionKey, s?.acpId || turn.acpSessionId)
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
      if (p.turn && !p.turn.ended) {
        p.turn.foreground = 'running'
        p.turn.unknownUntil = null
      }
      reconcileLifecycle(p.turn)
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
