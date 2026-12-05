/** 迁移 v1 → v2 → v3：环境、当前档案、密钥搬家、备份、失败可重试。契约 §13、§15 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLayout } from '../../src/layout.js'
import { EnvironmentStore } from '../../src/daemon/environments.js'
import { ProfileStore } from '../../src/daemon/profiles.js'
import { MemberRegistry, migrateMembersV2, migratedEnvironmentId } from '../../src/daemon/members.js'
import { memorySecrets, startTestDaemon, tempHome } from './helpers.mjs'

function v1Member(id, cwd, over = {}) {
  return {
    schemaVersion: 1, id, name: 'Alice', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', enabled: false,
    agent: { registryId: 'claude-acp', model: 'opus', cwd, extraArgs: ['--fast'], role: '审查员', instructions: '只评审' },
    feishu: { appId: 'cli_a', domain: 'feishu', appSecretRef: `secret://${id}/feishu.appSecret`, botOpenId: null, botName: null, ownerOpenId: 'ou_1', access: { mode: 'owner', allowFrom: [] }, bots: { maxChain: 7 } },
    github: { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null },
    env: [{ key: 'NPM_TOKEN', valueRef: `secret://${id}/env.NPM_TOKEN` }, { key: 'API_BASE', valueRef: `secret://${id}/env.API_BASE` }],
    permissions: { askKinds: ['edit', 'execute'] },
    ...over,
  }
}

function seed(dir, members) {
  const layout = createLayout(dir)
  for (const m of members) {
    mkdirSync(layout.memberDir(m.id), { recursive: true })
    writeFileSync(layout.memberJson(m.id), JSON.stringify(m))
  }
  return layout
}

const stores = (layout) => ({ environments: new EnvironmentStore({ layout }), profiles: new ProfileStore({ layout }) })

test('迁移：v1 成员得到环境与档案 v1，env.* 密钥搬到 env-<id> 作用域且旧引用删除，保留 v1 备份', async () => {
  const t = tempHome()
  try {
    const cwd = join(t.dir, 'work')
    mkdirSync(cwd)
    const layout = seed(join(t.dir, 'home'), [v1Member('alice', cwd)])
    const secrets = memorySecrets()
    await secrets.set('secret://alice/feishu.appSecret', 'fs')
    await secrets.set('secret://alice/env.NPM_TOKEN', 'npm-1')
    await secrets.set('secret://alice/env.API_BASE', 'https://x')
    const s = stores(layout)
    assert.deepEqual(await migrateMembersV2({ layout, ...s, secrets }), ['alice'])

    const disk = JSON.parse(readFileSync(layout.memberJson('alice'), 'utf8'))
    assert.equal(disk.schemaVersion, 3)
    assert.equal(disk.environmentId, 'alice')
    assert.equal(disk.avatar, null)
    assert.equal('profileVersion' in disk, false)
    assert.deepEqual(disk.env, [])
    assert.equal('agent' in disk, false)
    assert.equal('permissions' in disk, false)
    assert.equal(disk.feishu.appSecretRef, 'secret://alice/feishu.appSecret', '身份不动')
    assert.deepEqual(disk.feishu.bots, { maxChain: 7 }, '迁移保留接力上限')
    assert.equal(JSON.parse(readFileSync(layout.memberV1Backup('alice'), 'utf8')).schemaVersion, 1)

    const env = s.environments.get('alice')
    assert.equal(env.name, 'Alice 的环境')
    assert.deepEqual(env.dirs, [{ path: cwd, primary: true }])
    assert.deepEqual(env.env, [{ key: 'NPM_TOKEN', valueRef: 'secret://env-alice/env.NPM_TOKEN' }, { key: 'API_BASE', valueRef: 'secret://env-alice/env.API_BASE' }])
    assert.equal(await secrets.get('secret://env-alice/env.NPM_TOKEN'), 'npm-1')
    assert.equal(await secrets.get('secret://alice/env.NPM_TOKEN'), null, '旧引用已删除')
    assert.equal(await secrets.get('secret://alice/env.API_BASE'), null)
    assert.equal(await secrets.get('secret://alice/feishu.appSecret'), 'fs')

    const p = s.profiles.get('alice')
    assert.deepEqual(p.agent, { registryId: 'claude-acp', model: 'opus', thoughtLevel: null, extraArgs: ['--fast'], role: '审查员', instructions: '只评审' })
    assert.deepEqual(p.permissions, { kinds: { edit: 'ask', execute: 'ask' } })
    assert.deepEqual(p.mcpServers, [])

    // 迁移后的成员能被注册表读出，运行时视图的 cwd 是环境主目录
    const reg = new MemberRegistry({ layout, secrets, ...s })
    assert.equal(reg.runtime('alice').agent.cwd, cwd)
    assert.equal(reg.runtime('alice').agent.model, 'opus')

    // 再跑一次什么都不做
    assert.deepEqual(await migrateMembersV2({ layout, ...s, secrets }), [])
  } finally { t.cleanup() }
})

test('迁移：中途失败保留 v1，重试幂等；旧目录不存在、超长 id 也能升级', async () => {
  const t = tempHome()
  try {
    const longId = 'a-very-long-member-id-over-27'
    const layout = seed(join(t.dir, 'home'), [v1Member('alice', join(t.dir, 'gone')), v1Member(longId, join(t.dir, 'gone'), { env: [] })])
    const base = memorySecrets()
    await base.set('secret://alice/env.NPM_TOKEN', 'npm-1')
    await base.set('secret://alice/env.API_BASE', 'https://x')
    // 第一次：写新作用域的第二个变量时失败
    let failOnce = true
    const flaky = {
      ...base,
      async set(ref, v) {
        if (failOnce && ref === 'secret://env-alice/env.API_BASE') { failOnce = false; throw new Error('钥匙串忙') }
        return base.set(ref, v)
      },
    }
    const s = stores(layout)
    const warns = []
    const first = await migrateMembersV2({ layout, ...s, secrets: flaky, logger: { warn: (m) => warns.push(m), info() {} } })
    assert.deepEqual(first, [longId])
    assert.match(warns[0], /alice/)
    assert.equal(JSON.parse(readFileSync(layout.memberJson('alice'), 'utf8')).schemaVersion, 1, '失败的成员仍是 v1')
    assert.equal(await base.get('secret://alice/env.NPM_TOKEN'), 'npm-1', '旧密钥还在')
    assert.equal(s.environments.has('alice'), false, '环境文件没有写出半截')

    const second = await migrateMembersV2({ layout, ...s, secrets: flaky })
    assert.deepEqual(second, ['alice'])
    assert.equal(await base.get('secret://env-alice/env.NPM_TOKEN'), 'npm-1')
    assert.equal(await base.get('secret://alice/env.NPM_TOKEN'), null)

    const envId = migratedEnvironmentId(longId)
    assert.match(envId, /^[a-z0-9][a-z0-9-]{0,26}$/)
    assert.equal(envId, migratedEnvironmentId(longId), '同一个 id 每次得到同一个环境 id')
    assert.equal(JSON.parse(readFileSync(layout.memberJson(longId), 'utf8')).environmentId, envId)
    assert.equal(s.environments.get(envId).dirs[0].path, join(t.dir, 'gone'))
    assert.notEqual(migratedEnvironmentId('env-tools'), 'env-tools', '成员 id 以 env- 开头时换一个环境 id')
  } finally { t.cleanup() }
})

test('迁移：v2 档案版本表转成当前档案，保留引用并删除 profileVersion；重复执行无变化', async () => {
  const t = tempHome()
  try {
    const layout = seed(join(t.dir, 'home'), [{
      schemaVersion: 2, id: 'alice', name: 'Alice', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      enabled: false, profileVersion: 7, environmentId: 'pay', avatar: undefined,
      feishu: { appId: 'cli_a', appSecretRef: 'secret://alice/feishu.appSecret' },
      github: { mode: 'pat', pat: { tokenRef: 'secret://alice/github.pat', login: 'alice' } },
      env: [{ key: 'FOO', valueRef: 'secret://env-pay/env.FOO' }],
    }])
    const oldProfile = { agent: { registryId: 'claude-acp', model: 'opus', extraArgs: [], role: '审查员', instructions: '当前内容' }, permissions: { kinds: { edit: 'ask' } }, mcpServers: [] }
    writeFileSync(layout.memberProfileJson('alice'), JSON.stringify({ version: 1, current: 7, versions: {
      1: { version: 1, createdAt: '2025-01-01T00:00:00.000Z', changed: [], profile: { ...oldProfile, agent: { ...oldProfile.agent, model: 'old' } } },
      7: { version: 7, createdAt: '2026-01-01T00:00:00.000Z', changed: ['agent.model'], profile: oldProfile },
    } }))
    const s = stores(layout)
    assert.deepEqual(await migrateMembersV2({ layout, ...s, secrets: memorySecrets() }), ['alice'])
    const disk = JSON.parse(readFileSync(layout.memberJson('alice'), 'utf8'))
    assert.equal(disk.schemaVersion, 3)
    assert.equal(disk.avatar, null)
    assert.equal('profileVersion' in disk, false)
    assert.equal(disk.environmentId, 'pay')
    assert.equal(disk.github.pat.login, 'alice')
    assert.deepEqual(disk.env, [{ key: 'FOO', valueRef: 'secret://env-pay/env.FOO' }])
    assert.equal(disk.feishu.appId, 'cli_a')
    const profile = JSON.parse(readFileSync(layout.memberProfileJson('alice'), 'utf8'))
    assert.deepEqual(profile, { version: 1, updatedAt: '2026-01-01T00:00:00.000Z', profile: oldProfile })
    assert.deepEqual(s.profiles.get('alice'), oldProfile)
    const before = readFileSync(layout.memberProfileJson('alice'), 'utf8')
    assert.deepEqual(await migrateMembersV2({ layout, ...s, secrets: memorySecrets() }), [])
    assert.equal(readFileSync(layout.memberProfileJson('alice'), 'utf8'), before)
  } finally { t.cleanup() }
})

test('迁移在守护进程启动时完成：成员列表直接是 v3，启动缺环境的成员报 env_not_found', async () => {
  const t = tempHome()
  const cwd = join(t.dir, 'work')
  mkdirSync(cwd)
  // 先起一个守护进程拿到数据目录，再放进 v1 成员，重启后检查
  const h1 = await startTestDaemon()
  const home = h1.daemon.ctx.layout.home
  seed(home, [v1Member('alice', cwd)])
  await h1.secrets.set('secret://alice/env.NPM_TOKEN', 'npm-1')
  await h1.daemon.stop()
  try {
    const { createDaemon } = await import('../../src/daemon/index.js')
    const platform = h1.daemon.ctx.platform
    const d = await createDaemon({ home, port: 0, platform, publicDir: null })
    try {
      const m = d.ctx.members.get('alice')
      assert.equal(m.schemaVersion, 3)
      assert.equal(m.environmentId, 'alice')
      assert.equal(await h1.secrets.get('secret://env-alice/env.NPM_TOKEN'), 'npm-1')
      // 环境被删（手工删文件）之后启动：需配置，去环境标签页
      d.ctx.environments.remove('alice')
      await assert.rejects(d.ctx.supervisor.start('alice'), (e) => e.code === 'env_not_found')
      assert.equal(d.ctx.supervisor.status('alice').error.code, 'env_not_found')
    } finally { await d.stop() }
  } finally { t.cleanup(); await h1.close().catch(() => {}) }
})

test('迁移后的成员：环境变量文件里只有引用', async () => {
  const t = tempHome()
  try {
    const layout = seed(join(t.dir, 'home'), [v1Member('alice', t.dir)])
    const secrets = memorySecrets()
    await secrets.set('secret://alice/env.NPM_TOKEN', 'npm-secret-value')
    await migrateMembersV2({ layout, ...stores(layout), secrets })
    const raw = readFileSync(layout.environmentJson('alice'), 'utf8')
    assert.ok(raw.includes('secret://env-alice/env.NPM_TOKEN'))
    assert.ok(!raw.includes('npm-secret-value'))
    assert.ok(existsSync(layout.memberProfileJson('alice')))
  } finally { t.cleanup() }
})
