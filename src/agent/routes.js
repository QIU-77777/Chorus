/** T1 路由：本地智能体目录、登录 flow、会话历史。键与 src/daemon/routes.js 一致（契约 §5.2、§5.6）。 */
import { ApiError, badRequest, notFound, reply } from '../daemon/api-error.js'
import { runLogin } from './login.js'
import { listMessages, listSessions } from './sessions-view.js'

const svc = (ctx) => ctx.modules.agent.service

function requireAgent(ctx, id) {
  const a = svc(ctx).catalog.get(id)
  if (!a) throw notFound(`未知的本地智能体：${id}`)
  return a
}

export const routes = {
  'GET /api/agents': async (_req, ctx) => {
    const { catalog, registry } = svc(ctx)
    // 第一次进入页面：还没有任何握手结果时触发后台扫描，结果经 agents.updated 事件推送
    if (!catalog.scannedAt && !catalog.scanning && process.env.OCB_AGENT_AUTOSCAN !== '0') catalog.scan().catch(() => {})
    return {
      agents: catalog.list(),
      scannedAt: catalog.scannedAt ? new Date(catalog.scannedAt).toISOString() : null,
      registryFetchedAt: registry.fetchedAtIso(),
    }
  },

  'POST /api/agents/scan': async (_req, ctx) => {
    const { catalog, registry } = svc(ctx)
    const scanId = `sc${Date.now().toString(36)}`
    // 先尝试刷新注册表（失败沿用旧数据），再强制重新握手
    registry
      .refresh({ force: true })
      .catch(() => {})
      .then(() => catalog.scan({ force: true }))
      .then(() => ctx.events.emit('agents.updated', { registryId: '*', state: 'scanned', scanId }))
      .catch((err) => ctx.logger.warn(`扫描本地智能体失败: ${err.message}`))
    return reply(202, { scanId })
  },

  'GET /api/agents/:registryId': async (req, ctx) => requireAgent(ctx, req.params.registryId),

  'GET /api/agents/:registryId/install-guide': async (req, ctx) => {
    requireAgent(ctx, req.params.registryId)
    return svc(ctx).catalog.installGuide(req.params.registryId)
  },

  'GET /api/agents/:registryId/models': async (req, ctx) => {
    requireAgent(ctx, req.params.registryId)
    return svc(ctx).catalog.models(req.params.registryId)
  },

  'POST /api/agents/:registryId/login': async (req, ctx) => {
    const { catalog } = svc(ctx)
    const agent = requireAgent(ctx, req.params.registryId)
    const methodId = typeof req.body?.methodId === 'string' ? req.body.methodId : undefined
    if (methodId && agent.authMethods.length && !agent.authMethods.some((m) => m.id === methodId)) {
      throw badRequest('invalid_request', `这个智能体没有登录方式：${methodId}`)
    }
    if (!agent.installed) throw new ApiError(409, 'agent_not_installed', '这个本地智能体没有安装，请先安装', { owner: 'T1' })
    if (agent.state === 'needs_login' && agent.loginCapability === 'none') {
      throw new ApiError(400, 'login_unsupported', '这个智能体不支持在页面内登录，请按它自己的说明在终端登录')
    }
    const flow = ctx.flows.start({
      kind: 'agent.login',
      owner: 'T1',
      params: { registryId: agent.registryId, methodId },
      run: async (h) => {
        h.update({ state: 'running', step: 'starting', data: { message: '正在启动智能体…' } })
        const launch = catalog.launchOf(agent.registryId)
        if (!launch) throw Object.assign(new Error('这个本地智能体没有安装'), { code: 'agent_not_installed' })
        await runLogin({
          launch,
          env: catalog.baseEnv(),
          probeCwd: catalog.probeCwd,
          platform: ctx.platform,
          logger: ctx.logger,
          methodId,
          signal: h.signal,
          onInteraction: (i) => h.update({ state: 'awaiting_user', step: 'awaiting_user', data: { ...i } }),
        })
        await catalog.probeOne(agent.registryId).catch(() => {})
        h.succeed({ loggedIn: true })
      },
    })
    return reply(202, flow)
  },

  'GET /api/members/:id/sessions': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    const live = ctx.modules.agent.service.liveOf(id)
    return listSessions({ layout: ctx.layout, live }, id, {
      limit: req.query.get('limit') || 50,
      cursor: req.query.get('cursor'),
    })
  },

  'GET /api/members/:id/sessions/:key/messages': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    const live = ctx.modules.agent.service.liveOf(id)
    const out = listMessages({ layout: ctx.layout, live }, id, req.params.key, {
      limit: req.query.get('limit') || 100,
      before: req.query.get('before'),
    })
    if (!out) throw notFound(`会话不存在：${req.params.key}`)
    return out
  },
}
