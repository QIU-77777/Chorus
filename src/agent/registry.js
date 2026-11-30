/**
 * ACP 注册表：拉取、缓存、内置快照兜底，以及从 distribution 解析启动命令。
 *
 * 读取顺序：缓存（registry/registry.json）→ 内置快照。离线或拉取失败时守护进程仍能列出目录。
 * 网络刷新只在后台进行，失败不影响已有数据。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWriteJson } from '../platform/common.js'

export const SNAPSHOT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'registry-snapshot.json')
/** 缓存超过这个时间才会在启动时重新拉取 */
export const REGISTRY_TTL_MS = 6 * 60 * 60_000
const FETCH_TIMEOUT_MS = 12_000

/** 注册表基本形状校验：避免把一个错误页面或半截 JSON 写进缓存 */
export function validateRegistry(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.agents)) return false
  return obj.agents.length > 0 && obj.agents.every((a) => a && typeof a.id === 'string' && a.distribution && typeof a.distribution === 'object')
}

/** 快照随包发布；文件缺失或损坏时返回空目录，守护进程仍能启动并在联网后恢复 */
export function readSnapshot() {
  try {
    const raw = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
    if (validateRegistry(raw)) return raw
  } catch {
    /* 落到空目录 */
  }
  return { version: '0', agents: [], extensions: [] }
}

export class RegistryStore {
  /**
   * @param {{layout:any, settings?:{get():{registryUrl:string}}, fetchImpl?:typeof fetch, logger?:any, now?:()=>number}} o
   */
  constructor({ layout, settings, fetchImpl = globalThis.fetch, logger, now = Date.now }) {
    this.layout = layout
    this.settings = settings
    this.fetchImpl = fetchImpl
    this.logger = logger
    this.now = now
    /** @type {{registry:any, fetchedAt:number|null, source:'cache'|'network'|'snapshot'}} */
    this.data = { registry: { version: '0', agents: [] }, fetchedAt: null, source: 'snapshot' }
    this.load()
  }

  load() {
    try {
      if (existsSync(this.layout.registryCache)) {
        const raw = JSON.parse(readFileSync(this.layout.registryCache, 'utf8'))
        if (validateRegistry(raw.registry)) {
          this.data = { registry: raw.registry, fetchedAt: Number(raw.fetchedAt) || null, source: 'cache' }
          return
        }
      }
    } catch (err) {
      this.logger?.warn?.(`注册表缓存损坏，改用内置快照: ${err.message}`)
    }
    this.data = { registry: readSnapshot(), fetchedAt: null, source: 'snapshot' }
  }

  agents() {
    return this.data.registry.agents
  }
  get(id) {
    return this.agents().find((a) => a.id === id) || null
  }
  /** ISO 时间；使用内置快照时为 null */
  fetchedAtIso() {
    return this.data.fetchedAt ? new Date(this.data.fetchedAt).toISOString() : null
  }
  isStale() {
    return !this.data.fetchedAt || this.now() - this.data.fetchedAt > REGISTRY_TTL_MS
  }

  /**
   * 从网络拉取并写缓存。返回 true 表示数据已更新。失败时保留现有数据并返回 false。
   * @param {{force?:boolean}} [o]
   */
  async refresh({ force = false } = {}) {
    if (!force && !this.isStale()) return false
    const url = this.settings?.get().registryUrl
    if (!url || typeof this.fetchImpl !== 'function') return false
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const registry = await res.json()
      if (!validateRegistry(registry)) throw new Error('注册表内容不合法')
      const fetchedAt = this.now()
      atomicWriteJson(this.layout.registryCache, { fetchedAt, registry })
      this.data = { registry, fetchedAt, source: 'network' }
      return true
    } catch (err) {
      this.logger?.warn?.(`拉取 ACP 注册表失败，沿用${this.data.source === 'snapshot' ? '内置快照' : '缓存'}: ${err.message}`)
      return false
    }
  }
}

// ---------- distribution 解析 ----------

/** 当前平台在注册表 binary 段里的键，按优先级排列 */
export function platformKeys(platformId = process.platform, arch = process.arch) {
  const a = arch === 'arm64' ? 'aarch64' : 'x86_64'
  const OS_NAMES = { darwin: 'darwin', win32: 'windows' }
  const os = OS_NAMES[platformId] || 'linux'
  const keys = [`${os}-${a}`]
  // Windows 与 macOS 的 arm64 机器可以运行 x86_64 二进制（转译层）
  if (a === 'aarch64' && os !== 'linux') keys.push(`${os}-x86_64`)
  return keys
}

/** 取 cmd 的文件名（去目录与 .exe/.cmd 后缀）。注册表里的 cmd 形如 "./kimi"、".\\kimi.exe"、"./dist-package/cursor-agent" */
export function binNameOf(cmd) {
  const base = String(cmd || '').split(/[\\/]/).filter(Boolean).pop() || ''
  return base.replace(/\.(exe|cmd|bat)$/i, '')
}

/** npx 包名 → 可执行文件名：去掉版本与作用域。`@scope/name@1.2.3` → `name`，`name==1.0` → `name` */
export function packageBinName(pkg) {
  let s = String(pkg || '')
  s = s.replace(/^@[^/]+\//, '')
  s = s.replace(/(@|==|>=|~=).*$/, '')
  return s
}

/**
 * 把一个注册表条目展开成「启动方式」候选，按本机平台挑选 binary 段。
 * @returns {{kind:'npx'|'uvx'|'binary', package?:string, cmd?:string, bin:string, args:string[], env:Record<string,string>, archive?:string}[]}
 */
export function launchCandidates(entry, { platformId = process.platform, arch = process.arch } = {}) {
  const out = []
  const d = entry?.distribution || {}
  if (d.binary && typeof d.binary === 'object') {
    for (const key of platformKeys(platformId, arch)) {
      const b = d.binary[key]
      if (b?.cmd) {
        out.push({ kind: 'binary', cmd: b.cmd, bin: binNameOf(b.cmd), args: [...(b.args || [])], env: { ...(b.env || {}) }, archive: b.archive })
        break
      }
    }
  }
  if (d.npx?.package) {
    out.push({ kind: 'npx', package: d.npx.package, bin: packageBinName(d.npx.package), args: [...(d.npx.args || [])], env: { ...(d.npx.env || {}) } })
  }
  if (d.uvx?.package) {
    out.push({ kind: 'uvx', package: d.uvx.package, bin: packageBinName(d.uvx.package), args: [...(d.uvx.args || [])], env: { ...(d.uvx.env || {}) } })
  }
  return out
}
