import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startTestDaemon, memberInput } from './helpers.mjs'
import { loadPassthrough, normalizePassthrough, passthroughFor } from '../../src/identity/passthrough.js'
import { createSecretsApi } from '../../src/identity/secrets.js'
import { memorySecrets } from './helpers.mjs'

async function withMember(fn) {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('work')
    const fs = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const c = await h.api('POST', '/api/members', { ...memberInput(cwd, { id: 'alice', name: 'alice', feishu: { appId: 'cli_a', appSecretRef: fs.json.ref } }), start: false })
    assert.equal(c.status, 201, c.text)
    await fn(h)
  } finally { await h.close() }
}

test('工具账号 CRUD：密钥进入成员作用域，member.json 只存引用，环境变量冲突与保留名被拒绝', async () => {
  await withMember(async (h) => {
    const add = await h.api('POST', '/api/members/alice/tool-accounts', { name: 'npm', envKey: 'NPM_TOKEN', value: 'npm_secret_1' })
    assert.equal(add.status, 201)
    assert.deepEqual({ name: add.json.name, envKey: add.json.envKey, valueRef: add.json.valueRef }, { name: 'npm', envKey: 'NPM_TOKEN', valueRef: 'secret://alice/tool.npm' })
    assert.equal(await h.secrets.get('secret://alice/tool.npm'), 'npm_secret_1')
    const disk = readFileSync(h.daemon.ctx.layout.memberJson('alice'), 'utf8')
    assert.ok(!disk.includes('npm_secret_1'))
    assert.deepEqual((await h.api('GET', '/api/members/alice')).json.toolAccounts, [{ name: 'npm', envKey: 'NPM_TOKEN', valueRef: 'secret://alice/tool.npm' }])

    // 校验
    const bad = (body, status, code) => h.api('POST', '/api/members/alice/tool-accounts', body).then((r) => { assert.equal(r.status, status, JSON.stringify(body)); if (code) assert.equal(r.json.error, code); return r })
    const reserved = await bad({ name: 'x', envKey: 'GH_TOKEN', value: 'v' }, 400, 'invalid_member')
    assert.equal(reserved.json.field, 'toolAccounts[1].envKey')
    await bad({ name: 'x', envKey: 'HOME', value: 'v' }, 400, 'invalid_member')
    await bad({ name: 'x', envKey: 'XDG_CONFIG_HOME', value: 'v' }, 400, 'invalid_member')
    await bad({ name: 'x', envKey: 'OCB_ANYTHING', value: 'v' }, 400, 'invalid_member')
    await bad({ name: 'x', envKey: 'lower', value: 'v' }, 400, 'invalid_member')
    await bad({ name: 'Bad Name', envKey: 'FOO', value: 'v' }, 400, 'invalid_member')
    await bad({ name: 'x', envKey: 'FOO', value: '' }, 400, 'invalid_request')
    await bad({ name: 'npm', envKey: 'OTHER', value: 'v' }, 409, 'tool_account_exists')
    const clash = await bad({ name: 'npm2', envKey: 'NPM_TOKEN', value: 'v' }, 409, 'env_key_conflict')
    assert.equal(clash.json.conflictWith, 'npm')
    assert.equal(await h.secrets.get('secret://alice/tool.npm2'), null, '校验失败不留下密钥')

    // 更新：改值、改变量名
    const put = await h.api('PUT', '/api/members/alice/tool-accounts/npm', { value: 'npm_secret_2' })
    assert.equal(put.status, 200)
    assert.equal(await h.secrets.get('secret://alice/tool.npm'), 'npm_secret_2')
    const put2 = await h.api('PUT', '/api/members/alice/tool-accounts/npm', { envKey: 'NODE_AUTH_TOKEN' })
    assert.equal(put2.json.envKey, 'NODE_AUTH_TOKEN')
    assert.equal((await h.api('GET', '/api/members/alice')).json.toolAccounts[0].envKey, 'NODE_AUTH_TOKEN')
    assert.equal((await h.api('PUT', '/api/members/alice/tool-accounts/npm', { envKey: 'PATH' })).status, 400)
    assert.equal((await h.api('PUT', '/api/members/alice/tool-accounts/npm', {})).status, 400)
    assert.equal((await h.api('PUT', '/api/members/alice/tool-accounts/ghost', { value: 'x' })).json.error, 'tool_account_not_found')
    await h.api('POST', '/api/members/alice/tool-accounts', { name: 'aws', envKey: 'AWS_ACCESS_KEY_ID', value: 'AKIA' })
    assert.equal((await h.api('PUT', '/api/members/alice/tool-accounts/aws', { envKey: 'NODE_AUTH_TOKEN' })).json.error, 'env_key_conflict')

    // 身份预览含工具账号变量名与来源，不含值
    const idv = await h.api('GET', '/api/members/alice/identity')
    assert.equal(idv.json.env.find((e) => e.key === 'AWS_ACCESS_KEY_ID').source, 'tool:aws')
    assert.ok(!idv.text.includes('AKIA') && !idv.text.includes('npm_secret_2'))

    // 删除：同时删除密钥
    const del = await h.api('DELETE', '/api/members/alice/tool-accounts/npm')
    assert.equal(del.json.ok, true)
    assert.equal(await h.secrets.get('secret://alice/tool.npm'), null)
    assert.deepEqual((await h.api('GET', '/api/members/alice')).json.toolAccounts.map((t) => t.name), ['aws'])
    assert.equal((await h.api('DELETE', '/api/members/alice/tool-accounts/npm')).status, 404)
    assert.equal((await h.api('POST', '/api/members/nobody/tool-accounts', { name: 'x', envKey: 'FOO', value: 'v' })).status, 404)
  })
})

