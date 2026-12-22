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
import { createAcpDriver } from './driver.js'
import { readGroupRule } from '../group-rules.js'
import { inboxSnapshot } from '../daemon/handlers-core.js'
import { createRunStore } from '../runs.js'
import { RegistryStore } from './registry.js'
import { routes } from './routes.js'
import { SessionIndex } from './sessions.js'
import { UNMAPPED_AGENT } from '../daemon/member-schema.js'
import { profileHashOf } from '../daemon/profiles.js'
import { ChannelTransport } from '../channels/index.js'
import { TraceStore } from './trace.js'
import { envValue } from '../brand.js'
import { RoutineManager } from '../routines.js'

/** 「还没有选择本地智能体」的占位 registryId：启动时 409 agent_unmapped，提示先在成员详情里选 */
export { UNMAPPED_AGENT }

/**
 * @param {DaemonContext} ctx
 * @param {{registry?:RegistryStore, catalog?:AgentCatalog, driverOptions?:object}} [inject] 测试注入
 * @returns {import('../daemon/context.js').AgentModule & {service:object}}
 */
export function createAgentModule(ctx, inject = {}) {
  const registry = inject.registry || new RegistryStore({ layout: ctx.layout, settings: ctx.settings, logger: ctx.logger })
  const catalog = inject.catalog || new AgentCatalog({ registry, platform: ctx.platform, layout: ctx.layout, events: ctx.events, logger: ctx.logger })
  /** 成员 id → 运行中的桥接 {store, sessions, backend, bridge} */
  const lives = new Map()
  /** 成员 id → 运行表。运行中的成员用桥接自己那份，停止后按需从盘上新建一份只读的 */
  const runStores = new Map()
  const traces = new TraceStore({ membersDir: ctx.layout.membersDir, emit: (type, data) => ctx.events.emit(type, data) })
  let traceSweep = null

  const routines = new RoutineManager({
    layout: ctx.layout, secrets: ctx.platform.secrets,
    getMember: (id) => ctx.members.get(id), members: () => ctx.members.list(),
    liveOf: (id) => lives.get(id), runsOf: (id) => service.runsOf(id), logger: ctx.logger,
  })
  const service = {
    traces,
    routines,
    registry,
    catalog,
    liveOf: (id) => lives.get(id) || null,
    /** 运行表：接口与待办都从这里取，停止的成员也能查运行记录与用量 */
    runsOf(id) {
      const live = lives.get(id)
      if (live?.bridge?.runLog) return live.bridge.runLog
      let store = runStores.get(id)
      if (!store) {
        store = createRunStore({ dir: ctx.layout.memberRunsDir(id), usagePath: ctx.layout.memberUsageJson(id), memberId: id })
        runStores.set(id, store)
      }
      return store
    },
  }

  return {
    routes,
    service,

    /**
     * 守护进程启动后：后台刷新注册表并扫描本机智能体（决策 5），不阻塞启动。
     * 环境变量 CHORUS_AGENT_AUTOSCAN=0 关闭启动时的自动扫描。
     */
    async start() {
      routines.start()
      if (!traceSweep) traceSweep = setInterval(() => traces.sweep(), 60 * 60_000)
      traceSweep.unref?.()
      if (envValue('AGENT_AUTOSCAN') === '0') return
      registry
        .refresh()
        .catch(() => {})
        .then(() => catalog.scan())
        .catch((err) => ctx.logger.warn(`启动扫描本地智能体失败: ${err.message}`))
    },

    async stop() {
      routines.stop()
      if (traceSweep) clearInterval(traceSweep)
      traceSweep = null
      traces.close()
      for (const live of lives.values()) await live.stop?.().catch(() => {})
      lives.clear()
    },

    /** @returns {import('./driver.js').AgentDriver} */
    createDriver(member) {
      // registryId 仍是 'unmapped' 占位时，必须由用户在页面上选择本地智能体后才能启动
      if (member.agent.registryId === UNMAPPED_AGENT) {
        throw new ApiError(409, 'agent_unmapped', '这个成员还没有选择本地智能体，请在成员详情里选择后再启动', { owner: 'T1' })
      }
      const id = member.id
      const driver = createAcpDriver({
        registryId: member.agent.registryId,
        resolveLaunch: () => catalog.launchOf(member.agent.registryId),
        probeCwd: catalog.probeCwd,
        platform: ctx.platform,
        logger: ctx.logger,
        // 模型、思考强度、启动参数、MCP 列表都每回合现读档案：改了下一回合生效
        getProfile: () => ctx.profiles.get(id),
        clientVersion: ctx.version,
        ...inject.driverOptions,
      })
      // 状态回卷（issue #116）：成员运行期真实调用被拒时，把握手缓存里可能仍写着 ready 的
      // 判定改写为 needs_login（页面经 agents.updated 刷新），并按 hub.js 的既有模式补发一次
      // member.status，让订阅状态页面的消费者同步刷新；错误原文随事件带给上层日志。
      driver.events.on('auth_required', (e) => {
        const raw = typeof e?.error === 'string' && e.error ? e.error : null
        try {
          catalog.markAuthFailure(member.agent.registryId, raw)
          ctx.events.emit('member.status', { id, status: ctx.supervisor.status(id) })
        } catch (err) {
          ctx.logger.warn(`成员 ${id} 认证失败回卷状态失败: ${err.message}`)
        }
        ctx.logger.warn(`成员 ${id} 的本地智能体认证被拒绝${raw ? `：${raw}` : ''}`)
      })
      return driver
    },

    /** 把 Bridge 编排接到 driver 与 hub 上，返回交给 FeishuHub.connect 的回调 */
    async createBridge({ member, driver, transport }) {
      const id = member.id
      mkdirSync(ctx.layout.memberDir(id), { recursive: true })
      const getMember = () => ctx.members.get(id)
      const getProfile = () => ctx.profiles.get(id)
      const store = new Store(ctx.layout.memberStateJson(id))
      const sessions = new SessionIndex(ctx.layout.memberSessionsDir(id))
      const entry = registry.get(member.agent.registryId)
      const label = entry?.name || member.agent.registryId
      const log = memberLogger(ctx, id)
      const backend = new AcpBackend({
        driver,
        sessions,
        defaultDirectory: member.agent.cwd,
        registryId: member.agent.registryId,
        label,
        getModel: () => getProfile()?.agent?.model || null,
        getPermissions: () => getProfile()?.permissions || null,
        // 会话续接失败、开了新上下文：这个会话的块哈希作废，下个回合全部重发
        onSessionReset: (sessionId) => store.clearPromptMarks(sessionId),
        logger: log,
      })
      // 运行中的成员用这一份运行表；停止时丢掉，下次按需从盘上重读
      runStores.delete(id)
      const runLog = createRunStore({ dir: ctx.layout.memberRunsDir(id), usagePath: ctx.layout.memberUsageJson(id), memberId: id })
      const channel = new ChannelTransport({
        memberId: id,
        feishu: transport,
        emit: (type, data) => emitEvent(ctx, type, data),
        onCardAction: (action) => bridge.onCardAction(action),
      })
      const bridge = new Bridge({
        oc: backend,
        store,
        config: buildBridgeConfig(getMember, {
          promptsPath: ctx.layout.promptsJson,
          groupRule: (chatId) => readGroupRule(ctx.layout, id, chatId),
          warn: (m) => log.warn(m),
          defaultDirectory: member.agent.cwd,
          getProfile,
        }),
        transport: channel,
        capabilities: acpCapabilities(label),
        logger: log,
        runs: runLog,
        traces,
        emit: (type, data) => emitEvent(ctx, type, data),
        getMember,
        delegation: () => ctx.modules?.delegation?.service || null,
        getProfileMeta: () => {
          const profile = getProfile()
          return { hash: profile ? profileHashOf(profile) : null, updatedAt: ctx.profiles.updatedAt(id) }
        },
      })
      await bridge.start()
      const live = {
        store,
        sessions,
        backend,
        bridge,
        transport: channel,
        admin: channel.admin,
        runLog,
        async stop() {
          bridge.stop()
          store.close()
          await backend.close()
          lives.delete(id)
          runStores.delete(id)
        },
      }
      lives.set(id, live)
      ctx.modules?.delegation?.service?.retryForMember?.(id).catch((err) => log.warn(`补送主从回传失败: ${err.message}`))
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

/**
 * 桥接推来的 SSE 事件。待办计数要现算，所以 inbox.updated 的载荷在这里补齐：
 * 桥接只说明「待办变了」，具体几类各几条由守护进程统一算，页面拿到的始终是同一份数字。
 */
function emitEvent(ctx, type, data) {
  if (type !== 'inbox.updated') return ctx.events.emit(type, data)
  let counts = null
  try {
    counts = inboxSnapshot(ctx).counts
  } catch (err) {
    ctx.logger.warn(`统计待办失败：${err.message}`)
  }
  ctx.events.emit('inbox.updated', { counts })
}

/** 成员日志：带成员 id 前缀写进守护进程日志 */
function memberLogger(ctx, id) {
  const p = (fn) => (...a) => ctx.logger[fn](`[${id}]`, ...a)
  return { info: p('info'), warn: p('warn'), error: p('error'), debug: p('debug'), log: p('info') }
}
