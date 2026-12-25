import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { MemberRegistry } from '../../src/daemon/members.js'
import { EnvironmentStore } from '../../src/daemon/environments.js'
import { ProfileStore } from '../../src/daemon/profiles.js'
import { makeMemberId } from '../../src/daemon/member-schema.js'
import { createLayout } from '../../src/layout.js'
import { tempHome, memorySecrets, startTestDaemon, memberInput } from './helpers.mjs'
import { createIdentityModule } from '../../src/identity/index.js'
import { startMockGithub } from './github-mock.mjs'

function reg(t, secrets = memorySecrets()) {
  const layout = createLayout(join(t.dir, 'home'))
  return new MemberRegistry({ layout, secrets, environments: new EnvironmentStore({ layout }), profiles: new ProfileStore({ layout }) })
}
const input = (over = {}) => {
  const scope = over.id || 'alice'
  return {
    name: 'Alice',
    feishu: { appId: 'cli_a', appSecretRef: `secret://${scope}/feishu.appSecret`, ownerOpenId: 'ou_1' },
    ...over,
  }
}

test('读盘升级：旧字段 toolAccounts 换算成 env', () => {
  const r = new MemberRegistry({ layout: createLayout('/tmp/chorus-legacy-env'), secrets: memorySecrets() })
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

test('读盘：旧 Bot 总开关与黑名单被忽略，不阻断加载', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    r.create(input())
    const file = r.layout.memberJson('alice')
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    disk.feishu.bots = { enabled: false, blockedAppIds: [42, 'legacy'], maxChain: 8 }
    writeFileSync(file, JSON.stringify(disk))
    const r2 = reg(t)
    assert.deepEqual(r2.get('alice').feishu.bots, { maxChain: 8 })
    const updated = r2.update('alice', { name: 'Alice2' })
    assert.deepEqual(updated.feishu.bots, { maxChain: 8 })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).feishu.bots, { maxChain: 8 }, '写回时删除旧字段')
  } finally { t.cleanup() }
})

test('创建成员：落盘 member.json v3、建沙盒目录与会话目录，默认值正确', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const m = r.create(input())
    assert.equal(m.id, 'alice')
    assert.equal(m.schemaVersion, 3)
    assert.equal(m.enabled, true)
    assert.equal(m.avatar, null)
    assert.equal('profileVersion' in m, false)
    assert.equal(m.environmentId, null, '内部创建可以不带环境；接口创建必须带')
    assert.deepEqual(m.feishu.access, { mode: 'owner', allowFrom: [] }, '默认仅创建者本人')
    assert.deepEqual(m.feishu.bots, { maxChain: 5 }, '只保留接力上限，默认 5')
    assert.equal(m.github.mode, 'off')
    assert.deepEqual(m.env, [])
    // 本地智能体、权限、MCP 都不在 member.json 里
    const disk = JSON.parse(readFileSync(r.layout.memberJson('alice'), 'utf8'))
    assert.equal('agent' in disk, false)
    assert.equal('permissions' in disk, false)
    assert.equal('profileVersion' in disk, false)
    assert.equal(disk.name, 'Alice')
    assert.ok(statSync(r.layout.memberHome('alice')).isDirectory())
    assert.ok(statSync(r.layout.memberSessionsDir('alice')).isDirectory())
    if (process.platform !== 'win32') assert.equal(statSync(r.layout.memberJson('alice')).mode & 0o777, 0o600) // Windows 没有 POSIX 权限位
  } finally { t.cleanup() }
})

test('同一个飞书应用不能绑定多个 Bot，创建与换绑都返回冲突', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    r.create(input())
    assert.throws(
      () => r.create(input({ id: 'bob', name: 'Bob', feishu: { appId: 'cli_a', appSecretRef: 'secret://bob/feishu.appSecret' } })),
      (err) => err.code === 'feishu_app_in_use' && err.status === 409,
    )
    r.create(input({ id: 'bob', name: 'Bob', feishu: { appId: 'cli_b', appSecretRef: 'secret://bob/feishu.appSecret' } }))
    assert.throws(
      () => r.update('bob', { feishu: { appId: 'cli_a', appSecretRef: 'secret://bob/feishu.appSecret' } }),
      (err) => err.code === 'feishu_app_in_use',
    )
  } finally { t.cleanup() }
})

