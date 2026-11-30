/**
 * Flow 管理器：向导类长流程（扫码建应用、GitHub App 创建、智能体登录、迁移导入……）的统一载体。
 * 模式：POST 创建 flow → 立即返回 Flow（202）→ 前端轮询 GET /api/flows/:id，或订阅 SSE `flow.updated`。
 *
 * 密钥暂存：向导拿到的 appSecret / 私钥先存到作用域 `_flow-<flowId>`，flow 结果里只回引用；
 * 创建成员时引用被「过户」到成员作用域（adoptSecrets）。没被过户的暂存密钥在 flow 终止后清理，
 * 崩溃遗留的由启动时的日志清扫处理，保证系统钥匙串里不会堆积孤儿条目。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { ApiError } from './api-error.js'
import { atomicWriteJson, isInternalScope, makeSecretRef, parseSecretRef } from '../platform/common.js'

const TERMINAL = new Set(['done', 'failed', 'cancelled'])
export const FLOW_TTL_MS = 60 * 60_000
/** 终态后保留多久：给前端读结果、创建成员留时间 */
export const FLOW_RETAIN_MS = 30 * 60_000
export const STAGE_TTL_MS = 30 * 60_000

/**
 * @typedef {'pending'|'running'|'awaiting_user'|'done'|'failed'|'cancelled'} FlowState
 * @typedef {object} Flow
 * @property {string} id
 * @property {string} kind
 * @property {FlowState} state
 * @property {string} step 当前步骤标识，取值由各 kind 在契约里定义
 * @property {object} data 步骤相关的展示数据（二维码链接、权限清单……），不含密钥
 * @property {object|null} result 终态 done 时的结果；密钥只以引用出现
 * @property {{code:string, message:string}|null} error
 * @property {string} createdAt ISO-8601
 * @property {string} updatedAt
 * @property {string} expiresAt
 */

/** 对外统一用 ISO-8601 UTC 字符串，内部用毫秒数方便比较 */
function publicView(v) {
  const iso = (n) => new Date(n).toISOString()
  return { ...v, createdAt: iso(v.createdAt), updatedAt: iso(v.updatedAt), expiresAt: iso(v.expiresAt) }
}

export class FlowManager {
  /**
   * @param {{events?: import('./events.js').EventBus, secrets?: import('../platform/index.js').Platform['secrets'],
   *   layout?: any, logger?: any, now?: () => number}} o
   */
  constructor({ events, secrets, layout, logger, now = Date.now } = {}) {
    this.events = events
    this.secrets = secrets
    this.layout = layout
    this.logger = logger
    this.now = now
    /** @type {Map<string, any>} */
    this.flows = new Map()
    /** 不属于任何 flow 的暂存密钥（手填 appSecret / PAT）：引用 -> 过期时间 */
    this.staged = new Map()
    this.timer = null
  }

  /**
   * 暂存一个手填的密钥，返回引用。引用在 STAGE_TTL_MS 内可被 adoptSecrets 过户给成员。
   * 为什么不让前端直接带明文创建成员：明文只经过这一个入口，成员 JSON 里永远只有引用。
   */
  async stage(key, value) {
    const ref = makeSecretRef(`_flow-s${randomBytes(6).toString('hex')}`, key)
    await this.secrets.set(ref, String(value))
    this.staged.set(ref, this.now() + STAGE_TTL_MS)
    this.#saveJournal()
    return { ref, expiresAt: this.staged.get(ref) }
  }

  /** 启动时清理上次崩溃遗留的暂存密钥 */
  async sweepOrphans() {
    if (!this.layout || !this.secrets || !existsSync(this.layout.flowSecretsJson)) return 0
    let refs = []
    try {
      refs = JSON.parse(readFileSync(this.layout.flowSecretsJson, 'utf8')).refs || []
    } catch {
      /* 损坏则忽略 */
    }
    let n = 0
    for (const ref of refs) {
      try {
        if (await this.secrets.delete(ref)) n++
      } catch {
        /* 删不掉就算了，下次不再重复记录 */
      }
    }
    this.#saveJournal()
    return n
  }

