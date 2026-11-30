/**
 * 把守护进程的运行状态（stopped/starting/running/stopping/error）映射为成员墙上的五种展示状态：
 * 运行中、需登录、需配置、已停止、出错（另有启动中、停止中两个过渡态）。
 *
 * 错误码到展示状态的对照来自契约 docs/product/contract.md §5.3 的「错误码与页面状态」表；
 * test/product/status-map.test.mjs 逐行比对下面的 STATUS_BY_CODE 与那张表。表里没有的码一律按「出错」展示。
 */

/** error.code → [展示状态, 去处]；去处是成员详情里引导用户修复的标签页（login 表示本地智能体登录） */
export const STATUS_BY_CODE = Object.freeze({
  auth_required: ['needsLogin', 'login'],
  agent_unmapped: ['needsConfig', 'directory'],
  agent_not_installed: ['needsConfig', 'directory'],
  invalid_member: ['needsConfig', 'directory'],
  secret_missing: ['needsConfig', 'identity'],
  bot_identity_unknown: ['needsConfig', 'identity'],
  bot_disabled: ['needsConfig', 'identity'],
  invalid_credentials: ['needsConfig', 'identity'],
  github_not_installed: ['needsConfig', 'identity'],
  github_not_app: ['needsConfig', 'identity'],
  github_app_incomplete: ['needsConfig', 'identity'],
  github_error: ['needsConfig', 'identity'],
  installation_not_found: ['needsConfig', 'identity'],
  invalid_private_key: ['needsConfig', 'identity'],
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

/** 迁移导入后尚未选择本地智能体的占位 registryId（与 src/migrate/backend-map.json 一致） */
export const UNMAPPED_AGENT = 'unmapped'

const classify = (err) => {
  const hit = STATUS_BY_CODE[String(err?.code || '')]
  return hit ? { key: hit[0], error: err, fix: hit[1] } : { key: 'error', error: err, fix: null }
}

export function deriveStatus(member, status, agent) {
  const st = status || member?.status
  const state = st?.state || 'stopped'
  if (state === 'starting') return { key: 'starting', pulse: true }
  if (state === 'stopping') return { key: 'stopping', pulse: true }
  if (state === 'error') return classify(st?.error)
  if (state === 'running') {
    const f = st?.feishu
    if (f && f.connected === false && f.state === 'error') return classify(f.error || { message: '' })
    if (f && f.connected === false) return { key: 'starting', pulse: true }
    return { key: 'running' }
  }
  // 已停止：迁移导入后还没有选择本地智能体，或本地智能体未登录，都提示先处理
  if (member?.agent?.registryId === UNMAPPED_AGENT) {
    return { key: 'needsConfig', error: { code: 'agent_unmapped', message: '' }, fix: 'directory' }
  }
  if (agent && agent.state === 'needs_login') return { key: 'needsLogin', fix: 'login' }
  return { key: 'stopped' }
}

export const isActive = (s) => s === 'running' || s === 'starting'
