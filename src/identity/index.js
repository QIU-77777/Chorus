/**
 * T2 模块：身份层。契约见 docs/product/contract.md §6.2、§5.7。
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { join } from 'node:path'
import { buildRoutes } from './routes.js'
import { createIdentityEnv } from './identity-env.js'
import { createSecretsApi } from './secrets.js'
import { createEnvVars } from './env-vars.js'
import { createGithubApi } from './github/api.js'
import { createGithubService } from './github/service.js'
import { createAppFlows } from './github/app-flow.js'
import { clearMemberTokenCache, readCachedMemberToken, resolveMemberToken, REFRESH_MARGIN_MS } from './github/token.js'

/** 宿主刷新运行中成员 GitHub 令牌缓存的周期：令牌 1 小时有效，提前 5 分钟换新，1 分钟轮询足够 */
export const TOKEN_REFRESH_INTERVAL_MS = 60_000

/**
 * @param {DaemonContext} ctx
 * @param {{githubApiBase?:string, githubWebBase?:string, fetchImpl?:typeof fetch, githubPollMs?:number, realEnv?:Record<string,string|undefined>, nodePath?:string, tokenRefreshMs?:number, now?:()=>number}} [opts] 测试注入
 * @returns {import('../daemon/context.js').IdentityModule}
 */
export function createIdentityModule(ctx, opts = {}) {
  const secrets = createSecretsApi({ platform: ctx.platform, flows: ctx.flows })
  const github = { apiBase: opts.githubApiBase, fetchImpl: opts.fetchImpl }
  const api = createGithubApi({ apiBase: opts.githubApiBase, fetchImpl: opts.fetchImpl })
  const tokenCachePath = (id) => join(ctx.layout.memberHome(id), '.config', 'chorus', 'github-token.json')
  const now = opts.now || Date.now
  const refreshIntervalMs = opts.tokenRefreshMs ?? TOKEN_REFRESH_INTERVAL_MS
  const identity = createIdentityEnv({
    platform: ctx.platform,
    layout: ctx.layout,
    secrets,
    logger: ctx.logger,
    github,
    getLarkCliPath: () => ctx.settings.get().larkCliPath,
    getEnvironment: (envId) => ctx.environments.get(envId),
    ...(opts.realEnv ? { realEnv: opts.realEnv } : {}),
    ...(opts.nodePath ? { nodePath: opts.nodePath } : {}),
  })
  const githubService = createGithubService({ api, secrets })
  const routes = buildRoutes({
    identity,
    envVars: createEnvVars(ctx, { secrets }),
    appFlows: createAppFlows(ctx, { api, webBase: opts.githubWebBase, pollMs: opts.githubPollMs }),
    githubService,
    tokenCachePath,
  })

  const failedRefresh = new Set()
  /**
   * 宿主侧刷新运行中成员的明文令牌缓存。
   * 沙盒里的 gh 包装脚本 / git 凭证助手只读缓存，不做 DPAPI/Keychain 解密；
   * App 的私钥解密和 installation token 换新都由宿主用户在这里完成。
   * PAT 不写明文缓存（长期凭证），成员切到 off / 禁用时清掉遗留缓存。
   */
  async function refreshRunningTokens() {
    if (!ctx.members || typeof ctx.members.list !== 'function') return
    for (const member of ctx.members.list()) {
      const g = member.github
      const cachePath = tokenCachePath(member.id)
      if (!member.enabled || !g || g.mode === 'off') {
        clearMemberTokenCache(cachePath)
        failedRefresh.delete(member.id)
        continue
      }
      if (ctx.supervisor?.isRunning && !ctx.supervisor.isRunning(member.id)) continue
      try {
        if (g.mode === 'pat') {
          // PAT 由启动时注入的 GH_TOKEN 提供且不会过期；同时清理旧版本可能留下的明文缓存
          clearMemberTokenCache(cachePath)
          failedRefresh.delete(member.id)
          continue
        }
        // App 缓存还够新就不碰密钥存储与 GitHub
        if (readCachedMemberToken({ member, cachePath, now, minRemainingMs: REFRESH_MARGIN_MS })) {
          failedRefresh.delete(member.id)
          continue
        }
        const r = await resolveMemberToken({ member, secrets, cachePath, api, now })
        if (r?.cacheWarning) {
          if (!failedRefresh.has(member.id)) {
            failedRefresh.add(member.id)
            ctx.logger?.warn?.(`成员 ${member.id}：${r.cacheWarning}`)
          }
        } else {
          failedRefresh.delete(member.id)
        }
      } catch (err) {
        // 同一成员持续失败（例如断网）只记一次，恢复后再失败会重新提示
        if (!failedRefresh.has(member.id)) {
          failedRefresh.add(member.id)
          ctx.logger?.warn?.(`刷新成员 ${member.id} 的 GitHub 令牌缓存失败：${err.message}`)
        }
      }
    }
  }
  let timer = null
  let refreshing = null

  return {
    routes,
    identity,
    githubService,
    async start() {
      if (timer || !ctx.members || !(refreshIntervalMs > 0)) return
      timer = setInterval(() => {
        // 上一轮还没跑完（例如 GitHub 不可达正在等超时）就跳过本次，避免叠请求
        if (refreshing) return
        refreshing = refreshRunningTokens()
          .catch((err) => ctx.logger?.warn?.(`刷新 GitHub 令牌缓存失败：${err.message}`))
          .finally(() => { refreshing = null })
      }, refreshIntervalMs)
      timer.unref?.()
    },
    async stop() {
      if (timer) clearInterval(timer)
      timer = null
      if (refreshing) await refreshing
    },
  }
}
