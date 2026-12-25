import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempHome } from './helpers.mjs'
import { createPlatform } from '../../src/platform/index.js'
import { createLayout } from '../../src/layout.js'
import { main } from '../../bin/chorus.js'
import { BRAND } from '../../src/brand.js'

const BIN = fileURLToPath(new URL('../../bin/chorus.js', import.meta.url))

function run(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30_000 })
}

test('--version 与 --help', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(run(['--version']).stdout.trim(), pkg.version)
  const h = run(['--help'])
  assert.match(h.stdout, new RegExp(`用法：${BRAND.command}`))
  assert.equal(run(['bogus']).status, 2)
})

test('CLI 健康检查只接受 Chorus 守护进程', async () => {
  const t = tempHome()
  const home = join(t.dir, 'home')
  mkdirSync(home, { recursive: true })
  const layout = createLayout(home)
  let name = BRAND.npmName
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, name, version: '0.1.2' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    writeFileSync(layout.daemonJson, JSON.stringify({ pid: process.pid, port: server.address().port, version: '0.1.2', startedAt: new Date().toISOString() }))
    const platform = { chorusHome: () => home, process: { isAlive: () => true } }
    const out = []
    assert.equal(await main(['status'], { platform, out: (line) => out.push(line) }), 0)
    name = 'other'
    assert.equal(await main(['status'], { platform, out: (line) => out.push(line) }), 3)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    t.cleanup()
  }
})

test('start --no-open → status → open → stop 完整生命周期（临时 CHORUS_HOME，随机端口）', async () => {
  const t = tempHome()
  const env = { CHORUS_HOME: join(t.dir, 'home') }
  try {
    assert.equal(run(['status'], env).status, 3, '未运行')
    assert.equal(run(['open'], env).status, 1)
    const s = run(['start', '--no-open', '--port', '0'], env)
    assert.equal(s.status, 0, s.stdout + s.stderr)
    const m = /http:\/\/127\.0\.0\.1:(\d+)\/auth\/exchange\?token=([\w-]+)/.exec(s.stdout)
    assert.ok(m, s.stdout)
    const dj = JSON.parse(readFileSync(join(env.CHORUS_HOME, 'daemon.json'), 'utf8'))
    assert.equal(String(dj.port), m[1])

    const st = run(['status'], env)
    assert.equal(st.status, 0)
    assert.match(st.stdout, /运行中/)

    // CLI 打印的链接可以换取 Cookie（令牌由 CLI 写入文件，守护进程读取）
    const ex = await fetch(m[0], { redirect: 'manual' })
    assert.equal(ex.status, 302)
    const cookie = ex.headers.get('set-cookie').split(';')[0]
    assert.equal((await fetch(`http://127.0.0.1:${dj.port}/api/session`, { headers: { cookie } })).status, 200)

    // 再次 start：不会起第二个守护进程
    const again = run(['start', '--no-open'], env)
    assert.match(again.stdout, /已在运行/)
    assert.equal(JSON.parse(readFileSync(join(env.CHORUS_HOME, 'daemon.json'), 'utf8')).pid, dj.pid)

    // --no-open：测试中不得真实打开浏览器
    const o = run(['open', '--no-open'], env)
    assert.equal(o.status, 0)
    assert.match(o.stdout, /auth\/exchange\?token=/)

    const stop = run(['stop'], env)
    assert.equal(stop.status, 0, stop.stdout + stop.stderr)
    assert.match(stop.stdout, /已停止/)
    assert.equal(createPlatform().process.isAlive(dj.pid), false)
    assert.equal(run(['status'], env).status, 3)
  } finally {
    const p = join(env.CHORUS_HOME, 'daemon.json')
    if (existsSync(p)) { try { process.kill(JSON.parse(readFileSync(p, 'utf8')).pid, 'SIGKILL') } catch { /* 已退出 */ } }
    t.cleanup()
  }
})

test('win32 which 扫描数据目录 bin：一键安装的智能体装完即被发现', () => {
  const t = tempHome()
  try {
    const chorusHome = join(t.dir, 'chorus-home')
    const p = createPlatform({ platform: 'win32', homeDir: join(t.dir, 'home'), env: { CHORUS_HOME: chorusHome, APPDATA: join(t.dir, 'appdata'), PATH: process.env.PATH } })
    mkdirSync(join(chorusHome, 'bin'), { recursive: true })
    writeFileSync(join(chorusHome, 'bin', 'agy-probe.exe'), 'placeholder')
    // install.js 把二进制放到 <数据目录>/bin；探测的 which 必须能按命令名找到它
    assert.equal(p.process.which('agy-probe'), join(chorusHome, 'bin', 'agy-probe.exe'))
  } finally {
    t.cleanup()
  }
})
