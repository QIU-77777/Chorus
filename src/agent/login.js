/**
 * 智能体登录：走 ACP authenticate；终端类登录方式给出用户要运行的命令并轮询检测完成。
 *
 * 登录改的是本机凭据（智能体自己的登录目录），只由人主动触发。
 * 「已登录」的判定在握手之外还要求一次真实调用验证（verifyLoginCall）：握手成功只说明
 * 有凭证，凭证能不能用要靠极小 prompt 实调确认（issue #116）。
 * 错误码（err.code）：login_unsupported / login_timeout / login_failed / login_cancelled / agent_not_installed
 */
import { AcpProcess, isAuthRequired } from './acp-process.js'
import { checkLogin, optionsFromConfig, probeLaunch } from './probe.js'
import { mkdirSync } from 'node:fs'

export const LOGIN_TIMEOUT_MS = 10 * 60_000
const POLL_MS = 4000
/** 登录判定后的实调验证：真实智能体首回合可能要拉模型，给足余量 */
const VERIFY_TIMEOUT_MS = 90_000
/** 验证用最小提示词：只确认凭证真的能调通模型，不关心回答内容 */
const VERIFY_PROMPT_TEXT = 'Reply with exactly: OK'

const fail = (code, message) => Object.assign(new Error(message), { code })

const noopHandlers = {
  sessionUpdate() {},
  requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
}

