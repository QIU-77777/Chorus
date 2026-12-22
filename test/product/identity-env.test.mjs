import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, readlinkSync, statSync, realpathSync, rmSync } from 'node:fs'
import * as realFs from 'node:fs'
import { join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { createLayout } from '../../src/layout.js'
import { createPlatform } from '../../src/platform/index.js'
import { createIdentityEnv } from '../../src/identity/identity-env.js'
import { createIdentityModule } from '../../src/identity/index.js'
import { createSecretsApi } from '../../src/identity/secrets.js'
import { tempHome, memorySecrets } from './helpers.mjs'
import { startMockGithub } from './github-mock.mjs'

/** 伪造的「真实 HOME」：放满不该被沙盒读到的凭证 */
function fakeRealHome(dir) {
  const h = join(dir, 'real-home')
  const w = (rel, body) => { mkdirSync(join(h, ...rel.split('/').slice(0, -1)), { recursive: true }); writeFileSync(join(h, ...rel.split('/')), body) }
  w('.ssh/id_rsa', 'REAL-SSH-PRIVATE-KEY')
  w('.aws/credentials', 'REAL-AWS-SECRET')
  w('.gitconfig', '[user]\n\tname = Real Person\n')
  w('.config/gh/hosts.yml', 'REAL-GH-TOKEN')
  w('.lark-cli/config.json', 'REAL-LARK-SECRET')
  w('.claude/.credentials.json', 'CLAUDE-LOGIN')
  w('.claude.json', '{"claude":true}')
  w('Library/Keychains/login.keychain-db', 'KEYCHAIN-DB')
  w('.codex/auth.json', 'CODEX-LOGIN')
  w('.local/share/opencode/auth.json', 'OPENCODE-LOGIN')
  w('.local/state/opencode/service.json', '{"url":"http://127.0.0.1:28894"}')
  return h
}

function member(id, over = {}) {
  return {
    schemaVersion: 1, id, name: id.toUpperCase(), createdAt: 'x', updatedAt: 'x', enabled: true,
    agent: { registryId: 'claude-acp', model: null, cwd: '/tmp', extraArgs: [] },
    feishu: { appId: `cli_${id}`, domain: 'feishu', appSecretRef: `secret://${id}/feishu.appSecret`, botOpenId: null, botName: null, ownerOpenId: null, access: { mode: 'owner', allowFrom: [] }, bots: { maxChain: 5 } },
    github: { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null },
    env: [], importedFrom: null,
    ...over,
  }
}

const HOST_PLATFORM = process.platform === 'win32' ? 'win32' : 'darwin'
const HOST_DELIM = HOST_PLATFORM === 'win32' ? ';' : ':'
const HOST_PATH = ['/usr/bin', '/bin'].join(HOST_DELIM)

function setup(t, { platformId = HOST_PLATFORM, realEnv, github = {}, fs, realHomeDir, larkCliPath = null, environment = null } = {}) {
  const realHome = realHomeDir || fakeRealHome(t.dir)
  const chorusHome = join(t.dir, 'chorus')
  mkdirSync(chorusHome, { recursive: true })
  const layout = createLayout(chorusHome)
  const store = memorySecrets()
  const base = createPlatform({ platform: platformId === 'win32' ? 'win32' : 'darwin', homeDir: realHome, env: { CHORUS_HOME: chorusHome }, exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
  const platform = { ...base, id: platformId, homeDir: realHome, secrets: store, userBinDirs: () => [], process: { ...base.process, which: (bin) => (bin === 'gh' ? join(t.dir, 'fakebin', 'gh') : '') } }
  const secrets = createSecretsApi({ platform })
  const env = realEnv || { PATH: `${join(t.dir, 'fakebin')}:/usr/bin:/bin`, LANG: 'zh_CN.UTF-8', GH_TOKEN: 'daemon-gh-token', AWS_SECRET_ACCESS_KEY: 'daemon-aws', FEISHU_APP_SECRET: 'daemon-feishu', SSH_AUTH_SOCK: '/tmp/agent.sock', ANTHROPIC_API_KEY: 'sk-ant-daemon' }
  const identity = createIdentityEnv({ platform, layout, secrets, realEnv: env, github, getLarkCliPath: () => larkCliPath, getEnvironment: () => environment, ...(fs ? { fs } : {}) })
  return { realHome, layout, store, identity, platform, chorusHome }
}

async function seed(s, m, extra = {}) {
  await s.store.set(m.feishu.appSecretRef, `feishu-secret-of-${m.id}`)
  for (const [ref, v] of Object.entries(extra)) await s.store.set(ref, v)
}

test('CLI PATH：自定义与托管目录按优先级进入沙盒，子进程可执行 CLI', { skip: process.platform === 'win32' ? '用例用 POSIX sh 脚本模拟 CLI，Windows 上改用 .cmd 路径与 PATH 分隔符用例' : false }, async () => {
  const t = tempHome()
  try {
    const customDir = join(t.dir, 'custom cli')
    const custom = join(customDir, 'lark-cli')
    mkdirSync(customDir, { recursive: true })
    writeFileSync(custom, '#!/bin/sh\nprintf "custom:%s" "$FEISHU_APP_ID"\n', { mode: 0o755 })
    const s = setup(t, { larkCliPath: custom, realEnv: { PATH: '/usr/bin:/bin' } })
    const managedDir = join(s.layout.home, 'tools', 'lark-cli', 'node_modules', '.bin')
    mkdirSync(managedDir, { recursive: true })
    writeFileSync(join(managedDir, 'lark-cli'), '#!/bin/sh\nprintf "managed:%s" "$FEISHU_APP_ID"\n', { mode: 0o755 })
    const m = member('alice'); await seed(s, m)
    const { env } = await s.identity.buildEnv(m)
    assert.deepEqual(env.PATH.split(':'), [customDir, managedDir, '/usr/bin', '/bin'])
    assert.equal(execFileSync('lark-cli', ['--version'], { env, encoding: 'utf8' }), 'custom:cli_alice')
    const managed = setup(t, { realEnv: { PATH: '/usr/bin:/bin' } })
    await seed(managed, m)
    const managedEnv = (await managed.identity.buildEnv(m)).env
    assert.equal(execFileSync('lark-cli', ['--version'], { env: managedEnv, encoding: 'utf8' }), 'managed:cli_alice')
    assert.equal(JSON.parse(readFileSync(join(env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8')).strictMode, 'bot')
  } finally { t.cleanup() }
})

test('CLI PATH：身份模块现读自定义设置，修改后新环境使用新目录', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const m = member('alice'); await seed(s, m)
    let custom = null
    const mod = createIdentityModule({ platform: s.platform, layout: s.layout, logger: {}, settings: { get: () => ({ larkCliPath: custom }) } }, { realEnv: { PATH: HOST_PATH } })
    assert.equal((await mod.identity.buildEnv(m)).env.PATH, HOST_PATH)
    const dir = join(t.dir, 'new-cli')
    mkdirSync(dir, { recursive: true })
    custom = join(dir, 'lark-cli')
    writeFileSync(custom, 'fake')
    assert.equal((await mod.identity.buildEnv(m)).env.PATH, `${dir}${HOST_DELIM}${HOST_PATH}`)
  } finally { t.cleanup() }
})

test('CLI PATH：缺失的 CLI 文件不添加目录，已有 PATH 目录不重复', async () => {
  const t = tempHome()
  try {
    const missing = join(t.dir, 'missing', 'lark-cli')
    const s = setup(t, { larkCliPath: missing, realEnv: { PATH: HOST_PATH } })
    mkdirSync(join(t.dir, 'missing'), { recursive: true })
    mkdirSync(join(s.layout.home, 'tools', 'lark-cli', 'node_modules', '.bin'), { recursive: true })
    const m = member('alice'); await seed(s, m)
    assert.equal((await s.identity.buildEnv(m)).env.PATH, HOST_PATH)
    writeFileSync(missing, 'fake')
    const duplicatePath = `${join(t.dir, 'missing')}${HOST_DELIM}${HOST_PATH}`
    const duplicate = setup(t, { larkCliPath: missing, realEnv: { PATH: duplicatePath } })
    await seed(duplicate, m)
    assert.equal((await duplicate.identity.buildEnv(m)).env.PATH, duplicatePath)
  } finally { t.cleanup() }
})

test('CLI PATH win32：自定义 .cmd 使用 Windows 目录解析与分号分隔', async () => {
  const t = tempHome()
  try {
    const custom = 'C:\\Program Files\\Lark CLI\\lark-cli.cmd'
    const managed = join(t.dir, 'chorus', 'tools', 'lark-cli', 'node_modules', '.bin', 'lark-cli.cmd')
    const fsx = { ...realFs, existsSync: (p) => p === custom || p === managed || realFs.existsSync(p) }
    const s = setup(t, { platformId: 'win32', larkCliPath: custom, realEnv: { Path: 'C:\\Windows;C:\\Windows\\System32' }, fs: fsx })
    const m = member('alice'); await seed(s, m)
    const { env } = await s.identity.buildEnv(m)
    assert.deepEqual(env.PATH.split(';'), ['C:\\Program Files\\Lark CLI', win32.dirname(managed), 'C:\\Windows', 'C:\\Windows\\System32'])
    assert.equal(env.FEISHU_APP_ID, 'cli_alice')
    assert.equal(env.LARKSUITE_CLI_CONFIG_DIR, s.layout.memberLarkCliDir('alice'))
  } finally { t.cleanup() }
})

test('feishu:null：跳过飞书变量与 lark-cli 配置，仍保留沙盒、共享变量和专属变量', async () => {
  const t = tempHome()
  try {
    const s = setup(t, { environment: { env: [{ key: 'SHARED_TOKEN', valueRef: 'secret://env-pay/env.SHARED_TOKEN' }] } })
    const m = member('alice', { feishu: null, environmentId: 'pay', env: [{ key: 'OWN_TOKEN', valueRef: 'secret://alice/env.OWN_TOKEN' }] })
    await s.store.set('secret://env-pay/env.SHARED_TOKEN', 'shared-value')
    await s.store.set('secret://alice/env.OWN_TOKEN', 'own-value')
    const r = await s.identity.prepareSandbox(m)
    assert.ok(existsSync(s.layout.memberHome('alice')))
    assert.ok(r.created.length > 0)
    const built = await s.identity.buildEnv(m)
    assert.equal(built.env.HOME, s.layout.memberHome('alice'))
    assert.equal(built.env.OWN_TOKEN, 'own-value', '专属变量已注入')
    assert.equal(built.env.SHARED_TOKEN, 'shared-value', '共享变量已注入')
    assert.equal(built.vars.SHARED_TOKEN, 'shared-value')
    for (const key of ['FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_DOMAIN']) assert.equal(built.env[key], undefined, key)
    assert.equal(existsSync(join(s.layout.memberLarkCliDir('alice'), 'config.json')), false)
    const described = await s.identity.describe(m)
    assert.ok(described.env.some((e) => e.key === 'OWN_TOKEN'))
    assert.ok(described.env.every((e) => !e.key.startsWith('FEISHU_')))
  } finally { t.cleanup() }
})

test('两个成员并行构造环境：目录、署名、lark-cli 配置、HOME 互不相同，密钥互不出现', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const alice = member('alice', { env: [{ key: 'NPM_TOKEN', valueRef: 'secret://alice/env.NPM_TOKEN' }], github: { mode: 'pat', gitName: 'alice-bot', gitEmail: 'a@x.dev', app: null, pat: { tokenRef: 'secret://alice/github.pat', login: 'alice-bot' } } })
    const bob = member('bob', { agent: { registryId: 'codex-acp', model: null, cwd: '/tmp', extraArgs: [] }, env: [{ key: 'NPM_TOKEN', valueRef: 'secret://bob/env.NPM_TOKEN' }], github: { mode: 'pat', gitName: 'bob-bot', gitEmail: 'b@x.dev', app: null, pat: { tokenRef: 'secret://bob/github.pat', login: 'bob-bot' } } })
    await seed(s, alice, { 'secret://alice/env.NPM_TOKEN': 'npm-token-ALICE', 'secret://alice/github.pat': 'ghp_ALICEPAT' })
    await seed(s, bob, { 'secret://bob/env.NPM_TOKEN': 'npm-token-BOB', 'secret://bob/github.pat': 'ghp_BOBPAT' })
    await Promise.all([s.identity.prepareSandbox(alice), s.identity.prepareSandbox(bob)])
    const [a, b] = await Promise.all([s.identity.buildEnv(alice), s.identity.buildEnv(bob)])
    for (const k of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'GH_CONFIG_DIR', 'LARKSUITE_CLI_CONFIG_DIR', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_EMAIL', 'FEISHU_APP_ID', 'NPM_TOKEN', 'GH_TOKEN']) {
      assert.notEqual(a.env[k], b.env[k], k)
    }
    assert.equal(a.env.HOME, s.layout.memberHome('alice'))
    assert.equal(a.env.GH_CONFIG_DIR, s.layout.memberGhDir('alice'))
    assert.equal(a.env.LARKSUITE_CLI_CONFIG_DIR, s.layout.memberLarkCliDir('alice'))
    assert.equal(a.env.GIT_AUTHOR_NAME, 'alice-bot')
    assert.equal(a.env.GH_TOKEN, 'ghp_ALICEPAT')
    // 互不出现对方的任何密钥与路径
    const aJson = JSON.stringify(a.env)
    const bJson = JSON.stringify(b.env)
    for (const x of ['BOB', 'bob', 'feishu-secret-of-bob']) assert.ok(!aJson.includes(x), `alice 环境出现 ${x}`)
    for (const x of ['ALICE', 'alice', 'feishu-secret-of-alice']) assert.ok(!bJson.includes(x), `bob 环境出现 ${x}`)
    // 守护进程环境里的凭证与 ssh 代理不进入子进程
    for (const e of [a.env, b.env]) {
      assert.ok(!JSON.stringify(e).includes('daemon-aws'))
      assert.ok(!JSON.stringify(e).includes('daemon-feishu'))
      assert.ok(!JSON.stringify(e).includes('daemon-gh-token'))
      assert.equal(e.SSH_AUTH_SOCK, undefined)
      assert.equal(e.AWS_SECRET_ACCESS_KEY, undefined)
    }
    // 智能体登录用的环境变量只透传给白名单声明的智能体（alice 是 claude，bob 是 codex）
    assert.equal(a.env.ANTHROPIC_API_KEY, 'sk-ant-daemon')
    assert.equal(b.env.ANTHROPIC_API_KEY, undefined)
    // 脱敏名单覆盖注入的密钥
    assert.ok(a.redactions.includes('feishu-secret-of-alice') && a.redactions.includes('npm-token-ALICE') && a.redactions.includes('ghp_ALICEPAT'))
    assert.ok(!a.redactions.includes('npm-token-BOB'))
    // lark-cli 配置目录各含自己的应用
    const la = JSON.parse(readFileSync(join(a.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8'))
    const lb = JSON.parse(readFileSync(join(b.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json'), 'utf8'))
    assert.deepEqual(la.apps.map((x) => x.appId), ['cli_alice'])
    assert.deepEqual(lb.apps.map((x) => x.appId), ['cli_bob'])
    if (process.platform !== 'win32') assert.equal(statSync(join(a.env.LARKSUITE_CLI_CONFIG_DIR, 'config.json')).mode & 0o777, 0o600) // Windows 没有 POSIX 权限位
  } finally { t.cleanup() }
})

test('沙盒内读不到真实 HOME 的凭证；只透传本成员智能体的登录目录', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const alice = member('alice')
    const bob = member('bob', { agent: { registryId: 'codex-acp', model: null, cwd: '/tmp', extraArgs: [] } })
    await seed(s, alice); await seed(s, bob)
    const ra = await s.identity.prepareSandbox(alice)
    await s.identity.prepareSandbox(bob)
    const ha = s.layout.memberHome('alice'), hb = s.layout.memberHome('bob')
    for (const rel of ['.ssh/id_rsa', '.aws/credentials', '.gitconfig', '.config/gh/hosts.yml', '.lark-cli/config.json']) {
      assert.equal(existsSync(join(ha, rel)), false, `沙盒不应看到 ${rel}`)
    }
    // claude 的登录目录与文件被透传，codex 的没有
    assert.equal(readFileSync(join(ha, '.claude', '.credentials.json'), 'utf8'), 'CLAUDE-LOGIN')
    assert.equal(readFileSync(join(ha, '.claude.json'), 'utf8'), '{"claude":true}')
    assert.equal(existsSync(join(ha, '.codex')), false)
    assert.equal(readFileSync(join(hb, '.codex', 'auth.json'), 'utf8'), 'CODEX-LOGIN')
    assert.equal(existsSync(join(hb, '.claude')), false)
    assert.ok(lstatSync(join(ha, '.claude')).isSymbolicLink())
    // Node 20 的 realpathSync / readlinkSync 在 Windows junction 上可能保留尾部分隔符，比较前统一去掉
    const trimSep = (p) => String(p).replace(/[\\/]+$/, '')
    const realDir = (p) => trimSep(realpathSync(p))
    assert.equal(realDir(join(ha, '.claude')), realDir(join(s.realHome, '.claude')))
    // 钥匙串目录只在 macOS 对声明 keychain 的智能体透传（claude 是，codex 也是；opencode 不是）
    if (s.platform.id === 'darwin') assert.ok(lstatSync(join(ha, 'Library', 'Keychains')).isSymbolicLink())
    else assert.equal(existsSync(join(ha, 'Library', 'Keychains')), false)
    assert.ok(ra.created.includes('link:.claude'))
    // 幂等：再次调用不重复创建，链接保持不变
    const again = await s.identity.prepareSandbox(alice)
    assert.deepEqual(again.created, [])
    assert.equal(trimSep(readlinkSync(join(ha, '.claude'))), trimSep(join(s.realHome, '.claude')))
    // 通过沙盒链接写入的是真实目录（登录刷新能回写）
    writeFileSync(join(ha, '.claude', 'new-token'), 'refreshed')
    assert.equal(readFileSync(join(s.realHome, '.claude', 'new-token'), 'utf8'), 'refreshed')
  } finally { t.cleanup() }
})

test('文件级透传（opencode）：创建父目录并链接 auth.json；真实路径缺失时记为 missing', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const m = member('oc', { agent: { registryId: 'opencode', model: null, cwd: '/tmp', extraArgs: [] } })
    await seed(s, m)
    await s.identity.prepareSandbox(m)
    const h = s.layout.memberHome('oc')
    assert.equal(readFileSync(join(h, '.local', 'share', 'opencode', 'auth.json'), 'utf8'), 'OPENCODE-LOGIN')
    // 托管服务发现文件也透传：成员连上用户已登录的本机服务，同一账号与额度
    assert.equal(readFileSync(join(h, '.local', 'state', 'opencode', 'service.json'), 'utf8'), '{"url":"http://127.0.0.1:28894"}')
    const d = await s.identity.describe(m)
    const byPath = Object.fromEntries(d.passthrough.map((x) => [x.path, x.state]))
    // Windows 文件链接无权限时回退硬链接/复制，describe 记为 present；内容仍然穿透
    assert.ok(['linked', 'present'].includes(byPath['.local/share/opencode/auth.json']))
    assert.ok(['linked', 'present'].includes(byPath['.local/state/opencode/service.json']))
    assert.equal(byPath['.config/opencode'], 'missing')
    // 沙盒里已有同名真实目录时不覆盖
    const m2 = member('oc2', { agent: { registryId: 'codex-acp', model: null, cwd: '/tmp', extraArgs: [] } })
    await seed(s, m2)
    mkdirSync(join(s.layout.memberHome('oc2'), '.codex'), { recursive: true })
    writeFileSync(join(s.layout.memberHome('oc2'), '.codex', 'mine'), 'x')
    const r = await s.identity.prepareSandbox(m2)
    assert.equal(r.links.find((l) => l.path === '.codex').state, 'conflict')
    assert.equal(readFileSync(join(s.layout.memberHome('oc2'), '.codex', 'mine'), 'utf8'), 'x')
  } finally { t.cleanup() }
})

test('teardownSandbox 只摘链接，真实登录目录与内容完好', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const m = member('alice'); await seed(s, m)
    await s.identity.prepareSandbox(m)
    const removed = s.identity.teardownSandbox(m)
    assert.ok(removed.includes('.claude'))
    assert.equal(existsSync(join(s.layout.memberHome('alice'), '.claude')), false)
    assert.equal(readFileSync(join(s.realHome, '.claude', '.credentials.json'), 'utf8'), 'CLAUDE-LOGIN')
  } finally { t.cleanup() }
})

test('密钥读取失败时抛出 secret_missing，不降级', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const m = member('alice', { env: [{ key: 'NPM_TOKEN', valueRef: 'secret://alice/env.NPM_TOKEN' }] })
    await assert.rejects(s.identity.buildEnv(m), (e) => e.code === 'secret_missing')
    await s.store.set(m.feishu.appSecretRef, 'ok')
    await assert.rejects(s.identity.buildEnv(m), (e) => e.code === 'secret_missing' && /env\.NPM_TOKEN/.test(e.message))
  } finally { t.cleanup() }
})

test('环境变量覆盖智能体登录变量，但不能覆盖身份层变量；describe 不含任何值', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const m = member('alice', { env: [{ key: 'ANTHROPIC_API_KEY', valueRef: 'secret://alice/env.ANTHROPIC_API_KEY' }] })
    await seed(s, m, { 'secret://alice/env.ANTHROPIC_API_KEY': 'sk-member-own' })
    const { env } = await s.identity.buildEnv(m)
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-member-own')
    const d = await s.identity.describe(m)
    const json = JSON.stringify(d)
    for (const v of ['sk-member-own', 'feishu-secret-of-alice', 'sk-ant-daemon']) assert.ok(!json.includes(v))
    const keys = d.env.map((e) => e.key)
    for (const k of ['HOME', 'GH_CONFIG_DIR', 'LARKSUITE_CLI_CONFIG_DIR', 'FEISHU_APP_SECRET', 'ANTHROPIC_API_KEY', 'PATH']) assert.ok(keys.includes(k), k)
    assert.equal(d.env.find((e) => e.key === 'ANTHROPIC_API_KEY').source, 'env')
    assert.equal(d.env.find((e) => e.key === 'FEISHU_APP_SECRET').secret, true)
    assert.equal(d.passthroughKnown, true)
  } finally { t.cleanup() }
})

