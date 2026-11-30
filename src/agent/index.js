/**
 * T1 模块：ACP 本地智能体。契约见 docs/product/contract.md §6.1。
 * T1 在本目录内实现；除本目录与删除旧后端外，不要改其他任务的目录。
 *
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { NotImplementedError } from '../daemon/api-error.js'
import { routes } from './routes.js'

/**
 * @param {DaemonContext} ctx
 * @returns {import('../daemon/context.js').AgentModule}
 */
export function createAgentModule(ctx) {
  void ctx
  return {
    routes,
    /** 守护进程启动时调用：扫描本机已装智能体（决策 5）。占位实现不做任何事 */
    async start() {},
    async stop() {},
    /** @returns {import('./driver.js').AgentDriver} */
    createDriver(member) {
      void member
      throw new NotImplementedError('T1', 'AgentDriver')
    },
    /** 把 Bridge 编排接到 driver 与 hub 上，返回交给 FeishuHub.connect 的回调 */
    createBridge(opts) {
      void opts
      throw new NotImplementedError('T1', 'Bridge')
    },
    /** 守护进程内的成员本地智能体探测结果缓存（供 T3 的成员创建向导等读取） */
    async catalog() {
      throw new NotImplementedError('T1', 'AgentCatalog')
    },
  }
}
