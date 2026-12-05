/**
 * GitHub REST 客户端：只含身份层用到的几个调用。
 * apiBase 与 fetch 可注入，离线测试指向本地 mock 服务。
 */
export const GITHUB_API = 'https://api.github.com'
export const GITHUB_WEB = 'https://github.com'

export class GithubError extends Error {
  /** @param {string} code @param {string} message @param {number} [status] */
  constructor(code, message, status = 0) {
    super(message)
    this.name = 'GithubError'
    this.code = code
    this.status = status
  }
}

/** HTTP 状态码到稳定错误码 */
function codeFor(status) {
  if (status === 401) return 'github_unauthorized'
  if (status === 403) return 'github_forbidden'
  if (status === 404) return 'github_not_found'
  if (status === 422) return 'github_rejected'
  return 'github_error'
}

/** @param {{apiBase?:string, fetchImpl?:typeof fetch, timeoutMs?:number}} [o] */
export function createGithubApi({ apiBase = GITHUB_API, fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const base = apiBase.replace(/\/+$/, '')

  /** @param {string} path @param {{method?:string, bearer?:string, body?:any}} [o] */
  async function call(path, { method = 'GET', bearer, body } = {}) {
    let res
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'chorus-identity',
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw new GithubError('github_unreachable', `无法连接 GitHub：${err?.cause?.code || err?.message || err}`)
    }
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new GithubError(codeFor(res.status), `GitHub 返回 ${res.status}：${json?.message || ''}`.trim(), res.status)
    return json
  }

  return {
    base,
    /** 当前 App 信息（JWT 鉴权）：{id, slug, name, owner} */
    getApp: (jwt) => call('/app', { bearer: jwt }),
    listInstallations: (jwt) => call('/app/installations?per_page=100', { bearer: jwt }),
    getInstallation: (jwt, id) => call(`/app/installations/${encodeURIComponent(id)}`, { bearer: jwt }),
    createInstallationToken: (jwt, id) => call(`/app/installations/${encodeURIComponent(id)}/access_tokens`, { method: 'POST', bearer: jwt }),
    /** 安装令牌可访问的仓库，最多取 5 页 */
    async listInstallationRepos(token) {
      const out = []
      for (let page = 1; page <= 5; page++) {
        const r = await call(`/installation/repositories?per_page=100&page=${page}`, { bearer: token })
        const items = r?.repositories || []
        out.push(...items.map((x) => ({ fullName: x.full_name })))
        if (items.length < 100) break
      }
      return out
    },
    getAuthenticatedUser: (token) => call('/user', { bearer: token }),
    getUserByLogin: (login) => call(`/users/${encodeURIComponent(login)}`),
    /** App Manifest 流程：用回调里的一次性 code 换取凭证，不需要鉴权 */
    convertManifest: (code) => call(`/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST' }),
  }
}

/** GitHub 为每个账号保留的 noreply 邮箱：提交署名用它可以关联到账号头像 */
export function noreplyEmail(id, login) {
  return `${id}+${login}@users.noreply.github.com`
}
