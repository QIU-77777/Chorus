#!/usr/bin/env node
/**
 * 命令行入口。命令名取自 src/brand.js；这里只处理 start|stop|status|open|--version 与内部的 daemon 子命令。
 * 不引用旧桥接的启动路径（src/index.js、admin/server.js）。
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND, envName } from '../src/brand.js'
import { createLayout } from '../src/layout.js'
import { createPlatform } from '../src/platform/index.js'
import { mintPendingToken } from '../src/daemon/auth.js'
import { readDaemonJson, PKG_VERSION } from '../src/daemon/index.js'

const SELF = fileURLToPath(import.meta.url)
const HELP = `用法：${BRAND.command} <命令>

  start [--no-open] [--port N]   启动守护进程并打开浏览器（已运行则只打开浏览器）
  stop                           停止守护进程
  status                         查看运行状态
  open [--no-open]               在浏览器中打开管理页面（--no-open 只打印链接）
  --version                      显示版本

数据目录：环境变量 ${envName('HOME')}，默认 <home>
`

function parseArgs(argv) {
  const o = { cmd: argv[0], noOpen: false, port: undefined, home: undefined }
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--no-open') o.noOpen = true
    else if (argv[i] === '--port') o.port = Number(argv[++i])
    else if (argv[i] === '--home') o.home = argv[++i]
  }
  return o
}

async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) })
    return r.ok && (await r.json()).name === BRAND.npmName
  } catch {
    return false
  }
}

/** 返回正在运行的守护进程信息；daemon.json 过期（进程已死或端口无响应）返回 null */
async function runningDaemon(layout, platform) {
  const dj = readDaemonJson(layout)
  if (!dj || !platform.process.isAlive(dj.pid)) return null
  return (await healthy(dj.port)) ? dj : null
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
  const home = resolve(args.home || platform.ocbHome())
  const layout = createLayout(home)

  switch (args.cmd) {
    case 'daemon': {
      const { runDaemon } = await import('../src/daemon/index.js')
      await runDaemon({ home, port: args.port })
      return null // 保持进程常驻
    }
    case 'start': {
      let dj = await runningDaemon(layout, platform)
      if (!dj) {
        const logFile = layout.daemonLog
        const spawnArgs = [SELF, 'daemon', '--home', home]
        if (args.port) spawnArgs.push('--port', String(args.port))
        platform.process.spawnDetached(process.execPath, spawnArgs, { logFile, env: { ...process.env, [envName('HOME')]: home } })
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          dj = await runningDaemon(layout, platform)
          if (dj) break
          await new Promise((r) => setTimeout(r, 150))
        }
        if (!dj) {
          out(`启动失败：守护进程没有在 15 秒内就绪。日志：${logFile}`)
          return 1
        }
        out(`${BRAND.displayName} 已启动，端口 ${dj.port}`)
      } else out(`${BRAND.displayName} 已在运行，端口 ${dj.port}`)
      return openPage(dj, layout, platform, args, out)
    }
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
    case 'stop': {
      const dj = readDaemonJson(layout)
      if (!dj || !platform.process.isAlive(dj.pid)) {
        out('未运行')
        return 0
      }
      const ok = await platform.process.terminate(dj.pid, { graceMs: 8000 })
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

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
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
