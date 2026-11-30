/**
 * T5 模块：旧实例迁移。契约见 docs/product/contract.md §6.4。
 * 只读旧目录；卸载旧服务只在用户点击时执行。
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { routes } from './routes.js'

/** @param {DaemonContext} ctx @returns {import('../daemon/context.js').MigrateModule} */
export function createMigrateModule(ctx) {
  void ctx
  return { routes, async start() {}, async stop() {} }
}
