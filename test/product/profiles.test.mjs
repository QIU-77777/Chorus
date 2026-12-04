/** 当前档案：保存、changed、updatedAt、体积与 MCP 上限。契约 §3.4、§11 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startTestDaemon, tempHome } from './helpers.mjs'
import { ProfileStore, normalizeProfile, PROFILE_MAX_BYTES, MAX_MCP_SERVERS, profileHashOf } from '../../src/daemon/profiles.js'
import { createLayout } from '../../src/layout.js'

async function withMember(fn) {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('work')
    const staged = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 's' })
    const c = await h.api('POST', '/api/members', {
      id: 'alice', name: 'Alice', start: false,
      environment: { name: '工程组', dirs: [{ path: cwd, primary: true }] },
      profile: { agent: { registryId: 'claude-acp', model: null, thoughtLevel: null, role: '审查员', instructions: '只评审' }, permissions: { kinds: {} }, mcpServers: [] },
      feishu: { appId: 'cli_a', appSecretRef: staged.json.ref },
    })
    assert.equal(c.status, 201, c.text)
    await fn(h, c.json)
  } finally { await h.close() }
}

const base = () => ({ agent: { registryId: 'claude-acp', model: null, thoughtLevel: null, extraArgs: [], role: '审查员', instructions: '只评审' }, permissions: { kinds: {} }, mcpServers: [] })

test('创建成员即生成当前档案；MemberView 带频道、头像与环境名', async () => {
  await withMember(async (h, m) => {
    assert.equal('profileVersion' in m, false)
    assert.equal(m.avatar, null)
    assert.deepEqual(m.channels, { admin: true, feishu: true })
    assert.match(m.environmentId, /^environment-[a-z0-9]{4}$/)
    assert.equal(m.environmentName, '工程组')
    assert.deepEqual(m.agent, { registryId: 'claude-acp', model: null, role: '审查员' })
    const p = await h.api('GET', '/api/members/alice/profile')
    assert.equal(p.status, 200)
    assert.deepEqual(Object.keys(p.json).sort(), ['profile', 'updatedAt'])
    assert.equal(p.json.profile.agent.instructions, '只评审')
    assert.ok(Number.isFinite(Date.parse(p.json.updatedAt)))
    const disk = JSON.parse(readFileSync(h.daemon.ctx.layout.memberProfileJson('alice'), 'utf8'))
    assert.deepEqual(Object.keys(disk).sort(), ['profile', 'updatedAt', 'version'])
    assert.equal('versions' in disk, false)
    assert.equal('current' in disk, false)
  })
})

test('保存更新当前档案并返回 updatedAt 与 changed；相同内容保留 updatedAt', async () => {
  await withMember(async (h) => {
    const before = (await h.api('GET', '/api/members/alice/profile')).json
    const p2 = { ...base(), agent: { ...base().agent, model: 'opus', instructions: '只评审，不改代码' }, permissions: { kinds: { execute: 'ask' } } }
    const r2 = await h.api('PUT', '/api/members/alice/profile', { profile: p2 })
    assert.equal(r2.status, 200, r2.text)
    assert.deepEqual(r2.json.changed, ['agent.model', 'agent.instructions', 'permissions.kinds'])
    assert.equal(r2.json.restartRequired, false)
    assert.ok(r2.json.updatedAt >= before.updatedAt)
    const savedAt = r2.json.updatedAt
    assert.equal((await h.api('GET', '/api/members/alice')).json.feishu.appId, 'cli_a')

    const same = await h.api('PUT', '/api/members/alice/profile', { profile: p2 })
    assert.deepEqual(same.json, { updatedAt: savedAt, changed: [], restartRequired: false })

    const r3 = await h.api('PUT', '/api/members/alice/profile', { profile: { ...p2, mcpServers: [{ name: 'gh', type: 'stdio', command: 'gh-mcp', args: ['--readonly'], env: { GH_TOKEN: '{{env.GH_READ_TOKEN}}' } }] } })
    assert.deepEqual(r3.json.changed, ['mcpServers'])
    const current = await h.api('GET', '/api/members/alice/profile')
    assert.equal(current.json.updatedAt, r3.json.updatedAt)
    assert.equal(current.json.profile.agent.model, 'opus')
    assert.equal('versions' in current.json, false)
    assert.equal('current' in current.json, false)
    assert.equal((await h.api('GET', '/api/members/alice/profile/versions/1')).status, 404)
    assert.equal((await h.api('POST', '/api/members/alice/profile/rollback/1')).status, 404)
  })
})

test('restartRequired：成员在跑且改了智能体、启动参数或 MCP 列表', async () => {
  await withMember(async (h) => {
    h.daemon.ctx.supervisor.runs.set('alice', { state: 'running', since: Date.now(), error: null })
    const role = await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), agent: { ...base().agent, role: '新角色' } } })
    assert.equal(role.json.restartRequired, false)
    const args = await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), agent: { ...base().agent, role: '新角色', extraArgs: ['--x'] } } })
    assert.equal(args.json.restartRequired, true)
    const agent = await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), agent: { ...base().agent, role: '新角色', extraArgs: ['--x'], registryId: 'codex-acp' } } })
    assert.equal(agent.json.restartRequired, true)
    h.daemon.ctx.supervisor.runs.delete('alice')
  })
})

test('校验：64 KB 上限、MCP 最多 12 个、MCP 类型与字段、角色与分工长度', async () => {
  await withMember(async (h) => {
    const bad = async (profile, field) => {
      const r = await h.api('PUT', '/api/members/alice/profile', { profile })
      assert.equal(r.status, 400, JSON.stringify(profile).slice(0, 200))
      assert.equal(r.json.error, 'invalid_member')
      if (field) assert.equal(r.json.field, field)
    }
    const stdio = (i) => ({ name: `s${i}`, type: 'stdio', command: 'x' })
    await bad({ ...base(), mcpServers: Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, i) => stdio(i)) }, 'mcpServers')
    await bad({ ...base(), mcpServers: [{ name: 'a', type: 'sse', url: 'https://x' }] }, 'mcpServers[0].type')
    await bad({ ...base(), mcpServers: [{ name: 'a', type: 'http', url: 'ftp://x' }] }, 'mcpServers[0].url')
    await bad({ ...base(), mcpServers: [stdio(1), stdio(1)] }, 'mcpServers[1].name')
    await bad({ ...base(), agent: { ...base().agent, role: '一二三四五六七八九十一二三' } }, 'agent.role')
    await bad({ ...base(), agent: { ...base().agent, instructions: 'x'.repeat(4001) } }, 'agent.instructions')
    const big = Array.from({ length: MAX_MCP_SERVERS }, (_, i) => ({ ...stdio(i), args: ['y'.repeat(6000)] }))
    await bad({ ...base(), mcpServers: big }, 'profile')
    assert.equal((await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), mcpServers: Array.from({ length: MAX_MCP_SERVERS }, (_, i) => stdio(i)) } })).status, 200)
    assert.equal((await h.api('PUT', '/api/members/alice/profile', {})).status, 400)
    assert.equal((await h.api('GET', '/api/members/nobody/profile')).json.error, 'member_not_found')
  })
})

test('ProfileStore：get 返回当前档案，save 相同内容不写盘，remove 删除文件', () => {
  const t = tempHome()
  try {
    const layout = createLayout(t.dir)
    let now = '2026-01-01T00:00:00.000Z'
    const store = new ProfileStore({ layout, now: () => now })
    assert.equal(store.get('alice'), null)
    assert.equal(store.updatedAt('alice'), null)
    assert.deepEqual(store.create('alice', base()).changed, [])
    assert.equal(store.get('alice').agent.role, '审查员')
    assert.equal(store.updatedAt('alice'), now)
    const first = readFileSync(layout.memberProfileJson('alice'), 'utf8')
    now = '2026-01-02T00:00:00.000Z'
    assert.deepEqual(store.save('alice', base()), { updatedAt: '2026-01-01T00:00:00.000Z', changed: [] })
    assert.equal(readFileSync(layout.memberProfileJson('alice'), 'utf8'), first)
    assert.deepEqual(store.save('alice', { ...base(), agent: { ...base().agent, model: 'opus' } }), { updatedAt: now, changed: ['agent.model'] })
    assert.equal(store.updatedAt('alice'), now)
    store.remove('alice')
    assert.equal(store.get('alice'), null)
  } finally { t.cleanup() }
})

test('normalizeProfile 与 profileHashOf：字段顺序稳定，规范化后的内容得到 12 位哈希', () => {
  const a = normalizeProfile(base())
  const b = normalizeProfile({ mcpServers: [], permissions: {}, agent: { instructions: '只评审', role: '审查员', extraArgs: [], registryId: 'claude-acp' } })
  assert.match(profileHashOf(a), /^[0-9a-f]{12}$/)
  assert.equal(profileHashOf(a), profileHashOf(b))
  assert.notEqual(profileHashOf(a), profileHashOf(normalizeProfile({ ...base(), agent: { ...base().agent, thoughtLevel: 'high' } })))
  assert.equal(normalizeProfile({ agent: {} }).agent.registryId, 'unmapped')
  assert.throws(() => normalizeProfile({ ...base(), agent: { ...base().agent, instructions: '中'.repeat(4000) }, mcpServers: Array.from({ length: 12 }, (_, i) => ({ name: `n${i}`, type: 'stdio', command: 'c', args: ['中'.repeat(1500)] })) }), (e) => e.extra.field === 'profile')
  assert.ok(PROFILE_MAX_BYTES === 64 * 1024)
})
