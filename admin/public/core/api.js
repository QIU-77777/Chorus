/**
 * 守护进程 HTTP API 的唯一出口（契约：docs/product/contract.md §5）。
 * 页面里的所有请求都经过这里：统一错误形状、统一认证失效处理、统一模拟层切换。
 *
 * 模拟层：地址带 ?mock=1（或 mock=empty）时，请求与事件改走 mock/mock-server.js，
 * 用于在后端未就绪时开发与截图。正式环境不加载模拟层。
 */
const params = new URLSearchParams(location.search)
const mockMode = params.get('mock') ?? sessionStorage.getItem('ocb.mock')
if (params.get('mock') != null) sessionStorage.setItem('ocb.mock', params.get('mock'))

export const isMock = !!mockMode && mockMode !== '0'
export const mock = isMock ? await import('../mock/mock-server.js').then((m) => m.createMock({ scenario: mockMode, params })) : null

export class ApiError extends Error {
  constructor(status, code, message, data = {}) {
    super(message || code)
    this.status = status
    this.code = code
    this.data = data
  }
  get notReady() {
    return this.status === 501 || this.code === 'not_implemented'
  }
}

const unauthorizedHandlers = new Set()
export const onUnauthorized = (fn) => {
  unauthorizedHandlers.add(fn)
  return () => unauthorizedHandlers.delete(fn)
}

async function realRequest(method, path, body) {
  let res
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError(0, 'network', '无法连接到本机的守护进程')
  }
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, json }
}

export async function request(method, path, body) {
  const { status, json } = isMock ? await mock.request(method, path, body) : await realRequest(method, path, body)
  if (status >= 200 && status < 300) return json
  const err = new ApiError(status, json?.error || `http_${status}`, json?.message, json || {})
  if (status === 401) for (const fn of unauthorizedHandlers) fn(err)
  throw err
}

const qs = (o = {}) => {
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v != null && v !== '') u.set(k, v)
  const s = u.toString()
  return s ? `?${s}` : ''
}
const enc = encodeURIComponent
const get = (p, q) => request('GET', p + qs(q))
const post = (p, b) => request('POST', p, b ?? {})
const patch = (p, b) => request('PATCH', p, b)
const put = (p, b) => request('PUT', p, b)
const del = (p) => request('DELETE', p)

