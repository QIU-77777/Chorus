import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { startTestDaemon } from './helpers.mjs'
import { SettingsStore } from '../../src/daemon/settings.js'
import { tailFile } from '../../src/daemon/handlers-core.js'

test('GET /api/system 返回版本、平台、端口与自启状态', async () => {
  const h = await startTestDaemon()
  try {
    const r = await h.api('GET', '/api/system')
    assert.equal(r.status, 200)
    assert.equal(r.json.command, 'chorus')
    assert.equal(r.json.platform, process.platform)
    assert.equal(r.json.port, h.daemon.port)
    assert.equal(r.json.home, h.daemon.ctx.layout.home)
    assert.equal(r.json.memberCount, 0)
    assert.equal(typeof r.json.autostart.installed, 'boolean')
  } finally { await h.close() }
})

test('POST /api/system/autostart dryRun 只返回计划，不改设置', async () => {
  const h = await startTestDaemon()
  try {
    const r = await h.api('POST', '/api/system/autostart', { enabled: true, dryRun: true })
    assert.equal(r.status, 200)
    assert.equal(r.json.dryRun, true)
    assert.ok(r.json.plan.installCommands.length > 0)
    assert.equal((await h.api('GET', '/api/settings')).json.autostart, false)
    assert.equal((await h.api('POST', '/api/system/autostart', { enabled: 'yes' })).status, 400)
  } finally { await h.close() }
})

test('设置：读取默认值、合法修改落盘、非法值与未知键整体拒绝', async () => {
  const h = await startTestDaemon()
  try {
    const d = await h.api('GET', '/api/settings')
    assert.equal(d.json.port, null)
    assert.equal(d.json.logLevel, 'info')
    const ok = await h.api('PATCH', '/api/settings', { logLevel: 'debug', openBrowserOnStart: false })
    assert.equal(ok.json.logLevel, 'debug')
    assert.equal(JSON.parse(readFileSync(h.daemon.ctx.layout.settingsJson, 'utf8')).logLevel, 'debug')
    const bad = await h.api('PATCH', '/api/settings', { logLevel: 'loud', port: 80 })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error, 'invalid_settings')
    assert.equal((await h.api('PATCH', '/api/settings', { nope: 1 })).json.field, 'nope')
    assert.equal((await h.api('GET', '/api/settings')).json.logLevel, 'debug', '被拒绝的补丁没有部分生效')
    assert.equal(new SettingsStore({ layout: h.daemon.ctx.layout }).get().logLevel, 'debug', '重新载入')
  } finally { await h.close() }
})

test('日志尾部：返回最后 N 行；成员日志不存在返回空数组', async () => {
  const h = await startTestDaemon()
  try {
    const f = join(h.home, 'x.log')
    writeFileSync(f, Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n') + '\n')
    assert.deepEqual(tailFile(f, 3), ['l7', 'l8', 'l9'])
    assert.deepEqual(tailFile(join(h.home, 'none.log')), [])
    const r = await h.api('GET', '/api/logs?lines=5')
    assert.ok(Array.isArray(r.json.lines))
    assert.ok(r.json.lines.some((l) => l.includes('守护进程已启动')))
    const cwd = h.mkdir('w')
    const st = await h.api('POST', '/api/secrets/stage', { key: 's', value: 'v' })
    const c = await h.api('POST', '/api/members', {
      name: 'logger',
      environment: { name: 'logger 的环境', dirs: [{ path: cwd }] },
      profile: { agent: { registryId: 'x' } },
      feishu: { appId: 'a', appSecretRef: st.json.ref },
      start: false,
    })
    assert.deepEqual((await h.api('GET', `/api/members/${c.json.id}/logs`)).json, { lines: [] })
  } finally { await h.close() }
})

test('目录选择器：列出子目录、隐藏目录默认不显示、拒绝相对路径与非目录', async () => {
  const h = await startTestDaemon()
  try {
    const root = h.mkdir('picker')
    h.mkdir('picker/b'); h.mkdir('picker/a'); h.mkdir('picker/.hidden')
    writeFileSync(join(root, 'file.txt'), 'x')
    const r = await h.api('GET', `/api/fs/dirs?path=${encodeURIComponent(root)}`)
    assert.deepEqual(r.json.entries.map((e) => e.name), ['a', 'b'])
    assert.equal(r.json.parent, h.home)
    // 盘符走单独接口，dirs 的响应形状不变
    assert.equal(r.json.drives, undefined)
    const hid = await h.api('GET', `/api/fs/dirs?path=${encodeURIComponent(root)}&hidden=1`)
    assert.deepEqual(hid.json.entries.map((e) => e.name), ['.hidden', 'a', 'b'])
    assert.equal((await h.api('GET', '/api/fs/dirs?path=relative')).json.error, 'invalid_path')
    assert.equal((await h.api('GET', `/api/fs/dirs?path=${encodeURIComponent(join(root, 'file.txt'))}`)).status, 400)
    assert.equal((await h.api('GET', '/api/fs/dirs')).status, 200)
  } finally { await h.close() }
})

test('目录选择器：指向别处的目录链接（Windows junction / 目录符号链接）也能进', async () => {
  const h = await startTestDaemon()
  try {
    // 用户常把大目录用 junction 链到别的盘；readdir 的 Dirent 对它 isDirectory() 为 false，
    // 只看 isDirectory() 会把这种目录整片藏掉。
    const root = h.mkdir('picker-link')
    const outside = h.mkdir('outside')
    symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const r = await h.api('GET', `/api/fs/dirs?path=${encodeURIComponent(root)}`)
    assert.deepEqual(r.json.entries.map((e) => e.name), ['linked'])
    const inside = await h.api('GET', `/api/fs/dirs?path=${encodeURIComponent(join(root, 'linked'))}`)
    assert.equal(inside.status, 200)
  } finally { await h.close() }
})

test('目录选择器：盘符接口总是返回数组（Windows 有盘符，macOS 为空）', async () => {
  const h = await startTestDaemon()
  try {
    const r = await h.api('GET', '/api/fs/drives')
    assert.equal(r.status, 200)
    assert.ok(Array.isArray(r.json.drives))
    for (const d of r.json.drives) assert.equal(typeof d, 'string')
  } finally { await h.close() }
})

test('暂存密钥：参数校验；响应与日志不含明文', async () => {
  const h = await startTestDaemon()
  try {
    assert.equal((await h.api('POST', '/api/secrets/stage', { key: '../x', value: 'v' })).status, 400)
    assert.equal((await h.api('POST', '/api/secrets/stage', { key: 'k', value: '' })).status, 400)
    const r = await h.api('POST', '/api/secrets/stage', { key: 'k', value: 'PLAINTEXT-123' })
    assert.ok(!r.text.includes('PLAINTEXT-123'))
    const log = readFileSync(h.daemon.ctx.layout.daemonLog, 'utf8')
    assert.ok(!log.includes('PLAINTEXT-123'))
  } finally { await h.close() }
})
