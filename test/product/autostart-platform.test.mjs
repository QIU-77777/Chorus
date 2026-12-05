/**
 * T6：开机自启 Platform 实现的非 dry-run 路径（macOS launchd）。
 * 执行器全部是 mock：不调用真实 launchctl，plist 写进临时目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPlatform } from '../../src/platform/index.js'
import { BRAND } from '../../src/brand.js'
import { tempHome } from './helpers.mjs'

function setup(t, { execImpl, env = {} } = {}) {
  const calls = []
  const exec = async (file, args) => {
    calls.push([file, ...args])
    return execImpl ? execImpl(file, args, calls) : { code: 0, stdout: '', stderr: '' }
  }
  const p = createPlatform({ platform: 'darwin', homeDir: t.dir, uid: 501, exec, env })
  const o = { nodePath: '/usr/local/bin/node', scriptPath: '/opt/chorus/bin/chorus.js', home: join(t.dir, 'chorus-home'), logFile: join(t.dir, 'chorus-home', 'logs', 'daemon.log') }
  const plist = join(t.dir, 'Library', 'LaunchAgents', `${BRAND.launchdLabel}.plist`)
  return { p, calls, o, plist }
}

test('launchd 安装：写 plist、先 bootout 再 bootstrap，并创建日志目录', async () => {
  const t = tempHome()
  try {
    const { p, calls, o, plist } = setup(t, { execImpl: (_f, a) => (a[0] === 'print' ? { code: 113, stdout: '', stderr: 'not found' } : { code: 0, stdout: '', stderr: '' }) })
    const r = await p.autostart.install(o)
    assert.equal(r.dryRun, false)
    assert.ok(existsSync(plist))
    assert.ok(readFileSync(plist, 'utf8').includes('<string>/opt/chorus/bin/chorus.js</string>'))
    assert.ok(existsSync(join(t.dir, 'chorus-home', 'logs')), 'launchd 不会替 StandardOutPath 建目录')
    assert.deepEqual(calls.filter((c) => c[1] !== 'print').map((c) => c.slice(0, 3)), [
      ['launchctl', 'bootout', `gui/501/${BRAND.launchdLabel}`],
      ['launchctl', 'bootstrap', 'gui/501'],
    ])
  } finally { t.cleanup() }
})

test('launchd 安装：内容未变且已加载时不重复 bootout（避免终止由它拉起的守护进程）', async () => {
  const t = tempHome()
  try {
    const first = setup(t, { execImpl: (_f, a) => (a[0] === 'print' ? { code: 113, stdout: '', stderr: '' } : { code: 0, stdout: '', stderr: '' }) })
    await first.p.autostart.install(first.o)
    const second = setup(t) // print 返回 0 = 已加载
    const r = await second.p.autostart.install(second.o)
    assert.equal(r.unchanged, true)
    assert.deepEqual(second.calls.map((c) => c[1]), ['print'])
  } finally { t.cleanup() }
})

test('launchd 安装：bootstrap 偶发失败时重试一次；两次都失败则抛错', async () => {
  const t = tempHome()
  try {
    let n = 0
    const flaky = setup(t, { execImpl: (_f, a) => {
      if (a[0] === 'print') return { code: 113, stdout: '', stderr: '' }
      if (a[0] === 'bootstrap') return ++n === 1 ? { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' } : { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    } })
    await flaky.p.autostart.install(flaky.o)
    assert.equal(flaky.calls.filter((c) => c[1] === 'bootstrap').length, 2)

    const broken = setup(t, { execImpl: (_f, a) => (a[0] === 'bootstrap' ? { code: 5, stdout: '', stderr: 'boom' } : { code: a[0] === 'print' ? 113 : 0, stdout: '', stderr: '' }) })
    await assert.rejects(() => broken.p.autostart.install({ ...broken.o, scriptPath: '/other.js' }), /launchctl 注册失败: boom/)
  } finally { t.cleanup() }
})

test('launchd：当前进程就是该 LaunchAgent 拉起的守护进程时，卸载不执行 bootout，只删除 plist', async () => {
  const t = tempHome()
  try {
    const plain = setup(t, { execImpl: (_f, a) => ({ code: a[0] === 'print' ? 113 : 0, stdout: '', stderr: '' }) })
    await plain.p.autostart.install(plain.o)
    const managed = setup(t, { env: { XPC_SERVICE_NAME: BRAND.launchdLabel } })
    await managed.p.autostart.uninstall()
    assert.deepEqual(managed.calls, [], '不得 bootout 自己')
    assert.equal(existsSync(managed.plist), false)
    // 自己被 launchd 管理时重新安装：只更新 plist，不调用 launchctl bootout / bootstrap
    await managed.p.autostart.install({ ...managed.o, scriptPath: '/new/chorus.js' })
    assert.ok(readFileSync(managed.plist, 'utf8').includes('/new/chorus.js'))
    assert.deepEqual(managed.calls, [])
  } finally { t.cleanup() }
})

test('launchd 卸载（普通进程）：bootout 后删除 plist，重复卸载不报错', async () => {
  const t = tempHome()
  try {
    const s = setup(t, { execImpl: (_f, a) => ({ code: a[0] === 'print' ? 113 : 0, stdout: '', stderr: '' }) })
    await s.p.autostart.install(s.o)
    s.calls.length = 0
    await s.p.autostart.uninstall()
    assert.deepEqual(s.calls[0].slice(0, 3), ['launchctl', 'bootout', `gui/501/${BRAND.launchdLabel}`])
    assert.equal(existsSync(s.plist), false)
    await s.p.autostart.uninstall()
  } finally { t.cleanup() }
})
