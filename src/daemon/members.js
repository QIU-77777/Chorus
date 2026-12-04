/**
 * 成员注册表：members/<id>/member.json 的唯一读写者（T0 拥有）。
 * 其他模块要改成员配置，一律调用 registry.update(id, patch)，不直接写文件。
 *
 * 成员在 v2 里只剩身份与启停；「会什么」在档案里（src/daemon/profiles.js），
 * 「在哪跑」在环境里（src/daemon/environments.js）。三处合成运行时视图交给驱动层与身份层。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { ApiError } from './api-error.js'
import { atomicWriteJson, makeSecretRef } from '../platform/common.js'
import { ENV_ID_RE, ENV_SCOPE_PREFIX, MEMBER_ID_RE, envScopeOf } from '../layout.js'
import { normalizeMember, makeMemberId, mergePatch, collectSecretRefs, UNMAPPED_AGENT, ENV_KEY_RE } from './member-schema.js'
import { primaryDir } from './environments.js'
import { normalizePermissions, migrateProfileToCurrent } from './profiles.js'

export class MemberRegistry {
  /**
   * @param {{layout: ReturnType<typeof import('../layout.js').createLayout>, events?: import('./events.js').EventBus,
   *   secrets?: import('../platform/index.js').Platform['secrets'], logger?: any,
   *   environments?: import('./environments.js').EnvironmentStore, profiles?: import('./profiles.js').ProfileStore}} o
   */
  constructor({ layout, events, secrets, logger, environments = null, profiles = null }) {
    this.layout = layout
    this.events = events
    this.secrets = secrets
    this.logger = logger
    this.environments = environments
    this.profiles = profiles
    /** @type {Map<string, import('./member-schema.js').Member>} */
    this.members = new Map()
    this.load()
  }

  /** 从磁盘重新载入。损坏的 member.json 跳过并记日志，不拖垮整个守护进程 */
  load() {
    this.members.clear()
    if (!existsSync(this.layout.membersDir)) return
    for (const id of readdirSync(this.layout.membersDir)) {
      if (!MEMBER_ID_RE.test(id)) continue
      try {
        const raw = JSON.parse(readFileSync(this.layout.memberJson(id), 'utf8'))
        this.members.set(id, normalizeMember(raw, { id, now: raw.updatedAt }))
      } catch (err) {
        this.logger?.warn?.(`跳过无法读取的成员 ${id}: ${err.message}`)
      }
    }
  }

  list() {
    return [...this.members.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }
  has(id) {
    return this.members.has(id)
  }
  get(id) {
    return this.members.get(id) || null
  }
  require(id) {
    const m = this.members.get(id)
    if (!m) throw new ApiError(404, 'member_not_found', `成员不存在：${id}`)
    return m
  }

  #persist(m) {
    mkdirSync(this.layout.memberHome(m.id), { recursive: true })
    mkdirSync(this.layout.memberSessionsDir(m.id), { recursive: true })
    atomicWriteJson(this.layout.memberJson(m.id), m)
  }

  /** environmentId 指向的环境必须存在：换成不存在的环境会让成员起不来，保存时就拦 */
  #checkEnvironment(environmentId) {
    if (!environmentId || !this.environments) return
    if (this.environments.has(environmentId)) return
    throw new ApiError(400, 'invalid_member', `环境不存在：${environmentId}`, { field: 'environmentId' })
  }

  /** 一个飞书应用只能绑定一个 Bot，否则同一条消息会被多个长连接同时处理 */
  #checkFeishuApp(member, exceptId = null) {
    const appId = member.feishu?.appId
    if (!appId) return
    const other = [...this.members.values()].find((m) => m.id !== exceptId && m.feishu?.appId === appId)
    if (other) {
      throw new ApiError(409, 'feishu_app_in_use', `飞书应用已被 Bot「${other.name}」使用`, { appId, memberId: other.id })
    }
  }

  /** 只校验不落盘（创建前用，避免校验失败时已经过户了密钥） */
  validate(input, { checkEnvironment = true } = {}) {
    const m = normalizeMember(input, { id: input.id })
    if (checkEnvironment) this.#checkEnvironment(m.environmentId)
    this.#checkFeishuApp(m, m.id)
    return m
  }

  refsOf(obj) {
    return collectSecretRefs(obj)
  }

  /**
   * 运行时视图：成员 + 当前档案 + 环境。启动装配与驱动层都从这里取 cwd、模型、MCP 列表。
   * strict（默认）时引用的环境不存在给 env_not_found，页面直接引导去环境标签页；
   * 只读用途（身份预览、删除前摘除沙盒链接）传 strict:false，环境缺失时 cwd 为 null。
   */
  runtime(id, { strict = true } = {}) {
    const m = this.require(id)
    const environment = m.environmentId ? this.environments?.get(m.environmentId) || null : null
    if (!environment && strict) throw new ApiError(409, 'env_not_found', `成员引用的环境不存在：${m.environmentId || '(未选择)'}`, { field: 'environmentId' })
    return runtimeMember(m, this.profiles?.get(id) || null, environment)
  }

  /**
   * 创建成员。input.id 缺省时由名字生成。
   * @param {object} input
   */
  create(input) {
    const id = input.id || makeMemberId(input.name, (x) => this.members.has(x))
    if (this.members.has(id)) throw new ApiError(409, 'member_exists', `成员已存在：${id}`)
    const m = normalizeMember({ ...input, id }, { id })
    this.#checkEnvironment(m.environmentId)
    this.#checkFeishuApp(m, id)
    this.#persist(m)
    this.members.set(id, m)
    this.events?.emit('member.created', { id })
    return m
  }

  /** @param {string} id @param {object} patch JSON Merge Patch，id/createdAt 不可改 */
  update(id, patch) {
    const cur = this.require(id)
    const { id: _i, createdAt: _c, schemaVersion: _s, ...rest } = patch || {}
    const merged = mergePatch(cur, rest)
    // JSON Merge Patch 用 null 删除键；飞书连接的 null 是明确的「未连接」状态
    if (rest.feishu === null) merged.feishu = null
    // 按请求体判，不按合并结果判：合并结果里总有归一化过的 enabled，会把旧档位标记误清
    const m = normalizeMember({ ...merged, id, createdAt: cur.createdAt }, { id })
    this.#checkEnvironment(m.environmentId)
    this.#checkFeishuApp(m, id)
    this.#persist(m)
    this.members.set(id, m)
    this.events?.emit('member.updated', { id })
    return m
  }

  /** 删除成员目录与它名下的全部密钥。调用方负责先停止成员。 */
  async remove(id) {
    const m = this.require(id)
    for (const ref of collectSecretRefs(m)) {
      try {
        await this.secrets?.delete(ref)
      } catch (err) {
        this.logger?.warn?.(`删除密钥失败 ${ref}: ${err.message}`)
      }
    }
    rmSync(this.layout.memberDir(id), { recursive: true, force: true })
    this.members.delete(id)
    this.profiles?.remove(id)
    this.events?.emit('member.removed', { id })
  }
}

