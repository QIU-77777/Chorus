/**
 * 把守护进程的运行状态（stopped/starting/running/stopping/error）映射为页面状态。
 *
 * deriveStatus 按契约 docs/product/contract.md §5.3 归类：运行中、需登录、需配置、已停止、出错
 * （另有启动中、停止中两个过渡态）。错误码对照表来自契约的「错误码与页面状态」表；
 * test/product/status-map.test.mjs 逐行比对下面的 STATUS_BY_CODE 与那张表。表里没有的码一律按「出错」展示。
 *
 * botStatus 在此之上把「运行中」细分成 Bot 页的三态：工作中、空闲、等待处理（docs/product/bot-admin.md §6.1）。
 */

/** error.code → [展示状态, 去处]；去处是 Bot 页里引导用户修复的标签页（login 表示本地智能体登录） */
export const STATUS_BY_CODE = Object.freeze({
  auth_required: ['needsLogin', 'login'],
  agent_unmapped: ['needsConfig', 'profile'],
  agent_not_installed: ['needsConfig', 'profile'],
  invalid_member: ['needsConfig', 'environment'],
  // 档案里的 {{env.KEY}} 找不到变量 / 引用的环境被删：都在配置里补，运行时起不来
  mcp_env_missing: ['needsConfig', 'profile'],
  env_not_found: ['needsConfig', 'environment'],
  secret_missing: ['needsConfig', 'account'],
  bot_identity_unknown: ['needsConfig', 'account'],
  bot_disabled: ['needsConfig', 'account'],
  invalid_credentials: ['needsConfig', 'account'],
  github_not_installed: ['needsConfig', 'account'],
  github_not_app: ['needsConfig', 'account'],
  github_app_incomplete: ['needsConfig', 'account'],
  github_error: ['needsConfig', 'account'],
  installation_not_found: ['needsConfig', 'account'],
  invalid_private_key: ['needsConfig', 'account'],
  start_failed: ['error', null],
  agent_start_failed: ['error', null],
  passthrough_unreadable: ['error', null],
  github_unreachable: ['error', null],
  ws_start_failed: ['error', null],
  ws_error: ['error', null],
  network_error: ['error', null],
  feishu_bad_response: ['error', null],
  feishu_api_error: ['error', null],
  timeout: ['error', null],
  member_not_found: ['error', null],
  internal_error: ['error', null],
})

/** 还没有选择本地智能体时的占位 registryId（与 src/agent/index.js 的 UNMAPPED_AGENT 一致） */
export const UNMAPPED_AGENT = 'unmapped'

const classify = (err) => {
  const hit = STATUS_BY_CODE[String(err?.code || '')]
  return hit ? { key: hit[0], error: err, fix: hit[1] } : { key: 'error', error: err, fix: null }
}

/** Bot 当前使用的本地智能体：MemberView 的便捷字段 agent.registryId */
export const registryOf = (member) => member?.agent?.registryId || null

export function deriveStatus(member, status, agent) {
  const st = status || member?.status
  const state = st?.state || 'stopped'
  if (state === 'starting') return { key: 'starting', pulse: true }
  if (state === 'stopping') return { key: 'stopping', pulse: true }
  if (state === 'error') return classify(st?.error)
  if (state === 'running') {
    const feishuConnected = member?.channels ? member.channels.feishu === true : !!member?.feishu
    const f = st?.feishu
    if (feishuConnected && f && f.connected === false && f.state === 'error') return classify(f.error || { message: '' })
    if (feishuConnected && f && f.connected === false) return { key: 'starting', pulse: true }
    return { key: 'running' }
  }
  // 已停止：还没有选择本地智能体，或本地智能体未登录，都提示先处理
  if (registryOf(member) === UNMAPPED_AGENT) {
    return { key: 'needsConfig', error: { code: 'agent_unmapped', message: '' }, fix: 'profile' }
  }
  if (agent && agent.state === 'needs_login') return { key: 'needsLogin', fix: 'login' }
  return { key: 'stopped' }
}

/** 运行计数：SSE member.status 带最新值，没有时用 MemberView 上的 */
export function runCounts(member) {
  const st = member?.status || {}
  const pick = (k) => Number(st[k] ?? member?.[k] ?? 0) || 0
  return { activeRuns: pick('activeRuns'), queuedRuns: pick('queuedRuns'), pendingApprovals: pick('pendingApprovals') }
}

/**
 * Bot 的七态：工作中、空闲、等待处理、需登录、需配置、已停止、出错（另有启动中、停止中）。
 * 运行中再按运行态细分：有待批准 → 等待处理；有在跑的任务 → 工作中；否则空闲。
 */
export function botStatus(member, status, agent) {
  const s = deriveStatus(member, status, agent)
  if (s.key !== 'running') return s
  const c = runCounts(status ? { ...member, status } : member)
  if (c.pendingApprovals > 0) return { ...s, key: 'pending' }
  if (c.activeRuns > 0) return { ...s, key: 'working', pulse: true }
  return { ...s, key: 'idle' }
}

/** 进程在跑（含启动中），用来决定按钮是「停止」还是「启动」 */
export const isActive = (s) => ['running', 'starting', 'working', 'idle', 'pending'].includes(s)
