import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLayout } from '../../src/layout.js'
import { createIdentityModule } from '../../src/identity/index.js'
import { GITHUB_CLI, writeGhShim } from '../../src/identity/github/shims.js'
import { createGithubApi, GithubError } from '../../src/identity/github/api.js'
import { clearMemberTokenCache, getInstallationToken, readCachedMemberToken, resolveMemberToken } from '../../src/identity/github/token.js'
import { atomicWriteFile, defaultExec } from '../../src/platform/common.js'
import { memorySecrets, tempHome } from './helpers.mjs'
import { startMockGithub } from './github-mock.mjs'

function appMember(id = 'alice') {
  return {
    schemaVersion: 3, id, name: id, createdAt: 'x', updatedAt: 'x', enabled: true, environmentId: null, feishu: null,
    github: {
      mode: 'app', gitName: null, gitEmail: null, pat: null,
      app: {
        appId: '4242', slug: 'chorus-test-app', botLogin: 'chorus-test-app[bot]', installationId: '555',
        privateKeyRef: `secret://${id}/github.privateKey`, clientSecretRef: null, webhookSecretRef: null,
      },
    },
    env: [], importedFrom: null,
  }
}

function patMember(id = 'alice', over = {}) {
  return {
    ...appMember(id),
    github: { mode: 'pat', gitName: null, gitEmail: null, app: null, pat: { tokenRef: `secret://${id}/github.pat`, login: 'octo' } },
    ...over,
  }
}

function stubContext({ layout, secrets, members, running = () => true, logs = [] }) {
  return {
    layout,
    platform: {
      id: process.platform === 'win32' ? 'win32' : 'darwin',
      homeDir: join(layout.home, 'real-home'),
      userBinDirs: () => [],
      process: { which: () => '' },
      secrets,
    },
    logger: { warn: (m) => logs.push(m), info() {}, error() {} },
    settings: { get: () => ({ larkCliPath: null }) },
    environments: { get: () => null },
    members: { list: () => members, get: (id) => members.find((m) => m.id === id) || null },
    supervisor: { isRunning: (id) => running(id) },
    flows: undefined,
    origin: () => 'http://127.0.0.1:0',
    events: { emit() {} },
  }
}

