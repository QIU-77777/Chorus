/** 环境：共享目录与共享变量。契约 §9.3、§11、§15（environments.test.mjs 的验收项） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startTestDaemon } from './helpers.mjs'

/** 创建成员用的最小载荷：引用已有环境，档案给一个可启动的智能体 */
const memberOf = (envId, over = {}) => ({
  name: 'Alice',
  environmentId: envId,
  profile: { agent: { registryId: 'claude-acp' } },
  feishu: { appId: 'cli_a', appSecretRef: 'secret://alice/feishu.appSecret' },
  start: false,
  ...over,
})

test('环境 CRUD：新建、列表、详情、改目录与改名、删除', async () => {
  const h = await startTestDaemon()
  try {
    const dir = h.mkdir('work')
    const extra = h.mkdir('work-api')
    const created = await h.api('POST', '/api/environments', { id: 'pay', name: '工程组', dirs: [{ path: dir, primary: true }, { path: extra }] })
    assert.equal(created.status, 201, created.text)
    assert.equal(created.json.id, 'pay')
    assert.equal(created.json.name, '工程组')
    assert.deepEqual(created.json.dirs, [{ path: dir, primary: true }, { path: extra, primary: false }])
    assert.deepEqual(created.json.env, [])
    assert.deepEqual(created.json.usedBy, [])
    assert.ok(created.json.createdAt && created.json.updatedAt)

    const list = await h.api('GET', '/api/environments')
    assert.deepEqual(list.json.environments.map((e) => e.id), ['pay'])
    assert.deepEqual((await h.api('GET', '/api/environments/pay')).json.dirs.length, 2)
    assert.equal((await h.api('GET', '/api/environments/nope')).json.error, 'env_not_found')

    const patched = await h.api('PATCH', '/api/environments/pay', { name: '支付组', dirs: [{ path: extra, primary: true }] })
    assert.equal(patched.status, 200, patched.text)
    assert.equal(patched.json.environment.name, '支付组')
    assert.deepEqual(patched.json.environment.dirs, [{ path: extra, primary: true }])
    assert.deepEqual(patched.json.restartRequired, [])

    // 没给 id 时由名字生成
    const auto = await h.api('POST', '/api/environments', { name: 'Pay API', dirs: [{ path: dir }] })
    assert.equal(auto.status, 201)
    assert.equal(auto.json.id, 'pay-api')
    assert.deepEqual(auto.json.dirs, [{ path: dir, primary: true }], '没指定主目录时取第一个')

    const del = await h.api('DELETE', '/api/environments/pay')
    assert.equal(del.status, 204)
    assert.deepEqual((await h.api('GET', '/api/environments')).json.environments.map((e) => e.id), ['pay-api'])
    assert.equal((await h.api('DELETE', '/api/environments/pay')).status, 404)
  } finally { await h.close() }
})

test('环境校验：id 规则、不得以 env- 开头、目录必须绝对且存在、恰好一个主目录、数量上限', async () => {
  const h = await startTestDaemon()
  try {
    const dir = h.mkdir('work')
    const bad = async (body, field) => {
      const r = await h.api('POST', '/api/environments', body)
      assert.equal(r.status, 400, JSON.stringify(body))
      assert.equal(r.json.error, 'invalid_member')
      if (field) assert.equal(r.json.field, field)
      return r
    }
    await bad({ id: 'Bad_ID', name: 'x', dirs: [{ path: dir }] }, 'id')
    await bad({ id: 'env-x', name: 'x', dirs: [{ path: dir }] }, 'id')
    await bad({ id: 'a'.repeat(28), name: 'x', dirs: [{ path: dir }] }, 'id')
    await bad({ name: '', dirs: [{ path: dir }] }, 'name')
    await bad({ name: 'x', dirs: [] }, 'dirs')
    await bad({ name: 'x', dirs: Array.from({ length: 9 }, () => ({ path: dir })) }, 'dirs')
    await bad({ name: 'x', dirs: [{ path: 'relative/path' }] }, 'dirs[0].path')
    await bad({ name: 'x', dirs: [{ path: join(dir, 'missing') }] }, 'dirs[0].path')
    await bad({ name: 'x', dirs: [{ path: dir, primary: true }, { path: dir, primary: true }] }, 'dirs')
    assert.equal((await h.api('POST', '/api/environments', { id: 'ok', name: 'x', dirs: [{ path: dir }] })).status, 201)
    const dup = await h.api('POST', '/api/environments', { id: 'ok', name: 'x', dirs: [{ path: dir }] })
    assert.equal(dup.status, 409)
    assert.equal(dup.json.error, 'env_exists')
  } finally { await h.close() }
})

