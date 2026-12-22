import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createLayout } from '../../src/layout.js'
import { createPlatform } from '../../src/platform/index.js'
import { createIdentityEnv } from '../../src/identity/identity-env.js'
import { createSecretsApi } from '../../src/identity/secrets.js'
import { normalizeMember } from '../../src/daemon/member-schema.js'
import { createGithubService } from '../../src/identity/github/service.js'
import { createGithubApi } from '../../src/identity/github/api.js'
import { tempHome, memorySecrets } from './helpers.mjs'
import { startMockGithub } from './github-mock.mjs'

const BASE_MEMBER = {
  schemaVersion: 3, id: 'alice', name: 'Alice', enabled: true, createdAt: 'x', updatedAt: 'x',
  agent: { registryId: 'no-such-agent', model: null, cwd: '/tmp', extraArgs: [] },
  feishu: null,
  github: {
    mode: 'app', gitName: 'chorus-test-app[bot]', gitEmail: '9001+chorus-test-app[bot]@users.noreply.github.com', pat: null,
    app: { appId: '4242', slug: 'chorus-test-app', botLogin: 'chorus-test-app[bot]', installationId: '555', privateKeyRef: 'secret://alice/github.privateKey', clientSecretRef: null, webhookSecretRef: null },
  },
  env: [],
}

function appMember(member = BASE_MEMBER) {
  return { ...member, github: { ...member.github, app: { ...member.github.app } } }
}

test('成员校验：GitHub App 必须携带完整 bot 署名，缺项拒绝保存', () => {
  const ok = normalizeMember(appMember(), { id: 'alice' })
  assert.equal(ok.github.gitEmail, '9001+chorus-test-app[bot]@users.noreply.github.com')
  const cases = [
    (m) => { m.github.gitEmail = null },
    (m) => { m.github.gitEmail = 'someone@example.com' },
    (m) => { m.github.gitName = null },
    (m) => { m.github.app.slug = null },
    (m) => { m.github.app.botLogin = null },
  ]
  for (const mutate of cases) {
    const m = appMember()
    mutate(m)
    assert.throws(() => normalizeMember(m, { id: 'alice' }), (e) => e.code === 'invalid_member', JSON.stringify(m.github))
  }
})

test('App 校验：GitHub 查不到 bot 账号时返回失败且暂存空引用，不保存半套身份', async () => {
  const gh = await startMockGithub()
  try {
    gh.state.userLookupFails = true
    gh.addInstallation(555)
    const secrets = memorySecrets()
    const service = createGithubService({ api: createGithubApi({ apiBase: gh.base }), secrets })
    const r = await service.verifyCredentials({ mode: 'app', appId: '4242', privateKey: gh.state.pem })
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'github_signature_incomplete')
    assert.deepEqual(r.stagedRefs, {})
  } finally {
    await gh.close()
  }
})

test('身份环境：App 模式缺提交署名时拒绝构造环境', async () => {
  const t = tempHome()
  try {
    const realHome = join(t.dir, 'real-home')
    mkdirSync(realHome, { recursive: true })
    const chorusHome = join(t.dir, 'chorus')
    mkdirSync(chorusHome, { recursive: true })
    const layout = createLayout(chorusHome)
    const base = createPlatform({ homeDir: realHome, env: { CHORUS_HOME: chorusHome }, exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
    const platform = { ...base, homeDir: realHome, secrets: memorySecrets() }
    const identity = createIdentityEnv({ platform, layout, secrets: createSecretsApi({ platform }), realEnv: { PATH: '/usr/bin:/bin' }, logger: { warn() {} } })
    const m = appMember()
    m.github.gitEmail = null
    await assert.rejects(identity.buildEnv(m), (e) => e.code === 'github_signature_missing')
  } finally {
    t.cleanup()
  }
})
