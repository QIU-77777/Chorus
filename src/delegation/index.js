import { DelegationStore } from './store.js'
import { DelegationManager } from './manager.js'

export function createDelegationModule(ctx, inject = {}) {
  const store = inject.store || new DelegationStore({ file: inject.file || ctx.layout.delegationsJson, now: inject.now })
  const service = inject.service || new DelegationManager({
    store,
    getLive: (id) => ctx.modules?.agent?.service?.liveOf?.(id) || null,
    now: inject.now,
    returnWindowMs: inject.returnWindowMs,
    retryMs: inject.retryMs,
    recoveryMs: inject.recoveryMs,
    maxDepth: inject.maxDepth,
    logger: ctx.logger,
  })
  return {
    store,
    service,
    async start() { await service.start() },
    async stop() { await service.stop() },
  }
}

export { DelegationStore, DelegationManager }
