/**
 * 各 ACP 智能体登录数据白名单的读取与规整。数据在 passthrough.json，
 * 条目依据与置信度写在数据文件里，这里只负责校验与按平台过滤。
 */
import { readFileSync } from 'node:fs'
import { isReservedEnvKey } from '../daemon/member-schema.js'

const DATA_URL = new URL('./passthrough.json', import.meta.url)

/** 钥匙串目录：macOS 的 security 命令与系统接口按 HOME 下的 Library/Keychains 查找登录钥匙串 */
export const DARWIN_KEYCHAIN_DIR = 'Library/Keychains'

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/**
 * @typedef {{path:string, kind:'dir'|'file', os?:string[]}} PassthroughLink
 * @typedef {{links:PassthroughLink[], keychain:boolean, env:string[], confidence:string, evidence:string}} PassthroughEntry
 */

/** @param {any} data @returns {Map<string, PassthroughEntry>} */
export function normalizePassthrough(data) {
  const out = new Map()
  for (const [id, raw] of Object.entries(data?.agents || {})) {
    const links = (raw.links || []).map((l) => {
      const p = String(l.path || '').replace(/\\/g, '/')
      // 路径只允许写成相对 HOME 的子路径：防止数据文件被改坏后把真实 HOME 之外的位置链进沙盒
      if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..')) throw new Error(`passthrough.json 的 ${id} 含非法路径：${l.path}`)
      if (l.kind !== 'dir' && l.kind !== 'file') throw new Error(`passthrough.json 的 ${id} 路径 ${p} 缺少 kind`)
      return { path: p, kind: l.kind, ...(l.os ? { os: [...l.os] } : {}) }
    })
    // 登录用环境变量不得与身份层控制的变量重名（GH_TOKEN 等归 GitHub 身份管理）
    const env = (raw.env || []).filter((k) => ENV_NAME_RE.test(k) && !isReservedEnvKey(k))
    out.set(id, { links, keychain: raw.keychain === true, env, confidence: raw.confidence || 'inferred', evidence: raw.evidence || '' })
  }
  return out
}

export function loadPassthrough() {
  let data
  try {
    data = JSON.parse(readFileSync(DATA_URL, 'utf8'))
  } catch (err) {
    // 数据文件随包发布，读不到说明安装损坏：给出明确错误码，不静默使用空白名单
    const e = new Error(`无法读取智能体登录白名单 passthrough.json：${err.message}`)
    e.code = 'passthrough_unreadable'
    throw e
  }
  return normalizePassthrough(data)
}

/**
 * 某成员在某平台上要透传的链接与环境变量名。
 * @param {Map<string, PassthroughEntry>} table
 * @param {string} registryId
 * @param {'darwin'|'win32'} platformId
 */
export function passthroughFor(table, registryId, platformId) {
  const e = table.get(registryId)
  if (!e) return { known: false, links: [], env: [], confidence: null }
  const links = e.links.filter((l) => !l.os || l.os.includes(platformId))
  if (e.keychain && platformId === 'darwin') links.push({ path: DARWIN_KEYCHAIN_DIR, kind: 'dir' })
  return { known: true, links, env: e.env, confidence: e.confidence }
}
