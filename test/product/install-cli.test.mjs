/**
 * T6：`chorus autostart` 与 `chorus start/stop` 的边界行为（离线）。
 * 全部使用临时 CHORUS_HOME；开机自启只用 mock 执行器，绝不真实注册；
 * 子进程测试带硬超时，finally 里确认没有残留进程。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../../bin/chorus.js'
import { createPlatform } from '../../src/platform/index.js'
import { createLayout } from '../../src/layout.js'
import { startTestDaemon, tempHome } from './helpers.mjs'

const BIN = fileURLToPath(new URL('../../bin/chorus.js', import.meta.url))
const isAlive = (pid) => createPlatform({ platform: process.platform === 'win32' ? 'win32' : 'darwin' }).process.isAlive(pid)

function run(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30_000 })
}

/** 异步版本：不阻塞事件循环，测试进程里的子进程退出后能被及时回收（同步等待时僵尸进程仍算存活） */
function runAsync(args, env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env } })
    let stdout = ''
    c.stdout.on('data', (d) => (stdout += d))
    const timer = setTimeout(() => c.kill('SIGKILL'), 30_000)
    c.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout }) })
  })
}

/** 只记录调用的 autostart 平台，用来验证 CLI 的分支，不触碰系统 */
function fakePlatform(home, { installed = false } = {}) {
  const calls = []
  const base = createPlatform({ exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
  return {
    calls,
    platform: {
      ...base,
      chorusHome: () => home,
      autostart: {
        plan: base.autostart.plan,
        async install(o, f) { calls.push(['install', o, f]); return { dryRun: !!f?.dryRun, kind: 'mock', o } },
        async uninstall(f) { calls.push(['uninstall', f]); return { dryRun: !!f?.dryRun, kind: 'mock' } },
        async status() { return { installed, loaded: installed, path: '/mock/path' } },
      },
    },
  }
}

const lines = () => {
  const arr = []
  const out = (l) => arr.push(l)
  out.text = () => arr.join('\n')
  return out
}

test('通过符号链接调用（npm 全局安装的 bin 形态）也能执行命令', { skip: process.platform === 'win32' ? 'Windows 的 npm 用 .cmd 垫片，不使用符号链接' : false }, () => {
  const t = tempHome()
  try {
    const link = join(t.dir, 'chorus')
    symlinkSync(BIN, link)
    const r = spawnSync(process.execPath, [link, '--version'], { encoding: 'utf8', timeout: 15_000 })
    assert.equal(r.stdout.trim(), JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version)
  } finally { t.cleanup() }
})

test('autostart：未知子命令退出码 2；status 按是否已开启返回 0 / 3', async () => {
  const t = tempHome()
  try {
    for (const [installed, code] of [[false, 3], [true, 0]]) {
      const { platform } = fakePlatform(join(t.dir, 'h'), { installed })
      const out = lines()
      assert.equal(await main(['autostart', 'status'], { platform, out }), code)
      assert.match(out.text(), installed ? /已开启/ : /未开启/)
    }
    const { platform } = fakePlatform(join(t.dir, 'h'))
    assert.equal(await main(['autostart', 'bogus'], { platform, out: lines() }), 2)
    assert.equal(await main(['autostart'], { platform, out: lines() }), 2)
  } finally { t.cleanup() }
})

test('autostart --dry-run：只打印计划，不写设置', async () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'h')
    const { platform, calls } = fakePlatform(home)
    const out = lines()
    assert.equal(await main(['autostart', 'enable', '--dry-run'], { platform, out }), 0)
    assert.equal(calls.length, 1)
    assert.deepEqual([calls[0][0], calls[0][2]], ['install', { dryRun: true }])
    assert.match(out.text(), /dry-run/)
    assert.equal(existsSync(join(home, 'settings.json')), false)
    assert.equal(await main(['autostart', 'disable', '--dry-run'], { platform, out: lines() }), 0)
    assert.deepEqual(calls[1], ['uninstall', { dryRun: true }])
  } finally { t.cleanup() }
})

