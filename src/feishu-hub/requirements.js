/**
 * 飞书应用所需的权限、事件与回调清单，以及对应的开放平台链接。
 * 清单是纯数据：向导、权限检测、「复制权限清单」都读这一份，改清单只改这里。
 */

/** required:false 的权限缺失时不阻塞任务执行，但向导权限步骤会列出所缺项与用途，需用户确认「仍然继续」才跳过 */
export const SCOPES = [
  { scope: 'im:message', reason: '收发消息、更新卡片', required: true },
  { scope: 'im:message:send_as_bot', reason: '以机器人身份发消息', required: true },
  { scope: 'im:message.p2p_msg:readonly', reason: '读取私聊消息', required: true },
  { scope: 'im:message.group_at_msg:readonly', reason: '读取群里 @ 机器人的消息', required: true },
  { scope: 'im:message.group_at_msg.include_bot:readonly', reason: '读取群里其他机器人 @ 当前机器人的消息', required: true },
  { scope: 'im:chat:readonly', reason: '读取机器人所在的群与群名', required: true },
  { scope: 'im:chat.members:read', reason: '读取群成员，用于选择谁能使唤成员', required: true },
  { scope: 'im:message.reactions:read', reason: '恢复和清理任务表情', required: true },
  { scope: 'im:message.reactions:write_only', reason: '添加和删除任务表情', required: true },
  { scope: 'im:message.group_msg', reason: '补充话题近况、未 @ 时接手', required: false },
  { scope: 'im:message:readonly', reason: '拉取话题历史消息', required: false },
  { scope: 'im:message.pins:read', reason: '读取 Pin 指定的默认接手人', required: false },
]

export const EVENTS = [
  { event: 'im.message.receive_v1', reason: '接收私聊与群消息' },
]

export const CALLBACKS = [
  { callback: 'card.action.trigger', reason: '卡片按钮点击（权限确认、翻页、中止等）' },
]

/** 控制台里订阅方式必须是长连接 */
export const SUBSCRIPTION_MODE = '使用长连接接收事件与回调'

const OPEN_BASE = { feishu: 'https://open.feishu.cn', lark: 'https://open.larksuite.com' }
const ACCOUNTS_BASE = { feishu: 'https://accounts.feishu.cn', lark: 'https://accounts.larksuite.com' }
const APPLINK_BASE = { feishu: 'https://applink.feishu.cn', lark: 'https://applink.larksuite.com' }

export const normDomain = (d) => (d === 'lark' ? 'lark' : 'feishu')
export const openBase = (d) => OPEN_BASE[normDomain(d)]
export const accountsBase = (d) => ACCOUNTS_BASE[normDomain(d)]

/** 应用在开放平台里的直达链接 */
export function consoleUrls(appId, domain) {
  const base = `${openBase(domain)}/app/${encodeURIComponent(appId)}`
  return { app: base, permissions: `${base}/auth`, events: `${base}/event`, bot: `${base}/capability/bot` }
}

/** 与机器人私聊的 applink；用户可从会话进入群设置添加机器人 */
export function botChatLink(appId, domain) {
  return `${APPLINK_BASE[normDomain(domain)]}/client/bot/open?appId=${encodeURIComponent(appId)}`
}

/**
 * 开放平台「权限管理 → 批量导入」接受的 JSON。events 一并写成注释行放在文本后面，
 * 整段可直接复制：JSON 部分粘进权限导入框，后面的事件清单按文字在事件页添加。
 */
export function permissionImportJson(scopes = SCOPES) {
  return JSON.stringify({ scopes: { tenant: scopes.map((s) => s.scope), user: [] } }, null, 2)
}

/**
 * @param {{scopes?:string[]|null, events?:boolean}} only 只列缺失项；省略则列全部
 */
export function buildCopyText(only = {}) {
  const scopes = only.scopes ? SCOPES.filter((s) => only.scopes.includes(s.scope)) : SCOPES
  const lines = []
  if (scopes.length) {
    lines.push('【权限管理 → 批量导入权限】', permissionImportJson(scopes), '')
  }
  if (only.events !== false) {
    lines.push(
      `【事件与回调 → 订阅方式】${SUBSCRIPTION_MODE}`,
      `【事件配置 → 添加事件】${EVENTS.map((e) => e.event).join('、')}`,
      `【回调配置 → 添加回调】${CALLBACKS.map((c) => c.callback).join('、')}`,
    )
  }
  return lines.join('\n').trim()
}

/** 扫码创建时预填到飞书确认页的增量权限、事件与回调。 */
export function registrationAddons() {
  return {
    scopes: { tenant: SCOPES.map((s) => s.scope), user: [] },
    events: { items: { tenant: EVENTS.map((e) => e.event), user: [] } },
    callbacks: { items: CALLBACKS.map((c) => c.callback) },
  }
}

/** GET /api/feishu/requirements 的响应体 */
export function requirementsView() {
  return {
    scopes: SCOPES.map(({ scope, reason, required }) => ({ scope, reason, required })),
    events: EVENTS,
    callbacks: CALLBACKS,
    subscriptionMode: SUBSCRIPTION_MODE,
    copyText: buildCopyText(),
  }
}
