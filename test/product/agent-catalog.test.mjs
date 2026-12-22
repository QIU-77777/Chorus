import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createLayout } from '../../src/layout.js'
import { RegistryStore, readSnapshot, validateRegistry, platformKeys, launchCandidates, binNameOf, packageBinName, SNAPSHOT_PATH } from '../../src/agent/registry.js'
import { detectAgent, installGuideOf } from '../../src/agent/detect.js'
import { AgentCatalog } from '../../src/agent/catalog.js'
import { tempHome } from './helpers.mjs'
import { FAKE_AGENT, FAKE_ENTRY, OTHER_ENTRY } from './agent-helpers.mjs'

const settings = { get: () => ({ registryUrl: 'https://registry.invalid/r.json' }) }

test('内置快照合法，覆盖 npx / uvx / binary 三种分发', () => {
  const snap = readSnapshot()
  assert.ok(validateRegistry(snap))
  assert.ok(snap.agents.length >= 40)
  const kinds = new Set(snap.agents.flatMap((a) => Object.keys(a.distribution)))
  assert.deepEqual([...kinds].sort(), ['binary', 'npx', 'uvx'])
  assert.ok(existsSync(SNAPSHOT_PATH))
})

test('注册表：离线用内置快照；联网成功后写缓存；联网失败沿用缓存', async () => {
  const t = tempHome()
  try {
    const layout = createLayout(join(t.dir, 'home'))
    const offline = new RegistryStore({ layout, settings, fetchImpl: async () => { throw new Error('断网') } })
    assert.equal(offline.data.source, 'snapshot')
    assert.ok(offline.agents().length >= 40)
    assert.equal(offline.fetchedAtIso(), null)
    assert.equal(await offline.refresh(), false)

    const remote = { version: '9', agents: [{ id: 'only-one', name: 'Only', distribution: { npx: { package: 'x@1' } } }] }
    const online = new RegistryStore({ layout, settings, fetchImpl: async () => ({ ok: true, json: async () => remote }) })
    assert.equal(await online.refresh(), true)
    assert.equal(online.data.source, 'network')
    assert.deepEqual(online.agents().map((a) => a.id), ['only-one'])
    assert.ok(existsSync(layout.registryCache))

    const next = new RegistryStore({ layout, settings, fetchImpl: async () => { throw new Error('断网') } })
    assert.equal(next.data.source, 'cache')
    assert.deepEqual(next.agents().map((a) => a.id), ['only-one'])
    assert.equal(await next.refresh({ force: true }), false)
    assert.deepEqual(next.agents().map((a) => a.id), ['only-one'], '失败不影响已有数据')
  } finally { t.cleanup() }
})

test('注册表：非法内容不写进缓存；缓存损坏时回到快照', async () => {
  const t = tempHome()
  try {
    const layout = createLayout(join(t.dir, 'home'))
    const bad = new RegistryStore({ layout, settings, fetchImpl: async () => ({ ok: true, json: async () => ({ html: '<error/>' }) }) })
    assert.equal(await bad.refresh(), false)
    assert.ok(!existsSync(layout.registryCache))
    const http500 = new RegistryStore({ layout, settings, fetchImpl: async () => ({ ok: false, status: 500 }) })
    assert.equal(await http500.refresh(), false)
    mkdirSync(layout.registryDir, { recursive: true })
    writeFileSync(layout.registryCache, '{broken')
    assert.equal(new RegistryStore({ layout, settings }).data.source, 'snapshot')
  } finally { t.cleanup() }
})

test('distribution 解析：平台键、binary 命令名、npx 包名', () => {
  assert.deepEqual(platformKeys('darwin', 'arm64'), ['darwin-aarch64', 'darwin-x86_64'])
  assert.deepEqual(platformKeys('darwin', 'x64'), ['darwin-x86_64'])
  assert.deepEqual(platformKeys('win32', 'x64'), ['windows-x86_64'])
  assert.equal(binNameOf('./kimi'), 'kimi')
  assert.equal(binNameOf('.\\goose-package\\goose.exe'), 'goose')
  assert.equal(binNameOf('./dist-package/cursor-agent'), 'cursor-agent')
  assert.equal(packageBinName('@agentclientprotocol/claude-agent-acp@0.113.0'), 'claude-agent-acp')
  assert.equal(packageBinName('fast-agent-acp==0.10.66'), 'fast-agent-acp')

  const snap = readSnapshot()
  const kimi = snap.agents.find((a) => a.id === 'kimi')
  const [c] = launchCandidates(kimi, { platformId: 'win32', arch: 'x64' })
  assert.equal(c.kind, 'binary')
  assert.equal(c.bin, 'kimi')
  assert.deepEqual(c.args, ['acp'])
  const claude = snap.agents.find((a) => a.id === 'claude-acp')
  assert.deepEqual(launchCandidates(claude, { platformId: 'darwin', arch: 'arm64' }).map((x) => x.kind), ['binary', 'npx'])
  const auggie = snap.agents.find((a) => a.id === 'auggie')
  assert.deepEqual(launchCandidates(auggie)[0].env, { AUGMENT_DISABLE_AUTO_UPDATE: '1' })
  const fast = snap.agents.find((a) => a.id === 'fast-agent')
  assert.equal(launchCandidates(fast).at(-1).kind, 'uvx')
})

