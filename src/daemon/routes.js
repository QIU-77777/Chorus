/**
 * 路由表：契约 docs/product/contract.md §5 的机器可读版本。
 * test/product/routes.test.mjs 会把这张表与契约里的端点表逐行比对，两边必须一致。
 *
 * auth：
 *   'session'  需要有效的会话 Cookie（默认）
 *   'public'   无需认证（/healthz、本机登录链接申请与令牌换取入口）
 *   'state'    浏览器从第三方（GitHub）重定向回来时 SameSite=Strict 的 Cookie 不会带上，
 *              改由处理函数用 flow 的一次性 state 校验
 *
 * owner：T0 由本目录（src/daemon/handlers-core.js）实现；其余任务各自实现
 * 对应模块 routes.js 里同名的 `METHOD PATH` 键。模块缺键时，服务器回 501 not_implemented。
 */
export const ROUTES = Object.freeze(
  [
    // —— 会话与系统 ——
    ['GET', '/healthz', 'T0', 'public'],
    ['GET', '/auth/exchange', 'T0', 'public'],
    ['POST', '/auth/request', 'T0', 'public'],
    ['POST', '/api/auth/logout', 'T0'],
    ['GET', '/api/session', 'T0'],
    ['GET', '/api/events', 'T0'],
    ['GET', '/api/system', 'T0'],
    ['POST', '/api/system/autostart', 'T0'],
    ['GET', '/api/settings', 'T0'],
    ['PATCH', '/api/settings', 'T0'],
    ['GET', '/api/logs', 'T0'],
    ['GET', '/api/fs/dirs', 'T0'],
    ['GET', '/api/fs/drives', 'T0'],
    ['POST', '/api/secrets/stage', 'T0'],
    // —— flow ——
    ['GET', '/api/flows/:id', 'T0'],
    ['DELETE', '/api/flows/:id', 'T0'],
    ['POST', '/api/flows/:id/recheck', 'T0'],
    ['POST', '/api/flows/:id/input', 'T0'],
    // —— 成员 ——
    ['GET', '/api/members', 'T0'],
    ['POST', '/api/members', 'T0'],
    ['GET', '/api/members/:id', 'T0'],
    ['PATCH', '/api/members/:id', 'T0'],
    ['DELETE', '/api/members/:id', 'T0'],
    ['POST', '/api/members/:id/start', 'T0'],
    ['POST', '/api/members/:id/stop', 'T0'],
    ['POST', '/api/members/:id/restart', 'T0'],
    ['GET', '/api/members/:id/status', 'T0'],
    ['GET', '/api/members/:id/logs', 'T0'],
    ['GET', '/api/members/:id/group-rules', 'T0'],
    ['PUT', '/api/members/:id/group-rules/:chatId', 'T0'],
    // —— 例行任务 ——
    ['GET', '/api/members/:id/routines', 'T1'],
    ['POST', '/api/members/:id/routines', 'T0'],
    ['GET', '/api/members/:id/routines/:routineId', 'T0'],
    ['PATCH', '/api/members/:id/routines/:routineId', 'T0'],
    ['DELETE', '/api/members/:id/routines/:routineId', 'T0'],
    ['POST', '/api/members/:id/routines/:routineId/run', 'T1'],
    ['POST', '/api/members/:id/routines/:routineId/token', 'T2'],
    ['GET', '/api/members/:id/routines/:routineId/runs', 'T1'],
    ['POST', '/api/routines/trigger', 'T1', 'token'],
    // —— 档案 ——
    ['GET', '/api/members/:id/profile', 'T0'],
    ['PUT', '/api/members/:id/profile', 'T0'],
    // —— 环境 ——
    ['GET', '/api/environments', 'T0'],
    ['POST', '/api/environments', 'T0'],
    ['GET', '/api/environments/:envId', 'T0'],
    ['PATCH', '/api/environments/:envId', 'T0'],
    ['DELETE', '/api/environments/:envId', 'T0'],
    ['POST', '/api/environments/:envId/env', 'T2'],
    ['PUT', '/api/environments/:envId/env/:key', 'T2'],
    ['DELETE', '/api/environments/:envId/env/:key', 'T2'],
    // —— 本地智能体与会话历史 ——
    ['GET', '/api/agents', 'T1'],
    ['POST', '/api/agents/scan', 'T1'],
    ['GET', '/api/agents/:registryId', 'T1'],
    ['GET', '/api/agents/:registryId/install-guide', 'T1'],
    ['GET', '/api/agents/:registryId/models', 'T1'],
    ['POST', '/api/agents/:registryId/login', 'T1'],
    ['GET', '/api/members/:id/sessions', 'T1'],
    ['GET', '/api/members/:id/sessions/:key/messages', 'T1'],
    ['GET', '/api/members/:id/sessions/:key/trace', 'T1'],
    // —— admin 本地对话 ——
    ['POST', '/api/members/:id/admin/messages', 'T1'],
    ['GET', '/api/members/:id/admin/messages', 'T1'],
    ['POST', '/api/members/:id/admin/cards/:cardId/actions', 'T1'],
    // —— 运行记录与用量 ——
    ['GET', '/api/members/:id/runs', 'T1'],
    ['GET', '/api/members/:id/runs/:runId', 'T1'],
    ['GET', '/api/members/:id/runs/:runId/trace', 'T1'],
    ['POST', '/api/members/:id/runs/:runId/cancel', 'T1'],
    ['GET', '/api/members/:id/usage', 'T1'],
    // —— GitHub 身份与环境变量 ——
    ['POST', '/api/members/:id/env', 'T2'],
    ['PUT', '/api/members/:id/env/:key', 'T2'],
    ['DELETE', '/api/members/:id/env/:key', 'T2'],
    ['GET', '/api/members/:id/identity', 'T2'],
    ['POST', '/api/github/app-flows', 'T2'],
    ['GET', '/github/manifest/:flowId', 'T2'],
    ['GET', '/github/callback', 'T2', 'state'],
    ['GET', '/github/installed', 'T2', 'state'],
    ['POST', '/api/github/credentials/verify', 'T2'],
    ['GET', '/api/members/:id/github', 'T2'],
    ['GET', '/api/members/:id/github/installations', 'T2'],
    // —— 飞书 ——
    ['GET', '/api/feishu/requirements', 'T3'],
    ['POST', '/api/feishu/setup-flows', 'T3'],
    ['POST', '/api/feishu/existing-app/verify', 'T3'],
    ['POST', '/api/feishu/permission-checks', 'T3'],
    ['POST', '/api/feishu/lark-cli/ensure', 'T3'],
    ['GET', '/api/members/:id/chats', 'T3'],
    ['GET', '/api/members/:id/chats/:chatId/members', 'T3'],
    ['GET', '/api/members/:id/bot-candidates', 'T3'],
    ['GET', '/api/members/:id/invite', 'T3'],
    // —— 待处理 ——
    ['GET', '/api/inbox', 'T0'],
    ['POST', '/api/inbox/approvals/:requestId', 'T1'],
    ['POST', '/api/inbox/ack', 'T0'],
  ].map(([method, path, owner, auth = 'session']) => Object.freeze({ method, path, owner, auth, key: `${method} ${path}` })),
)

/** 每个 owner 对应的模块键（ctx.modules 上的属性名） */
export const OWNER_MODULE = Object.freeze({ T1: 'agent', T2: 'identity', T3: 'feishuHub' })

/** 把 `/api/members/:id/logs` 编译成匹配器 */
export function compileRoute(route) {
  const names = []
  const src = route.path
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        names.push(seg.slice(1))
        return '([^/]+)'
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return { route, re: new RegExp(`^${src}$`), names }
}

/** @returns {{route:object, params:Record<string,string>}|{methodNotAllowed:true}|null} */
export function matchRoute(compiled, method, pathname) {
  let pathMatched = false
  for (const c of compiled) {
    const m = c.re.exec(pathname)
    if (!m) continue
    pathMatched = true
    if (c.route.method !== method) continue
    const params = {}
    c.names.forEach((n, i) => {
      try {
        params[n] = decodeURIComponent(m[i + 1])
      } catch {
        params[n] = m[i + 1]
      }
    })
    return { route: c.route, params }
  }
  return pathMatched ? { methodNotAllowed: true } : null
}