test('avatar 与可空 feishu：校验预设和颜色，允许断开飞书连接', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const m = r.create(input({ feishu: null, avatar: { preset: 'cat-blue', background: '#DCEBFF' } }))
    assert.equal(m.feishu, null)
    assert.deepEqual(m.avatar, { preset: 'cat-blue', background: '#DCEBFF' })
    assert.equal(r.update('alice', { avatar: null }).avatar, null)
    assert.deepEqual(r.update('alice', { avatar: { preset: 'brand', brand: 'claude-acp' } }).avatar, { preset: 'brand', brand: 'claude-acp' })
    assert.deepEqual(
      r.update('alice', { avatar: { preset: 'brand', brand: 'claude-acp', background: '#DCEBFF' } }).avatar,
      { preset: 'brand', brand: 'claude-acp' },
      '品牌头像只保留本地智能体注册表 id，不带背景色',
    )
    r.update('alice', { feishu: { appId: 'cli_a', appSecretRef: 'secret://alice/feishu.appSecret' } })
    assert.equal(r.update('alice', { feishu: null }).feishu, null)
    for (const avatar of [{ preset: 'Bad', background: '#DCEBFF' }, { preset: 'a'.repeat(33), background: '#DCEBFF' }, { preset: 'cat', background: 'DCEBFF' }, { preset: 'cat', background: '#GGGGGG' }]) {
      assert.throws(() => r.validate(input({ id: 'alice', avatar })), (e) => e.code === 'invalid_member' && e.extra.field === 'avatar')
    }
    for (const avatar of [{ preset: 'brand' }, { preset: 'brand', brand: 'Bad' }, { preset: 'brand', brand: 'a'.repeat(33) }, { preset: 'brand', brand: 1 }]) {
      assert.throws(() => r.validate(input({ id: 'alice', avatar })), (e) => e.code === 'invalid_member' && e.extra.field === 'avatar.brand')
    }
    assert.throws(() => r.validate(input({ id: 'alice', feishu: undefined })), (e) => e.extra.field === 'feishu')
  } finally { t.cleanup() }
})

test('重新载入：从磁盘读回同样的成员，损坏的 member.json 被跳过', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    r.create(input())
    r.create(input({ name: 'Bob', id: 'bob', feishu: { appId: 'cli_b', appSecretRef: 'secret://bob/feishu.appSecret' } }))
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
    const m = r.create(input({ name: '小明', id, feishu: { appId: 'cli_x', appSecretRef: `secret://${id}/feishu.appSecret` } }))
    assert.equal(m.id, id)
  } finally { t.cleanup() }
})

test('校验：缺字段、非法 id 与环境 id、明文密钥、跨作用域引用、保留环境变量名', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const bad = (over, field) => assert.throws(() => r.validate(input({ id: 'x1', ...over })), (e) => e.code === 'invalid_member' && (!field || e.extra.field === field), JSON.stringify(over))
    bad({ id: 'x1', name: '' }, 'name')
    bad({ environmentId: 'Bad_ID' }, 'environmentId')
    bad({ environmentId: 'env-x' }, 'environmentId')
    bad({ feishu: { appId: 'a', appSecretRef: 'plain-secret' } }, 'feishu.appSecretRef')
    bad({ feishu: { appId: 'a', appSecretRef: 'secret://other/feishu.appSecret' } }, 'feishu.appSecretRef')
    // 接力上限：0 表示不设上限，仍然只接受 0-20 的整数
    const chain = (maxChain) => input({ id: 'x1', feishu: { ...input({ id: 'x1' }).feishu, bots: { maxChain } } })
    assert.equal(r.validate(chain(0)).feishu.bots.maxChain, 0)
    assert.throws(() => r.validate(chain(21)), (e) => e.extra.field === 'feishu.bots.maxChain')
    assert.throws(() => r.validate(chain(-1)), (e) => e.extra.field === 'feishu.bots.maxChain')
    assert.throws(() => r.validate(chain(1.5)), (e) => e.extra.field === 'feishu.bots.maxChain')
    bad({ feishu: { appId: 'a', appSecretRef: 'secret://x1/s', domain: 'x' } }, 'feishu.domain')
    bad({ github: { mode: 'pat', pat: { tokenRef: 'ghp_plaintext' } } }, 'github.pat.tokenRef')
    bad({ github: { mode: 'app', app: { appId: '1' } } })
    bad({ env: [{ key: 'PATH', valueRef: 'secret://x1/env.PATH' }] }, 'env[0].key')
    bad({ env: [{ key: 'HOME', valueRef: 'secret://x1/env.HOME' }] }, 'env[0].key')
    bad({ env: [{ key: 'GH_TOKEN', valueRef: 'secret://x1/env.GH_TOKEN' }] })
    bad({ env: [{ key: 'FOO', valueRef: 'secret://x1/env.FOO' }, { key: 'FOO', valueRef: 'secret://x1/env.FOO2' }] })
    // 环境变量只能引用本成员、本环境或向导暂存
    bad({ env: [{ key: 'FOO', valueRef: 'secret://env-other/env.FOO' }] }, 'env[0].valueRef')
    const fullApp = {
      mode: 'app', gitName: 'app[bot]', gitEmail: '9+app[bot]@users.noreply.github.com',
      app: { appId: '1', slug: 'app', botLogin: 'app[bot]', installationId: '2', privateKeyRef: 'secret://x1/github.privateKey' },
    }
    assert.doesNotThrow(() => r.validate(input({ id: 'x1', env: [{ key: 'NPM_TOKEN', valueRef: 'secret://x1/env.NPM_TOKEN' }], github: fullApp })))
    assert.throws(() => r.validate(input({ id: 'x1', github: { ...fullApp, gitEmail: null } })), (e) => e.extra.field === 'github.gitEmail')
    assert.throws(() => r.validate(input({ id: 'x1', github: { ...fullApp, app: { ...fullApp.app, slug: null } } })), (e) => e.extra.field === 'github.app.slug')
    assert.throws(() => r.validate({ ...input(), id: 'Bad_ID', feishu: { appId: 'a', appSecretRef: 'secret://alice/s' } }), (e) => e.extra.field === 'id')
  } finally { t.cleanup() }
})

