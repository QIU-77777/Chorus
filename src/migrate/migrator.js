/**
 * 迁移服务：探测、预览、导入、记录。路由与 flow 都调用这里。
 * 导入只读旧目录；写入范围限于 OCB_HOME（成员目录、imports 记录）与 Platform 密钥存储。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../daemon/api-error.js'
import { makeMemberId } from '../daemon/member-schema.js'
import { atomicWriteJson } from '../platform/common.js'
import { INSTANCE_NAME_RE } from './common.js'
import { planMember, toPreviewMember } from './convert.js'
import { convertBindings } from './legacy-sessions.js'
import { countBindings, legacyRoots, mapBackend, pickCwd, readLegacy, scanConfigDirs } from './legacy.js'
import { createLegacyServices } from './services.js'

/**
 * @param {import('../daemon/context.js').DaemonContext} ctx
 * @param {{homeDir?:string, appData?:string, platformId?:'darwin'|'win32', launchAgentsDir?:string, uid?:number,
 *   exec?:import('../platform/common.js').Exec, knownAgent?:(id:string)=>boolean}} [opts]
 */
export function createMigrator(ctx, opts = {}) {
  const platformId = opts.platformId || ctx.platform.id
  const homeDir = opts.homeDir || ctx.platform.homeDir || homedir()
  const appData = opts.appData ?? process.env.APPDATA
  const importsDir = ctx.layout.importsDir
  const knownAgent = opts.knownAgent || ((id) => {
    const reg = ctx.modules?.agent?.service?.registry
    // 注册表还没加载出任何条目时不据此否决映射
    return !reg || !reg.agents?.().length || !!reg.get(id)
  })
  const services = createLegacyServices({
    platformId,
    launchAgentsDir: opts.launchAgentsDir || join(homeDir, 'Library', 'LaunchAgents'),
    uid: opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501),
    exec: opts.exec,
    backupRoot: join(importsDir, 'backup'),
  })
  /** 正在导入的实例名，防止两个 flow 同时导入同一个实例 */
  const importing = new Set()

  const recordPath = (name) => join(importsDir, `${name}.json`)
  const readRecord = (name) => {
    try {
      return JSON.parse(readFileSync(recordPath(name), 'utf8'))
    } catch {
      return null
    }
  }

  /** 已导入：有记录且成员仍在，或者某个成员的 importedFrom 指向它 */
  function importedMember(name) {
    const rec = readRecord(name)
    if (rec && ctx.members.has(rec.memberId)) return rec.memberId
    return ctx.members.list().find((m) => m.importedFrom?.name === name)?.id || null
  }

  const discover = () => scanConfigDirs(legacyRoots({ platformId, homeDir, appData }))

  function requireInstance(name) {
    const inst = INSTANCE_NAME_RE.test(String(name)) ? discover().find((i) => i.name === name) : null
    if (!inst) throw new ApiError(404, 'not_found', `没有找到旧版成员：${name}`)
    return inst
  }

  /** 探测全部旧实例（只读） */
  async function listInstances() {
    const svcList = await services.list()
    return discover().map((inst) => {
      const { config, state } = readLegacy(inst.configDir)
      const f = config?.feishu || {}
      const be = mapBackend(config, { knownAgent })
      const svc = services.summarize(inst, svcList)
      const names = f.names && typeof f.names === 'object' ? f.names : {}
      const botOpenId = typeof f.botOpenId === 'string' && f.botOpenId ? f.botOpenId : null
      return {
        name: inst.name,
        configDir: inst.configDir,
        hasFeishu: !!(f.appId && f.appSecret),
        hasGithub: !!config?.github?.mode && config.github.mode !== 'off',
        allowlistCount: Array.isArray(f.allowlist) ? f.allowlist.length : 0,
        sessionCount: Object.keys(state?.chats || {}).length,
        service: svc,
        imported: !!importedMember(inst.name),
        // 以下为在契约字段之外追加的展示信息
        memberId: importedMember(inst.name),
        feishu: { appId: f.appId || null, botName: (botOpenId && names[botOpenId]) || null, domain: f.domain || null },
        legacyBackend: be.label,
        agentRegistryId: be.registryId,
        cwd: pickCwd(config, state),
        githubMode: config?.github?.mode || 'off',
        running: !!svc?.running,
        configReadable: !!config,
      }
    })
  }

  function planFor(inst, memberId) {
    const { config, configError, state } = readLegacy(inst.configDir)
    if (!config) {
      return { importable: false, reason: 'config_invalid', message: configError === 'missing' ? '旧配置文件不存在' : '旧配置文件无法解析' }
    }
    return { ...planMember({ name: inst.name, configDir: inst.configDir, config, state, memberId, homeDir, knownAgent }), state }
  }

  /** 为导入挑选成员 id：优先用实例名，被占用则加后缀 */
  function pickMemberId(name) {
    const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    return makeMemberId(slug || 'member', (x) => ctx.members.has(x))
  }

  /** 预览：不写任何东西 */
  async function preview(names) {
    const items = []
    for (const name of names) {
      const inst = requireInstance(name)
      const existing = importedMember(name)
      const plan = planFor(inst, existing || pickMemberId(name))
      if (!plan.importable) {
        items.push({ name, member: null, importable: false, reason: plan.reason, warnings: [plan.message], needsInput: [], sessions: { chats: 0, threads: 0 }, alreadyImported: !!existing })
        continue
      }
      const warnings = [...plan.warnings]
      if (existing) warnings.unshift('这个旧版成员已经导入过，再次导入会被跳过')
      const svc = services.summarize(inst, await services.list())
      if (svc?.running) warnings.push('旧版服务仍在运行：导入后新成员不会自动启动，避免同一个飞书机器人被两边同时响应。卸载旧服务后再手动启动')
      warnings.push('旧会话无法继续，导入后以只读历史显示；群里的下一条消息会开启新会话')
      items.push({
        name, importable: true, alreadyImported: !!existing,
        member: toPreviewMember(plan.member), warnings, needsInput: plan.needsInput, sessions: plan.sessions,
      })
    }
    return { items }
  }

  /** 导入一个旧实例。成功返回成员信息，失败时回滚已写入的密钥与成员目录 */
  async function importOne(name, { start }) {
    const inst = discover().find((i) => i.name === name)
    if (!inst) return { skipped: { name, reason: 'not_found', message: '没有找到这个旧版成员' } }
    if (importedMember(name)) return { skipped: { name, reason: 'already_imported', message: '已经导入过' } }
    if (importing.has(name)) return { skipped: { name, reason: 'import_in_progress', message: '正在导入中' } }
    importing.add(name)
    const written = []
    let memberId = null
    try {
      memberId = pickMemberId(name)
      const plan = planFor(inst, memberId)
      if (!plan.importable) return { skipped: { name, reason: plan.reason, message: plan.message } }

      // 旧服务在运行时不自动启动新成员：同一个飞书应用的两条长连接会让消息被随机分给两边
      const svc = services.summarize(inst, await services.list())
      const legacyRunning = !!svc?.running
      // 缺智能体或工作目录的成员也不自动启动：它们处于需配置状态
      const needsConfig = plan.needsInput.some((n) => n.field.startsWith('agent.'))
      const willStart = start && !legacyRunning && !needsConfig
      const at = new Date().toISOString()

      for (const s of plan.secrets) {
        await ctx.platform.secrets.set(s.ref, s.value)
        written.push(s.ref)
      }
      ctx.members.create({ ...plan.member, enabled: willStart, importedFrom: { name, configDir: inst.configDir, at } })

      const { chats, imported } = convertBindings(plan.state, inst.configDir)
      atomicWriteJson(ctx.layout.memberStateJson(memberId), { version: 1, chats })
      const importedDir = join(ctx.layout.memberSessionsDir(memberId), 'imported')
      mkdirSync(importedDir, { recursive: true })
      for (const it of imported) atomicWriteJson(join(importedDir, `${it.fileName}.json`), it.record)

      const bindings = countBindings(plan.state)
      mkdirSync(importsDir, { recursive: true })
      atomicWriteJson(recordPath(name), {
        version: 1, name, memberId, at, configDir: inst.configDir,
        sessions: { ...bindings, imported: imported.length, withMessages: imported.filter((x) => x.record.messages.length).length },
        warnings: plan.warnings, needsInput: plan.needsInput, legacy: plan.legacy,
      })
      if (willStart) ctx.supervisor.start(memberId).catch((err) => ctx.logger.warn?.(`导入的成员 ${memberId} 启动失败: ${err.message}`))
      return {
        member: {
          id: memberId, name: plan.member.name, started: willStart,
          ...(start && !willStart ? { startSkipped: legacyRunning ? 'legacy_running' : 'needs_config' } : {}),
          needsInput: plan.needsInput, warnings: plan.warnings,
        },
      }
    } catch (err) {
      for (const ref of written) await ctx.platform.secrets.delete(ref).catch(() => {})
      if (memberId && ctx.members.has(memberId)) await ctx.members.remove(memberId).catch(() => {})
      rmSync(recordPath(name), { force: true })
      return { skipped: { name, reason: 'import_failed', message: `导入失败：${err.message}` } }
    } finally {
      importing.delete(name)
    }
  }

  /** @param {string[]} names @param {{start?:boolean, onProgress?:(p:{current:string, done:number, total:number})=>void, signal?:AbortSignal}} o */
  async function importMany(names, { start = true, onProgress, signal } = {}) {
    const result = { members: [], skipped: [] }
    let done = 0
    for (const name of names) {
      if (signal?.aborted) break
      onProgress?.({ current: name, done, total: names.length })
      const r = await importOne(name, { start })
      if (r.member) result.members.push(r.member)
      else result.skipped.push(r.skipped)
      done++
    }
    return result
  }

  function listImports() {
    if (!existsSync(importsDir)) return { imports: [] }
    const imports = []
    for (const f of readdirSync(importsDir)) {
      if (!f.endsWith('.json')) continue
      const name = f.slice(0, -'.json'.length)
      const rec = readRecord(name)
      if (rec?.memberId) imports.push({ name: rec.name || name, memberId: rec.memberId, at: rec.at })
    }
    imports.sort((a, b) => String(a.at).localeCompare(String(b.at)))
    return { imports }
  }

  return {
    listInstances, preview, importMany, listImports,
    uninstallService: (name) => services.uninstall(requireInstance(name)),
    restoreService: (name) => services.restore(requireInstance(name)),
    services,
  }
}
