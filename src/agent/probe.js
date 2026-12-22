/**
 * 受限探测：启动一次智能体、握手、判定登录状态后立即结束。
 *
 * 登录状态靠一次临时 session/new 判定：未登录的智能体按协议返回 AUTH_REQUIRED（-32000）。
 * 临时会话建在专用目录下，用完即清，不会混进用户项目的会话列表。
 * 探测不挂 MCP 服务、不发送任何提示词。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { AcpProcess, isAuthRequired } from './acp-process.js'

/**
 * 从 session/new（或 session/load）的 configOptions 里取出可调的会话配置项。
 * 模型是 category=model 的 select，思考强度是 category=thought_level 的 select（智能体不上报时为 null）。
 * @returns {{model:{configId:string|null, options:{id:string,name:string}[], current:string|null},
 *   thoughtLevel:{configId:string|null, options:{id:string,name:string}[], current:string|null}|null}}
 */
export function optionsFromConfig(configOptions) {
  const pick = (category) => {
    const opt = (configOptions || []).find((o) => o?.category === category && o.type === 'select')
    if (!opt) return null
    // 选项可能是分组（options 里再套 options），摊平后界面只列一层
    const flat = []
    for (const o of opt.options || []) {
      if (Array.isArray(o.options)) for (const x of o.options) flat.push(x)
      else flat.push(o)
    }
    return { configId: opt.id, options: flat.map((x) => ({ id: String(x.value), name: String(x.name || x.value) })), current: opt.currentValue ?? null }
  }
  return {
    model: pick('model') || { configId: null, options: [], current: null },
    thoughtLevel: pick('thought_level'),
  }
}

/** 模型清单的旧形状（{configId, models, current}）：目录缓存与测试仍按它读 */
export function modelsFromConfig(configOptions) {
  const m = optionsFromConfig(configOptions).model
  return { configId: m.configId, models: m.options, current: m.current }
}

const noopHandlers = {
  sessionUpdate() {},
  // 探测不会发提示词，智能体不应请求授权；万一请求，一律取消
  requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
}

/**
 * @param {{launch:{command:string,args:string[],env?:Record<string,string>}, env:Record<string,string>, probeCwd:string,
 *   platform?:any, logger?:any, timeoutMs?:number, keepAlive?:boolean}} o
 * @returns {Promise<{ok:boolean, authMethods:any[], version:string|null, loggedIn:boolean|null, models:{id:string,name:string}[],
 *   defaultModel:string|null, thoughtLevel:object|null, capabilities:object, error:string|null, errorCode:string|null, proc?:AcpProcess}>}
 */
export async function probeLaunch({ launch, env, probeCwd, platform, logger, timeoutMs = 25_000, keepAlive = false }) {
  const result = { ok: false, authMethods: [], version: null, loggedIn: null, models: [], defaultModel: null, thoughtLevel: null, capabilities: {}, error: null, errorCode: null }
  // 绝对路径的可执行文件不存在时直接报「无法启动」，不依赖各平台 spawn 的报错差异：
  // Windows 经 cmd 垫片会得到退出码（表现为 ACP connection closed），POSIX 才是 ENOENT。
  if (launch.via === 'direct' && isAbsolute(launch.command) && !existsSync(launch.command)) {
    result.error = `无法启动：找不到可执行文件 ${launch.command}`
    result.errorCode = 'spawn_failed'
    return result
  }
  mkdirSync(probeCwd, { recursive: true })
  const proc = new AcpProcess({
    command: launch.command,
    args: launch.args,
    env: { ...env, ...(launch.env || {}) },
    cwd: probeCwd,
    handlers: noopHandlers,
    logger,
    platform,
  })
  try {
    await proc.start({ timeoutMs })
    result.ok = true
    result.authMethods = proc.authMethods
    result.version = proc.init?.agentInfo?.version || null
    const caps = proc.capabilities
    result.capabilities = {
      loadSession: Boolean(caps.loadSession),
      resume: Boolean(caps.sessionCapabilities?.resume),
      http: Boolean(caps.mcpCapabilities?.http),
      image: Boolean(caps.promptCapabilities?.image),
    }
    Object.assign(result, await checkLogin(proc, probeCwd, timeoutMs))
  } catch (err) {
    result.error = err.message
    result.errorCode = err.code || null
  }
  if (keepAlive && result.ok) result.proc = proc
  else await proc.close()
  return result
}

/** 在已握手的进程上用临时会话判定登录状态 */
export async function checkLogin(proc, probeCwd, timeoutMs = 25_000) {
  let timer
  try {
    const res = await Promise.race([
      proc.newSession({ cwd: probeCwd, mcpServers: [] }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('创建会话超时'), { code: 'session_timeout' })), timeoutMs)
      }),
    ])
    const opts = optionsFromConfig(res.configOptions)
    await proc.dropSession(res.sessionId)
    return { loggedIn: true, models: opts.model.options, defaultModel: opts.model.current, thoughtLevel: opts.thoughtLevel }
  } catch (err) {
    if (isAuthRequired(err)) return { loggedIn: false, models: [], defaultModel: null, thoughtLevel: null }
    return { loggedIn: null, models: [], defaultModel: null, thoughtLevel: null, error: err.message, errorCode: err.code || null }
  } finally {
    clearTimeout(timer)
  }
}
