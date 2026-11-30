/**
 * T2 路由表：键与 docs/product/contract.md §5.2 完全一致。
 * 处理函数在模块工厂里按依赖构造（密钥、GitHub 客户端等随模块实例而定）。
 */
import { ApiError, reply } from '../daemon/api-error.js'
import { toApiError } from './github/service.js'

/**
 * @param {{identity:import('./identity-env.js').IdentityEnv, toolAccounts:ReturnType<typeof import('./tool-accounts.js').createToolAccounts>,
 *   appFlows:ReturnType<typeof import('./github/app-flow.js').createAppFlows>, githubService:ReturnType<typeof import('./github/service.js').createGithubService>,
 *   tokenCachePath:(memberId:string)=>string}} deps
 */
export function buildRoutes({ identity, toolAccounts, appFlows, githubService, tokenCachePath }) {
  const member = (req, ctx) => ctx.members.require(req.params.id)
  const guard = (fn) => async (req, ctx) => {
    try {
      return await fn(req, ctx)
    } catch (err) {
      throw toApiError(err)
    }
  }
  return {
    'POST /api/members/:id/tool-accounts': async (req) => reply(201, await toolAccounts.add(req.params.id, req.body)),
    'PUT /api/members/:id/tool-accounts/:name': (req) => toolAccounts.update(req.params.id, req.params.name, req.body),
    'DELETE /api/members/:id/tool-accounts/:name': (req) => toolAccounts.remove(req.params.id, req.params.name),
    'GET /api/members/:id/identity': guard((req, ctx) => identity.describe(member(req, ctx))),
    'POST /api/github/app-flows': (req) => reply(202, appFlows.create(req.body)),
    'GET /github/manifest/:flowId': (req) => appFlows.manifestPage(req.params.flowId),
    'GET /github/callback': (req) => appFlows.callback(req.query),
    'GET /github/installed': (req) => appFlows.installed(req.query),
    'POST /api/github/credentials/verify': (req) => {
      if (!req.body || typeof req.body !== 'object') throw new ApiError(400, 'invalid_request', '缺少请求体')
      return githubService.verifyCredentials(req.body)
    },
    'GET /api/members/:id/github': guard((req, ctx) => {
      const m = member(req, ctx)
      return githubService.memberStatus(m, tokenCachePath(m.id))
    }),
    'GET /api/members/:id/github/installations': guard((req, ctx) => githubService.memberInstallations(member(req, ctx))),
  }
}