test('共享变量：值进 env-<id> 作用域，只回变量名；重复 409、不存在 404、删除同时删值', async () => {
  const h = await startTestDaemon()
  try {
    const dir = h.mkdir('work')
    await h.api('POST', '/api/environments', { id: 'pay', name: '工程组', dirs: [{ path: dir }] })
    const added = await h.api('POST', '/api/environments/pay/env', { key: 'NPM_TOKEN', value: 'npm-secret-1' })
    assert.equal(added.status, 201, added.text)
    assert.deepEqual(added.json.env, [{ key: 'NPM_TOKEN', configured: true }], '只回变量名，不回引用')
    assert.ok(!added.text.includes('npm-secret-1'))
    assert.equal(await h.secrets.get('secret://env-pay/env.NPM_TOKEN'), 'npm-secret-1')
    const disk = readFileSync(join(h.daemon.ctx.layout.environmentJson('pay')), 'utf8')
    assert.ok(disk.includes('secret://env-pay/env.NPM_TOKEN'))
    assert.ok(!disk.includes('npm-secret-1'), 'environment.json 里没有明文')

    const dup = await h.api('POST', '/api/environments/pay/env', { key: 'NPM_TOKEN', value: 'x' })
    assert.equal(dup.status, 409)
    assert.equal(dup.json.error, 'env_key_exists')
    const reserved = await h.api('POST', '/api/environments/pay/env', { key: 'GH_TOKEN', value: 'x' })
    assert.equal(reserved.status, 400)
    assert.equal(reserved.json.error, 'invalid_member')

    const put = await h.api('PUT', '/api/environments/pay/env/NPM_TOKEN', { value: 'npm-secret-2' })
    assert.equal(put.status, 200)
    assert.equal(await h.secrets.get('secret://env-pay/env.NPM_TOKEN'), 'npm-secret-2')
    assert.equal((await h.api('PUT', '/api/environments/pay/env/GHOST', { value: 'x' })).json.error, 'env_not_found')

    const del = await h.api('DELETE', '/api/environments/pay/env/NPM_TOKEN')
    assert.equal(del.status, 200)
    assert.deepEqual(del.json.env, [])
    assert.equal(await h.secrets.get('secret://env-pay/env.NPM_TOKEN'), null)
    assert.equal((await h.api('DELETE', '/api/environments/pay/env/NPM_TOKEN')).status, 404)
  } finally { await h.close() }
})

test('被引用时不能删除：409 env_in_use 列出成员；改了目录要重启的成员在清单里', async () => {
  const h = await startTestDaemon()
  try {
    const dir = h.mkdir('work')
    const other = h.mkdir('other')
    await h.api('POST', '/api/environments', { id: 'pay', name: '工程组', dirs: [{ path: dir }] })
    const m = await h.api('POST', '/api/members', memberOf('pay'))
    assert.equal(m.status, 201, m.text)

    const inUse = await h.api('DELETE', '/api/environments/pay')
    assert.equal(inUse.status, 409)
    assert.equal(inUse.json.error, 'env_in_use')
    assert.deepEqual(inUse.json.usedBy, ['alice'])
    assert.equal((await h.api('GET', '/api/environments/pay')).json.usedBy.length, 1, '环境还在')
    assert.equal((await h.api('GET', `/api/members/${m.json.id}`)).json.environmentName, '工程组')

    // 假装成员在跑：改目录时把受影响的成员列出来
    h.daemon.ctx.supervisor.runs.set('alice', { state: 'running', since: Date.now(), error: null })
    const patched = await h.api('PATCH', '/api/environments/pay', { dirs: [{ path: other, primary: true }] })
    assert.deepEqual(patched.json.restartRequired, ['alice'])
  } finally { await h.close() }
})

