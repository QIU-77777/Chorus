/**
 * 迁移模块共用的常量与小工具。
 * 旧桥接的命名约定（配置目录、launchd 标签）只在这里出现，其余文件通过它引用。
 */
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/** 旧桥接配置目录名：opencode-feishu-bridge 与 opencode-feishu-bridge-<实例名> */
export const LEGACY_DIR_BASE = 'opencode-feishu-bridge'
/** 旧 launchd 标签前缀：ai.qiguang.ocbridge[.<实例名>].<app|serve> */
export const LEGACY_LABEL_PREFIX = 'ai.qiguang.ocbridge'
/** 无后缀的配置目录对应的实例名 */
export const DEFAULT_INSTANCE = 'default'
/** 实例名同时用作 imports/<名字>.json 的文件名，所以只接受安全字符 */
export const INSTANCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** 预览里代替密钥引用的标记：不含任何明文 */
export const SECRET_MARK = '将导入'

export const isDir = (p) => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export const readJsonSafe = (p) => {
  try {
    return { value: JSON.parse(readFileSync(p, 'utf8')) }
  } catch (error) {
    return { value: null, error: error.code === 'ENOENT' ? 'missing' : 'invalid' }
  }
}

export const readTextSafe = (p) => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** 展开 ~ ；相对路径按旧配置目录解析（旧桥接的私钥路径常写成相对配置目录的文件名） */
export function expandPath(p, { homeDir, base }) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return homeDir
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homeDir, s.slice(2))
  return isAbsolute(s) ? s : resolve(base, s)
}

export const sameDir = (a, b) => !!a && !!b && resolve(a) === resolve(b)

export const str = (v) => (typeof v === 'string' ? v.trim() : '')
export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
