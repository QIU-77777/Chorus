/**
 * 一次性令牌 → HttpOnly Cookie 会话。
 *
 * 为什么令牌放文件而不是只放内存：`chorus open` 是另一个进程，要在守护进程已运行时给浏览器
 * 发一个新入口。CLI 直接往 auth/pending/ 写一个令牌哈希文件即可，守护进程换取时读同一个目录；
 * 能写这个目录的人本来就是该用户本人，不需要再引入控制口令。
 * 令牌与会话 ID 磁盘上只保存 SHA-256 哈希。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson } from '../platform/common.js'

export const TOKEN_TTL_MS = 10 * 60_000
export const SESSION_TTL_MS = 30 * 24 * 3600_000
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/

const sha256 = (s) => createHash('sha256').update(s).digest('hex')

/**
 * 写入一个待换取的一次性令牌。CLI 与守护进程共用。
 * @param {import('../layout.js').createLayout extends (...a:any)=>infer R ? R : never} layout
 * @returns {{token:string, expiresAt:number}}
 */
export function mintPendingToken(layout, { now = Date.now(), ttlMs = TOKEN_TTL_MS } = {}) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = now + ttlMs
  mkdirSync(layout.pendingTokensDir, { recursive: true })
  writeFileSync(join(layout.pendingTokensDir, `${sha256(token)}.json`), JSON.stringify({ expiresAt }), { mode: 0o600 })
  return { token, expiresAt }
}

export class AuthManager {
  /** @param {{layout: ReturnType<typeof import('../layout.js').createLayout>, now?: () => number}} o */
  constructor({ layout, now = Date.now }) {
    this.layout = layout
    this.now = now
    /** @type {Map<string, number>} sha256(sid) -> expiresAt */
    this.sessions = new Map()
    this.#loadSessions()
    this.#sweepTokens()
  }

  #loadSessions() {
    try {
      const raw = JSON.parse(readFileSync(this.layout.sessionsJson, 'utf8'))
      for (const [h, exp] of Object.entries(raw.sessions || {})) if (exp > this.now()) this.sessions.set(h, exp)
    } catch {
      /* 首次启动或文件损坏：从空开始，用户重新打开页面即可 */
    }
  }

  #saveSessions() {
    atomicWriteJson(this.layout.sessionsJson, { version: 1, sessions: Object.fromEntries(this.sessions) })
  }

  /** 清掉过期令牌文件，避免目录无限增长 */
  #sweepTokens() {
    if (!existsSync(this.layout.pendingTokensDir)) return
    for (const f of readdirSync(this.layout.pendingTokensDir)) {
      const p = join(this.layout.pendingTokensDir, f)
      try {
        if (JSON.parse(readFileSync(p, 'utf8')).expiresAt <= this.now()) unlinkSync(p)
      } catch {
        try {
          unlinkSync(p)
        } catch {
          /* 已被别的进程删除 */
        }
      }
    }
  }

  mintToken() {
    return mintPendingToken(this.layout, { now: this.now() })
  }

  /**
   * 换取一次性令牌。无论成功与否，格式正确的令牌文件都会被删除（一次性）。
   * @returns {boolean}
   */
  consumeToken(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false
    const file = join(this.layout.pendingTokensDir, `${sha256(token)}.json`)
    let exp
    try {
      exp = JSON.parse(readFileSync(file, 'utf8')).expiresAt
    } catch {
      return false
    }
    try {
      // 删除成功才算抢到令牌：两个并发请求拿同一个令牌时只有一个能成功
      unlinkSync(file)
    } catch {
      return false
    }
    return exp > this.now()
  }

  /** @returns {{sid:string, expiresAt:number}} */
  createSession() {
    const sid = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + SESSION_TTL_MS
    this.sessions.set(sha256(sid), expiresAt)
    this.#saveSessions()
    return { sid, expiresAt }
  }

  /** @returns {{expiresAt:number}|null} */
  verifySession(sid) {
    if (typeof sid !== 'string' || !sid) return null
    const h = sha256(sid)
    const exp = this.sessions.get(h)
    if (!exp) return null
    if (exp <= this.now()) {
      this.sessions.delete(h)
      return null
    }
    return { expiresAt: exp }
  }

  revokeSession(sid) {
    if (this.sessions.delete(sha256(sid || ''))) this.#saveSessions()
  }
}

export function parseCookies(header = '') {
  const out = {}
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

/** 会话 Cookie：HttpOnly 防脚本读取，SameSite=Strict 防跨站请求；仅限 127.0.0.1，所以不加 Secure */
export function sessionCookie(name, sid, expiresAt, now = Date.now()) {
  const maxAge = Math.max(0, Math.floor((expiresAt - now) / 1000))
  return `${name}=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`
}
export const clearCookie = (name) => `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
