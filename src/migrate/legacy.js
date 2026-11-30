/**
 * 旧实例的只读探测：扫描旧配置目录，读取 config.json 与 state.json。
 * 本文件不写任何文件；旧目录的内容只被读取。
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DEFAULT_INSTANCE, INSTANCE_NAME_RE, LEGACY_DIR_BASE, isDir, isObj, readJsonSafe, str } from './common.js'

const require = createRequire(import.meta.url)
export const BACKEND_MAP = require('./backend-map.json')

/** 旧配置目录所在的根目录。Windows 同时看 %APPDATA% 与 ~/.config（旧代码在两个系统上都写 ~/.config） */
export function legacyRoots({ platformId, homeDir, appData }) {
  const dotConfig = join(homeDir, '.config')
  if (platformId === 'win32') return [appData || join(homeDir, 'AppData', 'Roaming'), dotConfig]
  return [dotConfig]
}

/** @returns {{name:string, configDir:string}[]} 按名字排序，default 在最前 */
export function scanConfigDirs(roots) {
  const found = new Map()
  for (const root of roots) {
    if (!isDir(root)) continue
    let entries = []
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      let name
      if (entry === LEGACY_DIR_BASE) name = DEFAULT_INSTANCE
      else if (entry.startsWith(`${LEGACY_DIR_BASE}-`)) name = entry.slice(LEGACY_DIR_BASE.length + 1)
      else continue
      if (!INSTANCE_NAME_RE.test(name)) continue
      const configDir = join(root, entry)
      if (!isDir(configDir) || found.has(name)) continue
      // 空目录（没有配置也没有状态）不算旧实例
      if (!existsSync(join(configDir, 'config.json')) && !existsSync(join(configDir, 'state.json'))) continue
      found.set(name, { name, configDir })
    }
  }
  const rank = (n) => (n === DEFAULT_INSTANCE ? 0 : 1)
  return [...found.values()].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}

/** 读取 config.json 与 state.json。解析失败的文件按缺失处理并带上原因 */
export function readLegacy(configDir) {
  const c = readJsonSafe(join(configDir, 'config.json'))
  const s = readJsonSafe(join(configDir, 'state.json'))
  const config = isObj(c.value) ? c.value : null
  const state = isObj(s.value) && isObj(s.value.chats) ? s.value : null
  return { config, configError: config ? null : c.error || 'invalid', state }
}

/** 旧桥接的执行方式 → 注册表条目 */
export function mapBackend(config, { knownAgent } = {}) {
  const b = isObj(config?.backend) ? config.backend : {}
  const type = str(b.type) || 'opencode'
  let runtime = null
  let registryId = null
  let label = type
  if (type === 'oar') {
    runtime = str(b.oar?.runtime) || null
    registryId = runtime ? BACKEND_MAP.oarRuntimes[runtime] ?? null : null
    label = runtime ? `oar:${runtime}` : 'oar'
  } else {
    registryId = BACKEND_MAP.backendTypes[type] ?? null
  }
  // 当前注册表里没有这个条目时同样按未映射处理，避免创建出无法启动的成员
  if (registryId && knownAgent && !knownAgent(registryId)) registryId = null
  return { type, runtime, registryId, label }
}

/** 按更新时间倒序取绑定列表 */
export function bindingsOf(state) {
  return Object.values(state?.chats || {})
    .filter((b) => isObj(b))
    .map((b) => ({ ...b, key: str(b.key) || '' }))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
}

/** 选工作目录：defaultDirectory 优先，其次最近使用的绑定目录；都不存在返回 null */
export function pickCwd(config, state, exists = isDir) {
  const candidates = [str(config?.opencode?.defaultDirectory), ...bindingsOf(state).map((b) => str(b.directory))]
  return candidates.find((p) => p && exists(p)) || null
}

export const countBindings = (state) => {
  let chats = 0
  let threads = 0
  for (const [key, b] of Object.entries(state?.chats || {})) {
    if (!isObj(b)) continue
    if (String(b.key || key).startsWith('root:')) threads++
    else chats++
  }
  return { chats, threads }
}