test('通过守护进程构造环境：工具账号值现取现注入，删除成员后其密钥一并清除', async () => {
  await withMember(async (h) => {
    await h.api('POST', '/api/members/alice/tool-accounts', { name: 'npm', envKey: 'NPM_TOKEN', value: 'npm_secret_live' })
    const m = h.daemon.ctx.members.get('alice')
    const { env, redactions } = await h.daemon.ctx.modules.identity.identity.buildEnv(m)
    assert.equal(env.NPM_TOKEN, 'npm_secret_live')
    assert.ok(redactions.includes('npm_secret_live'))
    assert.equal(process.env.NPM_TOKEN, undefined, '不改守护进程自己的环境')
    assert.equal(env.HOME, h.daemon.ctx.layout.memberHome('alice'))
    await h.api('DELETE', '/api/members/alice')
    assert.equal(await h.secrets.get('secret://alice/tool.npm'), null)
  })
})

test('secrets：stage / transfer / get / set / delete', async () => {
  const store = memorySecrets()
  const flows = { async stage(key, value) { const ref = `secret://_flow-s1/${key}`; await store.set(ref, value); return { ref, expiresAt: 1 } } }
  const s = createSecretsApi({ platform: { secrets: store }, flows })
  const staged = await s.stage('github.pat', 'tok')
  assert.equal(await s.get(staged.ref), 'tok')
  const dest = await s.transfer(staged.ref, 'alice')
  assert.equal(dest, 'secret://alice/github.pat')
  assert.equal(await s.get(dest), 'tok')
  assert.equal(await s.get(staged.ref), null)
  await assert.rejects(s.transfer(staged.ref, 'alice'), (e) => e.code === 'secret_ref_expired')
  await assert.rejects(s.transfer('secret://bob/x', 'alice'), (e) => e.code === 'invalid_request', '只能过户暂存密钥')
  await s.set(dest, 'tok2')
  assert.equal(await s.get(dest), 'tok2')
  assert.equal(await s.delete(dest), true)
  assert.equal(await s.has(dest), false)
})

test('白名单数据：每个条目有依据与置信度，路径安全，登录变量不含保留名', () => {
  const raw = JSON.parse(readFileSync(new URL('../../src/identity/passthrough.json', import.meta.url), 'utf8'))
  const table = loadPassthrough()
  assert.ok(table.size >= 15)
  for (const id of ['claude-acp', 'codex-acp', 'kimi', 'pi-acp', 'opencode', 'qwen-code', 'gemini', 'grok-build', 'cursor', 'codebuddy-code', 'devin']) assert.ok(table.has(id), id)
  for (const [id, e] of table) {
    assert.ok(e.evidence.length > 10, `${id} 缺少依据`)
    assert.ok(['verified', 'documented', 'inferred'].includes(e.confidence), id)
    assert.ok(e.links.length > 0, id)
    for (const l of e.links) assert.ok(!l.path.startsWith('/') && !l.path.includes('..'), `${id}:${l.path}`)
    for (const k of e.env) assert.ok(!/^(GH_TOKEN|GITHUB_TOKEN|PATH|HOME)$/.test(k), `${id}:${k}`)
  }
  assert.ok(!raw.agents['github-copilot-cli'].env.includes('GH_TOKEN'))
  // 非法路径被拒绝
  assert.throws(() => normalizePassthrough({ agents: { x: { links: [{ path: '../etc', kind: 'dir' }] } } }))
  assert.throws(() => normalizePassthrough({ agents: { x: { links: [{ path: '/abs', kind: 'dir' }] } } }))
  assert.throws(() => normalizePassthrough({ agents: { x: { links: [{ path: 'C:/x', kind: 'dir' }] } } }))
  // 平台过滤与钥匙串
  const darwin = passthroughFor(table, 'claude-acp', 'darwin').links.map((l) => l.path)
  const win = passthroughFor(table, 'claude-acp', 'win32').links.map((l) => l.path)
  assert.ok(darwin.includes('Library/Keychains') && !win.includes('Library/Keychains'))
  assert.deepEqual(passthroughFor(table, 'devin', 'win32').links, [])
  assert.deepEqual(passthroughFor(table, 'unknown-agent', 'darwin'), { known: false, links: [], env: [], confidence: null })
})