export const api = {
  // 会话与系统
  session: () => get('/api/session'),
  logout: () => post('/api/auth/logout'),
  system: () => get('/api/system'),
  setAutostart: (enabled, dryRun = false) => post('/api/system/autostart', { enabled, dryRun }),
  settings: () => get('/api/settings'),
  patchSettings: (p) => patch('/api/settings', p),
  daemonLogs: (lines = 200) => get('/api/logs', { lines }),
  dirs: (path, hidden) => get('/api/fs/dirs', { path, hidden: hidden ? 1 : 0 }),
  stageSecret: (key, value) => post('/api/secrets/stage', { key, value }),

  // flow
  flow: (id) => get(`/api/flows/${enc(id)}`),
  cancelFlow: (id) => del(`/api/flows/${enc(id)}`),
  recheckFlow: (id) => post(`/api/flows/${enc(id)}/recheck`),
  flowInput: (id, body) => post(`/api/flows/${enc(id)}/input`, body),

  // Bot
  members: () => get('/api/members'),
  member: (id) => get(`/api/members/${enc(id)}`),
  createMember: (body) => post('/api/members', body),
  patchMember: (id, p) => patch(`/api/members/${enc(id)}`, p),
  deleteMember: (id) => del(`/api/members/${enc(id)}`),
  startMember: (id) => post(`/api/members/${enc(id)}/start`),
  stopMember: (id) => post(`/api/members/${enc(id)}/stop`),
  restartMember: (id) => post(`/api/members/${enc(id)}/restart`),
  memberStatus: (id) => get(`/api/members/${enc(id)}/status`),
  memberLogs: (id, lines = 200) => get(`/api/members/${enc(id)}/logs`, { lines }),

  // 当前档案
  profile: (id) => get(`/api/members/${enc(id)}/profile`),
  saveProfile: (id, profile) => put(`/api/members/${enc(id)}/profile`, { profile }),

  // 本地对话
  adminMessages: (id) => get(`/api/members/${enc(id)}/admin/messages`),
  sendAdminMessage: (id, text) => post(`/api/members/${enc(id)}/admin/messages`, { text }),
  adminCardAction: (id, cardId, action, value) => post(`/api/members/${enc(id)}/admin/cards/${enc(cardId)}/actions`, { action, value }),

  // 运行记录
  runs: (id, cursor) => get(`/api/members/${enc(id)}/runs`, { limit: 30, cursor }),
  run: (id, runId) => get(`/api/members/${enc(id)}/runs/${enc(runId)}`),
  cancelRun: (id, runId) => post(`/api/members/${enc(id)}/runs/${enc(runId)}/cancel`),
  usage: (id, days = 7) => get(`/api/members/${enc(id)}/usage`, { days }),

  // 待处理
  inbox: () => get('/api/inbox'),
  ackInbox: (itemId) => post('/api/inbox/ack', { itemId }),
  answerApproval: (requestId, decision) => post(`/api/inbox/approvals/${enc(requestId)}`, { decision }),

  // 环境
  environments: () => get('/api/environments'),
  environment: (envId) => get(`/api/environments/${enc(envId)}`),
  createEnvironment: (b) => post('/api/environments', b),
  patchEnvironment: (envId, b) => patch(`/api/environments/${enc(envId)}`, b),
  deleteEnvironment: (envId) => del(`/api/environments/${enc(envId)}`),
  addEnvValue: (envId, b) => post(`/api/environments/${enc(envId)}/env`, b),
  updateEnvValue: (envId, key, b) => put(`/api/environments/${enc(envId)}/env/${enc(key)}`, b),
  deleteEnvValue: (envId, key) => del(`/api/environments/${enc(envId)}/env/${enc(key)}`),

  // 本地智能体与会话
  agents: () => get('/api/agents'),
  scanAgents: () => post('/api/agents/scan'),
  agentModels: (rid) => get(`/api/agents/${enc(rid)}/models`),
  agentInstallGuide: (rid) => get(`/api/agents/${enc(rid)}/install-guide`),
  agentLogin: (rid, methodId) => post(`/api/agents/${enc(rid)}/login`, methodId ? { methodId } : {}),
  sessions: (id, cursor) => get(`/api/members/${enc(id)}/sessions`, { limit: 50, cursor }),
  sessionMessages: (id, key, before) => get(`/api/members/${enc(id)}/sessions/${enc(key)}/messages`, { limit: 100, before }),

  // 身份
  addEnv: (id, b) => post(`/api/members/${enc(id)}/env`, b),
  updateEnv: (id, key, b) => put(`/api/members/${enc(id)}/env/${enc(key)}`, b),
  deleteEnv: (id, key) => del(`/api/members/${enc(id)}/env/${enc(key)}`),
  createGithubAppFlow: (b) => post('/api/github/app-flows', b),
  verifyGithub: (b) => post('/api/github/credentials/verify', b),
  memberGithub: (id) => get(`/api/members/${enc(id)}/github`),
  memberGithubInstallations: (id) => get(`/api/members/${enc(id)}/github/installations`),

  // 飞书
  feishuRequirements: () => get('/api/feishu/requirements'),
  createFeishuSetupFlow: (b) => post('/api/feishu/setup-flows', b),
  verifyFeishuApp: (b) => post('/api/feishu/existing-app/verify', b),
  feishuPermissionCheck: (b) => post('/api/feishu/permission-checks', b),
  memberChats: (id) => get(`/api/members/${enc(id)}/chats`),
  chatMembers: (id, chatId) => get(`/api/members/${enc(id)}/chats/${enc(chatId)}/members`),
  botCandidates: (id) => get(`/api/members/${enc(id)}/bot-candidates`),
  memberInvite: (id) => get(`/api/members/${enc(id)}/invite`),
  memberGroupRules: (id) => get(`/api/members/${enc(id)}/group-rules`),
  putGroupRule: (id, chatId, text) => put(`/api/members/${enc(id)}/group-rules/${enc(chatId)}`, { text }),
}
