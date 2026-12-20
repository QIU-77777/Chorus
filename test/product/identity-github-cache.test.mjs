import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLayout } from '../../src/layout.js'
import { createIdentityModule } from '../../src/identity/index.js'
import { GITHUB_CLI, writeGhShim } from '../../src/identity/github/shims.js'
import { readCachedMemberToken, resolveMemberToken } from '../../src/identity/github/token.js'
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

async function waitCache(cachePath, pred, ms = 5000) {
  const end = Date.now() + ms
  for (;;) {
    try {
      const d = JSON.parse(readFileSync(cachePath, 'utf8'))
      if (pred(d)) return d
    } catch {
      /* 尚未写入 */
    }
    if (Date.now() > end) throw new Error(`等待令牌缓存超时：${cachePath}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('gh.cmd：node 路径含空格时整条 for /f 命令额外包一层引号', () => {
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
    assert.match(line, /cli\.mjs" token "--home" "C:\\Chorus Home" "--member" "alice" "--real-home" "C:\\Users\\me""`\) do set "GH_TOKEN=%%T"$/)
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

test('令牌缓存匹配：App/安装/PAT tokenRef 不匹配或过期时不返回旧令牌', async () => {
  const t = tempHome()
  try {
    const cachePath = join(t.dir, 'token.json')
    const member = appMember('alice')
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'app', token: 'ghs_ok', expiresAt: Date.now() + 60_000, appId: '4242', installationId: '555' }))
    assert.equal(readCachedMemberToken({ member, cachePath }).token, 'ghs_ok')
    assert.equal(readCachedMemberToken({ member: { ...member, github: { ...member.github, app: { ...member.github.app, installationId: '777' } } }, cachePath }), null)
    assert.equal(readCachedMemberToken({ member: { ...member, github: { ...member.github, app: { ...member.github.app, appId: '9999' } } }, cachePath }), null)
    // 旧 v1 缓存（没有 mode/version）仍可用于 App
    atomicWriteFile(cachePath, JSON.stringify({ token: 'ghs_v1', expiresAt: Date.now() + 60_000, appId: '4242', installationId: '555' }))
    assert.equal(readCachedMemberToken({ member, cachePath }).token, 'ghs_v1')

    // PAT 写缓存；tokenRef 变更后旧缓存失效
    const secrets = memorySecrets()
    const pat = { ...member, github: { mode: 'pat', gitName: null, gitEmail: null, app: null, pat: { tokenRef: 'secret://alice/github.pat', login: 'octo' } } }
    await secrets.set('secret://alice/github.pat', 'ghp_cached')
    const r = await resolveMemberToken({ member: pat, secrets, cachePath })
    assert.equal(r.token, 'ghp_cached')
    assert.equal(readCachedMemberToken({ member: pat, cachePath }).token, 'ghp_cached')
    assert.equal(readCachedMemberToken({ member: { ...pat, github: { ...pat.github, pat: { tokenRef: 'secret://alice/github.newpat', login: 'octo' } } }, cachePath }), null)
  } finally {
    t.cleanup()
  }
})

test('宿主刷新：PAT 被替换后运行中成员的明文缓存随下一轮刷新更新', async () => {
  const t = tempHome()
  try {
    const layout = createLayout(join(t.dir, 'Chorus Home'))
    const secrets = memorySecrets()
    const pat = {
      ...appMember('alice'),
      github: { mode: 'pat', gitName: null, gitEmail: null, app: null, pat: { tokenRef: 'secret://alice/github.pat', login: 'octo' } },
    }
    await secrets.set('secret://alice/github.pat', 'ghp_old')
    atomicWriteFile(layout.memberJson('alice'), JSON.stringify(pat))
    const cachePath = join(layout.memberHome('alice'), '.config', 'chorus', 'github-token.json')
    atomicWriteFile(cachePath, JSON.stringify({ version: 2, mode: 'pat', token: 'ghp_stale', expiresAt: null, tokenRef: 'secret://alice/github.pat' }))
    const ctx = stubContext({ layout, secrets, members: [pat] })
    const mod = createIdentityModule(ctx, { tokenRefreshMs: 20 })
    await mod.start()
    try {
      await waitCache(cachePath, (d) => d.token === 'ghp_old')
      await secrets.set('secret://alice/github.pat', 'ghp_new')
      await waitCache(cachePath, (d) => d.token === 'ghp_new')
    } finally {
      await mod.stop()
    }
  } finally {
    t.cleanup()
  }
})

test('Windows 端到端：node 路径含空格、过期令牌由宿主刷新后 gh.cmd 取到新令牌', { skip: process.platform !== 'win32' ? '仅在 Windows 上验证 cmd.exe 引号与 gh.cmd' : false }, async () => {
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

    // 继承环境里是已经过期的启动令牌；gh.cmd 必须用缓存里的新令牌覆盖它
    const r = await defaultExec(join(binDir, 'gh.cmd'), ['pr', 'list'], {
      env: { ...process.env, GH_TOKEN: 'ghs_injected_expired' }, timeoutMs: 20_000,
    })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(!/is not recognized/.test(r.stderr), r.stderr)
    assert.ok(r.stdout.includes(`TOKEN=${fresh.token} ARGS=`), r.stdout)
    assert.match(r.stdout, /ARGS=.*pr.*list/)
    assert.ok(!r.stdout.includes('ghs_injected_expired'))

    // git 凭证助手同样只读缓存，不依赖宿主解密
    const cred = await defaultExec(nodeForShim, [GITHUB_CLI, 'credential', '--home', home, '--member', 'alice', 'get'], {
      input: 'protocol=https\nhost=github.com\n\n', timeoutMs: 20_000,
    })
    assert.equal(cred.code, 0, cred.stderr)
    assert.match(cred.stdout, new RegExp(`password=${fresh.token}`))
  } finally {
    await gh.close()
    t.cleanup()
  }
})
