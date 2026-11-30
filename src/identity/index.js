/**
 * T2 模块：身份层。契约见 docs/product/contract.md §6.2。
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { NotImplementedError } from '../daemon/api-error.js'
import { routes } from './routes.js'

/**
 * @param {DaemonContext} ctx
 * @returns {import('../daemon/context.js').IdentityModule}
 */
export function createIdentityModule(ctx) {
  void ctx
  return {
    routes,
    /** @type {import('./identity-env.js').IdentityEnv} */
    identity: {
      async buildEnv(member) {
        void member
        throw new NotImplementedError('T2', 'IdentityEnv.buildEnv')
      },
      async prepareSandbox(member) {
        void member
        throw new NotImplementedError('T2', 'IdentityEnv.prepareSandbox')
      },
      async describe(member) {
        void member
        throw new NotImplementedError('T2', 'IdentityEnv.describe')
      },
      secrets: {
        get: (ref) => ctx.platform.secrets.get(ref),
        set: (ref, value) => ctx.platform.secrets.set(ref, value),
        delete: (ref) => ctx.platform.secrets.delete(ref),
      },
    },
    async start() {},
    async stop() {},
  }
}
