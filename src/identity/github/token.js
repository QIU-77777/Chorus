/**
 * GitHub 令牌：App 私钥签 JWT → 换 installation token（1 小时有效）→ 磁盘缓存，到期前 5 分钟换新。
 * PAT 模式直接返回令牌。
 *
 * 为什么需要缓存文件：成员的智能体是长驻进程，启动时导出的 GH_TOKEN 一小时后过期；
 * gh 包装脚本与 git 凭证助手在每次调用时现取令牌，它们是独立的短命进程，靠缓存文件共享结果。
 * 缓存只含令牌，不含私钥；私钥始终留在密钥存储里。
 */
import { readFileSync, writeFileSync, mkdirSync, chmodSync, rmSync, existsSync } from 'node:fs'
import { createSign, createPrivateKey } from 'node:crypto'
import { dirname } from 'node:path'
import { createGithubApi, GithubError } from './api.js'

/** 剩余时间少于此值就换新的，避开时钟偏差导致的临界失败 */
export const REFRESH_MARGIN_MS = 5 * 60_000
/** JWT 有效期：GitHub 规定最长 10 分钟；留 2 分钟余量，避免本机时钟比 GitHub 快时被判 exp 超出上限 */
const JWT_TTL_SEC = 480

const b64url = (buf) => Buffer.from(buf).toString('base64url')

/** 校验 PEM 私钥可用；不可用时抛带 code 的错误，给页面明确提示 */
export function assertPrivateKey(pem) {
  try {
    createPrivateKey(pem)
  } catch {
    throw new GithubError('invalid_private_key', '私钥格式不正确：需要 GitHub 下载的 .pem 文件全文')
  }
}

/** App ID + 私钥 → JWT（RS256）。iat 回拨 60 秒，避开本机时钟偏快被判未生效 */
export function signAppJwt(appId, privateKeyPem, nowMs = Date.now()) {
  const now = Math.floor(nowMs / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + JWT_TTL_SEC, iss: String(appId) }))
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${payload}`)
  return `${header}.${payload}.${b64url(signer.sign(privateKeyPem))}`
}

function readCache(path, appId, installationId) {
  try {
    const d = JSON.parse(readFileSync(path, 'utf8'))
    // 缓存按 App 与安装绑定：成员换了安装后旧令牌不能被误用
    if (d?.token && d?.expiresAt && d.appId === String(appId) && d.installationId === String(installationId)) return d
  } catch {
    /* 缓存不存在或损坏：照常换新的 */
  }
  return null
}

function writeCache(path, data) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data), { mode: 0o600 })
    chmodSync(path, 0o600)
  } catch {
    /* 缓存写不进去不影响使用：每次现换即可 */
  }
}

/** 进程内 single-flight：同一缓存文件的并发调用只换一次 */
const inFlight = new Map()

/**
 * 取一个当前有效的 installation token。
 * @param {{appId:string|number, installationId:string|number, privateKey:string, cachePath?:string, api?:ReturnType<typeof createGithubApi>, now?:()=>number}} o
 * @returns {Promise<{token:string, expiresAt:number, fromCache:boolean}>}
 */
export async function getInstallationToken({ appId, installationId, privateKey, cachePath, api = createGithubApi(), now = Date.now }) {
  if (!appId || !installationId || !privateKey) throw new GithubError('github_app_incomplete', 'GitHub App 配置不完整：需要 appId、installationId 与私钥')
  const cached = cachePath ? readCache(cachePath, appId, installationId) : null
  if (cached && cached.expiresAt - now() > REFRESH_MARGIN_MS) return { token: cached.token, expiresAt: cached.expiresAt, fromCache: true }
  const key = `${appId}:${installationId}:${cachePath || ''}`
  if (inFlight.has(key)) return inFlight.get(key)
  const task = (async () => {
    const res = await api.createInstallationToken(signAppJwt(appId, privateKey, now()), installationId).catch((err) => {
      // 缓存里可能躺着已被 GitHub 作废的令牌：失败时清掉，下次重新换
      if (cachePath && existsSync(cachePath)) rmSync(cachePath, { force: true })
      throw err
    })
    const expiresAt = Date.parse(res.expires_at)
    if (cachePath) writeCache(cachePath, { token: res.token, expiresAt, appId: String(appId), installationId: String(installationId) })
    return { token: res.token, expiresAt, fromCache: false }
  })()
  inFlight.set(key, task)
  try {
    return await task
  } finally {
    inFlight.delete(key)
  }
}

/**
 * 按成员配置取出 GitHub 令牌。mode=off 返回 null；密钥读不到抛 secret_missing。
 * @param {{member:import('../../daemon/member-schema.js').Member, secrets:{get(ref:string):Promise<string|null>}, cachePath:string, api?:object, now?:()=>number}} o
 * @returns {Promise<{token:string, expiresAt:number|null}|null>}
 */
export async function resolveMemberToken({ member, secrets, cachePath, api, now }) {
  const g = member.github
  if (!g || g.mode === 'off') return null
  if (g.mode === 'pat') {
    const token = await secrets.get(g.pat.tokenRef)
    if (!token) throw secretMissing(g.pat.tokenRef)
    return { token, expiresAt: null }
  }
  const a = g.app
  const privateKey = await secrets.get(a.privateKeyRef)
  if (!privateKey) throw secretMissing(a.privateKeyRef)
  const client = api || createGithubApi()
  // 安装 ID 留空的旧配置或手动配置：按「使用第一个安装」兜底，不再直接判坏配置
  let installationId = a.installationId
  if (!installationId) {
    const list = await client.listInstallations(signAppJwt(a.appId, privateKey, now ? now() : Date.now()))
    if (!Array.isArray(list) || !list.length) throw new GithubError('github_not_installed', 'GitHub App 尚未安装到任何账号，请先在 GitHub 上安装')
    installationId = String(list[0].id)
  }
  const r = await getInstallationToken({ appId: a.appId, installationId, privateKey, cachePath, api: client, now })
  return { token: r.token, expiresAt: r.expiresAt }
}

export function secretMissing(ref) {
  const e = new Error(`密钥不存在或无法读取：${ref}`)
  e.code = 'secret_missing'
  return e
}