test('本机探测：已装程序直接启动；只有底层产品时经 npx 启动；都没有则未安装并给出指引', () => {
  const snap = readSnapshot()
  const hints = JSON.parse(readFileSync(new URL('../../src/agent/agent-hints.json', import.meta.url), 'utf8'))
  const whichOf = (map) => (bin) => map[bin] || ''
  const kimi = snap.agents.find((a) => a.id === 'kimi-code')
  const d1 = detectAgent(kimi, { which: whichOf({ kimi: '/u/bin/kimi' }), hints, platformId: 'darwin', arch: 'arm64' })
  assert.equal(d1.installed, true)
  assert.deepEqual([d1.launch.command, d1.launch.args, d1.launch.via], ['/u/bin/kimi', ['acp'], 'direct'])

  const claude = snap.agents.find((a) => a.id === 'claude-acp')
  const d2 = detectAgent(claude, { which: whichOf({ claude: '/u/bin/claude', npx: '/u/bin/npx' }), hints, platformId: 'darwin', arch: 'arm64' })
  assert.equal(d2.installed, true)
  assert.equal(d2.launch.via, 'npx')
  assert.deepEqual(d2.launch.args.slice(0, 2), ['-y', '@agentclientprotocol/claude-agent-acp@0.113.0'])
  assert.equal(d2.binPath, '/u/bin/claude')

  const d3 = detectAgent(claude, { which: whichOf({ claude: '/u/bin/claude' }), hints, platformId: 'darwin', arch: 'arm64' })
  assert.equal(d3.installed, false, '没有 npx 时无法启动适配器')

  const d4 = detectAgent(claude, { which: whichOf({}), hints, platformId: 'darwin', arch: 'arm64' })
  assert.equal(d4.installed, false)
  // 安装命令对所有条目统一成 chorus 自己的子命令；具体包名放在 packageCommand 里
  assert.equal(d4.installGuide.command, 'chorus agent install claude-acp')
  assert.equal(d4.installGuide.packageCommand, 'npm install -g @agentclientprotocol/claude-agent-acp@0.113.0')
  assert.match(d4.installGuide.steps.at(-1), /重新扫描/)

  const goose = snap.agents.find((a) => a.id === 'goose')
  // 二进制分发的条目也给安装命令：统一走 chorus agent install，不再出现「有的有、有的没有」
  const gooseGuide = installGuideOf(goose, launchCandidates(goose))
  assert.equal(gooseGuide.command, 'chorus agent install goose')
  assert.equal(gooseGuide.packageCommand, null)
  assert.ok(gooseGuide.url)
  const fast = snap.agents.find((a) => a.id === 'fast-agent')
  assert.equal(installGuideOf(fast, launchCandidates(fast)).packageCommand, 'uv tool install fast-agent-acp==0.10.66')
})

function makeCatalog(t, { env = {}, bins = { 'fake-acp-agent': FAKE_AGENT }, entries = [FAKE_ENTRY, OTHER_ENTRY], events = [] } = {}) {
  const layout = createLayout(join(t.dir, 'home'))
  const registry = new RegistryStore({ layout, settings })
  registry.data = { registry: { version: '1', agents: entries }, fetchedAt: 1, source: 'cache' }
  const catalog = new AgentCatalog({
    registry,
    platform: { process: { which: (b) => bins[b] || '' } },
    layout,
    events: { emit: (type, data) => events.push({ type, data }) },
    baseEnv: () => ({ ...process.env, FAKE_STATE_DIR: join(t.dir, 'fs'), ...env }),
    hints: {},
  })
  return { catalog, layout, events }
}

test('目录分类：可添加 / 需登录 / 未安装；握手结果写入缓存并带出登录方式与模型', async () => {
  const t = tempHome()
  try {
    const { catalog, layout, events } = makeCatalog(t)
    const before = catalog.list()
    assert.equal(before.find((a) => a.registryId === 'fake-acp').state, 'ready', '已装但未握手前先当作可添加')
    await catalog.scan()
    const list = catalog.list()
    const fake = list.find((a) => a.registryId === 'fake-acp')
    assert.equal(fake.state, 'ready')
    assert.equal(fake.group, 'available')
    assert.equal(fake.loggedIn, true)
    assert.equal(fake.version, '9.9.9')
    assert.deepEqual(fake.authMethods, [{ id: 'fake-login', name: '假登录', type: 'agent' }])
    assert.equal(fake.loginCapability, 'acp')
    assert.deepEqual(fake.distribution, ['npx'])
    assert.equal(fake.binPath, FAKE_AGENT)
    const other = list.find((a) => a.registryId === 'other-bin')
    assert.equal(other.state, 'not_installed')
    assert.equal(other.group, 'more')
    assert.equal(other.installed, false)
    assert.equal(other.installGuide.command, 'chorus agent install other-bin')
    assert.ok(other.installGuide.url)
    assert.deepEqual(catalog.models('fake-acp').models.map((m) => m.id), ['fake-small', 'fake-large'])
    assert.ok(events.some((e) => e.type === 'agents.updated' && e.data.registryId === 'fake-acp'))
    const disk = JSON.parse(readFileSync(layout.probeCache, 'utf8'))
    assert.equal(disk.entries['fake-acp'].state, 'ready')
    assert.ok(catalog.scannedAt)
  } finally { t.cleanup() }
})