test('environmentId 与 env 引用：成员能引用自己环境的变量，换了环境就不行', () => {
  const t = tempHome()
  try {
    const layout = createLayout(join(t.dir, 'home'))
    const environments = new EnvironmentStore({ layout })
    const work = join(t.dir, 'work')
    mkdirSync(work, { recursive: true })
    environments.create({ id: 'a', name: 'A', dirs: [{ path: work }] })
    environments.create({ id: 'b', name: 'B', dirs: [{ path: work }] })
    const r = new MemberRegistry({ layout, secrets: memorySecrets(), environments, profiles: new ProfileStore({ layout }) })
    const m = r.create(input({ id: 'x1', environmentId: 'a', env: [{ key: 'FOO', valueRef: 'secret://env-a/env.FOO' }] }))
    assert.equal(m.environmentId, 'a')
    // 换成环境 b 后，原来指向 env-a 的变量不再合法
    assert.throws(() => r.update('x1', { environmentId: 'b' }), (e) => e.extra.field === 'env[0].valueRef')
    // 不存在的环境在保存时就拦下
    assert.throws(() => r.create(input({ id: 'x2', environmentId: 'nope' })), (e) => e.extra.field === 'environmentId')
  } finally { t.cleanup() }
})

test('update 使用 JSON Merge Patch：嵌套合并、数组整体替换、id/createdAt 不可改', () => {
  const t = tempHome()
  try {
    const r = reg(t)
    const m0 = r.create(input())
    const m1 = r.update('alice', { id: 'evil', createdAt: '2000-01-01', name: 'Alice2', feishu: { access: { mode: 'custom', allowFrom: ['ou_1', 'ou_2'] }, bots: { maxChain: 7 } } })
    assert.equal(m1.id, 'alice')
    assert.equal(m1.createdAt, m0.createdAt)
    assert.equal(m1.name, 'Alice2')
    assert.equal(m1.feishu.appId, 'cli_a')
    assert.deepEqual(m1.feishu.access, { mode: 'custom', allowFrom: ['ou_1', 'ou_2'] })
    assert.deepEqual(m1.feishu.bots, { maxChain: 7 })
    // 非 custom 档不保留名单，避免切回自定义时冒出旧名单
    const m3 = r.update('alice', { feishu: { access: { mode: 'chat' } } })
    assert.deepEqual(m3.feishu.access, { mode: 'chat', allowFrom: [] })
    const m2 = r.update('alice', { env: [{ key: 'A', valueRef: 'secret://alice/env.A' }] })
    assert.deepEqual(m2.env, [{ key: 'A', valueRef: 'secret://alice/env.A' }])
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

test('POST /api/members：GitHub App 缺 slug 与署名时服务端按暂存私钥补齐', async () => {
  const gh = await startMockGithub({ repos: ['acme/app'] })
  gh.addInstallation(555)
  const h = await startTestDaemon({ modules: { identity: (ctx) => createIdentityModule(ctx, { githubApiBase: gh.base }) } })
  try {
    const cwd = h.mkdir('work')
    const stagedKey = await h.api('POST', '/api/secrets/stage', { key: 'github.privateKey', value: gh.state.pem })
    const created = await h.api('POST', '/api/members', {
      name: 'gh-bot',
      start: false,
      feishu: null,
      github: {
        mode: 'app', gitName: null, gitEmail: null,
        // 复刻旧前端手填校验的漏项：slug / botLogin / gitName / gitEmail 都没带
        app: { appId: '4242', slug: null, botLogin: null, installationId: '555', privateKeyRef: stagedKey.json.ref },
      },
      environment: { name: 'gh-env', dirs: [{ path: cwd }] },
      profile: { agent: { registryId: 'claude-acp' } },
    })
    assert.equal(created.status, 201, created.text)
    assert.equal(created.json.github.app.slug, 'chorus-test-app')
    assert.equal(created.json.github.app.botLogin, 'chorus-test-app[bot]')
    assert.equal(created.json.github.gitName, 'chorus-test-app[bot]')
    assert.match(created.json.github.gitEmail, /^9001\+.*@users\.noreply\.github\.com$/)
    assert.equal(created.json.github.app.installationId, '555')
    // 已有值不被覆盖
    const patched = await h.api('PATCH', `/api/members/${created.json.id}`, { github: { ...created.json.github, gitName: 'Custom Name', app: { ...created.json.github.app } } })
    assert.equal(patched.status, 200, patched.text)
    assert.equal(patched.json.github.gitName, 'Custom Name')
  } finally {
    await h.close()
    await gh.close()
  }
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
    assert.equal(created.json.environmentName, 'Work')
    assert.equal('profileVersion' in created.json, false)
    assert.deepEqual(created.json.channels, { admin: true, feishu: true })

    const local = await h.api('POST', '/api/members', {
      name: 'Local', start: false, feishu: null,
      environment: { name: 'Local', dirs: [{ path: cwd }] },
      profile: { agent: { registryId: 'claude-acp' } },
      avatar: { preset: 'cat', background: '#aabbcc' },
    })
    assert.equal(local.status, 201, local.text)
    assert.equal(local.json.feishu, null)
    assert.deepEqual(local.json.avatar, { preset: 'cat', background: '#aabbcc' })
    assert.deepEqual(local.json.channels, { admin: true, feishu: false })
    const branded = await h.api('PATCH', `/api/members/${local.json.id}`, { avatar: { preset: 'brand', brand: 'codex-acp' } })
    assert.equal(branded.status, 200, branded.text)
    assert.deepEqual(branded.json.avatar, { preset: 'brand', brand: 'codex-acp' })
    assert.equal(branded.json.restartRequired, false)
    const badAvatar = await h.api('PATCH', `/api/members/${local.json.id}`, { avatar: { preset: 'brand', brand: 'Bad' } })
    assert.equal(badAvatar.status, 400)
    assert.equal(badAvatar.json.field, 'avatar.brand')
    assert.equal((await h.api('PATCH', `/api/members/${local.json.id}`, { avatar: null })).json.avatar, null)
    assert.equal((await h.api('PATCH', `/api/members/${local.json.id}`, { feishu: null })).json.feishu, null)

    // 过期/不存在的暂存引用
    const stale = await h.api('POST', '/api/members', { ...memberInput(cwd, { name: 'B', feishu: { appId: 'c', appSecretRef: staged.json.ref } }), start: false })
    assert.equal(stale.status, 400)
    assert.equal(stale.json.error, 'secret_ref_expired')

    const list = await h.api('GET', '/api/members')
    assert.equal(list.json.members.length, 2)
    const one = await h.api('GET', `/api/members/${id}`)
    assert.equal(one.json.name, 'Alice Bot')

    const patched = await h.api('PATCH', `/api/members/${id}`, { feishu: { access: { mode: 'custom', allowFrom: ['ou_me', 'ou_2'] } } })
    assert.equal(patched.status, 200)
    assert.equal(patched.json.restartRequired, false)

    // 换环境要重启；环境必须存在
    const other = await h.api('POST', '/api/environments', { name: 'Other', dirs: [{ path: cwd }] })
    const moved = await h.api('PATCH', `/api/members/${id}`, { environmentId: other.json.id })
    assert.equal(moved.status, 200)
    assert.equal(moved.json.environmentId, other.json.id)
    const ghost = await h.api('PATCH', `/api/members/${id}`, { environmentId: 'nope' })
    assert.equal(ghost.status, 400)
    assert.equal(ghost.json.field, 'environmentId')

    assert.equal((await h.api('GET', '/api/members/nope')).json.error, 'member_not_found')
    assert.equal((await h.api('POST', '/api/members', { name: '' })).status, 400)

    const del = await h.api('DELETE', `/api/members/${id}`)
    assert.equal(del.status, 200)
    assert.equal(await h.secrets.get(`secret://${id}/feishu.appSecret`), null)
    assert.equal((await h.api('GET', '/api/members')).json.members.length, 1)
    assert.equal((await h.api('GET', '/api/environments')).json.environments.length, 3, '成员删了环境还在')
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
    await h.api('PUT', `/api/members/${id}/profile`, { profile: { agent: { registryId: 'unmapped' } } })
    const u = await h.api('POST', `/api/members/${id}/start`, {})
    assert.equal(u.status, 409)
    assert.equal(u.json.error, 'agent_unmapped')
    assert.equal((await h.api('GET', `/api/members/${id}/status`)).json.error.code, 'agent_unmapped')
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
