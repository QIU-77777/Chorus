/**
 * T1 模块：ACP 本地智能体。契约见 docs/product/contract.md §6.1。
 *
 * @typedef {import('../daemon/context.js').DaemonContext} DaemonContext
 */
import { mkdirSync } from 'node:fs'
import { ApiError } from '../daemon/api-error.js'
import { Bridge } from '../handler.js'
import { Store } from '../store.js'
import { AcpBackend } from './backend.js'
import { acpCapabilities, buildBridgeConfig } from './bridge-config.js'
import { AgentCatalog } from './catalog.js'
import { prefetchIcons } from './icons.js'
import { createAcpDriver } from './driver.js'
import { createHostToolsServer, hostToolsEnabled } from './host-tools.js'
import { RegistryStore } from './registry.js'
import { routes } from './routes.js'
import { SessionIndex } from './sessions.js'

/** 迁移导入时「没有对应本地智能体」的占位 registryId（与 src/migrate/backend-map.json 一致） */
export const UNMAPPED_AGENT = 'unmapped'

/**
 * @param {DaemonContext} ctx
 * @param {{registry?:RegistryStore, catalog?:AgentCatalog}} [inject] 测试注入
 * @returns {import('../daemon/context.js').AgentModule & {service:object}}
 */
export function createAgentModule(ctx, inject = {}) {
  const registry = inject.registry || new RegistryStore({ layout: ctx.layout, settings: ctx.settings, logger: ctx.logger })
  const catalog = inject.catalog || new AgentCatalog({ registry, platform: ctx.platform, layout: ctx.layout, events: ctx.events, logger: ctx.logger })
  const hostTools = createHostToolsServer({ logger: ctx.logger })
  /** 成员 id → 运行中的桥接 {store, sessions, backend, bridge} */
  const lives = new Map()

  const service = { registry, catalog, hostTools, liveOf: (id) => lives.get(id) || null }

  return {
    routes,
    service,

    /**
     * 守护进程启动后：后台刷新注册表并扫描本机智能体（决策 5），不阻塞启动。
     * 环境变量 OCB_AGENT_AUTOSCAN=0 关闭启动时的自动扫描（离线测试用，避免联网与启动真实智能体）。
     */
    async start() {
      await hostTools.start().catch((err) => ctx.logger.warn(`宿主工具服务启动失败: ${err.message}`))
      if (process.env.OCB_AGENT_AUTOSCAN === '0') return
      registry
        .refresh()
        .catch(() => {})
        .then(() => {
          // 图标在启动时就后台补齐，用户打开页面时头像已是品牌图标，不用等第二次刷新
          prefetchIcons(ctx.layout, registry.agents(), { logger: ctx.logger, concurrency: 6 })
          return catalog.scan()
        })
        .catch((err) => ctx.logger.warn(`启动扫描本地智能体失败: ${err.message}`))
    },

    async stop() {
      for (const live of lives.values()) await live.stop?.().catch(() => {})
      lives.clear()
      await hostTools.stop()
    },

    /** @returns {import('./driver.js').AgentDriver} */
    createDriver(member) {
      // 迁移导入的成员在旧后端没有对应的 ACP 智能体时以 'unmapped' 占位，必须由用户在页面上选择后才能启动
      if (member.agent.registryId === UNMAPPED_AGENT) {
        throw new ApiError(409, 'agent_unmapped', '这个成员还没有选择本地智能体，请在成员详情里选择后再启动', { owner: 'T1' })
      }
      const hostToken = () => lives.get(member.id)?.hostToken
      return createAcpDriver({
        registryId: member.agent.registryId,
        resolveLaunch: () => catalog.launchOf(member.agent.registryId),
        probeCwd: catalog.probeCwd,
        platform: ctx.platform,
        logger: ctx.logger,
        clientVersion: ctx.version,
        mcpServersFor: (caps) => {
          const token = hostToken()
          return hostToolsEnabled() && token ? hostTools.mcpServersFor(token, caps) : []
        },
      })
    },

    /** 把 Bridge 编排接到 driver 与 hub 上，返回交给 FeishuHub.connect 的回调 */
    async createBridge({ member, driver, transport }) {
      const id = member.id
      mkdirSync(ctx.layout.memberDir(id), { recursive: true })
      const getMember = () => ctx.members.get(id)
      const store = new Store(ctx.layout.memberStateJson(id))
      const sessions = new SessionIndex(ctx.layout.memberSessionsDir(id))
      const entry = registry.get(member.agent.registryId)
      const label = entry?.name || member.agent.registryId
      const host = { transport, store, askHuman: null }
      const registered = hostTools.register(host)
      const backend = new AcpBackend({
        driver,
        sessions,
        defaultDirectory: member.agent.cwd,
        registryId: member.agent.registryId,
        label,
        getModel: () => getMember()?.agent?.model || null,
        getPermissions: () => getMember()?.permissions || null,
        host,
        logger: memberLogger(ctx, id),
      })
      const bridge = new Bridge({
        oc: backend,
        store,
        config: buildBridgeConfig(getMember),
        transport,
        capabilities: acpCapabilities(label),
        logger: memberLogger(ctx, id),
      })
      bridge.attachHostTools()
      await bridge.start()
      const live = {
        store,
        sessions,
        backend,
        bridge,
        hostToken: registered.token,
        async stop() {
          bridge.stop()
          store.close()
          await backend.close()
          registered.release()
          lives.delete(id)
        },
      }
      lives.set(id, live)
      return {
        handlers: {
          onMessage: (msg) => bridge.onMessage(msg),
          onCardAction: (c) => bridge.onCardAction(c),
        },
        stop: () => live.stop(),
      }
    },

    /** 目录快照（供 T3 的成员创建向导等读取）；首次调用若还没扫描过会等待扫描完成 */
    async catalog() {
      if (!catalog.scannedAt) await catalog.scan()
      return catalog.list()
    },
  }
}

/** 成员日志：带成员 id 前缀写进守护进程日志 */
function memberLogger(ctx, id) {
  const p = (fn) => (...a) => ctx.logger[fn](`[${id}]`, ...a)
  return { info: p('info'), warn: p('warn'), error: p('error'), debug: p('debug'), log: p('info') }
}
