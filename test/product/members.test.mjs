import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { MemberRegistry } from '../../src/daemon/members.js'
import { makeMemberId } from '../../src/daemon/member-schema.js'
import { createLayout } from '../../src/layout.js'
import { tempHome, memorySecrets, startTestDaemon, memberInput } from './helpers.mjs'

function reg(t, secrets = memorySecrets()) {
  return new MemberRegistry({ layout: createLayout(join(t.dir, 'home')), secrets, checkCwd: false })
}
const input = (over = {}) => {
  const scope = over.id || 'alice'
  return {
    name: 'Alice',
    agent: { registryId: 'claude-acp', cwd: '/tmp' },
    feishu: { appId: 'cli_a', appSecretRef: `secret://${scope}/feishu.appSecret`, ownerOpenId: 'ou_1' },
    ...over,
  }
}

test('读盘升级：旧字段 toolAccounts 换算成 env', () => {
  const r = new MemberRegistry({ layout: createLayout('/tmp/ocb-legacy-env'), secrets: memorySecrets(), checkCwd: false })
  const m = r.validate(input({ id: 'x1', toolAccounts: [{ name: 'npm', envKey: 'NPM_TOKEN', valueRef: 'secret://x1/tool.npm' }] }))
  assert.deepEqual(m.env, [{ key: 'NPM_TOKEN', valueRef: 'secret://x1/tool.npm' }])
  assert.equal('toolAccounts' in m, false)
})

test('读盘：member.json 里多出来的旧字段被忽略，不报错', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    r.create(input())
    // 旧版本写进 member.json 的字段（已经不在当前模型里）：读盘静默丢弃，不影响加载与保存
    const disk = JSON.parse(readFileSync(r.layout.memberJson('alice'), 'utf8'))
    writeFileSync(r.layout.memberJson('alice'), JSON.stringify({ ...disk, legacySource: { name: 'old', at: '2024-01-01T00:00:00.000Z' } }))
    const r2 = reg(t)
    const m = r2.get('alice')
    assert.equal(m.id, 'alice')
    assert.equal('legacySource' in m, false)
    assert.equal('legacySource' in r2.update('alice', { name: 'Alice2' }), false)
    assert.equal('legacySource' in JSON.parse(readFileSync(r.layout.memberJson('alice'), 'utf8')), false, '写回时不再保留旧字段')
  } finally { t.cleanup() }
})

test('创建成员：落盘 member.json、建沙盒目录与会话目录，默认值正确', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const m = r.create(input())
    assert.equal(m.id, 'alice')
    assert.equal(m.enabled, true)
    assert.deepEqual(m.feishu.access, { mode: 'owner', allowFrom: [] }, '默认仅创建者本人')
    assert.deepEqual(m.feishu.bots, { enabled: true, blockedAppIds: [] }, '智体之间默认同群互通')
    assert.equal(m.github.mode, 'off')
    assert.deepEqual(m.env, [])
    const l = r.layout
    assert.ok(statSync(l.memberHome('alice')).isDirectory())
    assert.ok(statSync(l.memberSessionsDir('alice')).isDirectory())
    const disk = JSON.parse(readFileSync(l.memberJson('alice'), 'utf8'))
    assert.equal(disk.name, 'Alice')
    if (process.platform !== 'win32') assert.equal(statSync(l.memberJson('alice')).mode & 0o777, 0o600) // Windows 没有 POSIX 权限位
  } finally { t.cleanup() }
})

test('重新载入：从磁盘读回同样的成员，损坏的 member.json 被跳过', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    r.create(input())
    r.create(input({ name: 'Bob', id: 'bob' }))
        mkdirSync(r.layout.memberDir('broken'), { recursive: true })
    writeFileSync(r.layout.memberJson('broken'), '{not json')
    const r2 = reg(t)
    assert.deepEqual(r2.list().map((m) => m.id).sort(), ['alice', 'bob'])
  } finally { t.cleanup() }
})

test('id 冲突返回 member_exists；非 ASCII 名字生成合法 id', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    r.create(input({ id: 'alice' }))
    assert.throws(() => r.create(input({ id: 'alice' })), (e) => e.code === 'member_exists' && e.status === 409)
    const id = makeMemberId('小明', (x) => r.has(x))
    assert.match(id, /^member-[a-z0-9]{4}$/)
    const m = r.create(input({ name: '小明', id }))
    assert.equal(m.id, id)
  } finally { t.cleanup() }
})

