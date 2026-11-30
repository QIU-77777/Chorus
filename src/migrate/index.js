/**
 * T5 模块：旧实例迁移。契约见 docs/product/contract.md §5.9。
 * 只读旧目录；卸载旧服务只在用户点击时执行。
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { createMigrator } from './migrator.js'
import { routes } from './routes.js'

/**
 * @param {DaemonContext} ctx
 * @param {Parameters<typeof createMigrator>[1]} [opts] 测试注入：旧目录根、LaunchAgents 目录、命令执行器
 * @returns {import('../daemon/context.js').MigrateModule & {service: ReturnType<typeof createMigrator>}}
 */
export function createMigrateModule(ctx, opts = {}) {
  const service = createMigrator(ctx, opts)
  return { routes, service, async start() {}, async stop() {} }
}
