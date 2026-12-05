/** T1 路由：本地智能体目录、登录 flow、会话历史。键与 src/daemon/routes.js 一致（契约 §5.2、§5.6）。 */
import { randomUUID } from 'node:crypto'
import { ApiError, badRequest, notFound, reply } from '../daemon/api-error.js'
import { summaryOf } from '../runs.js'
import { runLogin } from './login.js'
import { eventsOfRun, listMessages, listSessions } from './sessions-view.js'
import { envValue } from '../brand.js'

const svc = (ctx) => ctx.modules.agent.service

/** 成员的运行表；成员从没启动过也有，空的 */
const runsOf = (ctx, id) => svc(ctx).runsOf(id)

function requireAgent(ctx, id) {
  const a = svc(ctx).catalog.get(id)
  if (!a) throw notFound(`未知的本地智能体：${id}`)
  return a
}

function requireLiveAdmin(ctx, id) {
  const memberId = ctx.members.require(id).id
  const live = svc(ctx).liveOf(memberId)
  if (!live || ctx.supervisor?.isRunning?.(memberId) === false) {
    throw new ApiError(409, 'member_not_running', '这个 Bot 尚未运行，请先启动', { owner: 'T1' })
  }
  return { memberId, live }
}

export const routes = {
  'GET /api/members/:id/routines': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return { routines: svc(ctx).routines.list(id) }
  },
  'POST /api/members/:id/routines/:routineId/run': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return svc(ctx).routines.trigger(id, req.params.routineId, { type: 'manual', input: req.body?.input || '' })
  },
  'GET /api/members/:id/routines/:routineId/runs': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    svc(ctx).routines.get(id, req.params.routineId)
    const page = runsOf(ctx, id).list({ cursor: req.query.get('cursor'), limit: req.query.get('limit'), routineId: req.params.routineId })
    return { runs: page.runs.map((r) => summaryOf(r, id)), nextCursor: page.nextCursor }
  },
  'POST /api/routines/trigger': async (req, ctx) => {
    const { member, routine } = await svc(ctx).routines.authenticate(req.raw.headers.authorization)
    return svc(ctx).routines.trigger(member.id, routine.id, { type: 'trigger', input: req.body?.input || '' })
  },
  'GET /api/agents': async (_req, ctx) => {
    const { catalog, registry } = svc(ctx)
    // 第一次进入页面：还没有任何握手结果时触发后台扫描，结果经 agents.updated 事件推送
    if (!catalog.scannedAt && !catalog.scanning && envValue('AGENT_AUTOSCAN') !== '0') catalog.scan().catch(() => {})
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

  'GET /api/members/:id/runs': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    const { runs, nextCursor } = runsOf(ctx, id).list({
      cursor: req.query.get('cursor'),
      limit: req.query.get('limit') || 30,
      outcome: req.query.get('outcome') || null,
    })
    return { runs: runs.map((r) => summaryOf(r, id)), nextCursor }
  },

  'GET /api/members/:id/runs/:runId/trace': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return svc(ctx).traces.get(id, req.params.runId)
  },

  'GET /api/members/:id/runs/:runId': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    const run = runsOf(ctx, id).get(req.params.runId)
    if (!run) throw notFound(`没有这次运行：${req.params.runId}`)
    const live = svc(ctx).liveOf(id)
    return { run: summaryOf(run, id), events: eventsOfRun({ layout: ctx.layout, live }, id, run) }
  },

  // 与飞书 /stop 同一个动作：调用驱动层的中止（规格 §10.6）
  'POST /api/members/:id/runs/:runId/cancel': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    if (!runsOf(ctx, id).get(req.params.runId)) throw notFound(`没有这次运行：${req.params.runId}`)
    const live = svc(ctx).liveOf(id)
    const ok = await live?.bridge?.cancelRun?.(req.params.runId)
    if (!ok) throw new ApiError(409, 'run_not_active', '这次运行已经结束，没有可中止的任务', { owner: 'T1' })
    return { ok: true, cancelled: true }
  },

  'GET /api/members/:id/usage': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return { days: runsOf(ctx, id).usage({ days: req.query.get('days') || 7 }) }
  },

  // 管理页作答一条授权申请（规格 §10.5）：同一个 requestId 只有第一次生效
  'POST /api/inbox/approvals/:requestId': async (req, ctx) => {
    const decision = req.body?.decision
    if (decision !== 'allow' && decision !== 'deny') throw badRequest('invalid_request', 'decision 只能是 allow 或 deny')
    const requestId = req.params.requestId
    for (const m of ctx.members.list()) {
      const bridge = svc(ctx).liveOf(m.id)?.bridge
      if (!bridge?.approvals?.has(requestId)) continue
      if ((await bridge.answerApproval(requestId, decision)) === 'handled') return { handled: true }
    }
    throw new ApiError(409, 'approval_gone', '这条批准已经处理过，或对应的申请已经不在了', { owner: 'T1' })
  },

  'POST /api/members/:id/admin/messages': async (req, ctx) => {
    const { memberId, live } = requireLiveAdmin(ctx, req.params.id)
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
    if (!text) throw badRequest('invalid_request', 'text 不能为空')
    if (text.length > 20000) throw badRequest('invalid_request', 'text 不能超过 20000 个字符')
    const messageId = `adm_msg_${randomUUID()}`
    await live.bridge.onMessage({
      workspace: 'admin',
      channel: 'admin',
      memberId,
      chatId: `admin:${memberId}`,
      key: `admin:${memberId}`,
      isGroup: false,
      sender: { id: 'admin', name: '你', isBot: false },
      messageId,
      text,
      rootId: null,
      replyTo: null,
      mentionedMe: true,
    })
    return reply(202, { messageId })
  },

  'GET /api/members/:id/admin/messages': async (req, ctx) => {
    const { memberId, live } = requireLiveAdmin(ctx, req.params.id)
    const key = `admin:${memberId}`
    const history = listMessages({ layout: ctx.layout, live }, memberId, key, {
      limit: req.query.get('limit') || 100,
      before: req.query.get('before'),
    })
    return { messages: history?.messages || [], cards: live.admin.cardsOf(memberId) }
  },

  'POST /api/members/:id/admin/cards/:cardId/actions': async (req, ctx) => {
    const { memberId, live } = requireLiveAdmin(ctx, req.params.id)
    const raw = req.body?.action
    const name = typeof raw === 'string' ? raw : raw?.a
    if (!name || typeof name !== 'string') throw badRequest('invalid_request', 'action 必须是操作名字符串')
    const value = req.body?.value && typeof req.body.value === 'object' ? req.body.value : raw && typeof raw === 'object' ? raw : {}
    const action = { ...value, a: name }
    try {
      return await live.transport.dispatchCardAction({
        cardId: req.params.cardId,
        chatId: `admin:${memberId}`,
        action,
      })
    } catch (err) {
      if (err.message === 'admin 卡片不存在') throw notFound(err.message)
      throw err
    }
  },

  'GET /api/members/:id/sessions/:key/trace': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return svc(ctx).traces.listSession(id, req.params.key, {
      limit: req.query.get('limit') || 20,
      before: req.query.get('before'),
    })
  },

  'GET /api/members/:id/sessions/:key/messages': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    const live = ctx.modules.agent.service.liveOf(id)
    const out = listMessages({ layout: ctx.layout, live }, id, req.params.key, {
      limit: req.query.get('limit') || 100,
      before: req.query.get('before'),
      // 会话详情按时间线展示，助手消息要带上这次运行的事件
      withEvents: true,
    })
    if (!out) throw notFound(`会话不存在：${req.params.key}`)
    return out
  },
}