test('autostart enable/disable（守护进程未运行）：调用 Platform 并写入 settings.json', async () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'h')
    const { platform, calls } = fakePlatform(home)
    assert.equal(await main(['autostart', 'enable'], { platform, out: lines() }), 0)
    assert.equal(calls[0][0], 'install')
    assert.equal(calls[0][1].home, home)
    assert.ok(calls[0][1].scriptPath.endsWith(join('bin', 'chorus.js')))
    assert.equal(calls[0][1].nodePath, process.execPath)
    assert.equal(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')).autostart, true)
    assert.equal(await main(['autostart', 'disable'], { platform, out: lines() }), 0)
    assert.equal(calls[1][0], 'uninstall')
    assert.equal(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')).autostart, false)
  } finally { t.cleanup() }
})

test('autostart enable：Platform 抛错时给出失败信息、退出码 1、设置不变', async () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'h')
    const { platform } = fakePlatform(home)
    platform.autostart.install = async () => { throw new Error('launchctl 注册失败: boom') }
    const out = lines()
    assert.equal(await main(['autostart', 'enable'], { platform, out }), 1)
    assert.match(out.text(), /开启开机自启失败：launchctl 注册失败: boom/)
    assert.equal(existsSync(join(home, 'settings.json')), false)
  } finally { t.cleanup() }
})

