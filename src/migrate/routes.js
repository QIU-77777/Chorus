/** T5 路由：旧实例探测、预览、导入、记录与旧服务卸载与恢复。键与 src/daemon/routes.js 一致（契约 §5.9）。 */
import { badRequest, reply } from '../daemon/api-error.js'
import { INSTANCE_NAME_RE } from './common.js'

const svc = (ctx) => ctx.modules.migrate.service

function namesOf(body) {
  const names = body?.names
  if (!Array.isArray(names) || !names.length || names.length > 50 || names.some((n) => typeof n !== 'string' || !INSTANCE_NAME_RE.test(n))) {
    throw badRequest('invalid_request', 'names 必须是旧版成员名称的非空数组')
  }
  return [...new Set(names)]
}

export const routes = {
  'GET /api/migrate/instances': async (_req, ctx) => ({ instances: await svc(ctx).listInstances() }),

  'POST /api/migrate/preview': async (req, ctx) => svc(ctx).preview(namesOf(req.body)),

  'POST /api/migrate/import': async (req, ctx) => {
    const names = namesOf(req.body)
    const start = req.body.start !== false
    const flow = ctx.flows.start({
      kind: 'migrate.import',
      owner: 'T5',
      params: { names, start },
      async run(h) {
        h.update({ state: 'running', step: 'import', data: { total: names.length, done: 0, current: null } })
        const result = await svc(ctx).importMany(names, {
          start,
          signal: h.signal,
          onProgress: (p) => h.update({ data: p }),
        })
        h.update({ data: { done: names.length, current: null } })
        h.succeed(result)
      },
    })
    return reply(202, flow)
  },

  'GET /api/migrate/imports': async (_req, ctx) => svc(ctx).listImports(),

  /** 仅由用户在页面点击触发 */
  'POST /api/migrate/instances/:name/uninstall-service': async (req, ctx) => svc(ctx).uninstallService(req.params.name),

  /** 把之前卸载（已备份）的旧服务放回原位并按原状态重新加载；同样只由用户点击触发 */
  'POST /api/migrate/instances/:name/restore-service': async (req, ctx) => svc(ctx).restoreService(req.params.name),
}
