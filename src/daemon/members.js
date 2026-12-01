/**
 * 成员注册表：members/<id>/member.json 的唯一读写者（T0 拥有）。
 * 其他模块要改成员配置，一律调用 registry.update(id, patch)，不直接写文件。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { ApiError } from './api-error.js'
import { atomicWriteJson } from '../platform/common.js'
import { MEMBER_ID_RE } from '../layout.js'
import { normalizeMember, makeMemberId, mergePatch, collectSecretRefs, isPlainObject } from './member-schema.js'

export class MemberRegistry {
  /**
   * @param {{layout: ReturnType<typeof import('../layout.js').createLayout>, events?: import('./events.js').EventBus,
   *   secrets?: import('../platform/index.js').Platform['secrets'], logger?: any, checkCwd?: boolean}} o
   */
  constructor({ layout, events, secrets, logger, checkCwd = true }) {
    this.layout = layout
    this.events = events
    this.secrets = secrets
    this.logger = logger
    this.checkCwd = checkCwd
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
        this.members.set(id, normalizeMember(raw, { id, checkCwd: false, now: raw.updatedAt }))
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

  /** 只校验不落盘（创建前用，避免校验失败时已经过户了密钥） */
  validate(input) {
    return normalizeMember(input, { id: input.id, checkCwd: this.checkCwd })
  }

  refsOf(obj) {
    return collectSecretRefs(obj)
  }

  /**
   * 创建成员。input.id 缺省时由名字生成。
   * @param {object} input
   */
  create(input) {
    const id = input.id || makeMemberId(input.name, (x) => this.members.has(x))
    if (this.members.has(id)) throw new ApiError(409, 'member_exists', `成员已存在：${id}`)
    const m = normalizeMember({ ...input, id }, { id, checkCwd: this.checkCwd })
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
    // 按请求体判，不按合并结果判：合并结果里总有归一化过的 enabled，会把旧档位标记误清
    const patchHasBots = isPlainObject(rest?.feishu) && Object.hasOwn(rest.feishu, 'bots')
    const m = normalizeMember({ ...merged, id, createdAt: cur.createdAt }, { id, checkCwd: this.checkCwd, patchHasBots })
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
    this.events?.emit('member.removed', { id })
  }
}