async function waitUntil(fn, what, ms = 5000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`等待超时：${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function waitCache(cachePath, pred, ms = 5000) {
  return waitUntil(() => {
    try {
      const d = JSON.parse(readFileSync(cachePath, 'utf8'))
      return pred(d) ? d : null
    } catch {
      return null
    }
  }, `令牌缓存满足条件：${cachePath}`, ms)
}

test('gh.cmd：node 路径含空格时整条 for /f 命令额外包一层引号，并清掉旧 GH_TOKEN', () => {
  const t = tempHome()
  try {
    const binDir = join(t.dir, 'bin')
    writeGhShim({
      binDir, realGh: 'C:\\Program Files\\GitHub CLI\\gh.exe', platformId: 'win32',
      nodePath: 'C:\\Software Installation\\nodejs\\node.exe', chorusHome: 'C:\\Chorus Home',
      memberId: 'alice', realHome: 'C:\\Users\\me',
    })
    const shim = readFileSync(join(binDir, 'gh.cmd'), 'utf8')
    const line = shim.split(/\r?\n/).find((l) => l.startsWith('for /f'))
    assert.ok(line, shim)
    assert.match(line, /^for \/f "usebackq delims=" %%T in \(`""C:\\Software Installation\\nodejs\\node\.exe" "[^"]*cli\.mjs" token /)
    assert.match(line, /cli\.mjs" token "--home" "C:\\Chorus Home" "--member" "alice" "--real-home" "C:\\Users\\me""`\) do set "CHORUS_GH_TOKEN_NEXT=%%T"$/)
    assert.ok(shim.includes('set "GH_TOKEN="'))
    assert.ok(shim.includes('if defined CHORUS_GH_TOKEN_NEXT set "GH_TOKEN=%CHORUS_GH_TOKEN_NEXT%"'))
  } finally {
    t.cleanup()
  }
})

test('令牌缓存：运行中成员的过期缓存由宿主定时刷新，沙盒 CLI 只读明文缓存', async () => {
  const t = tempHome()
  const gh = await startMockGithub({ repos: ['acme/app'] })
  gh.addInstallation(555)
  try {
    const home = join(t.dir, 'Chorus Home')
    const layout = createLayout(home)
    const secrets = memorySecrets()
    const member = appMember('alice')
    await secrets.set(member.github.app.privateKeyRef, gh.state.pem)
    atomicWriteFile(layout.memberJson('alice'), JSON.stringify(member))
    const cachePath = join(layout.memberHome('alice'), '.config', 'chorus', 'github-token.json')
    // 模拟启动时留下的缓存已经过期
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_expired', expiresAt: Date.now() - 60_000, appId: '4242', installationId: '555' }))
    const logs = []
    const ctx = stubContext({ layout, secrets, members: [member], logs })
    const mod = createIdentityModule(ctx, { githubApiBase: gh.base, tokenRefreshMs: 20 })
    await mod.start()
    let fresh
    try {
      fresh = await waitCache(cachePath, (d) => d.token !== 'ghs_expired' && d.expiresAt > Date.now())
    } finally {
      await mod.stop()
    }
    assert.match(fresh.token, /^ghs_token_\d+$/)
    assert.deepEqual(logs, [])

    // 守护进程已停止、没有可用的宿主解密路径时，短命 CLI 仍只靠明文缓存取到同一令牌
    const ok = await defaultExec(process.execPath, [GITHUB_CLI, 'token', '--home', home, '--member', 'alice'], { timeoutMs: 15_000 })
    assert.equal(ok.code, 0, ok.stderr)
    assert.equal(ok.stdout.trim(), fresh.token)

    // 缓存过期时明确失败，不返回旧令牌，也不回退到 DPAPI
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_expired', expiresAt: Date.now() - 1, appId: '4242', installationId: '555' }))
    const bad = await defaultExec(process.execPath, [GITHUB_CLI, 'token', '--home', home, '--member', 'alice'], { timeoutMs: 15_000 })
    assert.notEqual(bad.code, 0)
    assert.match(bad.stderr, /没有可用的 GitHub 令牌缓存/)
    assert.equal(bad.stdout, '')
  } finally {
    await gh.close()
    t.cleanup()
  }
})

test('令牌缓存匹配与 PAT 清理：PAT 不落盘，off/禁用/secret_missing 清掉遗留缓存', async () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'Chorus Home')
    const layout = createLayout(home)
    const cachePath = join(layout.memberHome('alice'), '.config', 'chorus', 'github-token.json')
    const member = appMember('alice')
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_ok', expiresAt: Date.now() + 60_000, appId: '4242', installationId: '555' }))
    assert.equal(readCachedMemberToken({ member, cachePath }).token, 'ghs_ok')
    assert.equal(readCachedMemberToken({ member: { ...member, github: { ...member.github, app: { ...member.github.app, installationId: '777' } } }, cachePath }), null)
    assert.equal(readCachedMemberToken({ member: { ...member, github: { ...member.github, app: { ...member.github.app, appId: '9999' } } }, cachePath }), null)
    // 旧 v1 缓存（没有 mode/version）仍可用于 App
    atomicWriteFile(cachePath, JSON.stringify({ token: 'ghs_v1', expiresAt: Date.now() + 60_000, appId: '4242', installationId: '555' }))
    assert.equal(readCachedMemberToken({ member, cachePath }).token, 'ghs_v1')

    const pat = patMember('alice')
    const secrets = memorySecrets()
    await secrets.set('secret://alice/github.pat', 'ghp_live')
    // PAT 解析不写明文缓存，并清理旧版本遗留的 PAT 缓存
    const stalePat = { version: 2, mode: 'pat', token: 'ghp_old_disk', expiresAt: null, tokenRef: 'secret://alice/github.pat' }
    atomicWriteFile(cachePath, JSON.stringify(stalePat))
    const r = await resolveMemberToken({ member: pat, secrets, cachePath })
    assert.equal(r.token, 'ghp_live')
    assert.equal(existsSync(cachePath), false)
    assert.equal(readCachedMemberToken({ member: pat, cachePath }), null)

    // PAT secret_missing：不返回旧令牌，清掉遗留缓存
    atomicWriteFile(cachePath, JSON.stringify(stalePat))
    await assert.rejects(resolveMemberToken({ member: pat, secrets: memorySecrets(), cachePath }), (e) => e.code === 'secret_missing')
    assert.equal(existsSync(cachePath), false)

    // GitHub off：清掉遗留缓存
    atomicWriteFile(cachePath, JSON.stringify(stalePat))
    assert.equal(await resolveMemberToken({ member: { ...pat, github: { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null } }, secrets, cachePath }), null)
    assert.equal(existsSync(cachePath), false)

    // 禁用成员：宿主刷新清掉遗留缓存
    atomicWriteFile(cachePath, JSON.stringify({ ...stalePat, token: 'ghp_disabled_stale' }))
    const disabled = { ...pat, enabled: false }
    const ctx = stubContext({ layout, secrets, members: [disabled] })
    const mod = createIdentityModule(ctx, { tokenRefreshMs: 15 })
    await mod.start()
    try {
      await waitUntil(() => !existsSync(cachePath), '禁用成员的缓存被清理')
    } finally {
      await mod.stop()
    }

    // PAT 的 CLI 路径不读磁盘，直接用进程中由宿主注入的 GH_TOKEN
    atomicWriteFile(layout.memberJson('alice'), JSON.stringify(pat))
    atomicWriteFile(cachePath, JSON.stringify(stalePat))
    const cli = await defaultExec(process.execPath, [GITHUB_CLI, 'token', '--home', home, '--member', 'alice'], {
      env: { ...process.env, GH_TOKEN: 'ghp_env_only' }, timeoutMs: 15_000,
    })
    assert.equal(cli.code, 0, cli.stderr)
    assert.equal(cli.stdout.trim(), 'ghp_env_only')
    assert.equal(existsSync(cachePath), true, 'CLI 不删除缓存文件，只忽略 PAT 缓存')

    const noEnv = await defaultExec(process.execPath, [GITHUB_CLI, 'token', '--home', home, '--member', 'alice'], {
      env: { ...process.env, GH_TOKEN: '' }, timeoutMs: 15_000,
    })
    assert.notEqual(noEnv.code, 0)
    assert.match(noEnv.stderr, /PAT 模式需要进程环境中的 GH_TOKEN/)
    clearMemberTokenCache(cachePath)
  } finally {
    t.cleanup()
  }
})

test('令牌刷新失败：5xx/429/403/断网保留尚未过期缓存，过期或不匹配才清理', async () => {
  const gh = await startMockGithub()
  const t = tempHome()
  try {
    const cachePath = join(t.dir, 'token.json')
    const nowMs = 1_700_000_000_000
    const now = () => nowMs
    const seed = (expiresAt, appId = '4242') => writeFileSync(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_cached', expiresAt, appId, installationId: '555' }))
    const fail = (code, status) => ({ createInstallationToken: async () => { throw new GithubError(code, 'boom', status) } })
    for (const [code, status] of [['github_error', 502], ['github_error', 503], ['github_error', 429], ['github_forbidden', 403], ['github_unreachable', 0]]) {
      seed(nowMs + 60_000)
      await assert.rejects(getInstallationToken({ appId: '4242', installationId: '555', privateKey: gh.state.pem, cachePath, api: fail(code, status), now }))
      assert.ok(existsSync(cachePath), `${status} 不应删除仍有效的缓存`)
      assert.equal(JSON.parse(readFileSync(cachePath, 'utf8')).token, 'ghs_cached')
    }
    // 已过期缓存：清理
    seed(nowMs - 1)
    await assert.rejects(getInstallationToken({ appId: '4242', installationId: '555', privateKey: gh.state.pem, cachePath, api: fail('github_error', 502), now }))
    assert.equal(existsSync(cachePath), false)
    // 绑定不匹配的缓存：即使未过期也清理
    seed(nowMs + 60_000, '9999')
    await assert.rejects(getInstallationToken({ appId: '4242', installationId: '555', privateKey: gh.state.pem, cachePath, api: fail('github_error', 502), now }))
    assert.equal(existsSync(cachePath), false)
  } finally {
    await gh.close()
    t.cleanup()
  }
})

test('缓存写失败可见：返回告警并记录一次 warning，不静默当成成功', async () => {
  const gh = await startMockGithub()
  const t = tempHome()
  try {
    const layout = createLayout(join(t.dir, 'Chorus Home'))
    const secrets = memorySecrets()
    const member = appMember('alice')
    await secrets.set(member.github.app.privateKeyRef, gh.state.pem)
    // 把成员 home 占成普通文件，让 .config/chorus 无法创建
    mkdirSync(layout.memberDir('alice'), { recursive: true })
    writeFileSync(layout.memberHome('alice'), 'blocked')
    const cachePath = join(layout.memberHome('alice'), '.config', 'chorus', 'github-token.json')
    const r = await resolveMemberToken({ member, secrets, cachePath, api: createGithubApi({ apiBase: gh.base }) })
    assert.match(r.token, /^ghs_token_\d+$/)
    assert.match(r.cacheWarning, /写入 GitHub 令牌缓存失败/)

    const logs = []
    const ctx = stubContext({ layout, secrets, members: [member], logs })
    const mod = createIdentityModule(ctx, { githubApiBase: gh.base, tokenRefreshMs: 15 })
    await mod.start()
    try {
      await waitUntil(() => logs.length > 0, '缓存写失败告警')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(logs.length, 1, '同一成员持续写失败只记一次')
      assert.match(logs[0], /写入 GitHub 令牌缓存失败/)
    } finally {
      await mod.stop()
    }
  } finally {
    await gh.close()
    t.cleanup()
  }
})

test('POSIX gh 包装：取令牌失败时清掉继承的旧 GH_TOKEN', { skip: process.platform === 'win32' ? '仅在 POSIX 上验证 sh 包装脚本' : false }, async () => {
  const t = tempHome()
  try {
    const home = join(t.dir, 'chorus-home')
    const layout = createLayout(home)
    const member = appMember('alice')
    atomicWriteFile(layout.memberJson('alice'), JSON.stringify(member))
    const realGh = join(t.dir, 'real-gh')
    writeFileSync(realGh, '#!/bin/sh\necho "TOKEN=${GH_TOKEN:-} ARGS=$*"\n')
    chmodSync(realGh, 0o755)
    const binDir = join(t.dir, 'bin')
    writeGhShim({
      binDir, realGh, platformId: 'darwin', nodePath: process.execPath,
      chorusHome: home, memberId: 'alice', realHome: join(t.dir, 'real-home'),
    })
    const r = await defaultExec(join(binDir, 'gh'), ['pr', 'list'], {
      env: { ...process.env, GH_TOKEN: 'ghs_stale_token' }, timeoutMs: 15_000,
    })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(!r.stdout.includes('ghs_stale_token'), r.stdout)
    assert.match(r.stdout, /TOKEN= ARGS=pr list/)
  } finally {
    t.cleanup()
  }
})

test('Windows 端到端：node 路径含空格、过期令牌刷新、失败清旧 GH_TOKEN、PAT 不落盘', { skip: process.platform !== 'win32' ? '仅在 Windows 上验证 cmd.exe 与 gh.cmd' : false }, async () => {
  const t = tempHome()
  const gh = await startMockGithub({ repos: ['acme/app'] })
  gh.addInstallation(555)
  try {
    const home = join(t.dir, 'Chorus Home')
    const layout = createLayout(home)
    const secrets = memorySecrets()
    const member = appMember('alice')
    await secrets.set(member.github.app.privateKeyRef, gh.state.pem)
    atomicWriteFile(layout.memberJson('alice'), JSON.stringify(member))
    const cachePath = join(layout.memberHome('alice'), '.config', 'chorus', 'github-token.json')
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_expired', expiresAt: Date.now() - 60_000, appId: '4242', installationId: '555' }))
    const ctx = stubContext({ layout, secrets, members: [member] })
    const mod = createIdentityModule(ctx, { githubApiBase: gh.base, tokenRefreshMs: 20 })
    await mod.start()
    let fresh
    try {
      fresh = await waitCache(cachePath, (d) => d.token !== 'ghs_expired' && d.expiresAt > Date.now())
    } finally {
      await mod.stop()
    }

    // 让用于生成 gh.cmd 的 node 路径一定包含空格：本机路径已有空格就直接用，否则用 .cmd 包一层
    let nodeForShim = process.execPath
    if (!/\s/.test(nodeForShim)) {
      const dir = join(t.dir, 'Software Installation', 'nodejs')
      mkdirSync(dir, { recursive: true })
      nodeForShim = join(dir, 'node.cmd')
      writeFileSync(nodeForShim, `@"${process.execPath}" %*\r\n`)
    }
    assert.match(nodeForShim, /\s/)

    const realGhDir = join(t.dir, 'real gh')
    mkdirSync(realGhDir, { recursive: true })
    const realGh = join(realGhDir, 'gh.cmd')
    writeFileSync(realGh, '@echo off\r\necho TOKEN=%GH_TOKEN% ARGS=%*\r\n')
    const binDir = layout.memberBinDir('alice')
    writeGhShim({
      binDir, realGh, platformId: 'win32', nodePath: nodeForShim,
      chorusHome: home, memberId: 'alice', realHome: join(t.dir, 'real home'), apiBase: gh.base,
    })
    const shimPath = join(binDir, 'gh.cmd')

    // 继承环境里是已经过期的启动令牌；gh.cmd 必须用缓存里的新令牌覆盖它
    const r = await defaultExec(shimPath, ['pr', 'list'], {
      env: { ...process.env, GH_TOKEN: 'ghs_injected_expired' }, timeoutMs: 20_000,
    })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(!/is not recognized/.test(r.stderr), r.stderr)
    assert.ok(r.stdout.includes(`TOKEN=${fresh.token} ARGS=`), r.stdout)
    assert.match(r.stdout, /ARGS=.*pr.*list/)
    assert.ok(!r.stdout.includes('ghs_injected_expired'))

    // git 凭证助手只读缓存，不依赖宿主解密
    const cred = await defaultExec(nodeForShim, [GITHUB_CLI, 'credential', '--home', home, '--member', 'alice', 'get'], {
      input: 'protocol=https\nhost=github.com\n\n', timeoutMs: 20_000,
    })
    assert.equal(cred.code, 0, cred.stderr)
    assert.match(cred.stdout, new RegExp(`password=${fresh.token}`))

    // 缓存缺失/过期后，shim 不得沿用继承的旧 GH_TOKEN
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_expired', expiresAt: Date.now() - 1, appId: '4242', installationId: '555' }))
    const cleared = await defaultExec(shimPath, ['pr', 'list'], {
      env: { ...process.env, GH_TOKEN: 'ghs_inherited_stale' }, timeoutMs: 20_000,
    })
    assert.equal(cleared.code, 0, cleared.stderr)
    assert.ok(!cleared.stdout.includes('ghs_inherited_stale'), cleared.stdout)
    assert.ok(!cleared.stdout.includes('ghs_expired'), cleared.stdout)

    // PAT 模式不落明文缓存：shim 与 git credential helper 直接用宿主注入的 GH_TOKEN
    const pat = patMember('alice')
    clearMemberTokenCache(cachePath)
    atomicWriteFile(layout.memberJson('alice'), JSON.stringify(pat))
    const patRun = await defaultExec(shimPath, ['pr', 'list'], {
      env: { ...process.env, GH_TOKEN: 'ghp_pat_env_only' }, timeoutMs: 20_000,
    })
    assert.equal(patRun.code, 0, patRun.stderr)
    assert.ok(patRun.stdout.includes('TOKEN=ghp_pat_env_only'), patRun.stdout)
    assert.equal(existsSync(cachePath), false)
    const patCred = await defaultExec(nodeForShim, [GITHUB_CLI, 'credential', '--home', home, '--member', 'alice', 'get'], {
      env: { ...process.env, GH_TOKEN: 'ghp_pat_env_only' },
      input: 'protocol=https\nhost=github.com\n\n', timeoutMs: 20_000,
    })
    assert.equal(patCred.code, 0, patCred.stderr)
    assert.match(patCred.stdout, /password=ghp_pat_env_only/)
  } finally {
    await gh.close()
    t.cleanup()
  }
})
