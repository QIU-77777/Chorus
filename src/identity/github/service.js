/**
 * GitHub 身份的校验与状态查询：手填 App / PAT 的校验、成员当前身份是否可用、App 的安装与仓库。
 */
import { ApiError } from '../../daemon/api-error.js'
import { GithubError, noreplyEmail } from './api.js'
import { assertPrivateKey, signAppJwt, getInstallationToken, resolveMemberToken } from './token.js'

/** GitHub 错误转 API 错误：对方不可达是 502，其余按对方状态给出稳定错误码 */
export function toApiError(err) {
  if (err instanceof ApiError) return err
  if (err instanceof GithubError) return new ApiError(err.code === 'github_unreachable' ? 502 : 400, err.code, err.message)
  if (err?.code === 'secret_missing') return new ApiError(409, 'secret_missing', err.message)
  return err
}

/** App 的安装列表，附带每个安装可访问的仓库（读取失败的安装仓库为空，不拖垮整体） */
export async function listInstallationsWithRepos({ api, appId, privateKey }) {
  const jwt = signAppJwt(appId, privateKey)
  const installs = await api.listInstallations(jwt)
  const out = []
  for (const i of installs) {
    let repositories = []
    try {
      const { token } = await getInstallationToken({ appId, installationId: i.id, privateKey, api })
      repositories = await api.listInstallationRepos(token)
    } catch {
      /* 令牌或仓库读取失败：保留安装条目，仓库列表留空 */
    }
    out.push({ id: String(i.id), account: i.account?.login ?? null, repositorySelection: i.repository_selection === 'all' ? 'all' : 'selected', repositories })
  }
  return out
}

/** App 机器人的署名：用户名 `<slug>[bot]`，邮箱是 GitHub 为机器人账号保留的 noreply 地址。
 *  用户资料查询失败必须让绑定/校验失败，不能把缺少署名的身份落进成员配置。 */
export async function botSignature(api, slug) {
  if (!slug) throw new GithubError('github_signature_incomplete', 'GitHub App 缺少 slug，无法确认机器人账号')
  const botLogin = `${slug}[bot]`
  let u
  try {
    u = await api.getUserByLogin(botLogin)
  } catch (err) {
    if (err instanceof GithubError) throw new GithubError('github_signature_incomplete', `无法确认 GitHub App 机器人账号 ${botLogin}：${err.message}`, err.status)
    throw err
  }
  if (!u?.id || !u?.login) throw new GithubError('github_signature_incomplete', `GitHub 返回的机器人账号 ${botLogin} 缺少用户 ID`)
  return { botLogin: u.login, gitName: u.login, gitEmail: noreplyEmail(u.id, u.login) }
}

/**
 * @param {{api:object, secrets:{get(ref:string):Promise<string|null>, stage(key:string, value:string):Promise<{ref:string}>}}} deps
 */
export function createGithubService({ api, secrets }) {
  /** POST /api/github/credentials/verify */
  async function verifyCredentials(body) {
    const fail = (err) => {
      const e = err instanceof GithubError ? err : new GithubError('github_error', err?.message || String(err))
      return { ok: false, error: { code: e.code, message: e.message }, stagedRefs: {} }
    }
    try {
      if (body?.mode === 'pat') {
        const token = String(body.token || '').trim()
        if (!token) throw new ApiError(400, 'invalid_request', '缺少 token', { field: 'token' })
        const u = await api.getAuthenticatedUser(token)
        const staged = await secrets.stage('github.pat', token)
        return { ok: true, login: u.login, gitName: u.name || u.login, gitEmail: noreplyEmail(u.id, u.login), stagedRefs: { token: staged.ref } }
      }
      if (body?.mode === 'app') {
        const appId = String(body.appId || '').trim()
        const privateKey = String(body.privateKey || '')
        if (!appId || !privateKey.trim()) throw new ApiError(400, 'invalid_request', '缺少 appId 或 privateKey')
        assertPrivateKey(privateKey)
        const app = await api.getApp(signAppJwt(appId, privateKey))
        const installations = await listInstallationsWithRepos({ api, appId, privateKey })
        // 安装 ID 可选，但前提是 App 至少已安装到一个账号；否则会把 installationId=null 存进成员配置
        if (!installations.length) {
          throw new GithubError('github_not_installed', 'GitHub App 尚未安装到任何账号，请先在 GitHub 上安装后再验证')
        }
        if (body.installationId && !installations.some((i) => String(i.id) === String(body.installationId))) {
          throw new GithubError('installation_not_found', `该 App 下没有安装 ${body.installationId}`)
        }
        const selected = body.installationId ? String(body.installationId) : String(installations[0].id)
        const sig = await botSignature(api, app.slug)
        const staged = await secrets.stage('github.privateKey', privateKey)
        return { ok: true, botLogin: sig.botLogin, appSlug: app.slug, installationId: selected, gitName: sig.gitName, gitEmail: sig.gitEmail, installations, stagedRefs: { privateKey: staged.ref } }
      }
      throw new ApiError(400, 'invalid_request', "mode 只能是 'pat' 或 'app'", { field: 'mode' })
    } catch (err) {
      if (err instanceof ApiError) throw err
      return fail(err)
    }
  }

  /** GET /api/members/:id/github */
  async function memberStatus(member, cachePath) {
    const g = member.github
    const base = { mode: g.mode, botLogin: g.app?.botLogin ?? g.pat?.login ?? null, installationId: g.app?.installationId ?? null }
    if (g.mode === 'off') return { ...base, tokenValid: null, checkedAt: null, error: null }
    const checkedAt = new Date().toISOString()
    try {
      const r = await resolveMemberToken({ member, secrets, cachePath, api })
      if (g.mode === 'pat') await api.getAuthenticatedUser(r.token)
      return { ...base, tokenValid: true, checkedAt, error: null }
    } catch (err) {
      // 网络不可达时无法判定令牌是否有效，返回 null 而不是 false
      const unreachable = err.code === 'github_unreachable'
      return { ...base, tokenValid: unreachable ? null : false, checkedAt, error: { code: err.code || 'github_error', message: err.message } }
    }
  }

  /** GET /api/members/:id/github/installations */
  async function memberInstallations(member) {
    if (member.github.mode !== 'app') throw new ApiError(400, 'github_not_app', '只有 GitHub App 身份有安装信息')
    const a = member.github.app
    const privateKey = await secrets.get(a.privateKeyRef)
    if (!privateKey) throw new ApiError(409, 'secret_missing', `密钥不存在或无法读取：${a.privateKeyRef}`)
    try {
      return { installations: await listInstallationsWithRepos({ api, appId: a.appId, privateKey }) }
    } catch (err) {
      throw toApiError(err)
    }
  }

  /**
   * 服务端兜底补齐用：按 appId 与私钥向 GitHub 核对应用身份（slug、机器人账号、提交署名）。
   * 用于手填校验漏带这些字段的旧前端/客户端请求——保存成员前以 GitHub 的事实为准。
   */
  async function resolveAppIdentity({ appId, privateKey }) {
    const app = await api.getApp(signAppJwt(String(appId), privateKey))
    const sig = await botSignature(api, app.slug)
    return { slug: app.slug, botLogin: sig.botLogin, gitName: sig.gitName, gitEmail: sig.gitEmail }
  }

  return { verifyCredentials, memberStatus, memberInstallations, resolveAppIdentity }
}
