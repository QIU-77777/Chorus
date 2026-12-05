import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentDaemon, waitFor } from './agent-helpers.mjs'

test('GET /api/agents：目录条目形状、分组与注册表时间；首次访问触发后台扫描', async () => {
  const d = await startAgentDaemon()
  // 其他测试关闭了自动扫描；这里恢复它，验证首次访问会触发（目录与探测都是假的，不碰真实智能体）
  const saved = process.env.CHORUS_AGENT_AUTOSCAN
  delete process.env.CHORUS_AGENT_AUTOSCAN
  try {
    const r = await d.api('GET', '/api/agents')
    assert.equal(r.status, 200)
    assert.ok(Array.isArray(r.json.agents))
    assert.ok('scannedAt' in r.json && r.json.registryFetchedAt)
    const fake = r.json.agents.find((a) => a.registryId === 'fake-acp')
    for (const k of ['registryId', 'name', 'description', 'icon', 'state', 'installed', 'loggedIn', 'version', 'binPath', 'authMethods', 'loginCapability', 'distribution', 'installGuide', 'group']) assert.ok(k in fake, `缺少字段 ${k}`)
    await waitFor(async () => (await d.api('GET', '/api/agents')).json.agents.find((a) => a.registryId === 'fake-acp').version === '9.9.9', { what: '后台扫描完成' })
    const other = (await d.api('GET', '/api/agents')).json.agents.find((a) => a.registryId === 'other-bin')
    assert.equal(other.group, 'more')
  } finally {
    process.env.CHORUS_AGENT_AUTOSCAN = saved
    await d.close()
  }
})

test('POST /api/agents/scan 返回 202 与 scanId；GET 单个、install-guide、models', async () => {
  const d = await startAgentDaemon()
  try {
    const scan = await d.api('POST', '/api/agents/scan')
    assert.equal(scan.status, 202)
    assert.ok(scan.json.scanId)
    await waitFor(async () => (await d.api('GET', '/api/agents/fake-acp')).json.version === '9.9.9')
    assert.equal((await d.api('GET', '/api/agents/nope')).status, 404)
    const guide = await d.api('GET', '/api/agents/other-bin/install-guide')
    assert.equal(guide.json.command, 'chorus agent install other-bin')
    assert.ok(guide.json.url)
    assert.ok(Array.isArray(guide.json.steps))
    const g2 = await d.api('GET', '/api/agents/fake-acp/install-guide')
    assert.equal(g2.json.command, 'chorus agent install fake-acp')
    assert.equal(g2.json.packageCommand, 'npm install -g fake-acp-agent@1.0.0')
    const models = await d.api('GET', '/api/agents/fake-acp/models')
    assert.deepEqual(models.json, {
      models: [{ id: 'fake-small', name: 'Fake Small' }, { id: 'fake-large', name: 'Fake Large' }],
      default: 'fake-small',
      thoughtLevel: { configId: 'thought_level', options: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], current: 'low' },
      mcp: { http: false },
    })
    assert.deepEqual((await d.api('GET', '/api/agents/other-bin/models')).json, { models: [], default: null, thoughtLevel: null, mcp: { http: false } })
    assert.equal((await d.api('GET', '/api/agents/nope/models')).status, 404)
  } finally { await d.close() }
})

test('POST /api/agents/:id/login：agent 类型登录 flow 走到 done，目录随即变为可添加', async () => {
  const d = await startAgentDaemon({ fakeEnv: { FAKE_REQUIRE_AUTH: '1' } })
  try {
    await d.api('POST', '/api/agents/scan')
    await waitFor(async () => (await d.api('GET', '/api/agents/fake-acp')).json.state === 'needs_login')
    const start = await d.api('POST', '/api/agents/fake-acp/login', {})
    assert.equal(start.status, 202)
    assert.equal(start.json.kind, 'agent.login')
    const flow = await waitFor(async () => {
      const f = (await d.api('GET', `/api/flows/${start.json.id}`)).json
      return f.state === 'done' || f.state === 'failed' ? f : null
    }, { what: '登录 flow 结束' })
    assert.equal(flow.state, 'done', JSON.stringify(flow))
    assert.deepEqual(flow.result, { loggedIn: true })
    assert.equal((await d.api('GET', '/api/agents/fake-acp')).json.state, 'ready')
  } finally { await d.close() }
})

test('登录 flow：终端类登录给出命令（awaiting_user），完成后自动检测通过；取消得到 cancelled', async () => {
  const d = await startAgentDaemon({ fakeEnv: { FAKE_REQUIRE_AUTH: '1', FAKE_AUTH: 'terminal' } })
  try {
    await d.api('POST', '/api/agents/scan')
    await waitFor(async () => (await d.api('GET', '/api/agents/fake-acp')).json.state === 'needs_login')
    assert.equal((await d.api('GET', '/api/agents/fake-acp')).json.loginCapability, 'terminal')
    const start = await d.api('POST', '/api/agents/fake-acp/login', { methodId: 'fake-terminal' })
    const waiting = await waitFor(async () => {
      const f = (await d.api('GET', `/api/flows/${start.json.id}`)).json
      return f.state === 'awaiting_user' && f.data.command ? f : null
    }, { what: '给出终端命令' })
    assert.match(waiting.data.command, /--login/)
    const cancelled = await d.api('DELETE', `/api/flows/${start.json.id}`)
    assert.equal(cancelled.json.state, 'cancelled')
    assert.equal((await d.api('POST', '/api/agents/fake-acp/login', { methodId: 'bogus' })).status, 400)
    assert.equal((await d.api('POST', '/api/agents/other-bin/login', {})).status, 409, '未安装不能登录')
    assert.equal((await d.api('POST', '/api/agents/nope/login', {})).status, 404)
  } finally { await d.close() }
})

test('成员启动：智能体未安装时成员进入 error 状态并带错误码', async () => {
  const d = await startAgentDaemon({ catalogBins: {} })
  try {
    const cwd = d.mkdir('w')
    const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec-123456' })
    const r = await d.api('POST', '/api/members', {
      name: 'N', id: 'noinst',
      environment: { name: 'N 的环境', dirs: [{ path: cwd }] },
      profile: { agent: { registryId: 'fake-acp' } },
      feishu: { appId: 'cli_a', appSecretRef: stage.json.ref },
    })
    assert.equal(r.status, 201)
    const st = await waitFor(async () => { const s = (await d.api('GET', '/api/members/noinst/status')).json; return s.state === 'error' ? s : null }, { what: '成员 error 状态' })
    assert.equal(st.error.code, 'agent_not_installed')
  } finally { await d.close() }
})
