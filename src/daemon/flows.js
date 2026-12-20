/**
 * Flow 管理器：向导类长流程（扫码建应用、GitHub App 创建、智能体登录、迁移导入……）的统一载体。
 * 模式：POST 创建 flow → 立即返回 Flow（202）→ 前端轮询 GET /api/flows/:id，或订阅 SSE `flow.updated`。
 *
 * 密钥暂存：向导拿到的 appSecret / 私钥先存到作用域 `_flow-<flowId>`，flow 结果里只回引用；
 * 创建成员时引用被「过户」到成员作用域（adoptSecrets）。手填暂存的密钥（_flow-s 作用域）
 * 按 TTL 保留并在守护进程重启后恢复，避免重启让向导里已填好的凭证失效；过期后由清扫删除。
 * 没被过户的 flow 作用域密钥在 flow 终止或重启时清理，保证系统钥匙串里不会堆积孤儿条目。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { ApiError } from './api-error.js'
import { atomicWriteJson, isInternalScope, makeSecretRef, parseSecretRef } from '../platform/common.js'

const TERMINAL = new Set(['done', 'failed', 'cancelled'])
/** 手填暂存密钥的作用域（_flow-s<hex>），与 flow 自身作用域（_flow-fl<hex>）区分 */
const STAGED_SCOPE_RE = /^secret:\/\/_flow-s[0-9a-f]+\//
export const FLOW_TTL_MS = 60 * 60_000
/** 终态后保留多久：给前端读结果、创建成员留时间 */
export const FLOW_RETAIN_MS = 30 * 60_000
export const STAGE_TTL_MS = 30 * 60_000

/** 暂存字段路径 → 用户能看懂的密钥名称与所在向导步骤 */
function describeStagedField(path) {
  const p = String(path || '').replace(/^(member|environment)\./, '')
  if (p === 'feishu.appSecretRef') return '飞书 App Secret（连接 → 飞书）'
  if (p === 'github.app.privateKeyRef') return 'GitHub App 私钥（连接 → GitHub）'
  if (p === 'github.pat.tokenRef') return 'GitHub 个人令牌（连接 → GitHub）'
  if (/^env\[\d+\]\.valueRef$/.test(p)) return '环境变量密钥（环境 → 共享变量）'
  return p || '密钥'
}

function expiredSecretError(path) {
  const label = describeStagedField(path)
  return new ApiError(400, 'secret_ref_expired', `暂存的「${label}」已过期，请回到对应步骤重新填写`, { field: path, label })
}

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

  /** 启动时恢复未过期的手填暂存密钥，清理其他上次运行遗留的密钥 */
  async sweepOrphans() {
    if (!this.layout || !this.secrets || !existsSync(this.layout.flowSecretsJson)) return 0
    let journal = {}
    try {
      journal = JSON.parse(readFileSync(this.layout.flowSecretsJson, 'utf8')) || {}
    } catch {
      /* 损坏则忽略 */
    }
    const refs = Array.isArray(journal.refs) ? journal.refs : []
    const savedStaged = journal.staged && typeof journal.staged === 'object' ? journal.staged : {}
    const legacy = !(journal.version >= 2)
    const now = this.now()
    const keep = new Map()
    let n = 0
    for (const ref of refs) {
      // v1 日志没有记录过期时间：按手填暂存引用的命名（_flow-s<hex>）识别，按一个 TTL 恢复
      const exp = typeof savedStaged[ref] === 'number' ? savedStaged[ref] : legacy && STAGED_SCOPE_RE.test(ref) ? now + STAGE_TTL_MS : 0
      if (exp > now && (await this.secrets.get(ref).catch(() => null)) != null) {
        keep.set(ref, exp)
        continue
      }
      try {
        if (await this.secrets.delete(ref)) n++
      } catch {
        /* 删不掉就算了，下次不再重复记录 */
      }
    }
    this.staged = keep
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
    if (this.layout) {
      atomicWriteJson(this.layout.flowSecretsJson, {
        version: 2,
        refs: this.#journalRefs(),
        staged: Object.fromEntries([...this.staged].map(([ref, expiresAt]) => [ref, expiresAt])),
      })
    }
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
    // 手填暂存密钥不随优雅停机删除：重启后未过期的由 sweepOrphans 恢复，过期由 sweeper 清理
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

  /** 只校验对象里的暂存密钥是否都还可用，不做过户；供需要分作用域过户的调用方先统一预检 */
  async assertAdoptable(obj) {
    const check = async (v, path) => {
      if (typeof v === 'string' && v.startsWith('secret://')) {
        let p
        try {
          p = parseSecretRef(v)
        } catch {
          return
        }
        if (!isInternalScope(p.scope) || !p.scope.startsWith('_flow-')) return
        const flowId = p.scope.slice('_flow-'.length)
        const rec = this.flows.get(flowId)
        if (!(rec?.secrets.has(v) || this.staged.has(v))) throw expiredSecretError(path)
        if ((await this.secrets.get(v)) == null) throw expiredSecretError(path)
        return
      }
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) await check(v[i], `${path}[${i}]`)
        return
      }
      if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) await check(x, path ? `${path}.${k}` : k)
      }
    }
    await check(obj, '')
  }

  /**
   * 创建成员时调用：把向导暂存引用过户到成员作用域，返回改写后的对象。
   * 非 `_flow-` 引用原样保留。整批引用先全部校验，再统一写入与删除。
   * @param {object} obj 含 secret:// 字符串的任意 JSON
   * @param {string} memberId
   */
  async adoptSecrets(obj, memberId) {
    /** @type {Map<string, {value:string, dest:string, flowId:string}>} */
    const moves = new Map()
    // 第一遍只校验并读取全部引用，不改动密钥存储：任何一个失效都不会让前面的引用被提前消耗
    const scan = async (v, path) => {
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
        if (!owned) throw expiredSecretError(path)
        if (!moves.has(v)) {
          const value = await this.secrets.get(v)
          if (value == null) throw expiredSecretError(path)
          moves.set(v, { value, dest: makeSecretRef(memberId, p.key), flowId })
        }
        return v
      }
      if (Array.isArray(v)) {
        const out = []
        for (let i = 0; i < v.length; i++) out.push(await scan(v[i], `${path}[${i}]`))
        return out
      }
      if (v && typeof v === 'object') {
        const out = {}
        for (const [k, x] of Object.entries(v)) out[k] = await scan(x, path ? `${path}.${k}` : k)
        return out
      }
      return v
    }
    const scanned = await scan(obj, '')
    if (!moves.size) return scanned
    // 第二遍先写入目标作用域，再删除暂存源，最后把返回值里的引用替换为新引用
    for (const { value, dest } of moves.values()) await this.secrets.set(dest, value)
    for (const [ref, { flowId }] of moves) {
      await this.secrets.delete(ref)
      this.flows.get(flowId)?.secrets.delete(ref)
      this.staged.delete(ref)
    }
    this.#saveJournal()
    const written = new Map([...moves].map(([ref, { dest }]) => [ref, dest]))
    const rewrite = (v) => {
      if (typeof v === 'string') return written.get(v) ?? v
      if (Array.isArray(v)) return v.map(rewrite)
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewrite(x)]))
      return v
    }
    return rewrite(scanned)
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
