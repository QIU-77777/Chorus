/**
 * 环境存储：`environments/<id>/environment.json` 的唯一读写者。契约见 docs/product/contract.md §3.3、§9.3。
 *
 * 环境是共享对象：工作目录与共享变量配一次，多个成员引用它。密钥存在作用域 `env-<id>` 里，
 * 只能被引用该环境的成员使用——共享环境等于共享密钥，这是隔离边界的一部分。
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { ENV_ID_RE, ENV_SCOPE_PREFIX, envScopeOf } from '../layout.js'
import { ApiError } from './api-error.js'
import { atomicWriteJson, isInternalScope, isSecretRef, parseSecretRef } from '../platform/common.js'
import { ENV_KEY_RE, isPlainObject, isReservedEnvKey } from './member-schema.js'

export const ENVIRONMENT_SCHEMA_VERSION = 1
/** 工作目录数量上限：一个主目录加若干附带目录，再多就该拆环境了 */
export const MAX_DIRS = 8
const NAME_MAX = 40

const bad = (field, message) => new ApiError(400, 'invalid_member', message, { field })
const str = (v) => (typeof v === 'string' ? v.trim() : '')

/** 由名字生成环境 id；中文等非 ASCII 名字拿不到可用 slug 时用随机后缀 */
export function makeEnvironmentId(name, exists) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '')
  const base = slug.startsWith(ENV_SCOPE_PREFIX) ? `e-${slug.slice(ENV_SCOPE_PREFIX.length)}` : slug
  // 缺省词不能是 env：随机后缀拼出来会是 env-xxxx，正好撞上禁止的前缀
  const stem = base || 'environment'
  if (base && !exists(base) && ENV_ID_RE.test(base)) return base
  for (let i = 0; i < 1000; i++) {
    const cand = `${stem.slice(0, 22).replace(/-+$/, '') || 'environment'}-${Math.random().toString(36).slice(2, 6)}`
    if (!exists(cand)) return cand
  }
  throw new ApiError(500, 'id_exhausted', '无法生成环境 id')
}

/** 环境变量只能引用本环境的作用域或向导暂存，引用别的环境会绕过隔离 */
function checkEnvRef(field, ref, scope) {
  if (!isSecretRef(ref)) throw bad(field, `${field} 必须是密钥引用（secret://…）`)
  const parsed = parseSecretRef(ref)
  if (parsed.scope !== scope && !(isInternalScope(parsed.scope) && parsed.scope.startsWith('_flow-'))) {
    throw bad(field, `${field} 引用了其他环境的密钥`)
  }
}

/**
 * 校验并规范化完整的环境对象。创建、修改以及迁移写盘前都走这里。
 * @param {object} input
 * @param {{id?:string, checkDirs?:boolean, now?:string}} [o] checkDirs=false 用于迁移：旧目录可能已经不存在，仍要原样记下
 */
export function normalizeEnvironment(input, { id, checkDirs = true, now = new Date().toISOString() } = {}) {
  if (!isPlainObject(input)) throw bad('', '环境必须是 JSON 对象')
  const eid = id || input.id
  if (typeof eid !== 'string' || !ENV_ID_RE.test(eid)) throw bad('id', '环境 id 只能包含小写字母、数字和连字符，最长 27 位')
  // 作用域是 env-<id>：id 再以 env- 开头会让作用域变成 env-env-x，两个名字指同一份密钥
  if (eid.startsWith(ENV_SCOPE_PREFIX)) throw bad('id', `环境 id 不能以 ${ENV_SCOPE_PREFIX} 开头`)

  const name = str(input.name)
  if (!name || name.length > NAME_MAX) throw bad('name', `名称必填，最长 ${NAME_MAX} 个字符`)

  const rawDirs = input.dirs
  if (!Array.isArray(rawDirs) || rawDirs.length < 1 || rawDirs.length > MAX_DIRS) throw bad('dirs', `工作目录需要 1-${MAX_DIRS} 个`)
  let primaries = 0
  const dirs = rawDirs.map((d, i) => {
    const field = `dirs[${i}]`
    if (!isPlainObject(d)) throw bad(field, '目录必须是对象')
    const path = str(d.path)
    if (!path || !isAbsolute(path)) throw bad(`${field}.path`, '目录必须是绝对路径')
    if (checkDirs) {
      try {
        if (!statSync(path).isDirectory()) throw new Error()
      } catch {
        throw bad(`${field}.path`, `目录不存在：${path}`)
      }
    }
    if (d.primary === true) primaries++
    return { path, primary: d.primary === true }
  })
  if (primaries > 1) throw bad('dirs', '只能有一个主目录')
  // 没指定主目录时取第一个：界面上就是一个单选，用户只勾一个
  if (primaries === 0) dirs[0].primary = true

  const scope = envScopeOf(eid)
  const rawEnv = input.env ?? []
  if (!Array.isArray(rawEnv)) throw bad('env', 'env 必须是数组')
  const seen = new Set()
  const env = rawEnv.map((v, i) => {
    const field = `env[${i}]`
    if (!isPlainObject(v)) throw bad(field, '共享变量必须是对象')
    const key = str(v.key)
    if (!ENV_KEY_RE.test(key)) throw bad(`${field}.key`, '变量名须为大写字母、数字、下划线，且不以数字开头')
    if (isReservedEnvKey(key)) throw bad(`${field}.key`, `${key} 由身份层保留，不能使用`)
    if (seen.has(key)) throw bad(`${field}.key`, `变量名重复：${key}`)
    seen.add(key)
    checkEnvRef(`${field}.valueRef`, v.valueRef, scope)
    return { key, valueRef: v.valueRef }
  })

  return {
    schemaVersion: ENVIRONMENT_SCHEMA_VERSION,
    id: eid,
    name,
    createdAt: input.createdAt || now,
    updatedAt: now,
    dirs,
    env,
  }
}

