/**
 * 把守护进程的运行状态（stopped/starting/running/stopping/error）映射为成员墙上的五种展示状态：
 * 运行中、需登录、需配置、已停止、出错（另有启动中、停止中两个过渡态）。
 *
 * 契约没有规定 error.code 的取值，这里按常见错误码分类，认不出的一律按「出错」展示并给出原始说明。
 */
const LOGIN_CODES = /(^|_)(auth|login|unauthor|unauthenticated|not_logged)/i
const CONFIG_CODES = /(secret_missing|missing|config|invalid_member|cwd|permission|scope|not_found_dir|credential)/i

export function deriveStatus(member, status, agent) {
  const st = status || member?.status
  const state = st?.state || 'stopped'
  const err = st?.error
  if (state === 'starting') return { key: 'starting', pulse: true }
  if (state === 'stopping') return { key: 'stopping', pulse: true }
  if (state === 'error') {
    const code = String(err?.code || '')
    // GitHub 身份的问题（令牌失效、未安装等）属于配置，而不是智能体登录
    if (/^github_/.test(code)) return { key: 'needsConfig', error: err }
    if (LOGIN_CODES.test(code)) return { key: 'needsLogin', error: err }
    if (CONFIG_CODES.test(code)) return { key: 'needsConfig', error: err }
    return { key: 'error', error: err }
  }
  if (state === 'running') {
    const f = st?.feishu
    if (f && f.connected === false && f.state === 'error') return { key: 'error', error: f.error || { message: '' } }
    if (f && f.connected === false) return { key: 'starting', pulse: true }
    return { key: 'running' }
  }
  // 已停止的成员，若本地智能体未登录，提示先登录
  if (agent && agent.state === 'needs_login') return { key: 'needsLogin' }
  return { key: 'stopped' }
}

export const isActive = (s) => s === 'running' || s === 'starting'