test('校验：缺字段、非法 id、相对路径、明文密钥、跨成员引用、保留环境变量名', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const bad = (over, field) => assert.throws(() => r.validate(input({ id: 'x1', ...over })), (e) => e.code === 'invalid_member' && (!field || e.extra.field === field), JSON.stringify(over))
    bad({ id: 'x1', name: '' }, 'name')
    bad({ agent: { registryId: 'claude-acp', cwd: 'relative' } }, 'agent.cwd')
    bad({ feishu: { appId: 'a', appSecretRef: 'plain-secret' } }, 'feishu.appSecretRef')
    bad({ feishu: { appId: 'a', appSecretRef: 'secret://other/feishu.appSecret' } }, 'feishu.appSecretRef')
    bad({ feishu: { appId: 'a', appSecretRef: 'secret://x1/s', domain: 'x' } }, 'feishu.domain')
    bad({ github: { mode: 'pat', pat: { tokenRef: 'ghp_plaintext' } } }, 'github.pat.tokenRef')
    bad({ github: { mode: 'app', app: { appId: '1' } } })
    bad({ env: [{ key: 'PATH', valueRef: 'secret://x1/env.PATH' }] }, 'env[0].key')
    bad({ env: [{ key: 'HOME', valueRef: 'secret://x1/env.HOME' }] }, 'env[0].key')
    bad({ env: [{ key: 'GH_TOKEN', valueRef: 'secret://x1/env.GH_TOKEN' }] })
    bad({ env: [{ key: 'FOO', valueRef: 'secret://x1/env.FOO' }, { key: 'FOO', valueRef: 'secret://x1/env.FOO2' }] })
    assert.throws(() => r.validate({ ...input(), id: 'Bad_ID', feishu: { appId: 'a', appSecretRef: 'secret://alice/s' } }), (e) => e.extra.field === 'id')
    // 合法的环境变量与 github app
    assert.doesNotThrow(() => r.validate(input({ id: 'x1', env: [{ key: 'NPM_TOKEN', valueRef: 'secret://x1/env.NPM_TOKEN' }], github: { mode: 'app', app: { appId: '1', privateKeyRef: 'secret://x1/github.privateKey' } } })))
  } finally { t.cleanup() }
})

test('update 使用 JSON Merge Patch：嵌套合并、数组整体替换、id/createdAt 不可改', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const m0 = r.create(input())
    const m1 = r.update('alice', { id: 'evil', createdAt: '2000-01-01', agent: { model: 'opus' }, feishu: { access: { mode: 'custom', allowFrom: ['ou_1', 'ou_2'] }, bots: { enabled: false } } })
    assert.equal(m1.id, 'alice')
    assert.equal(m1.createdAt, m0.createdAt)
    assert.equal(m1.agent.model, 'opus')
    assert.equal(m1.agent.registryId, 'claude-acp')
    assert.deepEqual(m1.feishu.access, { mode: 'custom', allowFrom: ['ou_1', 'ou_2'] })
    assert.equal(m1.feishu.bots.enabled, false)
    // 非 custom 档不保留名单，避免切回自定义时冒出旧名单
    const m3 = r.update('alice', { feishu: { access: { mode: 'chat' } } })
    assert.deepEqual(m3.feishu.access, { mode: 'chat', allowFrom: [] })
    const m2 = r.update('alice', { agent: { model: null } })
    assert.equal(m2.agent.model, null)
    assert.throws(() => r.update('ghost', {}), (e) => e.code === 'member_not_found')
  } finally { t.cleanup() }
})

test('remove 删除成员目录并清理名下全部密钥', async () => {
  const t = tempHome()
  try {
    const secrets = memorySecrets()
    const r = reg(t, secrets)
    await secrets.set('secret://alice/feishu.appSecret', 's')
    r.create(input())
    await r.remove('alice')
    assert.equal(existsSync(r.layout.memberDir('alice')), false)
    assert.equal(secrets.map.size, 0)
    assert.equal(r.has('alice'), false)
  } finally { t.cleanup() }
})

test('HTTP：成员 CRUD、密钥暂存过户、restartRequired、删除', async () => {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('work')
    const staged = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'super-secret-value' })
    assert.equal(staged.status, 200)
    assert.match(staged.json.ref, /^secret:\/\/_flow-s[0-9a-f]+\/feishu\.appSecret$/)
    assert.ok(!staged.text.includes('super-secret-value'))

    const created = await h.api('POST', '/api/members', { ...memberInput(cwd, { feishu: { appId: 'cli_x', appSecretRef: staged.json.ref, ownerOpenId: 'ou_me' } }), start: false })
    assert.equal(created.status, 201, created.text)
    const id = created.json.id
    assert.equal(id, 'alice-bot')
    assert.equal(created.json.feishu.appSecretRef, `secret://${id}/feishu.appSecret`)
    assert.equal(await h.secrets.get(`secret://${id}/feishu.appSecret`), 'super-secret-value')
    assert.equal(await h.secrets.get(staged.json.ref), null, '暂存密钥已过户并删除')
    assert.ok(!readFileSync(h.daemon.ctx.layout.memberJson(id), 'utf8').includes('super-secret-value'), 'member.json 无明文')
    assert.equal(created.json.status.state, 'stopped')

    // 过期/不存在的暂存引用
    const stale = await h.api('POST', '/api/members', { ...memberInput(cwd, { name: 'B', feishu: { appId: 'c', appSecretRef: staged.json.ref } }), start: false })
    assert.equal(stale.status, 400)
    assert.equal(stale.json.error, 'secret_ref_expired')

    const list = await h.api('GET', '/api/members')
    assert.equal(list.json.members.length, 1)
    const one = await h.api('GET', `/api/members/${id}`)
    assert.equal(one.json.name, 'Alice Bot')

    const patched = await h.api('PATCH', `/api/members/${id}`, { feishu: { access: { mode: 'custom', allowFrom: ['ou_me', 'ou_2'] } } })
    assert.equal(patched.status, 200)
    assert.equal(patched.json.restartRequired, false)

    assert.equal((await h.api('GET', '/api/members/nope')).json.error, 'member_not_found')
    assert.equal((await h.api('POST', '/api/members', { name: '' })).status, 400)

    const del = await h.api('DELETE', `/api/members/${id}`)
    assert.equal(del.status, 200)
    assert.equal(await h.secrets.get(`secret://${id}/feishu.appSecret`), null)
    assert.equal((await h.api('GET', '/api/members')).json.members.length, 0)
  } finally { await h.close() }
})

