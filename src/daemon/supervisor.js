/**
 * 成员监督器：把一个成员的「本地智能体 + 身份环境 + 飞书长连接 + 桥接编排」装配起来并管理生命周期。
 * 装配顺序固定（契约 §6.5）：
 *   1. identity.prepareSandbox → identity.buildEnv
 *   2. agent.createDriver → driver.start(member, {env})
 *   3. agent.createBridge({member, driver, transport}) → handlers；未连接飞书时 transport 为空
 *   4. 连接了飞书时调用 hub.connect(member, handlers)
 * 停止按相反顺序。任一步失败：回收已完成的步骤，状态记为 error，错误向调用方抛出。
 */
import { ApiError } from './api-error.js'

/**
 * @typedef {'stopped'|'starting'|'running'|'stopping'|'error'} RunState
 * @typedef {{id:string, state:RunState, since:string, error:null|{code:string, message:string, owner?:string}, feishu:null|object}} MemberRuntimeStatus
 */
export class MemberSupervisor {
  /** @param {{ctx: () => import('./context.js').DaemonContext}} o ctx 惰性获取，避免循环构造 */
  constructor({ ctx }) {
    this.ctx = ctx
    /** @type {Map<string, {state:RunState, since:number, error:any, driver?:any, bridge?:any, op?:Promise<any>}>} */
    this.runs = new Map()
  }

  #rec(id) {
    let r = this.runs.get(id)
    if (!r) {
      r = { state: 'stopped', since: Date.now(), error: null }
      this.runs.set(id, r)
    }
    return r
  }

  #set(id, state, error = null) {
    const r = this.#rec(id)
    r.state = state
    r.error = error
    r.since = Date.now()
    this.ctx().events.emit('member.status', { id, status: this.status(id) })
  }

  /** @returns {MemberRuntimeStatus} */
  status(id) {
    const r = this.#rec(id)
    let feishu = null
    if (r.state === 'running' && this.ctx().members.get(id)?.feishu) {
      try {
        feishu = this.ctx().modules.feishuHub.hub.status(id)
      } catch {
        feishu = null
      }
    }
    return { id, state: r.state, since: new Date(r.since).toISOString(), error: r.error, feishu }
  }

  isRunning(id) {
    return this.#rec(id).state === 'running'
  }

  /** 同一成员的启停串行化：重复点击不会交叉执行 */
  #serial(id, fn) {
    const r = this.#rec(id)
    const run = (r.op || Promise.resolve()).catch(() => {}).then(fn)
    r.op = run
    return run
  }

  start(id) {
    return this.#serial(id, async () => {
      const ctx = this.ctx()
      const r = this.#rec(id)
      if (r.state === 'running') return this.status(id)
      this.#set(id, 'starting')
      const { modules } = ctx
      try {
        // 运行时视图：成员 + 当前档案 + 环境。环境缺失在这里就报 env_not_found，页面直接引导去修
        const member = ctx.members.runtime(id)
        await modules.identity.identity.prepareSandbox(member)
        const { env, redactions, vars } = await modules.identity.identity.buildEnv(member)
        r.driver = await modules.agent.createDriver(member)
        await r.driver.start(member, { env, redactions, vars })
        r.bridge = await modules.agent.createBridge({
          member,
          driver: r.driver,
          transport: member.feishu ? modules.feishuHub.hub.transport(id) : null,
        })
        if (member.feishu) await modules.feishuHub.hub.connect(member, r.bridge.handlers)
      } catch (err) {
        await this.#teardown(id)
        // 只认小写蛇形的业务错误码（secret_missing、bot_identity_unknown…）；ENOENT 这类系统错误码归入 start_failed，
        // 否则页面状态判断会被 Node 的内部码污染
        const e = {
          code: typeof err?.code === 'string' && /^[a-z][a-z0-9_]*$/.test(err.code) ? err.code : 'start_failed',
          message: err?.message || String(err),
          ...(err?.owner ? { owner: err.owner } : {}),
        }
        this.#set(id, 'error', e)
        ctx.logger.warn(`成员 ${id} 启动失败: ${e.message}`)
        throw err instanceof ApiError ? err : new ApiError(e.code === 'start_failed' ? 500 : 409, e.code, e.message)
      }
      this.#set(id, 'running')
      return this.status(id)
    })
  }

  stop(id) {
    return this.#serial(id, async () => {
      const r = this.#rec(id)
      if (r.state === 'stopped') return this.status(id)
      this.#set(id, 'stopping')
      await this.#teardown(id)
      this.#set(id, 'stopped')
      return this.status(id)
    })
  }

  async restart(id) {
    await this.stop(id)
    return this.start(id)
  }

  async #teardown(id) {
    const r = this.#rec(id)
    const { logger, modules } = this.ctx()
    const quiet = async (label, fn) => {
      try {
        await fn()
      } catch (err) {
        if (err?.code !== 'not_implemented') logger.warn(`成员 ${id} 回收 ${label} 失败: ${err.message}`)
      }
    }
    if (this.ctx().members.get(id)?.feishu) await quiet('飞书连接', () => modules.feishuHub.hub.disconnect(id))
    if (r.bridge) await quiet('桥接', () => r.bridge.stop())
    if (r.driver) await quiet('本地智能体', () => r.driver.stop())
    r.bridge = null
    r.driver = null
  }

  /** 守护进程启动时拉起所有 enabled 成员。单个失败不影响其他成员 */
  async startEnabled() {
    const { members, logger } = this.ctx()
    for (const m of members.list()) {
      if (m.enabled) await this.start(m.id).catch((err) => logger.warn(`成员 ${m.id} 自动启动失败: ${err.message}`))
    }
  }

  async stopAll() {
    await Promise.all([...this.runs.keys()].map((id) => this.stop(id).catch(() => {})))
  }
}
