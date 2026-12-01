/**
 * 智能体品牌图标：注册表给的是 CDN 上的 SVG，页面需要本地副本。
 *
 * 为什么不让页面直接引用 CDN：离线、断网、CDN 变更都会让成员头像变成空白；
 * 每个页面加载都去外面取图也把「本机产品」变成了联网产品。所以守护进程按需
 * 下载一次，落到 <OCB_HOME>/registry/icons/<id>.<ext>，之后只读本地文件。
 *
 * 下载是尽力而为：失败只是没有图标，页面回退到首字头像，绝不影响目录与成员。
 * 单个图标限 256KB 且必须是 SVG 或 PNG，避免把错误页面当图标存下来。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 256 * 1024
const FETCH_TIMEOUT_MS = 8_000
const EXT_BY_TYPE = { 'image/svg+xml': 'svg', 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg' }
const SUPPORTED_EXT = new Set(['svg', 'png', 'webp', 'jpg'])

/** 内存里的在途请求与失败标记：同一图标不并发下载，失败后本次运行不再重试 */
const inflight = new Map()
const failed = new Set()

export function iconDir(layout) {
  return join(layout.registryDir, 'icons')
}

/** 缓存里已有的图标文件；没有返回 null */
export function findIcon(layout, id) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(id || ''))) return null
  const dir = iconDir(layout)
  if (!existsSync(dir)) return null
  try {
    for (const name of readdirSync(dir)) {
      const dot = name.lastIndexOf('.')
      if (dot < 0) continue
      const base = name.slice(0, dot)
      const ext = name.slice(dot + 1)
      if (base !== id || !SUPPORTED_EXT.has(ext)) continue
      const file = join(dir, name)
      if (!statSync(file).isFile()) continue
      return { file, ext }
    }
  } catch {
    /* 目录读不到就当作没有图标 */
  }
  return null
}

export function readIcon(layout, id) {
  const hit = findIcon(layout, id)
  if (!hit) return null
  try {
    return { data: readFileSync(hit.file), ext: hit.ext }
  } catch {
    return null
  }
}

/** 下载一次并原子落盘。返回缓存条目或 null */
export async function ensureIcon(layout, id, url, { logger } = {}) {
  const cached = findIcon(layout, id)
  if (cached) return cached
  if (failed.has(id)) return null
  if (inflight.has(id)) return inflight.get(id)
  if (!/^https?:\/\//.test(String(url || ''))) return null
  const task = download(layout, id, url, logger)
    .catch((err) => {
      failed.add(id)
      logger?.warn?.(`图标下载失败 ${id}: ${err.message}`)
      return null
    })
    .finally(() => inflight.delete(id))
  inflight.set(id, task)
  return task
}

async function download(layout, id, url, logger) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    const ext = EXT_BY_TYPE[type]
    if (!ext) throw new Error(`不支持的图标类型 ${type || '未知'}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) throw new Error('图标为空')
    if (buf.length > MAX_BYTES) throw new Error('图标过大')
    const dir = iconDir(layout)
    mkdirSync(dir, { recursive: true })
    const tmp = join(dir, `.${id}.tmp`)
    const file = join(dir, `${id}.${ext}`)
    writeFileSync(tmp, buf)
    renameSync(tmp, file)
    // 同 id 换了类型时清掉旧文件，避免两个扩展名并存
    try {
      for (const name of readdirSync(dir)) {
        if (name !== `${id}.${ext}` && name.startsWith(`${id}.`) && !name.endsWith('.tmp')) unlinkSync(join(dir, name))
      }
    } catch {
      /* 清理失败不影响使用 */
    }
    logger?.debug?.(`图标已缓存 ${id}.${ext}`)
    return { file, ext }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 后台预取：一次扫描后把有图标的条目补齐，限制并发。
 * 不等待结果，失败静默；调用方（目录）不需要知道图标是否存在。
 */
export function prefetchIcons(layout, entries, { logger, concurrency = 4 } = {}) {
  const queue = (entries || []).filter((e) => e && e.id && e.icon && !findIcon(layout, e.id) && !failed.has(e.id))
  if (queue.length === 0) return
  let active = 0
  let index = 0
  const pump = () => {
    while (active < concurrency && index < queue.length) {
      const e = queue[index++]
      active++
      ensureIcon(layout, e.id, e.icon, { logger }).finally(() => {
        active--
        pump()
      })
    }
  }
  pump()
}