/** 主目录：每个新会话的 cwd */
export const primaryDir = (environment) => environment?.dirs?.find((d) => d.primary)?.path || environment?.dirs?.[0]?.path || null

export class EnvironmentStore {
  /**
   * @param {{layout: ReturnType<typeof import('../layout.js').createLayout>, logger?: any, now?: () => string}} o
   */
  constructor({ layout, logger, now = () => new Date().toISOString() }) {
    this.layout = layout
    this.logger = logger
    this.now = now
    /** @type {Map<string, object>} */
    this.envs = new Map()
    this.load()
  }

  /** 从磁盘重新载入；损坏的文件跳过并记日志，不拖垮守护进程 */
  load() {
    this.envs.clear()
    if (!existsSync(this.layout.environmentsDir)) return
    for (const id of readdirSync(this.layout.environmentsDir)) {
      if (!ENV_ID_RE.test(id)) continue
      try {
        const raw = JSON.parse(readFileSync(this.layout.environmentJson(id), 'utf8'))
        this.envs.set(id, normalizeEnvironment(raw, { id, checkDirs: false, now: raw.updatedAt }))
      } catch (err) {
        this.logger?.warn?.(`跳过无法读取的环境 ${id}: ${err.message}`)
      }
    }
  }

  list() {
    return [...this.envs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }
  has(id) {
    return this.envs.has(id)
  }
  get(id) {
    return this.envs.get(id) || null
  }
  require(id) {
    const e = this.envs.get(id)
    if (!e) throw new ApiError(404, 'env_not_found', `环境不存在：${id}`)
    return e
  }

  /** 只校验不落盘（创建成员时先用它挡掉非法目录，避免已经过户了密钥才失败） */
  validate(input, opts) {
    return normalizeEnvironment(input, { ...opts, now: this.now() })
  }

  #persist(e) {
    atomicWriteJson(this.layout.environmentJson(e.id), e)
  }

  /**
   * 新建环境。id 缺省时由调用方生成。
   * @param {object} input
   * @param {{checkDirs?:boolean}} [o]
   */
  create(input, { checkDirs = true } = {}) {
    const id = input.id
    if (this.envs.has(id)) throw new ApiError(409, 'env_exists', `环境已存在：${id}`)
    const e = normalizeEnvironment({ ...input, id }, { id, checkDirs, now: this.now() })
    this.#persist(e)
    this.envs.set(id, e)
    return e
  }

  /** @param {string} id @param {object} patch JSON Merge Patch：dirs / env 整体替换，对象递归合并 */
  update(id, patch, { checkDirs = true } = {}) {
    const cur = this.require(id)
    const merged = { ...cur }
    for (const [k, v] of Object.entries(patch || {})) {
      if (k === 'id' || k === 'createdAt' || k === 'schemaVersion' || k === 'updatedAt') continue
      if (v === null) delete merged[k]
      else merged[k] = v
    }
    const e = normalizeEnvironment(merged, { id, checkDirs, now: this.now() })
    this.#persist(e)
    this.envs.set(id, e)
    return e
  }

  /** 删除环境目录。调用方负责先做引用检查与密钥清理 */
  remove(id) {
    this.require(id)
    rmSync(this.layout.environmentDir(id), { recursive: true, force: true })
    this.envs.delete(id)
  }

  /** 共享变量的增删：值由调用方写入密钥存储，这里只改引用 */
  addVar(id, { key, valueRef }) {
    const cur = this.require(id)
    if (cur.env.some((v) => v.key === key)) throw new ApiError(409, 'env_key_exists', `共享变量已存在：${key}`, { field: 'key' })
    return this.update(id, { env: [...cur.env, { key, valueRef }] }, { checkDirs: false })
  }
  setVarRef(id, key, valueRef) {
    const cur = this.require(id)
    if (!cur.env.some((v) => v.key === key)) throw new ApiError(404, 'env_not_found', `共享变量不存在：${key}`)
    return this.update(id, { env: cur.env.map((v) => (v.key === key ? { key, valueRef } : v)) }, { checkDirs: false })
  }
  removeVar(id, key) {
    const cur = this.require(id)
    const found = cur.env.find((v) => v.key === key)
    if (!found) throw new ApiError(404, 'env_not_found', `共享变量不存在：${key}`)
    return { environment: this.update(id, { env: cur.env.filter((v) => v.key !== key) }, { checkDirs: false }), removed: found }
  }
}