test('GitHub 关闭时给出默认 git 署名，且不写 gh 包装与凭证助手', async () => {
  const t = tempHome()
  try {
    const s = setup(t)
    const m = member('alice'); await seed(s, m)
    const { env } = await s.identity.buildEnv(m)
    assert.equal(env.GIT_AUTHOR_NAME, 'ALICE')
    assert.match(env.GIT_AUTHOR_EMAIL, /^alice@/)
    assert.equal(env.GIT_CONFIG_COUNT, undefined)
    assert.equal(env.GH_TOKEN, undefined)
    assert.ok(!env.PATH.includes('.chorus-bin'))
    assert.equal(existsSync(join(s.layout.memberBinDir('alice'), 'gh')), false)
  } finally { t.cleanup() }
})

test('win32：APPDATA 指向沙盒、基线按大小写不敏感取变量、gh 用 .cmd、目录用 junction、文件逐级回退', async () => {
  const t = tempHome()
  try {
    const calls = []
    // 记录 symlink 的类型参数；Windows 上文件符号链接无权限、硬链接也失败时回退到复制
    const fsx = {
      ...realFs,
      symlinkSync(src, dst, type) {
        calls.push(['symlink', type])
        if (type === 'file') throw Object.assign(new Error('no privilege'), { code: 'EPERM' })
        return realFs.symlinkSync(src, dst, type)
      },
      linkSync() { calls.push(['link']); throw Object.assign(new Error('cross device'), { code: 'EXDEV' }) },
    }
    const realEnv = { Path: `C:\\Windows;${join(t.dir, 'fakebin')}`, SystemRoot: 'C:\\Windows', PATHEXT: '.EXE;.CMD', TEMP: 'C:\\Temp', GH_TOKEN: 'daemon-token', USERNAME: 'me' }
    const s = setup(t, { platformId: 'win32', realEnv, fs: fsx })
    const m = member('alice', { github: { mode: 'pat', gitName: 'alice-bot', gitEmail: '7+alice-bot@users.noreply.github.com', app: null, pat: { tokenRef: 'secret://alice/github.pat', login: 'alice-bot' } } })
    await seed(s, m, { 'secret://alice/github.pat': 'ghp_WINPAT' })
    const { env } = await s.identity.buildEnv(m)
    const home = s.layout.memberHome('alice')
    assert.equal(env.APPDATA, join(home, 'AppData', 'Roaming'))
    assert.equal(env.LOCALAPPDATA, join(home, 'AppData', 'Local'))
    assert.equal(env.USERPROFILE, home)
    assert.equal(env.SystemRoot, 'C:\\Windows')
    assert.equal(env.USERNAME, 'me')
    assert.equal(env.GH_TOKEN, 'ghp_WINPAT')
    assert.ok(env.PATH.startsWith(`${s.layout.memberBinDir('alice')};`), 'PATH 前置包装脚本目录并用分号分隔')
    assert.ok(env.PATH.includes('C:\\Windows'))
    assert.equal(env.SSH_AUTH_SOCK, undefined)
    const shim = readFileSync(join(s.layout.memberBinDir('alice'), 'gh.cmd'), 'utf8')
    assert.match(shim, /^@echo off\r\n/)
    assert.match(shim, /set "CHORUS_GH_TOKEN_NEXT=%%T"/)
    assert.match(shim, /set "GH_TOKEN="/)
    assert.match(shim, /if defined CHORUS_GH_TOKEN_NEXT set "GH_TOKEN=%CHORUS_GH_TOKEN_NEXT%"/)
    assert.match(shim, /fakebin[\\/]gh" %\*/)
    assert.equal(existsSync(join(s.layout.memberBinDir('alice'), 'gh')), false)
    assert.equal(env.GIT_CONFIG_COUNT, '2')
    assert.match(env.GIT_CONFIG_VALUE_1, /^!"[^"]+" "[^"]+cli\.mjs" credential /)
    // 目录用 junction；文件：符号链接失败 → 硬链接失败 → 复制
    assert.ok(calls.some((c) => c[0] === 'symlink' && c[1] === 'junction'))
    assert.deepEqual(calls.filter((c) => c[1] === 'file' || c[0] === 'link').map((c) => c[0] + (c[1] ? ':' + c[1] : '')), ['symlink:file', 'link'])
    assert.equal(readFileSync(join(home, '.claude.json'), 'utf8'), '{"claude":true}')
    assert.equal(lstatSync(join(home, '.claude.json')).isSymbolicLink(), false, '回退为复制')
    // win32 不透传 macOS 钥匙串目录
    assert.equal(existsSync(join(home, 'Library')), false)
    const d = await s.identity.describe(m)
    assert.deepEqual(d.passthrough.map((x) => x.path).sort(), ['.claude', '.claude.json'])
  } finally { t.cleanup() }
})

test('win32：describe 生成 HOMEDRIVE/HOMEPATH', async () => {
  const t = tempHome()
  try {
    const s = setup(t, { platformId: 'win32', realEnv: { Path: 'C:\\Windows' } })
    const layout = createLayout('C:/chorus-test')
    const identity = createIdentityEnv({ platform: s.platform, layout, secrets: createSecretsApi({ platform: s.platform }), realEnv: {} })
    const d = await identity.describe(member('alice'))
    const keys = d.env.map((e) => e.key)
    assert.ok(keys.includes('HOMEDRIVE') && keys.includes('HOMEPATH') && keys.includes('APPDATA'))
  } finally { t.cleanup() }
})

test('gh 包装脚本与 git 凭证助手端到端：沙盒 HOME 下通过隔离 Keychain 取得成员令牌（macOS）', { skip: process.platform !== 'darwin' ? '隔离 Keychain 与 /usr/bin/security 仅 macOS 可用' : false }, async () => {
  const t = tempHome()
  const service = `chorus-identity-test-${process.pid}-${Date.now()}`
  const gh = await startMockGithub({ repos: ['acme/app'] })
  gh.addInstallation(555)
  const refs = ['secret://alice/feishu.appSecret', 'secret://alice/github.privateKey']
  const keychainPath = join(t.dir, 'fake-keychain.json')
  const securityPreload = fileURLToPath(new URL('./fixtures/fake-security.cjs', import.meta.url))
  const keychain = { version: 1, items: {} }
  const put = (ref, value) => {
    keychain.items[`${service}\n${ref.slice('secret://'.length)}`] = Buffer.from(value, 'utf8').toString('base64')
  }
  put(refs[0], 'feishu-secret')
  put(refs[1], gh.state.pem)
  writeFileSync(keychainPath, JSON.stringify(keychain))
  try {
    const s = setup(t, { github: { apiBase: gh.base } })
    await s.store.set(refs[0], 'feishu-secret'); await s.store.set(refs[1], gh.state.pem)
    const m = member('alice', { agent: { registryId: 'no-such-agent', model: null, cwd: '/tmp', extraArgs: [] }, github: { mode: 'app', gitName: 'chorus-test-app[bot]', gitEmail: 'e@x', pat: null, app: { appId: '4242', slug: 'chorus-test-app', botLogin: 'chorus-test-app[bot]', installationId: '555', privateKeyRef: refs[1], clientSecretRef: null, webhookSecretRef: null } } })
    // gh 包装与凭证助手作为独立进程读取 member.json
    mkdirSync(s.layout.memberDir('alice'), { recursive: true })
    writeFileSync(s.layout.memberJson('alice'), JSON.stringify(m))
    mkdirSync(join(t.dir, 'fakebin'), { recursive: true })
    writeFileSync(join(t.dir, 'fakebin', 'gh'), '#!/bin/sh\necho "TOKEN=$GH_TOKEN CONFIG=$GH_CONFIG_DIR ARGS=$*"\n', { mode: 0o755 })
    const { env } = await s.identity.buildEnv(m)
    assert.match(env.GH_TOKEN, /^ghs_token_/)
    const childEnv = {
      ...env,
      CHORUS_KEYCHAIN_SERVICE: service,
      CHORUS_TEST_KEYCHAIN_FILE: keychainPath,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${securityPreload}`].filter(Boolean).join(' '),
    }
    // gh 包装：现取令牌后转交真实 gh，并带上成员的 GH_CONFIG_DIR
    delete childEnv.GH_TOKEN
    const out = execFileSync(join(s.layout.memberBinDir('alice'), 'gh'), ['pr', 'list'], { env: childEnv, encoding: 'utf8' })
    assert.match(out, /TOKEN=ghs_token_\d+ CONFIG=.*alice.*ARGS=pr list/)
    // git 凭证助手：GIT_CONFIG_* 清掉机器级助手后只剩我们的
    const cred = spawnSync('git', ['credential', 'fill'], { env: { ...childEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' })
    assert.match(cred.stdout, /username=x-access-token/)
    assert.match(cred.stdout, /password=ghs_token_\d+/)
    // 署名来自成员配置
    const ident = execFileSync('git', ['var', 'GIT_AUTHOR_IDENT'], { env: childEnv, encoding: 'utf8' })
    assert.match(ident, /^chorus-test-app\[bot\] <e@x>/)
    // 另一个主机不走我们的助手
    const other = spawnSync('git', ['credential', 'fill'], { env: { ...childEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, input: 'protocol=https\nhost=gitlab.example.com\n\n', encoding: 'utf8' })
    assert.ok(!/x-access-token/.test(other.stdout))
    rmSync(keychainPath, { force: true })
    assert.equal(existsSync(keychainPath), false)
  } finally {
    rmSync(keychainPath, { force: true })
    await gh.close(); t.cleanup()
  }
})

test('lark-cli 实测：LARKSUITE_CLI_CONFIG_DIR 指向成员配置目录，读到成员自己的应用（本机装有 lark-cli 时运行）', async (c) => {
  // Windows 的 npm 全局命令是 .cmd 垫片，Node 不能直接 spawn，需经 cmd.exe（shell: true）执行
  const runLark = (args, opts = {}) => spawnSync('lark-cli', args, { encoding: 'utf8', shell: process.platform === 'win32', ...opts })
  const probe = runLark(['--version'])
  if (probe.error || probe.status !== 0) return c.skip('本机没有 lark-cli')
  const t = tempHome()
  try {
    const s = setup(t)
    const alice = member('alice'); const bob = member('bob', { feishu: { ...member('bob').feishu, domain: 'lark' } })
    await seed(s, alice); await seed(s, bob)
    const [a, b] = await Promise.all([s.identity.buildEnv(alice), s.identity.buildEnv(bob)])
    const show = (env) => JSON.parse(runLark(['config', 'show'], { env }).stdout.replace(/^[\s\S]*?(?=\{)/, '').replace(/\}[\s\S]*$/, '}'))
    const sa = show({ ...a.env, PATH: process.env.PATH })
    const sb = show({ ...b.env, PATH: process.env.PATH })
    assert.equal(sa.appId, 'cli_alice')
    assert.equal(sb.appId, 'cli_bob')
    assert.equal(sb.brand, 'lark')
    assert.equal(sa.appSecret, '****')
  } finally { t.cleanup() }
})
