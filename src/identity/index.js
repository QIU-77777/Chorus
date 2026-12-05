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

/**
 * @param {DaemonContext} ctx
 * @param {{githubApiBase?:string, githubWebBase?:string, fetchImpl?:typeof fetch, githubPollMs?:number, realEnv?:Record<string,string|undefined>, nodePath?:string}} [opts] 测试注入
 * @returns {import('../daemon/context.js').IdentityModule}
 */
export function createIdentityModule(ctx, opts = {}) {
  const secrets = createSecretsApi({ platform: ctx.platform, flows: ctx.flows })
  const github = { apiBase: opts.githubApiBase, fetchImpl: opts.fetchImpl }
  const api = createGithubApi({ apiBase: opts.githubApiBase, fetchImpl: opts.fetchImpl })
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
  const routes = buildRoutes({
    identity,
    envVars: createEnvVars(ctx, { secrets }),
    appFlows: createAppFlows(ctx, { api, webBase: opts.githubWebBase, pollMs: opts.githubPollMs }),
    githubService: createGithubService({ api, secrets }),
    tokenCachePath: (id) => join(ctx.layout.memberHome(id), '.config', 'chorus', 'github-token.json'),
  })
  return { routes, identity, async start() {}, async stop() {} }
}
