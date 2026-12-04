/**
 * 档案版本：`members/<id>/profile.json` 的唯一读写者。契约见 docs/product/contract.md §3.4、§9.2。
 *
 * 档案是「这个 Bot 会什么」：本地智能体、模型、思考强度、角色与分工、权限策略、MCP 服务器。
 * 每次保存生成一个不可变版本；回退 = 以旧版本内容生成新版本，历史线性增长，不回写旧版本。
 *
 * 文件形如 { version: 1, current: 7, versions: { "7": { version, createdAt, changed, profile } } }，
 * 顶层 version 是文件格式版本，current 是当前使用的档案版本。
 */
import { readFileSync, rmSync } from 'node:fs'
import { ApiError } from './api-error.js'
import { atomicWriteJson } from '../platform/common.js'
import { TOOL_KINDS, PERMISSION_STATES, UNMAPPED_AGENT, isPlainObject } from './member-schema.js'

export const PROFILE_FILE_VERSION = 1
/** 单条档案的体积上限：MCP 列表与分工文本都算在内 */
export const PROFILE_MAX_BYTES = 64 * 1024
export const MAX_MCP_SERVERS = 12
const ROLE_MAX = 12
const INSTRUCTIONS_MAX = 4000
const MCP_NAME_MAX = 64

const bad = (field, message) => new ApiError(400, 'invalid_member', message, { field })
const str = (v) => (typeof v === 'string' ? v.trim() : '')

/** agent 里参与「改了哪些字段」比较的键，顺序即前端展示顺序 */
const AGENT_FIELDS = ['registryId', 'model', 'thoughtLevel', 'extraArgs', 'role', 'instructions']

/**
 * 权限策略：按 ToolKind 的三态表。
 * 旧字段（askKinds / autoAllowKinds / mode）只在迁移读盘时换算（legacy:true）；
 * 接口请求里出现旧字段一律 400，field 指向 permissions.kinds，避免旧页面悄悄写进半套语义。
 * @returns {{kinds:Record<string,'allow'|'ask'|'deny'>}}
 */
export function normalizePermissions(input, { legacy = false } = {}) {
  const pm = input ?? {}
  if (!isPlainObject(pm)) throw bad('permissions', 'permissions 必须是对象')
  if (!legacy && ['askKinds', 'autoAllowKinds', 'mode'].some((k) => k in pm)) {
    throw bad('permissions.kinds', '权限策略改为 permissions.kinds 三态表（allow / ask / deny）')
  }
  let kinds = null
  if (pm.kinds !== undefined) {
    if (!isPlainObject(pm.kinds)) throw bad('permissions.kinds', 'kinds 必须是对象')
    kinds = { ...pm.kinds }
  } else if (pm.askKinds !== undefined) {
    // 旧模型记的是「哪些类别要确认」
    if (!Array.isArray(pm.askKinds)) throw bad('permissions.kinds', 'askKinds 必须是数组')
    kinds = Object.fromEntries(pm.askKinds.map((k) => [k, 'ask']))
  } else if (pm.autoAllowKinds !== undefined) {
    // 更旧的模型记的是「自动放行了哪些」，换过来就是「剩下的类别需要确认」
    if (!Array.isArray(pm.autoAllowKinds)) throw bad('permissions.kinds', 'autoAllowKinds 必须是数组')
    kinds = Object.fromEntries(TOOL_KINDS.filter((k) => k !== 'other' && !pm.autoAllowKinds.includes(k)).map((k) => [k, 'ask']))
  } else if (pm.mode === 'ask') {
    // 曾被明确要求逐次确认的，换成全部确认，语义一致
    kinds = Object.fromEntries(TOOL_KINDS.map((k) => [k, 'ask']))
  } else {
    kinds = {}
  }
  const out = {}
  for (const kind of TOOL_KINDS) {
    if (!(kind in kinds)) continue
    const v = kinds[kind]
    if (!PERMISSION_STATES.includes(v)) throw bad(`permissions.kinds.${kind}`, "取值只能是 'allow' | 'ask' | 'deny'")
    out[kind] = v
  }
  for (const kind of Object.keys(kinds)) {
    if (!TOOL_KINDS.includes(kind)) throw bad(`permissions.kinds.${kind}`, `未知的操作类别：${kind}（只能是 ${TOOL_KINDS.join(' ')}）`)
  }
  return { kinds: out }
}

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/

