import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempHome } from './helpers.mjs'
import { createPlatform } from '../../src/platform/index.js'
import { BRAND } from '../../src/brand.js'

const BIN = fileURLToPath(new URL('../../bin/ocb.js', import.meta.url))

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

test('start --no-open → status → open → stop 完整生命周期（临时 OCB_HOME，随机端口）', async () => {
  const t = tempHome()
  const env = { OCB_HOME: join(t.dir, 'home') }
  try {
    assert.equal(run(['status'], env).status, 3, '未运行')
    assert.equal(run(['open'], env).status, 1)
    const s = run(['start', '--no-open', '--port', '0'], env)
    assert.equal(s.status, 0, s.stdout + s.stderr)
    const m = /http:\/\/127\.0\.0\.1:(\d+)\/auth\/exchange\?token=([\w-]+)/.exec(s.stdout)
    assert.ok(m, s.stdout)
    const dj = JSON.parse(readFileSync(join(env.OCB_HOME, 'daemon.json'), 'utf8'))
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
    assert.equal(JSON.parse(readFileSync(join(env.OCB_HOME, 'daemon.json'), 'utf8')).pid, dj.pid)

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
    const p = join(env.OCB_HOME, 'daemon.json')
    if (existsSync(p)) { try { process.kill(JSON.parse(readFileSync(p, 'utf8')).pid, 'SIGKILL') } catch { /* 已退出 */ } }
    t.cleanup()
  }
})
