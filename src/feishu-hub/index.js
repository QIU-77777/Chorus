/**
 * T3 模块：飞书层。契约见 docs/product/contract.md §6.3。
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { NotImplementedError } from '../daemon/api-error.js'
import { routes } from './routes.js'

/**
 * @param {DaemonContext} ctx
 * @returns {import('../daemon/context.js').FeishuHubModule}
 */
export function createFeishuHubModule(ctx) {
  void ctx
  const na = (what) => () => {
    throw new NotImplementedError('T3', what)
  }
  return {
    routes,
    /** @type {import('./hub.js').FeishuHub} */
    hub: {
      connect: async () => na('FeishuHub.connect')(),
      disconnect: async () => {},
      transport: na('FeishuHub.transport'),
      status: () => ({ connected: false, state: 'disconnected', error: null }),
      listChats: async () => na('FeishuHub.listChats')(),
      listChatMembers: async () => na('FeishuHub.listChatMembers')(),
    },
    async start() {},
    async stop() {},
  }
}