test('autostart（守护进程运行中）：经守护进程的设置端点切换，设置只由守护进程写入', async () => {
  const calls = []
  const base = createPlatform({ exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
  const h = await startTestDaemon({
    platform: {
      ...base,
      secrets: { async set() {}, async get() { return null }, async has() { return false }, async delete() { return false } },
      autostart: {
        plan: base.autostart.plan,
        async install(_o, f) { calls.push(['install', f]); return { dryRun: false } },
        async uninstall(f) { calls.push(['uninstall', f]); return { dryRun: false } },
        async status() { return { installed: false, loaded: false, path: 'x' } },
      },
    },
  })
  try {
    const layout = h.daemon.ctx.layout
    const cliCalls = []
    const cliPlatform = { ...base, chorusHome: () => layout.home, autostart: { ...base.autostart, install: async () => { cliCalls.push('cli-install') }, uninstall: async () => { cliCalls.push('cli-uninstall') } } }
    assert.equal(await main(['autostart', 'enable'], { platform: cliPlatform, out: lines() }), 0)
    assert.deepEqual(cliCalls, [], 'CLI 自己不执行安装')
    assert.deepEqual(calls.map((c) => c[0]), ['install'])
    assert.equal((await h.api('GET', '/api/settings')).json.autostart, true)
    assert.equal(await main(['autostart', 'disable'], { platform: cliPlatform, out: lines() }), 0)
    assert.deepEqual(calls.map((c) => c[0]), ['install', 'uninstall'])
    assert.equal((await h.api('GET', '/api/settings')).json.autostart, false)
  } finally { await h.close() }
})

test('restart：先安排独立重启助手，再停止旧守护进程', async () => {
  const t = tempHome()
  const server = createHttpServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ name: '@qiu77777/chorus' }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const home = join(t.dir, 'h')
    mkdirSync(home, { recursive: true })
    const port = server.address().port
    writeFileSync(join(home, 'daemon.json'), JSON.stringify({ pid: 12345, port, version: '0', startedAt: new Date().toISOString() }))
    const base = createPlatform({ exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
    const calls = []
    const platform = {
      ...base,
      chorusHome: () => home,
      process: {
        ...base.process,
        isAlive: () => true,
        async spawnRestartHelper(...args) { calls.push(['spawn', ...args]); return { pid: 999 } },
        async terminate(...args) { calls.push(['terminate', ...args]); return true },
      },
    }
    const out = lines()
    assert.equal(await main(['restart'], { platform, out }), 0)
    assert.match(out.text(), /安全重启/)
    assert.equal(calls.length, 2)
    assert.equal(calls[0][0], 'spawn')
    assert.equal(calls[0][1], process.execPath)
    assert.ok(calls[0][2][0].endsWith(join('bin', 'chorus.js')))
    assert.ok(calls[0][2].includes('__restart-helper'))
    assert.ok(calls[0][2].includes('--wait-pid'))
    assert.ok(calls[0][2].includes('12345'))
    assert.deepEqual(calls[1], ['terminate', 12345, { graceMs: 8000 }])
  } finally {
    await new Promise((r) => server.close(r))
    t.cleanup()
  }
})

test('restart 助手：等待旧进程退出后自动执行 start', async () => {
  const t = tempHome()
  const old = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 150)'], { stdio: 'ignore' })
  try {
    const marker = join(t.dir, 'started.json')
    const script = join(t.dir, 'fake-start.mjs')
    writeFileSync(script, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))\n`)
    const { runRestartHelper } = await import('../../src/daemon/restart.js')
    const out = lines()
    const code = await runRestartHelper({ waitPid: old.pid, home: t.dir, port: 18733, scriptPath: script, out })
    assert.equal(code, 0)
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), ['start', '--no-open', '--home', t.dir, '--port', '18733'])
    assert.match(out.text(), /旧守护进程已退出/)
  } finally {
    old.kill('SIGKILL')
    t.cleanup()
  }
})

test('restart：帮助信息包含安全重启命令', async () => {
  const t = tempHome()
  try {
    const out = lines()
    assert.equal(await main(['--help'], { out }), 0)
    assert.match(out.text(), /restart\s+安全重启/)
  } finally { t.cleanup() }
})

test('start：端口参数不合法时退出码 2', () => {
  const t = tempHome()
  try {
    const env = { CHORUS_HOME: join(t.dir, 'h') }
    for (const bad of ['80', 'abc', '70000']) {
      const r = run(['start', '--no-open', '--port', bad], env)
      assert.equal(r.status, 2, bad)
      assert.match(r.stdout, /端口必须是 1024-65535/)
    }
    assert.equal(existsSync(join(env.CHORUS_HOME, 'daemon.json')), false)
  } finally { t.cleanup() }
})

test('start --port：端口被其他程序占用时明确报错，不启动守护进程', async () => {
  const t = tempHome()
  const blocker = createServer()
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  try {
    const port = blocker.address().port
    const env = { CHORUS_HOME: join(t.dir, 'h') }
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [BIN, 'start', '--no-open', '--port', String(port)], { env: { ...process.env, ...env } })
      let out = ''
      c.stdout.on('data', (d) => (out += d))
      const timer = setTimeout(() => c.kill('SIGKILL'), 20_000)
      c.on('close', (code) => { clearTimeout(timer); resolve({ code, out }) })
    })
    assert.equal(r.code, 1)
    assert.match(r.out, new RegExp(`端口 ${port} 已被其他程序占用`))
    assert.equal(existsSync(join(env.CHORUS_HOME, 'daemon.json')), false)
  } finally { blocker.close(); t.cleanup() }
})

test('start：守护进程启动后立即退出时报告失败并附日志，不等满 15 秒', async () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'h')
    const layout = createLayout(home)
    const { platform } = fakePlatform(home)
    platform.process = {
      ...platform.process,
      isAlive: () => false,
      spawnDetached: () => {
        mkdirSync(layout.logsDir, { recursive: true })
        writeFileSync(layout.daemonLog, '第一行\nError: boom at startup\n')
        return { pid: 2 ** 22 + 7 }
      },
    }
    const out = lines()
    const began = Date.now()
    assert.equal(await main(['start', '--no-open'], { platform, out }), 1)
    assert.ok(Date.now() - began < 5000)
    assert.match(out.text(), /启动后立即退出[\s\S]*Error: boom at startup/)
  } finally { t.cleanup() }
})

test('stop / status：daemon.json 指向已退出的进程时清理记录，不终止任何进程', () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'h')
    mkdirSync(home, { recursive: true })
    const rec = { pid: 2 ** 22 + 11, port: 1, version: '0', startedAt: new Date().toISOString() }
    writeFileSync(join(home, 'daemon.json'), JSON.stringify(rec))
    const env = { CHORUS_HOME: home }
    assert.equal(run(['status'], env).status, 3)
    const s = run(['stop'], env)
    assert.equal(s.status, 0)
    assert.match(s.stdout, /未运行/)
    assert.equal(existsSync(join(home, 'daemon.json')), false)
  } finally { t.cleanup() }
})

test('stop：pid 存活但端口无应答时不终止（可能是被复用的无关进程），--force 才终止', async () => {
  const t = tempHome()
  const bystander = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { detached: true, stdio: 'ignore' })
  bystander.unref()
  try {
    const home = join(t.dir, 'h')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'daemon.json'), JSON.stringify({ pid: bystander.pid, port: 9, version: '0', startedAt: new Date().toISOString() }))
    const env = { CHORUS_HOME: home }
    const refuse = run(['stop'], env)
    assert.equal(refuse.status, 1)
    assert.match(refuse.stdout, /无法确认/)
    assert.equal(isAlive(bystander.pid), true, '未经 --force 不得终止')
    const exited = new Promise((r) => bystander.once('exit', r))
    const forced = await runAsync(['stop', '--force'], env)
    assert.equal(forced.status, 0, forced.stdout)
    await exited
    assert.equal(isAlive(bystander.pid), false)
  } finally {
    try { process.kill(-bystander.pid, 'SIGKILL') } catch { /* 已退出 */ }
    try { process.kill(bystander.pid, 'SIGKILL') } catch { /* 已退出 */ }
    t.cleanup()
  }
})

test('daemon：已有健康的守护进程时第二个 daemon 进程正常退出（单实例）', () => {
  const t = tempHome()
  const env = { CHORUS_HOME: join(t.dir, 'h') }
  try {
    const s = run(['start', '--no-open', '--port', '0'], env)
    assert.equal(s.status, 0, s.stdout)
    const first = JSON.parse(readFileSync(join(env.CHORUS_HOME, 'daemon.json'), 'utf8'))
    const second = run(['daemon'], env)
    assert.equal(second.status, 0, second.stdout + second.stderr)
    assert.match(second.stdout, /已在运行/)
    assert.equal(JSON.parse(readFileSync(join(env.CHORUS_HOME, 'daemon.json'), 'utf8')).pid, first.pid, 'daemon.json 不被覆盖')
    assert.equal(isAlive(first.pid), true)
  } finally {
    const p = join(env.CHORUS_HOME, 'daemon.json')
    run(['stop'], env)
    if (existsSync(p)) { try { process.kill(JSON.parse(readFileSync(p, 'utf8')).pid, 'SIGKILL') } catch { /* 已退出 */ } }
    t.cleanup()
  }
})

test('start：settings.openBrowserOnStart=false 时只打印链接', () => {
  const t = tempHome()
  const home = join(t.dir, 'h')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(createLayout(home).settingsJson, JSON.stringify({ openBrowserOnStart: false }))
    const s = run(['start', '--port', '0'], { CHORUS_HOME: home })
    assert.equal(s.status, 0, s.stdout)
    assert.match(s.stdout, /管理页面（一次性链接/)
    assert.ok(!/已在浏览器中打开/.test(s.stdout))
  } finally {
    run(['stop'], { CHORUS_HOME: home })
    t.cleanup()
  }
})

test('agent list：没有注册表缓存时用内置快照（离线可用）', () => {
  const t = tempHome()
  const home = join(t.dir, 'h')
  try {
    // 不启动守护进程，所以 registry/registry.json 不存在；以前这里会把快照数组再取一次 .agents，
    // 得到 undefined，于是永远打印「读不到智能体注册表」
    const r = run(['agent', 'list'], { CHORUS_HOME: home })
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
    assert.doesNotMatch(r.stdout + r.stderr, /读不到智能体注册表/)
    assert.match(r.stdout, /claude-acp|opencode/, '快照里的条目应该被列出来')
  } finally {
    t.cleanup()
  }
})
