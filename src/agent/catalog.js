/**
 * 本地智能体目录：注册表 + 本机探测 + 分组。
 *
 * 探测分两层：静态（PATH 与常见安装位置里有没有可启动的程序，毫秒级）与受限握手（initialize + 临时会话判登录，数秒）。
 * 握手结果缓存在 registry/probe.json；只对静态探测命中的智能体做握手，并限制并发。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, defaultExec } from '../platform/common.js'
import { detectAgent, loadHints, productVersionOf, RUNNER_LAUNCH_TIMEOUT_MS } from './detect.js'
import { displayNameOf } from './brand.js'
import { probeLaunch } from './probe.js'
import { launchCandidates } from './registry.js'

export const PROBE_TTL_MS = 10 * 60_000
const PROBE_CONCURRENCY = 3
const LOGIN_CAPABILITY = { acp: 'acp', terminal: 'terminal', none: 'none' }

function loginCapabilityOf(methods) {
  if (methods.some((m) => m.type === 'agent')) return LOGIN_CAPABILITY.acp
  if (methods.some((m) => m.type === 'terminal')) return LOGIN_CAPABILITY.terminal
  return LOGIN_CAPABILITY.none
}

function publicMethods(methods) {
  return methods.map((m) => ({ id: m.id, name: m.name, type: m.type }))
}

export class AgentCatalog {
  /**
   * @param {{registry:import('./registry.js').RegistryStore, platform:any, layout:any, events?:any, logger?:any,
   *   baseEnv?:()=>Record<string,string>, now?:()=>number, hints?:object}} o
   */
  constructor({ registry, platform, layout, events, logger, baseEnv = () => ({ ...process.env }), now = Date.now, hints = loadHints() }) {
    this.registry = registry
    this.platform = platform
    this.layout = layout
    this.events = events
    this.logger = logger
    this.baseEnv = baseEnv
    this.now = now
    this.hints = hints
    /** 命令执行器：读底层产品版本用；测试可注入 */
    this.exec = platform?.exec || defaultExec
    this.probeCwd = join(layout.registryDir, 'probe-cwd')
    /** @type {Record<string, any>} registryId → 握手结果 */
    this.probes = {}
    this.scannedAt = null
    this.scanning = null
    this.#loadProbeCache()
  }

  #loadProbeCache() {
    try {
      if (existsSync(this.layout.probeCache)) {
        const raw = JSON.parse(readFileSync(this.layout.probeCache, 'utf8'))
        if (raw?.version === 1 && raw.entries) {
          this.probes = raw.entries
          this.scannedAt = raw.scannedAt || null
        }
      }
    } catch {
      this.probes = {}
    }
  }
  #saveProbeCache() {
    try {
      atomicWriteJson(this.layout.probeCache, { version: 1, scannedAt: this.scannedAt, entries: this.probes })
    } catch (err) {
      this.logger?.warn?.(`写入探测缓存失败: ${err.message}`)
    }
  }

  which = (bin) => this.platform.process.which(bin)

  /** 静态探测：本机能否启动、怎么启动 */
  detect(entry) {
    return detectAgent(entry, {
      which: this.which,
      hints: this.hints,
      platformId: this.platform?.id,
      env: this.baseEnv(),
      homeDir: this.platform?.homeDir,
    })
  }

  /** 某智能体当前的启动方式；未安装返回 null。成员进程与登录都用它 */
  launchOf(registryId) {
    const entry = this.registry.get(registryId)
    if (!entry) return null
    return this.detect(entry).launch
  }

  /** 把静态探测与握手缓存合成一条目录条目 */
  entryView(entry) {
    const det = this.detect(entry)
    const probe = this.probes[entry.id]
    const fresh = probe && det.installed && probe.binPath === det.launch.command && probe.launchKey === launchKey(det.launch)
    const cands = launchCandidates(entry)
    let state
    let loggedIn = null
    let methods = []
    let version = null
    let error = null
    if (!det.installed) state = 'not_installed'
    else if (!fresh) {
      // 已装但尚未握手：先当作可添加，握手完成后再修正（页面通过 agents.updated 事件刷新）
      state = 'ready'
    } else {
      methods = probe.authMethods || []
      // 显示产品版本；适配器版本另行给出，供高级信息使用
      version = probe.productVersion || probe.version || null
      loggedIn = probe.loggedIn ?? null
      error = probe.error || null
      state = probe.state
    }
    const group = state === 'ready' ? 'available' : state === 'needs_login' ? 'login' : 'more'
    return {
      registryId: entry.id,
      name: displayNameOf(entry.id, entry.name),
      description: entry.description || '',
      icon: entry.icon || null,
      state,
      installed: det.installed,
      loggedIn,
      version,
      // 通过适配器接入时，握手报的是适配器包版本；与 version 不同才给出，供卡片提示用
      adapterVersion: probe?.productVersion ? probe.version || null : null,
      binPath: det.binPath,
      authMethods: publicMethods(methods),
      loginCapability: loginCapabilityOf(methods),
      distribution: [...new Set(cands.map((c) => c.kind))],
      installGuide: { command: det.installGuide.command, url: det.installGuide.url },
      group,
      ...(error ? { error } : {}),
    }
  }

  list() {
    return this.registry.agents().map((e) => this.entryView(e))
  }

  get(registryId) {
    const e = this.registry.get(registryId)
    return e ? this.entryView(e) : null
  }

  installGuide(registryId) {
    const e = this.registry.get(registryId)
    if (!e) return null
    const g = this.detect(e).installGuide
    return { command: g.command, packageCommand: g.packageCommand, url: g.url, steps: g.steps }
  }

  /**
   * 握手缓存里记下的模型清单、思考强度选项与 MCP 能力（登录判定时顺带取得）。
   * 思考强度只在智能体上报了 thought_level 配置项时才有值，界面据此决定是否显示下拉。
   */
  models(registryId) {
    const p = this.probes[registryId]
    return {
      models: p?.models || [],
      default: p?.defaultModel || null,
      thoughtLevel: p?.thoughtLevel || null,
      mcp: { http: Boolean(p?.capabilities?.http) },
    }
  }

  /**
   * 对一个智能体做握手探测并写入缓存。未安装的不握手，直接清掉旧缓存。
   * @returns {Promise<string>} 探测后的 state
   */
  async probeOne(registryId) {
    const entry = this.registry.get(registryId)
    if (!entry) return 'error'
    const det = this.detect(entry)
    const before = this.entryView(entry).state
    if (!det.installed) {
      delete this.probes[registryId]
    } else {
      const r = await probeLaunch({ launch: det.launch, env: this.baseEnv(), probeCwd: this.probeCwd, platform: this.platform, logger: this.logger, timeoutMs: probeTimeoutOf(det.launch) })
      // 适配器握手报的是适配器包版本；底层产品装了的话，产品版本才是用户认得的那个
      const productVersion = det.productBin
        ? await productVersionOf(det.productBin, { execFile: this.exec })
        : null
      const state = !r.ok ? 'error' : r.loggedIn === false ? 'needs_login' : 'ready'
      this.probes[registryId] = {
        checkedAt: this.now(),
        state,
        loggedIn: r.loggedIn,
        version: r.version,
        productVersion,
        authMethods: r.authMethods,
        models: r.models,
        defaultModel: r.defaultModel,
        thoughtLevel: r.thoughtLevel || null,
        capabilities: r.capabilities,
        error: r.error,
        binPath: det.launch.command,
        productBin: det.productBin,
        launchKey: launchKey(det.launch),
      }
    }
    this.#saveProbeCache()
    const after = this.entryView(entry).state
    if (after !== before || det.installed) this.events?.emit('agents.updated', { registryId, state: after })
    return after
  }

  /**
   * 运行期认证失败的回卷（issue #116）：此刻握手缓存已被证伪——newSession 照常成功而真实
   * 调用 401。把缓存状态改写为 needs_login 并带上原始错误，页面经 agents.updated 收到与
   * 事实一致的状态；下一次 probeOne（登录流程含实调验证）会重新握手并恢复 ready。
   * 没有缓存条目时不凭空造状态（未握手过的条目本来就不在本方法的职责内）。
   */
  markAuthFailure(registryId, error) {
    const probe = this.probes[registryId]
    if (!probe) return false
    this.probes[registryId] = {
      ...probe,
      checkedAt: this.now(),
      state: 'needs_login',
      loggedIn: false,
      error: error || '运行期认证失败',
    }
    this.#saveProbeCache()
    this.events?.emit('agents.updated', { registryId, state: 'needs_login' })
    return true
  }

  /**
   * 全量扫描：静态探测全部条目，对已安装且缓存过期（或 force）的做握手。
   * 并发扫描请求合并成一次。
   */
  scan({ force = false } = {}) {
    if (this.scanning) return this.scanning
    this.scanning = (async () => {
      const targets = []
      for (const e of this.registry.agents()) {
        const det = this.detect(e)
        if (!det.installed) {
          if (this.probes[e.id]) {
            delete this.probes[e.id]
            this.events?.emit('agents.updated', { registryId: e.id, state: 'not_installed' })
          }
          continue
        }
        const p = this.probes[e.id]
        const fresh = p && this.now() - p.checkedAt < PROBE_TTL_MS && p.launchKey === launchKey(det.launch)
        if (force || !fresh) targets.push(e.id)
      }
      let next = 0
      const worker = async () => {
        while (next < targets.length) {
          const id = targets[next++]
          try {
            await this.probeOne(id)
          } catch (err) {
            this.logger?.warn?.(`探测 ${id} 失败: ${err.message}`)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, worker))
      this.scannedAt = this.now()
      this.#saveProbeCache()
    })().finally(() => {
      this.scanning = null
    })
    return this.scanning
  }
}

function launchKey(launch) {
  return `${launch.via}:${launch.command}:${launch.args.join(' ')}`
}

/**
 * 探测超时。npx / uvx 型首次要现下载并解包适配器（claude-agent-acp 用本机 CLI 时约 71 MB、
 * 一分钟上下），25 秒的默认值必然把它判成失败；装过一次就命中缓存，1–2 秒就回。
 * 所以只给运行器型放宽（与成员启动共用 detect.js 的常量），其他类型仍用探针默认值。
 */
function probeTimeoutOf(launch) {
  return launch?.via === 'npx' || launch?.via === 'uvx' ? RUNNER_LAUNCH_TIMEOUT_MS : undefined
}