test('HTTP：启动失败记录 error 状态并返回业务错误码（智能体未选择、未安装），停止后回到 stopped', async () => {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('work')
    const staged = await h.api('POST', '/api/secrets/stage', { key: 's', value: 'v' })
    const c = await h.api('POST', '/api/members', { ...memberInput(cwd, { feishu: { appId: 'c', appSecretRef: staged.json.ref } }), start: false })
    const id = c.json.id
    // 本机没有安装注册表里的 claude-acp：启动在智能体环节失败，错误码与状态里的一致
    const s = await h.api('POST', `/api/members/${id}/start`, {})
    assert.equal(s.status, 409, s.text)
    assert.equal(s.json.error, 'agent_not_installed')
    const st = await h.api('GET', `/api/members/${id}/status`)
    assert.equal(st.json.state, 'error')
    assert.equal(st.json.error.code, 'agent_not_installed')
    const stop = await h.api('POST', `/api/members/${id}/stop`, {})
    assert.equal(stop.json.state, 'stopped')

    // 迁移导入后尚未选择智能体：专用错误码
    await h.api('PATCH', `/api/members/${id}`, { agent: { registryId: 'unmapped' } })
    const u = await h.api('POST', `/api/members/${id}/start`, {})
    assert.equal(u.status, 409)
    assert.equal(u.json.error, 'agent_unmapped')
    assert.equal((await h.api('GET', `/api/members/${id}/status`)).json.error.code, 'agent_unmapped')
  } finally { await h.close() }
})

test('权限请求：默认全部放行，勾中的类别才要确认；校验类别；合并补丁', async () => {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('work')
    const staged = await h.api('POST', '/api/secrets/stage', { key: 's', value: 'v' })
    const base = memberInput(cwd, { feishu: { appId: 'c', appSecretRef: staged.json.ref } })
    const bad = await h.api('POST', '/api/members', { ...base, permissions: { askKinds: ['yolo'] }, start: false })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.field, 'permissions.askKinds')
    const bad2 = await h.api('POST', '/api/members', { ...base, permissions: { askKinds: 'execute' }, start: false })
    assert.equal(bad2.status, 400, '必须是数组')
    assert.equal(bad2.json.field, 'permissions.askKinds')
    const c = await h.api('POST', '/api/members', { ...base, start: false })
    assert.equal(c.status, 201, c.text)
    assert.deepEqual(c.json.permissions, { askKinds: [] })
    const p = await h.api('PATCH', `/api/members/${c.json.id}`, { permissions: { askKinds: ['edit', 'edit', 'fetch'] } })
    assert.deepEqual(p.json.permissions, { askKinds: ['edit', 'fetch'] }, '去重且按固定顺序')
    // 旧字段 mode 只在读盘升级时换算，PATCH 里不再生效
    const q = await h.api('PATCH', `/api/members/${c.json.id}`, { permissions: { mode: 'ask' } })
    assert.deepEqual(q.json.permissions, { askKinds: ['edit', 'fetch'] })
  } finally { await h.close() }
})

test('设置 favoriteDirs：绝对路径、不重复、最多 12 个；非法值整体拒绝', async () => {
  const h = await startTestDaemon()
  try {
    assert.deepEqual((await h.api('GET', '/api/settings')).json.favoriteDirs, [])
    const ok = await h.api('PATCH', '/api/settings', { favoriteDirs: ['/a', '/b'] })
    assert.deepEqual(ok.json.favoriteDirs, ['/a', '/b'])
    for (const v of [['rel/path'], ['/a', '/a'], Array.from({ length: 13 }, (_, i) => `/d${i}`), [1], 'x']) {
      const r = await h.api('PATCH', '/api/settings', { favoriteDirs: v })
      assert.equal(r.status, 400, JSON.stringify(v))
      assert.equal(r.json.field, 'favoriteDirs')
    }
    assert.deepEqual((await h.api('GET', '/api/settings')).json.favoriteDirs, ['/a', '/b'], '被拒绝的请求不改变已存的值')
  } finally { await h.close() }
})
