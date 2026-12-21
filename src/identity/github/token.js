/**
 * GitHub 令牌：App 私钥签 JWT → 换 installation token（1 小时有效）→ 磁盘缓存，到期前 5 分钟换新。
 * PAT 模式直接返回令牌。
 *
 * 为什么需要缓存文件：成员的智能体是长驻进程，启动时导出的 GH_TOKEN 一小时后过期；
 * gh 包装脚本与 git 凭证助手在每次调用时读取这份明文缓存。缓存由宿主守护进程维护
 * （启动成员时解析，运行期间定期刷新）；沙盒里的短命进程只读缓存，不做 DPAPI/Keychain 解密，
 * 这样 Windows 沙盒用户与宿主用户不同时也能刷新令牌。
 * 缓存只含 App 的短时 installation token，不含私钥；PAT 是长期凭证，不写这份明文缓存。
 */
import { readFileSync, rmSync, existsSync } from 'node:fs'
import { createSign, createPrivateKey } from 'node:crypto'
import { createGithubApi, GithubError } from './api.js'
import { atomicWriteFile } from '../../platform/common.js'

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

function readCacheData(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    /* 缓存不存在或损坏 */
  }
  return null
}

function readCache(path, appId, installationId) {
  const d = readCacheData(path)
  // 按 App 与安装绑定：成员换了安装后旧令牌不能被误用；兼容不含 mode 的 v1 缓存
  if (d?.mode && d.mode !== 'app') return null
  if (d?.token && d?.expiresAt && String(d.appId || '') === String(appId) && String(d.installationId || '') === String(installationId)) return d
  return null
}

/** 写入失败返回告警文本而不是静默吞掉：缓存在运行时是沙盒 shim 的唯一令牌来源 */
function writeCache(path, data) {
  try {
    atomicWriteFile(path, JSON.stringify(data), { mode: 0o600 })
    return null
  } catch (err) {
    return `写入 GitHub 令牌缓存失败（${path}）：${err.message}`
  }
}

/** 清掉成员令牌缓存；返回是否成功删除或文件本就不存在 */
export function clearMemberTokenCache(cachePath) {
  if (!cachePath) return false
  try {
    rmSync(cachePath, { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 只读成员对应的 App installation token 明文缓存，不访问密钥存储。
 * 供沙盒里的 gh 包装脚本 / git 凭证助手使用；PAT 不落明文缓存，这里始终返回 null。
 * App 缓存要求 App 与安装匹配且在有效期内。
 * @param {{member:import('../../daemon/member-schema.js').Member, cachePath:string, now?:()=>number, minRemainingMs?:number}} o
 * @returns {{token:string, expiresAt:number}|null}
 */
export function readCachedMemberToken({ member, cachePath, now = Date.now, minRemainingMs = 0 }) {
  const g = member?.github
  if (!cachePath || !g || g.mode !== 'app') return null
  const d = readCacheData(cachePath)
  if (!d || typeof d.token !== 'string' || !d.token) return null
  const at = typeof now === 'function' ? now() : now
  if (d.mode && d.mode !== 'app') return null
  if (String(d.appId || '') !== String(g.app?.appId || '')) return null
  // 旧配置 installationId 为空时由守护进程按第一个安装解析并写入缓存；这里只校验 App
  const wantInstall = g.app?.installationId ? String(g.app.installationId) : null
  if (wantInstall && String(d.installationId || '') !== wantInstall) return null
  if (!Number.isFinite(d.expiresAt) || d.expiresAt - at <= minRemainingMs) return null
  return { token: d.token, expiresAt: d.expiresAt }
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
      // 刷新失败（5xx、429/限流、断网等）时，只要旧缓存仍匹配且尚未过期就保留给 gh / git 继续用；
      // 只有缓存已过期或与当前 App/安装不匹配才清理，避免一次瞬时故障让令牌立刻失效。
      if (cachePath && existsSync(cachePath)) {
        const cached = readCache(cachePath, appId, installationId)
        if (!cached || !(Number(cached.expiresAt) > now())) rmSync(cachePath, { force: true })
      }
      throw err
    })
    const expiresAt = Date.parse(res.expires_at)
    const cacheWarning = cachePath
      ? writeCache(cachePath, { version: 2, mode: 'app', token: res.token, expiresAt, appId: String(appId), installationId: String(installationId) })
      : null
    return { token: res.token, expiresAt, fromCache: false, ...(cacheWarning ? { cacheWarning } : {}) }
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
  if (!g || g.mode === 'off') {
    // 关掉 GitHub 身份时清掉遗留缓存，避免 shim 继续读到旧令牌
    clearMemberTokenCache(cachePath)
    return null
  }
  if (g.mode === 'pat') {
    // PAT 是长期凭证，不落明文缓存：启动时注入的 GH_TOKEN 不会过期，shim / 凭证助手直接使用它；
    // 同时清掉旧版本可能留在磁盘上的 PAT 缓存。
    clearMemberTokenCache(cachePath)
    const token = await secrets.get(g.pat.tokenRef)
    if (!token) throw secretMissing(g.pat.tokenRef)
    return { token, expiresAt: null }
  }
  const a = g.app
  const privateKey = await secrets.get(a.privateKeyRef)
  if (!privateKey) {
    clearMemberTokenCache(cachePath)
    throw secretMissing(a.privateKeyRef)
  }
  const client = api || createGithubApi()
  // 安装 ID 留空的旧配置或手动配置：按「使用第一个安装」兜底，不再直接判坏配置
  let installationId = a.installationId
  if (!installationId) {
    const list = await client.listInstallations(signAppJwt(a.appId, privateKey, now ? now() : Date.now()))
    if (!Array.isArray(list) || !list.length) throw new GithubError('github_not_installed', 'GitHub App 尚未安装到任何账号，请先在 GitHub 上安装')
    installationId = String(list[0].id)
  }
  const r = await getInstallationToken({ appId: a.appId, installationId, privateKey, cachePath, api: client, now })
  return { token: r.token, expiresAt: r.expiresAt, ...(r.cacheWarning ? { cacheWarning: r.cacheWarning } : {}) }
}

export function secretMissing(ref) {
  const e = new Error(`密钥不存在或无法读取：${ref}`)
  e.code = 'secret_missing'
  return e
}