test('密钥作用域隔离：成员只能用自己环境的变量，环境变量只能引用本环境', async () => {
  const h = await startTestDaemon()
  try {
    const dir = h.mkdir('work')
    await h.api('POST', '/api/environments', { id: 'a', name: 'A', dirs: [{ path: dir }] })
    await h.api('POST', '/api/environments', { id: 'b', name: 'B', dirs: [{ path: dir }] })
    await h.api('POST', '/api/environments/a/env', { key: 'TOKEN_A', value: 'secret-a' })

    // 引用环境 B 的成员不能带走环境 A 的变量
    const cross = await h.api('POST', '/api/members', memberOf('b', { env: [{ key: 'TOKEN_A', valueRef: 'secret://env-a/env.TOKEN_A' }] }))
    assert.equal(cross.status, 400, cross.text)
    assert.equal(cross.json.error, 'invalid_member')
    assert.equal(cross.json.field, 'env[0].valueRef')

    // 本环境的变量可以引用
    const ok = await h.api('POST', '/api/members', memberOf('b', { env: [{ key: 'TOKEN_B', valueRef: 'secret://env-b/env.TOKEN_B' }] }))
    assert.equal(ok.status, 201, ok.text)

    // 环境变量也不能指向别的环境
    const bad = await h.api('PATCH', '/api/environments/b', { env: [{ key: 'X', valueRef: 'secret://env-a/env.TOKEN_A' }] })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.field, 'env[0].valueRef')

    // 成员专属变量与环境变量同名时，注入以成员为准（顺序由身份层保证）
    await h.secrets.set('secret://alice/feishu.appSecret', 'feishu-secret')
    await h.secrets.set('secret://env-b/env.TOKEN_B', 'secret-b')
    await h.api('POST', '/api/environments/b/env', { key: 'SHARED', value: 'from-environment' })
    await h.api('POST', '/api/members/alice/env', { key: 'SHARED', value: 'from-member' })
    const { env } = await h.daemon.ctx.modules.identity.identity.buildEnv(h.daemon.ctx.members.runtime('alice'))
    assert.equal(env.SHARED, 'from-member')
    assert.equal(env.TOKEN_B, 'secret-b')
    assert.equal(env.TOKEN_A, undefined, '环境 A 的变量没有进环境 B')
    const idv = await h.api('GET', '/api/members/alice/identity')
    assert.deepEqual(idv.json.env.filter((e) => e.key === 'SHARED').map((e) => e.source).sort(), ['env', 'environment'], '身份预览同时列出环境与成员专属的变量名')
  } finally { await h.close() }
})

test('创建成员时就地建环境：环境变量从向导暂存过户到 env-<id> 作用域', async () => {
  const h = await startTestDaemon()
  try {
    const dir = h.mkdir('work')
    const staged = await h.api('POST', '/api/secrets/stage', { key: 'env.NPM_TOKEN', value: 'npm-inline' })
    const appSecret = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const c = await h.api('POST', '/api/members', {
      id: 'alice', name: 'Alice', start: false,
      environment: { name: 'Pay', dirs: [{ path: dir }], env: [{ key: 'NPM_TOKEN', valueRef: staged.json.ref }] },
      profile: { agent: { registryId: 'claude-acp' } },
      feishu: { appId: 'cli_a', appSecretRef: appSecret.json.ref },
      env: [{ key: 'EXTRA', valueRef: 'secret://alice/env.EXTRA' }],
    })
    assert.equal(c.status, 201, c.text)
    assert.equal(c.json.environmentId, 'pay')
    assert.equal(await h.secrets.get('secret://env-pay/env.NPM_TOKEN'), 'npm-inline', '环境变量进环境作用域')
    assert.equal(await h.secrets.get(staged.json.ref), null, '暂存引用已过户并删除')
    assert.equal(await h.secrets.get('secret://alice/feishu.appSecret'), 'fs')
    const env = (await h.api('GET', '/api/environments/pay')).json
    assert.deepEqual(env.env, [{ key: 'NPM_TOKEN', configured: true }])
    assert.deepEqual(env.usedBy, ['alice'])
    assert.deepEqual((await h.api('GET', '/api/members/alice')).json.env, [{ key: 'EXTRA', configured: true }], '成员专属变量留在成员上')
    // 环境 id 由名字派生，重复创建同名环境会撞 id 就换一个随机后缀
    const again = await h.api('POST', '/api/members', {
      id: 'bob', name: 'Bob', start: false,
      environment: { name: 'Pay', dirs: [{ path: dir }] },
      profile: { agent: { registryId: 'claude-acp' } },
      feishu: { appId: 'cli_b', appSecretRef: 'secret://bob/feishu.appSecret' },
    })
    assert.equal(again.status, 201)
    assert.notEqual(again.json.environmentId, 'pay')
    assert.match(again.json.environmentId, /^pay-[a-z0-9]{4}$/)
  } finally { await h.close() }
})