  #journalRefs() {
    const refs = []
    for (const f of this.flows.values()) refs.push(...f.secrets)
    refs.push(...this.staged.keys())
    return refs
  }
  #saveJournal() {
    if (this.layout) atomicWriteJson(this.layout.flowSecretsJson, { version: 1, refs: this.#journalRefs() })
  }

  startSweeper(intervalMs = 60_000) {
    if (this.timer) return
    this.timer = setInterval(() => this.sweep().catch(() => {}), intervalMs)
    this.timer.unref?.()
  }

  async sweep() {
    const now = this.now()
    for (const [ref, exp] of [...this.staged]) {
      if (now > exp) {
        await this.secrets?.delete(ref).catch(() => {})
        this.staged.delete(ref)
        this.#saveJournal()
      }
    }
    for (const [id, f] of [...this.flows]) {
      if (TERMINAL.has(f.view.state) ? now - f.view.updatedAt > FLOW_RETAIN_MS : now > f.view.expiresAt) {
        if (!TERMINAL.has(f.view.state)) this.cancel(id)
        await this.#disposeSecrets(f)
        this.flows.delete(id)
      }
    }
  }

  async #disposeSecrets(f) {
    for (const ref of [...f.secrets]) {
      try {
        await this.secrets?.delete(ref)
      } catch (err) {
        this.logger?.warn?.(`清理向导暂存密钥失败 ${ref}: ${err.message}`)
      }
      f.secrets.delete(ref)
    }
    this.#saveJournal()
  }

  async dispose() {
    for (const f of this.flows.values()) {
      f.abort.abort()
      await this.#disposeSecrets(f)
    }
    this.flows.clear()
    for (const ref of this.staged.keys()) await this.secrets?.delete(ref).catch(() => {})
    this.staged.clear()
    clearInterval(this.timer)
    this.timer = null
  }

  /**
   * 创建并运行一个 flow。
   * @param {{kind:string, owner:string, params?:object, ttlMs?:number,
   *   run:(h:FlowHandle)=>Promise<any>, onRecheck?:(h:FlowHandle)=>Promise<void>, onInput?:(h:FlowHandle, body:any)=>Promise<void>}} spec
   * @returns {Flow}
   */
  start({ kind, owner, params = {}, ttlMs = FLOW_TTL_MS, run, onRecheck, onInput }) {
    // 小写十六进制：flow id 会作为密钥作用域 `_flow-<id>` 的一部分，必须满足作用域字符集
    const id = `fl${randomBytes(9).toString('hex')}`
    const now = this.now()
    const rec = {
      view: { id, kind, state: 'pending', step: 'init', data: {}, result: null, error: null, createdAt: now, updatedAt: now, expiresAt: now + ttlMs },
      abort: new AbortController(),
      secrets: new Set(),
      onRecheck,
      onInput,
      owner,
    }
    this.flows.set(id, rec)
    const handle = this.#handle(rec, params)
    this.#emit(rec)
    // 异步运行：同步抛错与 Promise 拒绝都收敛成 failed，flow 不会悬在 running
    Promise.resolve()
      .then(() => run(handle))
      .then(() => {
        if (!TERMINAL.has(rec.view.state)) handle.succeed(rec.view.result)
      })
      .catch((err) => {
        if (TERMINAL.has(rec.view.state)) return
        handle.fail(err?.code || 'flow_failed', err?.message || String(err))
      })
    return this.get(id)
  }

  /** @returns {FlowHandle} */
  #handle(rec, params) {
    const self = this
    const h = {
      id: rec.view.id,
      kind: rec.view.kind,
      params,
      signal: rec.abort.signal,
      /** @param {{state?:FlowState, step?:string, data?:object}} patch data 为浅合并 */
      update(patch = {}) {
        if (TERMINAL.has(rec.view.state)) return
        if (patch.state) rec.view.state = patch.state
        if (patch.step) rec.view.step = patch.step
        if (patch.data) rec.view.data = { ...rec.view.data, ...patch.data }
        self.#emit(rec)
      },
      succeed(result = {}) {
        if (TERMINAL.has(rec.view.state)) return
        rec.view.state = 'done'
        rec.view.step = 'done'
        rec.view.result = result ?? {}
        self.#emit(rec)
      },
      fail(code, message) {
        if (TERMINAL.has(rec.view.state)) return
        rec.view.state = 'failed'
        rec.view.error = { code, message }
        self.#emit(rec)
        self.#disposeSecrets(rec)
      },
      isCancelled: () => rec.abort.signal.aborted,
      /** 向导暂存一个密钥：值只进 Platform.secrets，返回引用 */
      async storeSecret(key, value) {
        const ref = makeSecretRef(`_flow-${rec.view.id}`, key)
        await self.secrets.set(ref, value)
        rec.secrets.add(ref)
        self.#saveJournal()
        return ref
      },
    }
    return h
  }

  #emit(rec) {
    rec.view.updatedAt = this.now()
    this.events?.emit('flow.updated', { flow: publicView(rec.view) })
  }

  /** @returns {Flow} */
  get(id) {
    const rec = this.flows.get(id)
    if (!rec) throw new ApiError(404, 'flow_not_found', `流程不存在或已过期：${id}`)
    return publicView(rec.view)
  }

  cancel(id) {
    const rec = this.flows.get(id)
    if (!rec) throw new ApiError(404, 'flow_not_found', `流程不存在或已过期：${id}`)
    if (!TERMINAL.has(rec.view.state)) {
      rec.abort.abort()
      rec.view.state = 'cancelled'
      this.#emit(rec)
      this.#disposeSecrets(rec)
    }
    return publicView(rec.view)
  }

  /** 让流程立即重新检测（如权限是否已配好） */
  async recheck(id) {
    const rec = this.flows.get(id)
    if (!rec) throw new ApiError(404, 'flow_not_found', `流程不存在或已过期：${id}`)
    if (TERMINAL.has(rec.view.state)) return publicView(rec.view)
    if (!rec.onRecheck) throw new ApiError(400, 'flow_no_recheck', '此流程不支持立即重新检测')
    await rec.onRecheck(this.#handle(rec, {}))
    return publicView(rec.view)
  }

  /** 向流程提交用户输入（如选择安装仓库） */
  async input(id, body) {
    const rec = this.flows.get(id)
    if (!rec) throw new ApiError(404, 'flow_not_found', `流程不存在或已过期：${id}`)
    if (TERMINAL.has(rec.view.state)) throw new ApiError(409, 'flow_finished', '流程已结束')
    if (!rec.onInput) throw new ApiError(400, 'flow_no_input', '此流程不接受输入')
    await rec.onInput(this.#handle(rec, {}), body)
    return publicView(rec.view)
  }

  /**
   * 创建成员时调用：把向导暂存引用过户到成员作用域，返回改写后的对象。
   * 非 `_flow-` 引用原样保留。
   * @param {object} obj 含 secret:// 字符串的任意 JSON
   * @param {string} memberId
   */
  async adoptSecrets(obj, memberId) {
    const walk = async (v, path) => {
      if (typeof v === 'string' && v.startsWith('secret://')) {
        let p
        try {
          p = parseSecretRef(v)
        } catch {
          return v
        }
        if (!isInternalScope(p.scope) || !p.scope.startsWith('_flow-')) return v
        const flowId = p.scope.slice('_flow-'.length)
        const rec = this.flows.get(flowId)
        const owned = rec?.secrets.has(v) || this.staged.has(v)
        if (!owned) throw new ApiError(400, 'secret_ref_expired', `向导暂存的密钥已失效，请重新验证（${path}）`, { field: path })
        const value = await this.secrets.get(v)
        if (value == null) throw new ApiError(400, 'secret_ref_expired', `向导暂存的密钥已失效，请重新验证（${path}）`, { field: path })
        const dest = makeSecretRef(memberId, p.key)
        await this.secrets.set(dest, value)
        await this.secrets.delete(v)
        rec?.secrets.delete(v)
        this.staged.delete(v)
        this.#saveJournal()
        return dest
      }
      if (Array.isArray(v)) return Promise.all(v.map((x, i) => walk(x, `${path}[${i}]`)))
      if (v && typeof v === 'object') {
        const out = {}
        for (const [k, x] of Object.entries(v)) out[k] = await walk(x, path ? `${path}.${k}` : k)
        return out
      }
      return v
    }
    return walk(obj, '')
  }
}

/**
 * @typedef {object} FlowHandle
 * @property {string} id
 * @property {string} kind
 * @property {object} params
 * @property {AbortSignal} signal
 * @property {(patch?:{state?:FlowState, step?:string, data?:object})=>void} update
 * @property {(result?:object)=>void} succeed
 * @property {(code:string, message:string)=>void} fail
 * @property {()=>boolean} isCancelled
 * @property {(key:string, value:string)=>Promise<string>} storeSecret
 */