/**
 * 运行时视图：把当前档案的 agent 字段与环境主目录合到成员上，交给驱动层与身份层。
 * 成员档案改了下一条消息就生效，所以调用方按需现取，不缓存。
 * @param {import('./member-schema.js').Member} member
 * @param {object|null} profile 当前档案内容
 * @param {object|null} environment 成员引用的环境
 */
export function runtimeMember(member, profile, environment) {
  const a = profile?.agent || {}
  return {
    ...member,
    agent: {
      registryId: a.registryId || UNMAPPED_AGENT,
      model: a.model ?? null,
      thoughtLevel: a.thoughtLevel ?? null,
      extraArgs: a.extraArgs || [],
      role: a.role || '',
      instructions: a.instructions || '',
      // 环境的主目录就是每个新会话的 cwd；换环境或改目录要重启成员才在这里体现
      cwd: primaryDir(environment),
    },
    mcpServers: profile?.mcpServers || [],
  }
}

/**
 * 迁移 v1 → v2（契约 §13）：一次性、单向、可重试。
 *
 * 每个 v1 成员得到：一个独占环境（id 取成员 id，变量搬到 env-<id> 作用域）、档案 v1、
 * 重写后的 member.json v2，并保留 member.v1.json。成员文件写成 v2 之后才删除旧作用域里的 env.* 密钥，
 * 所以任何一步失败都只留下可重试的中间状态。
 *
 * @param {{layout: ReturnType<typeof import('../layout.js').createLayout>, environments: import('./environments.js').EnvironmentStore,
 *   profiles: import('./profiles.js').ProfileStore, secrets: import('../platform/index.js').Platform['secrets'], logger?: any}} o
 */
