/**
 * T3 模块：飞书层。契约见 docs/product/contract.md §5.8 与 §6.3。
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { createFeishuHub } from './hub.js'
import { createSetupFlows } from './setup-flows.js'
import { createRoutes } from './routes.js'

/**
 * @param {DaemonContext} ctx
 * @param {object} [deps] 测试注入：fetch、exec、clientFactory、wsFactory、permissionPollMs 等
 * @returns {import('../daemon/context.js').FeishuHubModule}
 */
export function createFeishuHubModule(ctx, deps = {}) {
  const hub = createFeishuHub(ctx, deps)
  const flows = createSetupFlows(ctx, deps)
  return {
    routes: createRoutes(flows),
    hub,
    flows,
    async start() {},
    async stop() {
      for (const m of ctx.members.list()) await hub.disconnect(m.id).catch(() => {})
    },
  }
}
