/**
 * T3 路由：飞书向导、群与人员选择器数据源。键与 docs/product/contract.md §5.2 完全一致。
 */
import { ApiError, reply } from '../daemon/api-error.js'
import { requirementsView, botChatLink } from './requirements.js'

const str = (v) => (typeof v === 'string' ? v.trim() : '')

function checkDomain(v) {
  if (v === undefined || v === null || v === 'feishu' || v === 'lark') return v ?? 'feishu'
  throw new ApiError(400, 'invalid_request', "domain 只能是 'feishu' 或 'lark'", { field: 'domain' })
}

function requireAppId(v) {
  const appId = str(v)
  if (!appId || /\s/.test(appId)) throw new ApiError(400, 'invalid_request', 'appId 必填且不能含空白', { field: 'appId' })
  return appId
}

/**
 * @param {import('./setup-flows.js').createSetupFlows extends (...a:any)=>infer R ? R : never} flows
 */
export function createRoutes(flows) {
  const hubOf = (ctx) => ctx.modules.feishuHub.hub

  function runningMember(ctx, id) {
    const m = ctx.members.require(id)
    if (!ctx.supervisor.isRunning(id)) throw new ApiError(409, 'member_not_running', '成员没有在运行，请先启动成员')
    return m
  }

  return {
    'GET /api/feishu/requirements': () => requirementsView(),

    'POST /api/feishu/setup-flows': (req) => {
      const body = req.body || {}
      return reply(202, flows.startSetup({ domain: checkDomain(body.domain), name: str(body.name) || undefined }))
    },

    'POST /api/feishu/existing-app/verify': (req) => {
      const body = req.body || {}
      const appId = requireAppId(body.appId)
      const appSecret = typeof body.appSecret === 'string' ? body.appSecret.trim() : ''
      const appSecretRef = str(body.appSecretRef)
      if (Boolean(appSecret) === Boolean(appSecretRef)) {
        throw new ApiError(400, 'invalid_request', 'appSecret 与 appSecretRef 必须二选一', { field: 'appSecret' })
      }
      if (appSecretRef) flows.assertUsableRef(appSecretRef)
      return reply(202, flows.startExistingApp({ appId, appSecret: appSecret || undefined, appSecretRef: appSecretRef || undefined, domain: checkDomain(body.domain) }))
    },

    'POST /api/feishu/permission-checks': (req, ctx) => {
      const body = req.body || {}
      if (body.memberId) {
        const m = ctx.members.require(str(body.memberId))
        if (!m.feishu) throw new ApiError(409, 'feishu_not_connected', '这个 Bot 没有配置飞书连接')
        return reply(202, flows.startPermissionCheck({ appId: m.feishu.appId, appSecretRef: m.feishu.appSecretRef, domain: m.feishu.domain }))
      }
      const appSecretRef = str(body.appSecretRef)
      if (!appSecretRef) throw new ApiError(400, 'invalid_request', '需要 appSecretRef 或 memberId', { field: 'appSecretRef' })
      flows.assertUsableRef(appSecretRef)
      return reply(202, flows.startPermissionCheck({ appId: requireAppId(body.appId), appSecretRef, domain: checkDomain(body.domain) }))
    },

    'POST /api/feishu/lark-cli/ensure': () => reply(202, flows.startEnsureCli()),

    'GET /api/members/:id/chats': async (req, ctx) => {
      const m = runningMember(ctx, req.params.id)
      if (!m.feishu) return { chats: [] }
      // 每一项带本群当前的默认接手人（取自群 Pin，§10.7），界面上只读展示
      return { chats: await hubOf(ctx).listChatsWithHandoff(req.params.id) }
    },

    'GET /api/members/:id/chats/:chatId/members': async (req, ctx) => {
      const m = runningMember(ctx, req.params.id)
      if (!m.feishu) throw new ApiError(409, 'feishu_not_connected', '这个 Bot 没有配置飞书连接')
      // 用户与智体分桶：用户按 open_id 进名单，智体按 app_id 进黑名单
      return hubOf(ctx).listChatMembers(req.params.id, req.params.chatId)
    },

    'GET /api/members/:id/bot-candidates': (req, ctx) => {
      const m = ctx.members.require(req.params.id)
      return { bots: hubOf(ctx).botCandidates(m.id) }
    },

    'GET /api/members/:id/invite': (req, ctx) => {
      const m = ctx.members.require(req.params.id)
      if (!m.feishu) throw new ApiError(409, 'feishu_not_connected', '这个 Bot 没有配置飞书连接')
      const botName = m.feishu.botName || m.name
      return {
        botName,
        appId: m.feishu.appId,
        steps: [
          '在飞书里打开要使用的群聊；还没有群就先新建一个',
          '点击群右上角的「设置」，进入「群机器人」，选择「添加机器人」',
          `搜索「${botName}」，点击添加`,
          `回到群里，@${botName} 发一条消息试试`,
        ],
        // 打开与机器人的私聊；从这里点机器人头像也能找到「添加到群」入口
        deepLink: botChatLink(m.feishu.appId, m.feishu.domain),
        qr: null,
      }
    },
  }
}
