#!/usr/bin/env node
/**
 * 命令行入口。命令名取自 src/brand.js；这里处理 start|stop|restart|status|open|--version 与内部 daemon 子命令。
 * 不引用旧桥接的启动路径（src/index.js、admin/server.js）。
 */
import { readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { uptime } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND, envName } from '../src/brand.js'
import { createLayout } from '../src/layout.js'
import { createPlatform } from '../src/platform/index.js'
import { mintPendingToken } from '../src/daemon/auth.js'
import { readDaemonJson, PKG_VERSION } from '../src/daemon/index.js'
import { SettingsStore } from '../src/daemon/settings.js'

const SELF = fileURLToPath(import.meta.url)
const HELP = `用法：${BRAND.command} <命令>

  start [--no-open] [--port N]   启动守护进程并打开浏览器（已运行则只打开浏览器）
  stop [--force]                 停止守护进程（--force：进程无应答时也强制结束）
  restart                        安全重启守护进程（不打开浏览器）
  status                         查看运行状态
  open [--no-open]               在浏览器中打开管理页面（--no-open 只打印链接）
  autostart enable|disable|status [--dry-run]
                                 开启、关闭或查看开机自启（--dry-run 只打印将执行的命令与文件）
  agent install <id> [--dry-run] 安装一个本地智能体（装完在页面点「重新扫描」）
  agent list                     列出注册表里的智能体与本机安装状态
  --version                      显示版本

数据目录：环境变量 ${envName('HOME')}，默认 <home>
`

function parseArgs(argv) {
  const o = { cmd: argv[0], sub: undefined, rest: [], noOpen: false, port: undefined, home: undefined, force: false, dryRun: false, waitPid: undefined }
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--no-open') o.noOpen = true
    else if (argv[i] === '--port') o.port = Number(argv[++i])
    else if (argv[i] === '--home') o.home = argv[++i]
    else if (argv[i] === '--force') o.force = true
    else if (argv[i] === '--dry-run') o.dryRun = true
    else if (argv[i] === '--wait-pid') o.waitPid = Number(argv[++i])
    else if (!argv[i].startsWith('-')) {
      if (o.sub === undefined) o.sub = argv[i]
      else o.rest.push(argv[i])
    }
  }
  return o
}

async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) })
    const body = await r.json()
    return r.ok && body.name === BRAND.npmName
  } catch {
    return false
  }
}

/** 守护进程是否在本次开机之前写入 daemon.json：是则记录的 pid 必然已被系统回收复用 */
function writtenBeforeBoot(dj) {
  const started = Date.parse(dj?.startedAt)
  return Number.isFinite(started) && started < Date.now() - uptime() * 1000 - 5000
}

/** 返回正在运行的守护进程信息；daemon.json 过期（进程已死或端口无响应）返回 null */
async function runningDaemon(layout, platform) {
  const dj = readDaemonJson(layout)
  if (!dj || !platform.process.isAlive(dj.pid)) return null
  return (await healthy(dj.port)) ? dj : null
}

function removeStaleDaemonJson(layout) {
  try {
    unlinkSync(layout.daemonJson)
  } catch {
    /* 已不存在 */
  }
}

/** 127.0.0.1:port 是否可以监听 */
function portFree(port) {
  return new Promise((done) => {
    const srv = createServer()
    srv.once('error', () => done(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => done(true)))
  })
}