export async function migrateMembersV2({ layout, environments, profiles, secrets, logger }) {
  const migrated = []
  if (!existsSync(layout.membersDir)) return migrated
  for (const id of readdirSync(layout.membersDir)) {
    if (!MEMBER_ID_RE.test(id)) continue
    let v1
    try {
      v1 = JSON.parse(readFileSync(layout.memberJson(id), 'utf8'))
    } catch {
      continue
    }
    if (v1?.schemaVersion === 3) continue
    try {
      if (v1?.schemaVersion === 2) migrateToV3(layout, id, v1)
      else await migrateOne({ layout, environments, profiles, secrets, logger, id, v1 })
      migrated.push(id)
    } catch (err) {
      logger?.warn?.(`迁移成员 ${id} 失败，保留原文件：${err.message}`)
    }
  }
  if (migrated.length) logger?.info?.(`成员数据模型已升级到 v3：${migrated.join(', ')}`)
  return migrated
}

/** 迁移后的环境 id 取成员 id（密钥作用域就是 env-<成员 id>）；超过 27 个字符时换成确定的短 id */
export function migratedEnvironmentId(id) {
  if (ENV_ID_RE.test(id) && !id.startsWith(ENV_SCOPE_PREFIX)) return id
  let h = 0
  for (const ch of id) h = (h * 31 + ch.codePointAt(0)) >>> 0
  const stem = id.slice(0, 22).replace(/-+$/, '') || 'm'
  return `${stem}-${h.toString(16).slice(0, 4)}`
}

async function migrateOne({ layout, environments, profiles, secrets, logger, id, v1 }) {
  const envId = migratedEnvironmentId(id)
  const scope = envScopeOf(envId)
  const oldEnv = Array.isArray(v1.env) ? v1.env : []

  // 1. 环境：旧变量逐个复制到 env-<id> 作用域，再写环境文件
  if (!environments.has(envId)) {
    const vars = []
    for (const v of oldEnv) {
      const key = String(v?.key ?? '')
      if (!ENV_KEY_RE.test(key)) continue
      const ref = makeSecretRef(scope, `env.${key}`)
      const value = v?.valueRef ? await secrets.get(v.valueRef) : null
      if (value != null) await secrets.set(ref, value)
      vars.push({ key, valueRef: ref })
    }
    const cwd = String(v1.agent?.cwd ?? '')
    // 旧目录可能已经不存在：迁移只搬存储位置，不因为目录没了就拒绝升级
    environments.create({ id: envId, name: `${v1.name || id} 的环境`, dirs: [{ path: cwd, primary: true }], env: vars }, { checkDirs: false })
  }

  // 2. 档案 v1：旧字段换算成三态权限
  if (!profiles.has(id)) {
    const a = v1.agent || {}
    profiles.create(id, {
      agent: { registryId: a.registryId || UNMAPPED_AGENT, model: a.model ?? null, thoughtLevel: null, extraArgs: a.extraArgs || [], role: a.role || '', instructions: a.instructions || '' },
      permissions: normalizePermissions(v1.permissions, { legacy: true }),
      mcpServers: [],
    })
  }

  // 3. member.json v2。先留一份 v1 原件，便于手工排查
  if (!existsSync(layout.memberV1Backup(id))) writeFileSync(layout.memberV1Backup(id), JSON.stringify(v1, null, 2) + '\n', { mode: 0o600 })
  const v2 = { ...v1, schemaVersion: 2, profileVersion: 1, environmentId: envId, env: [], updatedAt: new Date().toISOString() }
  delete v2.agent
  delete v2.permissions
  atomicWriteJson(layout.memberJson(id), v2)

  // 4. 成员文件已经是 v2，旧作用域里的变量才算搬完
  for (const v of oldEnv) {
    if (!v?.valueRef) continue
    await secrets.delete(v.valueRef).catch((err) => logger?.warn?.(`删除迁移后的旧密钥失败 ${v.valueRef}: ${err.message}`))
  }

  // 5. v2 → v3：当前档案格式与可空飞书连接
  migrateToV3(layout, id, v2)
}

function migrateToV3(layout, id, v2) {
  migrateProfileToCurrent(layout, id)
  const v3 = { ...v2, schemaVersion: 3, avatar: null, updatedAt: new Date().toISOString() }
  delete v3.profileVersion
  atomicWriteJson(layout.memberJson(id), v3)
}
