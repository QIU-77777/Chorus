/**
 * 守护进程装配与入口。
 *
 * createDaemon(opts) 供测试与 CLI 使用；直接运行（`node bin/ocb.js daemon`）由 bin/ocb.js 调用 runDaemon。
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../brand.js'
import { createLayout } from '../layout.js'
import { createPlatform } from '../platform/index.js'
import { atomicWriteJson } from '../platform/common.js'
import { AuthManager } from './auth.js'
import { EventBus } from './events.js'
import { FlowManager } from './flows.js'
import { createLogger } from './logger.js'
import { MemberRegistry } from './members.js'
import { createDaemonServer } from './server.js'
import { SettingsStore } from './settings.js'
import { MemberSupervisor } from './supervisor.js'
import { createAgentModule } from '../agent/index.js'
import { createIdentityModule } from '../identity/index.js'
import { createFeishuHubModule } from '../feishu-hub/index.js'
import { createMigrateModule } from '../migrate/index.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** package.json 随包发布，缺失或损坏说明安装已损坏，回退到 0.0.0 让守护进程仍能给出诊断页面 */
function readPkgVersion() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version
  } catch {
    return '0.0.0'
  }
}
export const PKG_VERSION = readPkgVersion()

/** 读取 daemon.json；不存在或损坏返回 null */
export function readDaemonJson(layout) {
  try {
    return JSON.parse(readFileSync(layout.daemonJson, 'utf8'))
  } catch {
    return null
  }
}

/**
 * @param {{home:string, platform?:import('../platform/index.js').Platform, port?:number, modules?:object,
 *   publicDir?:string, checkCwd?:boolean, logLevel?:string, echoLog?:boolean, writeDaemonJson?:boolean}} opts
 */
export async function createDaemon(opts) {
  const layout = createLayout(resolve(opts.home))
  mkdirSync(layout.home, { recursive: true, mode: 0o700 })
  const platform = opts.platform || createPlatform({ env: { ...process.env, [`${BRAND.envPrefix}_HOME`]: layout.home }, ocbHome: layout.home })

  const settings = new SettingsStore({ layout })
  const logger = createLogger({ file: layout.daemonLog, level: () => opts.logLevel || settings.get().logLevel, echo: !!opts.echoLog })
  const events = new EventBus()
  const auth = new AuthManager({ layout })
  const flows = new FlowManager({ events, secrets: platform.secrets, layout, logger })
  const members = new MemberRegistry({ layout, events, secrets: platform.secrets, logger, checkCwd: opts.checkCwd !== false })

  /** @type {import('./context.js').DaemonContext} */
  const ctx = {
    version: PKG_VERSION,
    startedAt: Date.now(),
    cliPath: join(REPO_ROOT, 'bin', 'ocb.js'),
    port: () => boundPort,
    origin: () => `http://127.0.0.1:${boundPort}`,
    layout,
    platform,
    settings,
    events,
    flows,
    auth,
    members,
    supervisor: null,
    logger,
    modules: null,
  }
  let boundPort = 0
  ctx.supervisor = new MemberSupervisor({ ctx: () => ctx })
  const factories = {
    agent: createAgentModule,
    identity: createIdentityModule,
    feishuHub: createFeishuHubModule,
    migrate: createMigrateModule,
    ...(opts.modules || {}),
  }
  ctx.modules = Object.fromEntries(Object.entries(factories).map(([k, f]) => [k, f(ctx)]))

  const http = createDaemonServer(ctx, { publicDir: opts.publicDir === undefined ? join(REPO_ROOT, 'admin', 'public') : opts.publicDir })
  let stopped = false

  const api = {
    ctx,
    get port() {
      return boundPort
    },
    get origin() {
      return ctx.origin()
    },
    /** 生成一个新的一次性登录链接 */
    loginUrl() {
      const { token } = auth.mintToken()
      return `${ctx.origin()}/auth/exchange?token=${token}`
    },
    async start() {
      // 端口：显式参数 > 设置 > 默认；被占用时退回系统分配，避免守护进程因端口冲突起不来
      const wanted = opts.port ?? settings.get().port ?? BRAND.defaultPort
      try {
        boundPort = await http.listen(wanted)
      } catch (err) {
        if (err.code !== 'EADDRINUSE' || opts.port === 0) throw err
        boundPort = await http.listen(0)
      }
      if (opts.writeDaemonJson !== false) {
        atomicWriteJson(layout.daemonJson, { pid: process.pid, port: boundPort, version: PKG_VERSION, startedAt: new Date(ctx.startedAt).toISOString() }, { mode: 0o600 })
      }
      await flows.sweepOrphans().catch((err) => logger.warn('清扫向导暂存密钥失败', err))
      flows.startSweeper()
      for (const m of Object.values(ctx.modules)) await m.start()
      logger.info(`守护进程已启动 http://127.0.0.1:${boundPort} pid=${process.pid}`)
      // 成员启动放到后台：单个成员的网络问题不能拖慢页面可用时间
      ctx.supervisor.startEnabled().catch((err) => logger.warn('自动启动成员失败', err))
      return api
    },
    async stop() {
      if (stopped) return
      stopped = true
      await ctx.supervisor.stopAll()
      for (const m of Object.values(ctx.modules)) await m.stop().catch(() => {})
      await flows.dispose()
      await http.close()
      if (opts.writeDaemonJson !== false) {
        const dj = readDaemonJson(layout)
        if (dj?.pid === process.pid && existsSync(layout.daemonJson)) unlinkSync(layout.daemonJson)
      }
      logger.info('守护进程已停止')
    },
  }
  return api
}

/** CLI 子命令 `daemon` 的入口：前台运行直到收到信号 */
export async function runDaemon({ home, port, echoLog = true }) {
  const d = await createDaemon({ home, port, echoLog })
  await d.start()
  const shutdown = async () => {
    await d.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return d
}