function logTail(file, n = 8) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n')
  } catch {
    return ''
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 开机自启的命令参数：与 POST /api/system/autostart 使用同一组路径 */
function autostartParams(layout) {
  return { nodePath: process.execPath, scriptPath: SELF, home: layout.home, logFile: layout.daemonLog }
}

/**
 * 守护进程在运行时经它自己的设置端点切换自启：settings.json 由守护进程内存里的副本整体写回，
 * CLI 直接改文件会被覆盖。用一次性令牌换会话 Cookie，与浏览器页面走同一条路径。
 */
async function autostartViaDaemon(dj, layout, enabled) {
  const { token } = mintPendingToken(layout)
  const base = `http://127.0.0.1:${dj.port}`
  const ex = await fetch(`${base}/auth/exchange?token=${token}`, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  const cookie = (ex.headers.get('set-cookie') || '').split(';')[0]
  if (!cookie) throw new Error('无法登录本机守护进程')
  const r = await fetch(`${base}/api/system/autostart`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
    signal: AbortSignal.timeout(30_000),
  })
  const body = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(body.message || `守护进程返回 ${r.status}`)
  return body
}

async function autostartCommand(args, ctx) {
  const { layout, platform, out } = ctx
  const usage = `用法：${BRAND.command} autostart enable|disable|status [--dry-run]`
  if (!['enable', 'disable', 'status'].includes(args.sub)) {
    out(usage)
    return 2
  }
  if (args.sub === 'status') {
    const st = await platform.autostart.status()
    out(st.installed ? `开机自启：已开启${st.loaded ? '' : '（已登记，尚未加载）'}  ${st.path}` : '开机自启：未开启')
    return st.installed ? 0 : 3
  }
  const enabled = args.sub === 'enable'
  if (args.dryRun) {
    const plan = enabled ? await platform.autostart.install(autostartParams(layout), { dryRun: true }) : await platform.autostart.uninstall({ dryRun: true })
    out(`将执行（dry-run，不会真正修改系统）：\n${JSON.stringify(plan, null, 2)}`)
    return 0
  }
  try {
    const dj = await runningDaemon(layout, platform)
    if (dj) await autostartViaDaemon(dj, layout, enabled)
    else {
      // 守护进程没有在运行，没有其他进程会写 settings.json，直接改
      if (enabled) await platform.autostart.install(autostartParams(layout))
      else await platform.autostart.uninstall()
      new SettingsStore({ layout }).update({ autostart: enabled })
    }
  } catch (err) {
    out(`${enabled ? '开启' : '关闭'}开机自启失败：${err.message}`)
    return 1
  }
  out(enabled ? '已开启开机自启' : '已关闭开机自启')
  return 0
}

/** 注册表数据：优先用守护进程刷过的缓存，没有就用随包发布的快照（离线也能装） */
function loadRegistryAgents(layout) {
  const files = [layout.registryCache]
  const read = (f) => {
    try {
      const obj = JSON.parse(readFileSync(f, 'utf8'))
      // 缓存文件是 { fetchedAt, registry: { agents } }；快照直接是 { agents }
      const agents = Array.isArray(obj?.agents) ? obj.agents : obj?.registry?.agents
      return Array.isArray(agents) ? agents : null
    } catch {
      return null
    }
  }
  for (const f of files) {
    const agents = read(f)
    if (agents) return agents
  }
  const snapshot = read(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'agent', 'registry-snapshot.json'))
  // read() 已经把快照里的 agents 数组取出来了，不要再 .agents 一次，
  // 否则离线（守护进程还没拉过注册表）时 agent list 永远说读不到注册表
  return snapshot || []
}

async function agentCommand(args, ctx) {
  const { layout, platform, out } = ctx
  const sub = args.sub
  const usage = `用法：${BRAND.command} agent install <id> | ${BRAND.command} agent list`
  if (sub !== 'install' && sub !== 'list') {
    out(usage)
    return 2
  }
  const agents = loadRegistryAgents(layout)
  if (agents.length === 0) {
    out('读不到智能体注册表：先运行一次 ' + BRAND.command + ' start 让它联网拉取')
    return 1
  }
  if (sub === 'list') {
    const { detectAgent } = await import('../src/agent/detect.js')
    for (const a of agents) {
      const det = detectAgent(a, { which: (bin) => platform.process.which(bin) })
      out(`${det.installed ? '✓' : ' '} ${a.id.padEnd(20)} ${a.name}`)
    }
    out(`\n已安装的会标 ✓；安装：${BRAND.command} agent install <id>`)
    return 0
  }
  const id = args.rest[0]
  if (!id) {
    out(usage)
    return 2
  }
  const entry = agents.find((a) => a.id === id)
  if (!entry) {
    out(`注册表里没有 ${id}。可用 ${BRAND.command} agent list 查看`)
    return 2
  }
  const { installAgent } = await import('../src/agent/install.js')
  const { defaultExec } = await import('../src/platform/common.js')
  try {
    const r = await installAgent(entry, { platform, exec: platform.exec || defaultExec, log: (m) => out(m), dryRun: args.dryRun })
    if (r.dryRun) {
      out(`将安装 ${entry.name}（${r.kind}）：${r.note}`)
      return 0
    }
    out(`已安装 ${entry.name}${r.target ? `：${r.target}` : ''}`)
    out(`回到管理页面点「重新扫描」，或运行 ${BRAND.command} status 查看守护进程`)
    return 0
  } catch (err) {
    out(`安装 ${entry.name} 失败：${err.message}`)
    return 1
  }
}