/** 把命令拼成用户能直接粘贴到终端的一行 */
export function shellLine(command, args, env = {}, platformId = process.platform) {
  const win = platformId === 'win32'
  const q = (s) => {
    if (/^[\w@%+=:,./\\-]+$/.test(s)) return s
    return win ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`
  }
  const cmd = [command, ...args].map(q).join(' ')
  const pairs = Object.entries(env)
  if (!pairs.length) return cmd
  return win ? `${pairs.map(([k, v]) => `set "${k}=${v}"`).join(' && ')} && ${cmd}` : `${pairs.map(([k, v]) => `${k}=${q(v)}`).join(' ')} ${cmd}`
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    }, { once: true })
  })
}

/**
 * 登录判定后的实调验证（issue #116）：握手成功 ≠ 凭证可用——opencode 激活凭证失效时
 * session/new 照常返回模型清单，真实模型调用却 401。所以「已登录」必须由一次真实调用背书：
 * 用默认模型发一个极小 prompt 并等回合结束。只在用户主动触发的登录流程里做，探测不烧 token。
 *
 * 结果口径：
 * - prompt 被 auth 错误拒绝 → 抛 login_failed，message 带智能体的原始错误原文；
 * - 超时或其他错误 → 保守放行（不因验证环节抖动把好的登录判坏），只记警告。
 *
 * @param {AcpProcess} proc 已握手的进程
 * @param {{probeCwd:string, model?:string|null, logger?:any, timeoutMs?:number}} o model 缺省用会话上报的当前模型
 * @returns {Promise<boolean>} 是否完整跑通了验证调用（false = 验证未完成但已放行）
 */
async function verifyLoginCall(proc, { probeCwd, model = null, logger, timeoutMs = VERIFY_TIMEOUT_MS }) {
  let sessionId = null
  let timer
  try {
    const res = await proc.newSession({ cwd: probeCwd, mcpServers: [] })
    sessionId = res.sessionId
    const opts = optionsFromConfig(res.configOptions)
    const wanted = model || opts.model.current
    // 会话默认即当前模型；只有明确要求了别的取值才需要设置
    if (wanted && wanted !== opts.model.current && opts.model.configId && opts.model.options.some((x) => x.id === wanted)) {
      await proc.setConfigOption({ sessionId, configId: opts.model.configId, value: wanted }).catch(() => {})
    }
    const call = proc.prompt({ sessionId, prompt: [{ type: 'text', text: VERIFY_PROMPT_TEXT }] })
    // 超时后进程随即关闭，迟到的拒绝在这里消化掉，不让它变成未处理异常
    call.catch(() => {})
    await Promise.race([
      call,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('验证调用超时'), { code: 'verify_timeout' })), timeoutMs)
      }),
    ])
    return true
  } catch (err) {
    if (isAuthRequired(err)) {
      throw fail(
        'login_failed',
        `智能体握手自报已登录，但实际调用被拒绝：${err.message}。凭证可能已过期或不是当前激活的凭证，请重新登录或切换激活的凭证后再试`,
      )
    }
    logger?.warn?.(`登录验证调用未完成（${err.message}），按握手结果放行`)
    return false
  } finally {
    clearTimeout(timer)
    if (sessionId) await proc.dropSession(sessionId)
  }
}

/**
 * @param {{launch:any, env:Record<string,string>, probeCwd:string, platform?:any, logger?:any, methodId?:string,
 *   signal?:AbortSignal, onInteraction?:(i:object)=>void, timeoutMs?:number, pollMs?:number}} o
 * @returns {Promise<{loggedIn:true, already:boolean}>}
 */
export async function runLogin({ launch, env, probeCwd, platform, logger, methodId, signal, onInteraction = () => {}, timeoutMs = LOGIN_TIMEOUT_MS, pollMs = POLL_MS }) {
  mkdirSync(probeCwd, { recursive: true })
  const deadline = Date.now() + timeoutMs
  const cancelled = () => signal?.aborted
  const proc = new AcpProcess({ command: launch.command, args: launch.args, env: { ...env, ...(launch.env || {}) }, cwd: probeCwd, handlers: noopHandlers, logger, platform })
  try {
    try {
      await proc.start()
    } catch (err) {
      throw fail('login_failed', err.message)
    }
    const pre = await checkLogin(proc, probeCwd)
    // 握手成功也要实调验证（issue #116）：凭证失效时 newSession 照常成功，秒回 already 会掩盖 401
    if (pre.loggedIn === true) {
      await verifyLoginCall(proc, { probeCwd, model: pre.defaultModel, logger })
      return { loggedIn: true, already: true }
    }

    const methods = proc.authMethods
    const method = methods.find((m) => m.id === methodId) || methods.find((m) => m.type === 'agent') || methods.find((m) => m.type === 'terminal')
    if (!method || method.type === 'env_var') throw fail('login_unsupported', '这个智能体没有提供可在页面内完成的登录方式')

    if (method.type === 'agent') {
      onInteraction({ message: `正在通过「${method.name}」登录。如果弹出浏览器窗口，请在里面完成授权。` })
      let timer
      try {
        await Promise.race([
          proc.authenticate(method.id),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(fail('login_timeout', '等待登录超时')), Math.max(1, deadline - Date.now()))
            signal?.addEventListener('abort', () => reject(fail('login_cancelled', '登录已取消')), { once: true })
          }),
        ])
      } catch (err) {
        throw err.code?.startsWith('login_') ? err : fail('login_failed', `登录失败：${err.message}`)
      } finally {
        clearTimeout(timer)
      }
      const post = await checkLogin(proc, probeCwd)
      if (post.loggedIn === false) throw fail('login_failed', '登录流程结束，但智能体仍提示未登录')
      // authenticate 完成同样要实调验证：握手层无法区分「有凭证」与「凭证可用」
      await verifyLoginCall(proc, { probeCwd, model: post.defaultModel, logger })
      return { loggedIn: true, already: false }
    }

    // 终端登录：由用户在自己的终端里运行智能体给出的命令
    const command = shellLine(launch.command, [...launch.args, ...(method.args || [])], method.env || {})
    onInteraction({ command, message: '请在终端里运行下面的命令并完成登录，完成后这里会自动检测。' })
    await proc.close()
    while (Date.now() < deadline) {
      await sleep(pollMs, signal)
      if (cancelled()) throw fail('login_cancelled', '登录已取消')
      // keepAlive 拿到探测进程做实调验证；验证未通过（含未登录）时在 finally 里回收
      const r = await probeLaunch({ launch, env, probeCwd, platform, logger, timeoutMs: 20_000, keepAlive: true })
      try {
        if (r.ok && r.loggedIn === true) {
          await verifyLoginCall(r.proc, { probeCwd, model: r.defaultModel, logger })
          return { loggedIn: true, already: false }
        }
      } finally {
        await r.proc?.close()
      }
    }
    throw fail('login_timeout', '等待登录超时，请重新发起登录')
  } finally {
    await proc.close()
  }
}
