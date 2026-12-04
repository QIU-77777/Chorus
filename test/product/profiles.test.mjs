/** 档案版本：保存、changed、回退、体积与 MCP 上限。契约 §9.2、§11、§15（profiles.test.mjs 的验收项） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startTestDaemon } from './helpers.mjs'
import { diffProfile, normalizeProfile, PROFILE_MAX_BYTES, MAX_MCP_SERVERS } from '../../src/daemon/profiles.js'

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

test('创建成员即生成档案 v1；MemberView 带 profileVersion、环境名与只读的 agent 副本', async () => {
  await withMember(async (h, m) => {
    assert.equal(m.profileVersion, 1)
    assert.match(m.environmentId, /^environment-[a-z0-9]{4}$/, '中文名拿不到 slug 时用随机后缀')
    assert.equal(m.environmentName, '工程组')
    assert.deepEqual(m.agent, { registryId: 'claude-acp', model: null, role: '审查员' })
    assert.equal('permissions' in m, false, '档案字段不在 MemberView 里')
    const p = await h.api('GET', '/api/members/alice/profile')
    assert.equal(p.json.current, 1)
    assert.equal(p.json.profile.agent.instructions, '只评审')
    assert.deepEqual(p.json.versions.map((v) => [v.version, v.changed]), [[1, []]])
  })
})

test('保存生成新版本，changed 是相对上一版的字段路径；相同内容不生成新版本', async () => {
  await withMember(async (h) => {
    const p2 = { ...base(), agent: { ...base().agent, model: 'opus', instructions: '只评审，不改代码' }, permissions: { kinds: { execute: 'ask' } } }
    const r2 = await h.api('PUT', '/api/members/alice/profile', { profile: p2 })
    assert.equal(r2.status, 200, r2.text)
    assert.deepEqual(r2.json, { version: 2, changed: ['agent.model', 'agent.instructions', 'permissions.kinds'], restartRequired: false })
    assert.equal((await h.api('GET', '/api/members/alice')).json.profileVersion, 2, '成员记下当前版本')

    const same = await h.api('PUT', '/api/members/alice/profile', { profile: p2 })
    assert.deepEqual(same.json, { version: 2, changed: [], restartRequired: false })

    const r3 = await h.api('PUT', '/api/members/alice/profile', { profile: { ...p2, mcpServers: [{ name: 'gh', type: 'stdio', command: 'gh-mcp', args: ['--readonly'], env: { GH_TOKEN: '{{env.GH_READ_TOKEN}}' } }] } })
    assert.deepEqual(r3.json.changed, ['mcpServers'])

    const list = await h.api('GET', '/api/members/alice/profile')
    assert.equal(list.json.current, 3)
    assert.deepEqual(list.json.versions.map((v) => v.version), [3, 2, 1], '新的在前')
    const v2 = await h.api('GET', '/api/members/alice/profile/versions/2')
    assert.equal(v2.json.profile.agent.model, 'opus')
    assert.deepEqual(v2.json.changed, ['agent.model', 'agent.instructions', 'permissions.kinds'])
    const missing = await h.api('GET', '/api/members/alice/profile/versions/99')
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error, 'version_not_found')
  })
})

test('回退：以 vN 内容生成新版本，历史线性增长，旧版本不变', async () => {
  await withMember(async (h) => {
    await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), agent: { ...base().agent, role: '发布员' } } })
    const rb = await h.api('POST', '/api/members/alice/profile/rollback/1')
    assert.equal(rb.status, 200, rb.text)
    assert.deepEqual(rb.json, { version: 3, changed: ['agent.role'], restartRequired: false })
    const cur = await h.api('GET', '/api/members/alice/profile')
    assert.equal(cur.json.current, 3)
    assert.equal(cur.json.profile.agent.role, '审查员')
    assert.equal((await h.api('GET', '/api/members/alice/profile/versions/2')).json.profile.agent.role, '发布员', '旧版本不被回写')
    assert.equal((await h.api('POST', '/api/members/alice/profile/rollback/9')).json.error, 'version_not_found')
    const disk = JSON.parse(readFileSync(h.daemon.ctx.layout.memberProfileJson('alice'), 'utf8'))
    assert.deepEqual(Object.keys(disk.versions), ['1', '2', '3'])
  })
})

test('restartRequired：成员在跑且改了智能体、启动参数或 MCP 列表', async () => {
  await withMember(async (h) => {
    h.daemon.ctx.supervisor.runs.set('alice', { state: 'running', since: Date.now(), error: null })
    const role = await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), agent: { ...base().agent, role: '新角色' } } })
    assert.equal(role.json.restartRequired, false, '分工下一条消息生效')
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
    // 12 个 MCP、每个带长参数：总量超过 64 KB 时整体拒绝
    const big = Array.from({ length: MAX_MCP_SERVERS }, (_, i) => ({ ...stdio(i), args: ['y'.repeat(6000)] }))
    await bad({ ...base(), mcpServers: big }, 'profile')
    assert.equal((await h.api('PUT', '/api/members/alice/profile', { profile: { ...base(), mcpServers: Array.from({ length: MAX_MCP_SERVERS }, (_, i) => stdio(i)) } })).status, 200, '12 个正好')
    assert.equal((await h.api('PUT', '/api/members/alice/profile', {})).status, 400, '缺少 profile')
    assert.equal((await h.api('GET', '/api/members/nobody/profile')).json.error, 'member_not_found')
  })
})

test('diffProfile 与 normalizeProfile：字段路径顺序固定，体积按 UTF-8 字节计算', () => {
  const a = normalizeProfile(base())
  assert.deepEqual(diffProfile(null, a), [])
  assert.deepEqual(diffProfile(a, normalizeProfile({ ...base(), agent: { ...base().agent, thoughtLevel: 'high' } })), ['agent.thoughtLevel'])
  assert.equal(normalizeProfile({ agent: {} }).agent.registryId, 'unmapped', '没选智能体时用占位，启动时 agent_unmapped')
  assert.throws(() => normalizeProfile({ ...base(), agent: { ...base().agent, instructions: '中'.repeat(4000) }, mcpServers: Array.from({ length: 12 }, (_, i) => ({ name: `n${i}`, type: 'stdio', command: 'c', args: ['中'.repeat(1500)] })) }), (e) => e.extra.field === 'profile')
  assert.ok(PROFILE_MAX_BYTES === 64 * 1024)
})