export async function main(argv = process.argv.slice(2), { platform: injected, out = console.log } = {}) {
  const args = parseArgs(argv)
  if (!args.cmd || args.cmd === '--help' || args.cmd === '-h') {
    out(HELP.replace('<home>', 'macOS ~/' + BRAND.homeDirName + '，Windows %APPDATA%\\' + BRAND.appDataDirName))
    return 0
  }
  if (args.cmd === '--version' || args.cmd === '-v') {
    out(PKG_VERSION)
    return 0
  }

  const platform = injected || createPlatform()
  const home = resolve(args.home || platform.chorusHome())
  const layout = createLayout(home)

  const ctx = { layout, platform, out }
  if (args.port !== undefined && !(args.port === 0 || (Number.isInteger(args.port) && args.port >= 1024 && args.port <= 65535))) {
    out('端口必须是 1024-65535 之间的整数')
    return 2
  }

  switch (args.cmd) {
    case 'daemon': {
      // 开机自启与手动 start 可能同时拉起守护进程：已有健康的守护进程时本进程正常退出（退出码 0，
      // launchd 的 KeepAlive 只在异常退出时重启），避免同一批成员出现两条飞书长连接。
      const existing = await runningDaemon(layout, platform)
      if (existing && existing.pid !== process.pid) {
        out(`${BRAND.displayName} 已在运行（pid=${existing.pid}，端口 ${existing.port}），本进程退出`)
        return 0
      }
      const { runDaemon } = await import('../src/daemon/index.js')
      await runDaemon({ home, port: args.port })
      return null // 保持进程常驻
    }
    case 'start': {
      let dj = await runningDaemon(layout, platform)
      if (dj && args.port !== undefined && args.port !== 0 && args.port !== dj.port) out(`${BRAND.displayName} 已在运行，沿用端口 ${dj.port}（忽略 --port ${args.port}；先执行 ${BRAND.command} stop 再指定新端口）`)
      if (!dj) {
        const stale = readDaemonJson(layout)
        if (stale && platform.process.isAlive(stale.pid) && !writtenBeforeBoot(stale)) {
          // 进程还在但没有应答：可能刚启动，等一会儿再判断
          for (let i = 0; i < 20 && !dj; i++) {
            await sleep(250)
            dj = await runningDaemon(layout, platform)
          }
          if (!dj) {
            out(`守护进程（pid=${stale.pid}）仍在运行但没有应答。确认它已卡住后执行：${BRAND.command} stop --force，再重新 ${BRAND.command} start`)
            return 1
          }
        } else if (stale) removeStaleDaemonJson(layout)
      }
      if (!dj) {
        if (args.port && !(await portFree(args.port))) {
          out(`端口 ${args.port} 已被其他程序占用。换一个端口，或省略 --port 让系统自动选择`)
          return 1
        }
        const logFile = layout.daemonLog
        const spawnArgs = [SELF, 'daemon', '--home', home]
        if (args.port !== undefined) spawnArgs.push('--port', String(args.port))
        const { pid } = platform.process.spawnDetached(process.execPath, spawnArgs, { logFile, env: { ...process.env, [envName('HOME')]: home } })
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          dj = await runningDaemon(layout, platform)
          if (dj) break
          if (!platform.process.isAlive(pid)) {
            // 进程已退出：再看一次，可能是另一个守护进程抢先就绪、本进程按单实例规则退出
            dj = await runningDaemon(layout, platform)
            if (dj) break
            out(`启动失败：守护进程启动后立即退出。日志：${logFile}\n${logTail(logFile)}`)
            return 1
          }
          await sleep(150)
        }
        if (!dj) {
          out(`启动失败：守护进程没有在 15 秒内就绪（pid=${pid}）。日志：${logFile}\n${logTail(logFile)}\n如进程卡住，执行：${BRAND.command} stop --force`)
          return 1
        }
        out(`${BRAND.displayName} 已启动，端口 ${dj.port}`)
      } else out(`${BRAND.displayName} 已在运行，端口 ${dj.port}`)
      // 设置页的「启动时打开浏览器」开关只影响 start；open 命令总是打开
      const openOnStart = new SettingsStore({ layout }).get().openBrowserOnStart
      return openPage(dj, layout, platform, { ...args, noOpen: args.noOpen || !openOnStart }, out)
    }
    case 'autostart':
      return autostartCommand(args, ctx)
    case 'agent':
      return agentCommand(args, ctx)
    case 'open': {
      const dj = await runningDaemon(layout, platform)
      if (!dj) {
        out(`${BRAND.displayName} 未运行。先执行：${BRAND.command} start`)
        return 1
      }
      return openPage(dj, layout, platform, args, out)
    }
    case 'status': {
      const dj = await runningDaemon(layout, platform)
      if (!dj) {
        out('未运行')
        return 3
      }
      out(`运行中  pid=${dj.pid}  端口=${dj.port}  版本=${dj.version}`)
      return 0
    }
    case 'restart': {
      const dj = await runningDaemon(layout, platform)
      if (!dj) {
        out(`${BRAND.displayName} 未运行，正在启动`)
        const startArgs = ['start', '--no-open', '--home', home]
        if (args.port !== undefined) startArgs.push('--port', String(args.port))
        return main(startArgs, { platform, out })
      }
      const helperArgs = [SELF, '__restart-helper', '--home', home, '--port', String(dj.port), '--wait-pid', String(dj.pid)]
      await platform.process.spawnRestartHelper(process.execPath, helperArgs, {
        logFile: layout.daemonLog,
        env: { ...process.env, [envName('HOME')]: home },
      })
      out('已安排安全重启，正在停止旧守护进程')
      const ok = await platform.process.terminate(dj.pid, { graceMs: 8000 })
      if (!ok) out('停止失败：旧守护进程仍在运行，重启助手会在它退出后继续尝试启动')
      return ok ? 0 : 1
    }
    case '__restart-helper': {
      const { runRestartHelper } = await import('../src/daemon/restart.js')
      return runRestartHelper({ waitPid: args.waitPid, home, port: args.port ?? BRAND.defaultPort, scriptPath: SELF, out })
    }
    case 'stop': {
      const dj = readDaemonJson(layout)
      if (!dj || !platform.process.isAlive(dj.pid)) {
        if (dj) removeStaleDaemonJson(layout)
        out('未运行')
        return 0
      }
      // pid 可能在重启或崩溃后被无关进程复用：只有端口上确认是本程序的守护进程才终止。
      // 开机之前写入的记录一定过期；其余无应答的情形由用户用 --force 明确授权。
      if (!(await healthy(dj.port))) {
        if (writtenBeforeBoot(dj)) {
          removeStaleDaemonJson(layout)
          out('未运行（清理了上次开机前遗留的记录）')
          return 0
        }
        if (!args.force) {
          out(`pid=${dj.pid} 的进程仍在运行但没有应答，无法确认它是 ${BRAND.displayName} 守护进程，未做任何操作。确认后执行：${BRAND.command} stop --force`)
          return 1
        }
      }
      const ok = await platform.process.terminate(dj.pid, { graceMs: 8000 })
      if (ok) removeStaleDaemonJson(layout)
      out(ok ? '已停止' : '停止失败：进程仍在运行')
      return ok ? 0 : 1
    }
    default:
      out(`未知命令：${args.cmd}\n\n${HELP}`)
      return 2
  }
}

async function openPage(dj, layout, platform, args, out) {
  const { token } = mintPendingToken(layout)
  const url = `http://127.0.0.1:${dj.port}/auth/exchange?token=${token}`
  if (args.noOpen) {
    out(`管理页面（一次性链接，10 分钟内有效）：\n${url}`)
    return 0
  }
  try {
    await platform.openBrowser(url)
    out('已在浏览器中打开管理页面')
  } catch (err) {
    out(`无法自动打开浏览器（${err.message}）。请手动打开（一次性链接，10 分钟内有效）：\n${url}`)
  }
  return 0
}

/** npm 全局安装后 argv[1] 是 bin 目录里的符号链接，必须解析成真实路径再与自身比较，否则命令什么都不做就退出 */
function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(SELF)
  } catch {
    return resolve(process.argv[1]) === SELF
  }
}

if (isMainModule()) {
  main().then(
    (code) => {
      if (code !== null) process.exit(code)
    },
    (err) => {
      console.error(err?.stack || err)
      process.exit(1)
    },
  )
}
