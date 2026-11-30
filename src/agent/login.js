/**
 * 智能体登录：走 ACP authenticate；终端类登录方式给出用户要运行的命令并轮询检测完成。
 *
 * 登录改的是本机凭据（智能体自己的登录目录），只由人主动触发。
 * 错误码（err.code）：login_unsupported / login_timeout / login_failed / login_cancelled / agent_not_installed
 */
import { AcpProcess } from './acp-process.js'
import { checkLogin, probeLaunch } from './probe.js'
import { mkdirSync } from 'node:fs'

export const LOGIN_TIMEOUT_MS = 10 * 60_000
const POLL_MS = 4000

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
    if (pre.loggedIn === true) return { loggedIn: true, already: true }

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
      return { loggedIn: true, already: false }
    }

    // 终端登录：由用户在自己的终端里运行智能体给出的命令
    const command = shellLine(launch.command, [...launch.args, ...(method.args || [])], method.env || {})
    onInteraction({ command, message: '请在终端里运行下面的命令并完成登录，完成后这里会自动检测。' })
    await proc.close()
    while (Date.now() < deadline) {
      await sleep(pollMs, signal)
      if (cancelled()) throw fail('login_cancelled', '登录已取消')
      const r = await probeLaunch({ launch, env, probeCwd, platform, logger, timeoutMs: 20_000 })
      if (r.ok && r.loggedIn === true) return { loggedIn: true, already: false }
    }
    throw fail('login_timeout', '等待登录超时，请重新发起登录')
  } finally {
    await proc.close()
  }
}
