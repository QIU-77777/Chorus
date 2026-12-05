#!/usr/bin/env node
/**
 * 安装冒烟：npm pack → 在临时 prefix 下 npm install -g → chorus --version / start / healthz / stop。
 * macOS 与 Linux 类环境上再用 install/install.sh 对同一个 tgz 走一遍（--no-autostart，卸载脚本只跑 dry-run）。
 *
 * 全部使用临时目录（prefix、CHORUS_HOME、HOME），不读写真实 ~/.chorus，不注册开机自启。
 * npm 依赖优先取本机 npm 缓存（--prefer-offline）；缓存里没有时才联网。
 * 每个外部命令都有硬超时；脚本结束前确认守护进程已退出。
 *
 * 用法：node scripts/smoke-install.mjs [--skip-script]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`无法读取 ${file}：${err.message}`)
    process.exit(1)
  }
}
const pkg = readJson(join(ROOT, 'package.json'))
const win = process.platform === 'win32'
const skipScript = process.argv.includes('--skip-script') || win
const NPM = win ? 'npm.cmd' : 'npm'

const tmp = mkdtempSync(join(tmpdir(), 'chorus-smoke-'))
const stopPaths = []
let failed = false

function ok(msg) { console.log(`✔ ${msg}`) }
function fail(msg) { failed = true; console.error(`✖ ${msg}`) }
function check(cond, msg, detail = '') {
  if (cond) ok(msg)
  else { fail(`${msg}${detail ? `\n${String(detail).trim()}` : ''}`) }
  return cond
}

function run(cmd, args, { env = {}, timeout = 60_000, cwd = ROOT } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout, shell: win && cmd.endsWith('.cmd') })
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, timedOut: r.error?.code === 'ETIMEDOUT' }
}

async function healthz(port) {
  const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) })
  return r.json()
}

/** 对一个已安装的 chorus 做命令行级验证 */
async function exerciseInstalled(label, chorusBin, env) {
  const chorus = (args, timeout = 30_000) => run(chorusBin, args, { env, timeout })
  const home = env.CHORUS_HOME
  stopPaths.push(() => chorus(['stop', '--force'], 15_000))

  const v = chorus(['--version'])
  check(v.status === 0 && v.out.trim() === pkg.version, `[${label}] chorus --version = ${pkg.version}`, v.out)

  const s = chorus(['start', '--no-open', '--port', '0'], 40_000)
  check(s.status === 0 && /auth\/exchange\?token=/.test(s.out), `[${label}] chorus start --no-open`, s.out)
  const dj = readJson(join(home, 'daemon.json'))
  const h = await healthz(dj.port)
  check(h.ok === true && h.name === pkg.name && h.version === pkg.version, `[${label}] /healthz 应答`, JSON.stringify(h))
  const page = await fetch(`http://127.0.0.1:${dj.port}/`, { redirect: 'manual', signal: AbortSignal.timeout(3000) })
  check([200, 401, 403, 302].includes(page.status), `[${label}] 管理页入口可访问（${page.status}）`)

  const st = chorus(['status'])
  check(st.status === 0 && /运行中/.test(st.out), `[${label}] chorus status`, st.out)
  const dry = chorus(['autostart', 'enable', '--dry-run'])
  check(dry.status === 0 && /dry-run/.test(dry.out), `[${label}] chorus autostart enable --dry-run`, dry.out)

  const stop = chorus(['stop'], 30_000)
  check(stop.status === 0 && /已停止/.test(stop.out), `[${label}] chorus stop`, stop.out)
  check(chorus(['status']).status === 3, `[${label}] 停止后 status 返回 3`)
}

try {
  // ---- 1. npm pack ----
  const pack = run(NPM, ['pack', '--json', '--ignore-scripts', '--pack-destination', tmp], { timeout: 90_000 })
  const tgzName = pack.status === 0 ? JSON.parse(pack.out.slice(pack.out.indexOf('[')))[0].filename : ''
  const tgz = join(tmp, tgzName)
  check(pack.status === 0 && existsSync(tgz), `npm pack → ${tgzName}`, pack.out)

  // ---- 2. 临时 prefix 下全局安装 ----
  const prefix = join(tmp, 'prefix')
  mkdirSync(prefix, { recursive: true })
  const inst = run(NPM, ['install', '-g', '--prefix', prefix, '--prefer-offline', '--no-fund', '--no-audit', tgz], { timeout: 240_000 })
  check(inst.status === 0, 'npm install -g（临时 prefix）', inst.out.split('\n').slice(-15).join('\n'))
  const bin = win ? join(prefix, 'chorus.cmd') : join(prefix, 'bin', 'chorus')
  if (check(existsSync(bin), `命令已生成：${bin}`)) {
    const home = join(tmp, 'chorus-home')
    await exerciseInstalled('npm', bin, { CHORUS_HOME: home, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, CHORUS_AGENT_AUTOSCAN: '0' })
  }

  // ---- 3. install.sh（仅 POSIX）----
  if (!skipScript) {
    const home2 = join(tmp, 'home2')
    const prefix2 = join(tmp, 'prefix2')
    mkdirSync(home2, { recursive: true })
    mkdirSync(prefix2, { recursive: true })
    const cache = run(NPM, ['config', 'get', 'cache']).out.trim()
    const env = {
      HOME: home2, TMPDIR: tmp, SHELL: '/bin/zsh', CHORUS_HOME: join(tmp, 'chorus-home2'),
      // 让 npm 的全局目录指向临时目录，避免 install.sh 写入真实系统目录
      npm_config_prefix: prefix2, npm_config_cache: cache, npm_config_prefer_offline: 'true', CHORUS_AGENT_AUTOSCAN: '0',
    }
    const r = run('sh', [join(ROOT, 'install', 'install.sh'), '--package', tgz, '--no-open', '--no-autostart'], { env, timeout: 300_000 })
    check(r.status === 0, 'install.sh 安装成功', r.out.split('\n').slice(-20).join('\n'))
    check(/已就绪/.test(r.out), 'install.sh 输出完成提示')
    const chorus2 = join(prefix2, 'bin', 'chorus')
    stopPaths.push(() => run(chorus2, ['stop', '--force'], { env, timeout: 15_000 }))
    const stat = run(chorus2, ['status'], { env })
    check(stat.status === 0 && /运行中/.test(stat.out), 'install.sh 已启动守护进程', stat.out)
    const again = run('sh', [join(ROOT, 'install', 'install.sh'), '--package', tgz, '--no-open', '--no-autostart'], { env, timeout: 300_000 })
    check(again.status === 0 && /重启以加载新版本/.test(again.out), 'install.sh 重复执行（升级并重启）', again.out.split('\n').slice(-15).join('\n'))
    check(run(chorus2, ['stop'], { env }).status === 0, 'chorus stop（install.sh 安装的实例）')
    const un = run('sh', [join(ROOT, 'install', 'uninstall.sh'), '--dry-run', '--yes'], { env })
    check(un.status === 0 && /dry-run/.test(un.out), 'uninstall.sh --dry-run', un.out)
  }
} catch (err) {
  fail(`冒烟脚本异常：${err?.stack || err}`)
} finally {
  for (const stop of stopPaths) {
    try { stop() } catch { /* 尽力而为 */ }
  }
  rmSync(tmp, { recursive: true, force: true })
}

if (failed) {
  console.error('\n安装冒烟失败')
  process.exit(1)
}
console.log('\n安装冒烟通过')