/** MCP 服务器：stdio 给命令与参数，http 给地址与请求头；值里可以写 {{env.KEY}} 由运行时替换 */
export function normalizeMcpServers(input) {
  const list = input ?? []
  if (!Array.isArray(list)) throw bad('mcpServers', 'mcpServers 必须是数组')
  if (list.length > MAX_MCP_SERVERS) throw bad('mcpServers', `最多 ${MAX_MCP_SERVERS} 个 MCP 服务器`)
  const seen = new Set()
  return list.map((s, i) => {
    const field = `mcpServers[${i}]`
    if (!isPlainObject(s)) throw bad(field, 'MCP 服务器必须是对象')
    const name = str(s.name)
    if (!name || name.length > MCP_NAME_MAX) throw bad(`${field}.name`, `名称必填，最长 ${MCP_NAME_MAX} 个字符`)
    if (seen.has(name)) throw bad(`${field}.name`, `名称重复：${name}`)
    seen.add(name)
    const type = s.type
    if (type === 'stdio') {
      const command = str(s.command)
      if (!command) throw bad(`${field}.command`, 'stdio 类型需要命令')
      const args = s.args ?? []
      if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw bad(`${field}.args`, 'args 必须是字符串数组')
      return { name, type, command, args, env: normalizeStringMap(s.env, `${field}.env`) }
    }
    if (type === 'http') {
      const url = str(s.url)
      if (!/^https?:\/\//.test(url)) throw bad(`${field}.url`, 'http 类型需要 http(s) 地址')
      return { name, type, url, headers: normalizeHeaderMap(s.headers, `${field}.headers`) }
    }
    throw bad(`${field}.type`, "type 只能是 'stdio' 或 'http'")
  })
}

function normalizeStringMap(input, field) {
  if (input === undefined || input === null) return {}
  if (!isPlainObject(input)) throw bad(field, '必须是对象')
  const out = {}
  for (const [k, v] of Object.entries(input)) {
    if (typeof v !== 'string') throw bad(`${field}.${k}`, '值必须是字符串')
    out[k] = v
  }
  return out
}

function normalizeHeaderMap(input, field) {
  if (input === undefined || input === null) return {}
  if (!isPlainObject(input)) throw bad(field, '必须是对象')
  const out = {}
  for (const [k, v] of Object.entries(input)) {
    if (!HEADER_NAME_RE.test(k)) throw bad(`${field}.${k}`, '请求头名称不合法')
    if (typeof v !== 'string') throw bad(`${field}.${k}`, '值必须是字符串')
    out[k] = v
  }
  return out
}

/**
 * 校验并规范化完整档案。
 * @param {object} input
 * @returns {{agent:{registryId:string, model:string|null, thoughtLevel:string|null, extraArgs:string[], role:string, instructions:string},
 *   permissions:{kinds:Record<string,'allow'|'ask'|'deny'>}, mcpServers:object[]}}
 */
export function normalizeProfile(input) {
  if (!isPlainObject(input)) throw bad('profile', '档案必须是 JSON 对象')
  const a = input.agent
  if (!isPlainObject(a)) throw bad('agent', '缺少本地智能体')
  const registryId = str(a.registryId) || UNMAPPED_AGENT
  const extraArgs = a.extraArgs ?? []
  if (!Array.isArray(extraArgs) || extraArgs.some((x) => typeof x !== 'string')) throw bad('agent.extraArgs', 'extraArgs 必须是字符串数组')
  // 分工：写给模型看的两段个性化文本，每回合拼进 <profile>，不进启动参数
  const role = str(a.role)
  if (role.length > ROLE_MAX) throw bad('agent.role', `角色最长 ${ROLE_MAX} 个字`)
  const instructions = str(a.instructions)
  if (instructions.length > INSTRUCTIONS_MAX) throw bad('agent.instructions', `分工与要求最长 ${INSTRUCTIONS_MAX} 个字`)
  const agent = {
    registryId,
    model: str(a.model) || null,
    thoughtLevel: a.thoughtLevel == null || a.thoughtLevel === '' ? null : str(a.thoughtLevel),
    extraArgs,
    role,
    instructions,
  }
  const profile = {
    agent,
    permissions: normalizePermissions(input.permissions),
    mcpServers: normalizeMcpServers(input.mcpServers),
  }
  const bytes = Buffer.byteLength(JSON.stringify(profile), 'utf8')
  if (bytes > PROFILE_MAX_BYTES) throw bad('profile', `档案最大 ${PROFILE_MAX_BYTES / 1024} KB，当前 ${Math.ceil(bytes / 1024)} KB`)
  return profile
}

/** 相对上一版改了哪些字段路径；首版没有上一版，返回空数组 */
export function diffProfile(before, after) {
  if (!before) return []
  const changed = []
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (const f of AGENT_FIELDS) if (!same(before.agent?.[f], after.agent?.[f])) changed.push(`agent.${f}`)
  if (!same(before.permissions?.kinds, after.permissions?.kinds)) changed.push('permissions.kinds')
  if (!same(before.mcpServers, after.mcpServers)) changed.push('mcpServers')
  return changed
}

/** 哪些字段的新值要重启成员才生效：换本地智能体（协议不同）、启动参数、MCP 列表 */
const RESTART_PATHS = new Set(['agent.registryId', 'agent.extraArgs', 'mcpServers'])
export const needsRestartForPaths = (changed) => changed.some((p) => RESTART_PATHS.has(p))

export class ProfileStore {
  /**
   * @param {{layout: ReturnType<typeof import('../layout.js').createLayout>, logger?: any, now?: () => string}} o
   */
  constructor({ layout, logger, now = () => new Date().toISOString() }) {
    this.layout = layout
    this.logger = logger
    this.now = now
    /** @type {Map<string, object|null>} */
    this.docs = new Map()
  }

  /** @returns {{version:number, current:number, versions:Record<string,object>}|null} */
  #doc(id) {
    if (this.docs.has(id)) return this.docs.get(id)
    let doc = null
    try {
      const raw = JSON.parse(readFileSync(this.layout.memberProfileJson(id), 'utf8'))
      if (raw && typeof raw.current === 'number' && isPlainObject(raw.versions)) {
        doc = { version: raw.version || PROFILE_FILE_VERSION, current: raw.current, versions: raw.versions }
      }
    } catch {
      /* 文件不存在或损坏：当作没有档案 */
    }
    this.docs.set(id, doc)
    return doc
  }

  #persist(id, doc) {
    atomicWriteJson(this.layout.memberProfileJson(id), { version: PROFILE_FILE_VERSION, ...doc })
    this.docs.set(id, doc)
  }

  has(id) {
    return Boolean(this.#doc(id))
  }

  /** 当前使用的档案内容；没有档案返回 null */
  get(id) {
    const doc = this.#doc(id)
    return doc ? doc.versions[String(doc.current)]?.profile || null : null
  }

  currentVersion(id) {
    return this.#doc(id)?.current || 0
  }

  /** 版本摘要列表，新的在前 */
  versions(id) {
    const doc = this.#doc(id)
    if (!doc) return []
    return Object.values(doc.versions)
      .map((v) => ({ version: v.version, createdAt: v.createdAt, changed: v.changed || [] }))
      .sort((a, b) => b.version - a.version)
  }

  /** 某个版本的完整内容；不存在返回 null */
  version(id, n) {
    const doc = this.#doc(id)
    const v = doc?.versions[String(n)]
    return v ? { version: v.version, createdAt: v.createdAt, changed: v.changed || [], profile: v.profile } : null
  }

  /** 创建首版（v1）。已存在时返回现有版本，重试幂等 */
  create(id, input) {
    const doc = this.#doc(id)
    if (doc) return { version: doc.current, changed: [], profile: this.get(id) }
    const profile = normalizeProfile(input)
    const version = 1
    const createdAt = this.now()
    this.#persist(id, { current: version, versions: { [version]: { version, createdAt, changed: [], profile } } })
    return { version, changed: [], profile }
  }

  /**
   * 保存档案：内容与当前版本相同则不生成新版本。
   * @returns {{version:number, changed:string[], profile:object}}
   */
  save(id, input) {
    const profile = normalizeProfile(input)
    const doc = this.#doc(id)
    if (!doc) return this.create(id, profile)
    const before = this.get(id)
    const changed = diffProfile(before, profile)
    if (changed.length === 0) return { version: doc.current, changed: [], profile: before }
    const version = doc.current + 1
    const versions = { ...doc.versions, [version]: { version, createdAt: this.now(), changed, profile } }
    this.#persist(id, { current: version, versions })
    return { version, changed, profile }
  }

  /** 以 vN 的内容生成新版本；版本不存在返回 null */
  rollback(id, n) {
    const v = this.version(id, n)
    if (!v) return null
    return this.save(id, v.profile)
  }

  remove(id) {
    this.docs.delete(id)
    rmSync(this.layout.memberProfileJson(id), { force: true })
  }
}