test('目录分类：未登录归入「去登录」；登录后重新探测变为可添加', async () => {
  const t = tempHome()
  try {
    const { catalog } = makeCatalog(t, { env: { FAKE_REQUIRE_AUTH: '1', FAKE_AUTH: 'terminal' } })
    await catalog.scan()
    const fake = catalog.get('fake-acp')
    assert.equal(fake.state, 'needs_login')
    assert.equal(fake.group, 'login')
    assert.equal(fake.loggedIn, false)
    assert.equal(fake.loginCapability, 'terminal')
    mkdirSync(join(t.dir, 'fs'), { recursive: true })
    writeFileSync(join(t.dir, 'fs', 'authed'), '1')
    assert.equal(await catalog.probeOne('fake-acp'), 'ready')
    assert.equal(catalog.get('fake-acp').group, 'available')
  } finally { t.cleanup() }
})

test('目录分类：能启动但握手失败归为 error；缓存未过期时扫描不重复握手；force 重新握手', async () => {
  const t = tempHome()
  try {
    const broken = makeCatalog(t, { bins: { 'fake-acp-agent': join(t.dir, 'missing-binary') } })
    await broken.catalog.scan()
    const e = broken.catalog.get('fake-acp')
    assert.equal(e.state, 'error')
    assert.equal(e.group, 'more')
    assert.match(e.error, /无法启动/)

    const t2 = tempHome()
    try {
      const { catalog } = makeCatalog(t2)
      let probes = 0
      const orig = catalog.probeOne.bind(catalog)
      catalog.probeOne = (id) => { probes++; return orig(id) }
      await catalog.scan()
      await catalog.scan()
      assert.equal(probes, 1, '第二次扫描命中缓存')
      await catalog.scan({ force: true })
      assert.equal(probes, 2)
      const [a, b] = [catalog.scan({ force: true }), catalog.scan({ force: true })]
      assert.equal(a, b, '并发扫描合并成一次')
      await a
    } finally { t2.cleanup() }
  } finally { t.cleanup() }
})

test('目录分类：智能体被卸载后缓存清掉并发出更新', async () => {
  const t = tempHome()
  try {
    const bins = { 'fake-acp-agent': FAKE_AGENT }
    const { catalog, events } = makeCatalog(t, { bins })
    await catalog.scan()
    assert.equal(catalog.get('fake-acp').installed, true)
    delete bins['fake-acp-agent']
    events.length = 0
    await catalog.scan()
    assert.equal(catalog.get('fake-acp').state, 'not_installed')
    assert.ok(events.some((e) => e.data.registryId === 'fake-acp' && e.data.state === 'not_installed'))
  } finally { t.cleanup() }
})

// ---------- 运行期认证失败的状态回卷（issue #116） ----------

test('状态回卷：markAuthFailure 把握手缓存改写为 needs_login 并发更新；重新探测后恢复', async () => {
  const t = tempHome()
  try {
    const { catalog, layout, events } = makeCatalog(t)
    await catalog.scan()
    assert.equal(catalog.get('fake-acp').state, 'ready')
    events.length = 0
    assert.equal(catalog.markAuthFailure('fake-acp', 'Authentication required: Invalid credential'), true)
    const fake = catalog.get('fake-acp')
    assert.equal(fake.state, 'needs_login', '真实调用 401 后不能再声称 ready')
    assert.equal(fake.group, 'login')
    assert.equal(fake.loggedIn, false)
    assert.match(fake.error, /Invalid credential/, '目录条目带原始错误')
    assert.ok(events.some((e) => e.type === 'agents.updated' && e.data.registryId === 'fake-acp' && e.data.state === 'needs_login'))
    // 回卷同样落盘：重启后页面读缓存仍看到 needs_login
    const disk = JSON.parse(readFileSync(layout.probeCache, 'utf8'))
    assert.equal(disk.entries['fake-acp'].state, 'needs_login')
    // 登录流程后的重新握手（runLogin 含实调验证）恢复正常
    assert.equal(await catalog.probeOne('fake-acp'), 'ready')
    assert.equal(catalog.get('fake-acp').state, 'ready')
    // 没有握手缓存的条目不凭空造状态
    assert.equal(catalog.markAuthFailure('other-bin', 'x'), false)
  } finally { t.cleanup() }
})
