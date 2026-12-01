/** T5：旧实例迁移的离线测试。只用 fixture 拷贝与 mock 执行器，不碰真实旧目录、launchd 与飞书。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { startTestDaemon } from './helpers.mjs'
import { makeLegacyHome, hashDir, mockExec, FIXTURES } from './migrate-helpers.mjs'
import { createMigrateModule } from '../../src/migrate/index.js'
import { parsePiJsonl, importedFileName } from '../../src/migrate/legacy-sessions.js'
import { BACKEND_MAP, scanConfigDirs, legacyRoots } from '../../src/migrate/legacy.js'
import { createLegacyServices } from '../../src/migrate/services.js'

const require = createRequire(import.meta.url)
const BANNED = /实例|后端|backend|runtime|运行时|OAR/i

/** 启动带迁移模块注入的守护进程；所有旧目录与 launchd 访问都指向临时目录与 mock */
async function setup({ asDefault, execOpts } = {}) {
  const legacy = makeLegacyHome({ asDefault })
  const mx = mockExec(execOpts)
  const d = await startTestDaemon({
    modules: {
      migrate: (ctx) => createMigrateModule(ctx, { homeDir: legacy.home, platformId: 'darwin', launchAgentsDir: legacy.launchAgentsDir, uid: 501, exec: mx.exec }),
    },
  })
  const started = []
  d.daemon.ctx.supervisor.start = async (id) => { started.push(id) }
  const waitFlow = async (id) => {
    for (let i = 0; i < 100; i++) {
      const f = (await d.api('GET', `/api/flows/${id}`)).json
      if (['done', 'failed', 'cancelled'].includes(f.state)) return f
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error('flow 超时')
  }
  const importNames = async (names, start = false) => {
    const r = await d.api('POST', '/api/migrate/import', { names, start })
    assert.equal(r.status, 202)
    return waitFlow(r.json.id)
  }
  return { legacy, mx, d, started, waitFlow, importNames, close: async () => { await d.close(); legacy.cleanup() } }
}

test('映射表里的注册表条目全部存在于注册表快照', () => {
  const snap = require('../../src/agent/registry-snapshot.json')
  const ids = new Set(snap.agents.map((a) => a.id))
  const mapped = [...Object.values(BACKEND_MAP.backendTypes), ...Object.values(BACKEND_MAP.oarRuntimes)].filter(Boolean)
  assert.ok(mapped.length >= 10)
  for (const id of mapped) assert.ok(ids.has(id), `注册表里没有 ${id}`)
})

test('探测：列出旧实例与服务状态，只读', async () => {
  const s = await setup()
  try {
    const before = hashDir(s.legacy.configRoot)
    const { status, json } = await s.d.api('GET', '/api/migrate/instances')
    assert.equal(status, 200)
    const by = Object.fromEntries(json.instances.map((i) => [i.name, i]))
    assert.deepEqual(Object.keys(by).sort(), ['lil-k', 'lil-o', 'lil-p', 'lil-x'])
    const k = by['lil-k']
    assert.equal(k.hasFeishu, true)
    assert.equal(k.hasGithub, true)
    assert.equal(k.allowlistCount, 2)
    assert.equal(k.sessionCount, 3)
    assert.equal(k.imported, false)
    assert.equal(k.feishu.appId, 'cli_fixture_k')
    assert.equal(k.feishu.botName, 'Lil_K')
    assert.equal(k.legacyBackend, 'oar:claude')
    assert.equal(k.agentRegistryId, 'claude-acp')
    assert.equal(k.githubMode, 'app')
    assert.equal(k.cwd, s.legacy.work)
    assert.deepEqual({ ...k.service, labels: undefined, backup: undefined }, { label: 'ai.qiguang.ocbridge.lil-k.app', loaded: true, running: true, labels: undefined, backup: undefined })
    // lil-o 有 app 与 serve 两个服务，主标签取 app
    assert.equal(by['lil-o'].service.label, 'ai.qiguang.ocbridge.lil-o.app')
    assert.equal(by['lil-o'].service.labels.length, 2)
    assert.equal(by['lil-o'].running, true)
    assert.equal(by['lil-p'].service.loaded, true)
    assert.equal(by['lil-p'].service.running, false)
    assert.equal(by['lil-x'].service, null)
    assert.equal(by['lil-p'].agentRegistryId, 'pi-acp')
    assert.equal(by['lil-x'].agentRegistryId, null)
    assert.equal(hashDir(s.legacy.configRoot), before, '探测不得修改旧目录')
    assert.ok(!JSON.stringify(json).includes('FIXTURE-SECRET'), '探测结果不含密钥')
    assert.deepEqual(s.mx.mutating(), [], '探测只调用 launchctl list')
  } finally {
    await s.close()
  }
})

test('无后缀的配置目录探测为 default', () => {
  const l = makeLegacyHome({ instances: [], asDefault: 'lil-p' })
  try {
    const found = scanConfigDirs(legacyRoots({ platformId: 'darwin', homeDir: l.home }))
    assert.deepEqual(found.map((f) => f.name), ['default'])
  } finally {
    l.cleanup()
  }
})

test('预览：返回将创建的成员、警告与需补充项，不写任何东西，不含密钥', async () => {
  const s = await setup()
  try {
    const beforeLegacy = hashDir(s.legacy.configRoot)
    const beforeHome = existsSync(s.d.daemon.ctx.layout.membersDir) ? readdirSync(s.d.daemon.ctx.layout.membersDir) : []
    const { status, json } = await s.d.api('POST', '/api/migrate/preview', { names: ['lil-k', 'lil-o', 'lil-p', 'lil-x'] })
    assert.equal(status, 200)
    const by = Object.fromEntries(json.items.map((i) => [i.name, i]))

    const k = by['lil-k']
    assert.equal(k.member.name, 'Lil_K')
    assert.equal(k.member.agent.registryId, 'claude-acp')
    assert.equal(k.member.agent.cwd, s.legacy.work)
    // 旧版白名单非空 → 自定义名单；旧版 listen 是「机器人」的可达名单，不再混进用户白名单
    assert.deepEqual(k.member.feishu.access, { mode: 'custom', allowFrom: ['ou_owner_k', 'ou_friend_k'] })
    assert.deepEqual(k.member.feishu.bots, { members: 'allow', external: 'block', allowAppIds: [] })
    assert.equal(k.member.feishu.botOpenId, 'ou_bot_k')
    assert.equal(k.member.feishu.appSecretRef, '将导入')
    assert.equal(k.member.github.mode, 'app')
    assert.equal(k.member.github.app.privateKeyRef, '将导入')
    assert.equal(k.member.github.app.botLogin, 'lil-k-bot[bot]')
    assert.equal(k.member.github.gitName, 'lil-k-bot[bot]')
    assert.deepEqual(k.sessions, { chats: 1, threads: 2 })
    assert.ok(k.warnings.some((w) => w.includes('行为参数') && w.includes('maxParallel')))
    assert.ok(k.warnings.some((w) => w.includes('旧版服务仍在运行')))
    assert.deepEqual(k.needsInput, [])

    const o = by['lil-o']
    assert.equal(o.member.agent.registryId, 'opencode')
    assert.ok(o.warnings.some((w) => w.includes('不 @')))
    assert.equal(by['lil-p'].member.agent.registryId, 'pi-acp')
    assert.equal(by['lil-p'].member.github.mode, 'pat')
    assert.equal(by['lil-p'].member.github.pat.tokenRef, '将导入')
    assert.ok(by['lil-p'].warnings.some((w) => w.includes('白名单')) === false)

    const x = by['lil-x']
    assert.equal(x.member.agent.registryId, 'unmapped')
    assert.deepEqual(x.needsInput.map((n) => n.field).sort(), ['agent.cwd', 'agent.registryId', 'github'])
    assert.equal(x.member.github.mode, 'off')
    assert.equal(x.member.feishu.domain, 'lark')
    assert.deepEqual(x.member.toolAccounts.map((t) => t.envKey), ['MY_API_KEY'])
    assert.ok(x.warnings.some((w) => w.includes('HOME')))

    const text = JSON.stringify(json)
    assert.ok(!/FIXTURE-(SECRET|PAT|API|PEM|OC)/.test(text), '预览不含任何密钥明文')
    assert.ok(!text.includes('secret://'), '预览不含真实密钥引用')
    for (const it of json.items) for (const w of it.warnings) assert.ok(!BANNED.test(w), `警告含旧术语：${w}`)

    assert.equal(hashDir(s.legacy.configRoot), beforeLegacy)
    assert.deepEqual(existsSync(s.d.daemon.ctx.layout.membersDir) ? readdirSync(s.d.daemon.ctx.layout.membersDir) : [], beforeHome, '预览不创建成员')
    assert.equal(s.d.secrets.map.size, 0, '预览不写密钥')
    assert.equal((await s.d.api('POST', '/api/migrate/preview', { names: ['nope'] })).status, 404)
    assert.equal((await s.d.api('POST', '/api/migrate/preview', { names: [] })).status, 400)
    assert.equal((await s.d.api('POST', '/api/migrate/preview', { names: ['../x'] })).status, 400)
  } finally {
    await s.close()
  }
})

test('导入：成员、密钥、绑定与只读历史；旧目录哈希不变；幂等', async () => {
  const s = await setup()
  try {
    const before = hashDir(s.legacy.configRoot)
    const flow = await s.importNames(['lil-k', 'lil-p'], true)
    assert.equal(flow.state, 'done', JSON.stringify(flow.error))
    assert.equal(flow.kind, 'migrate.import')
    assert.deepEqual(flow.result.skipped, [])
    const [mk, mp] = flow.result.members
    assert.equal(mk.id, 'lil-k')
    // lil-k 的旧服务在运行：不自动启动；lil-p 未运行：启动
    assert.equal(mk.started, false)
    assert.equal(mk.startSkipped, 'legacy_running')
    assert.equal(mp.started, true)
    assert.deepEqual(s.started, ['lil-p'])

    const layout = s.d.daemon.ctx.layout
    const member = JSON.parse(readFileSync(layout.memberJson('lil-k'), 'utf8'))
    assert.equal(member.name, 'Lil_K')
    assert.equal(member.enabled, false)
    assert.equal(member.importedFrom.name, 'lil-k')
    assert.equal(member.feishu.appSecretRef, 'secret://lil-k/feishu.appSecret')
    assert.equal(member.github.app.privateKeyRef, 'secret://lil-k/github.privateKey')
    assert.equal(s.d.secrets.map.get('secret://lil-k/feishu.appSecret'), 'FIXTURE-SECRET-K')
    assert.equal(s.d.secrets.map.get('secret://lil-k/github.privateKey').trim(), 'FIXTURE-PEM-NOT-A-REAL-KEY')
    assert.equal(s.d.secrets.map.get('secret://lil-p/github.pat'), 'FIXTURE-PAT-P')
    for (const f of [layout.memberJson('lil-k'), layout.memberJson('lil-p')]) assert.ok(!/FIXTURE-(SECRET|PAT|PEM)/.test(readFileSync(f, 'utf8')), '成员配置不含明文')
    const mpMember = JSON.parse(readFileSync(layout.memberJson('lil-p'), 'utf8'))
    assert.equal(mpMember.enabled, true)
    assert.equal(mpMember.agent.registryId, 'pi-acp')

    // 绑定：保留 chat 键，不保留 sessionId；已不存在的目录不带入
    const state = JSON.parse(readFileSync(layout.memberStateJson('lil-k'), 'utf8'))
    assert.equal(state.version, 1)
    assert.deepEqual(Object.keys(state.chats).sort(), ['oc_chat_k1', 'root:om_thread_k1', 'root:om_thread_k2'])
    assert.ok(Object.values(state.chats).every((c) => !('sessionId' in c)))
    assert.equal(state.chats['oc_chat_k1'].chatName, '项目群')
    assert.equal(state.chats['root:om_thread_k1'].replyTo, 'om_thread_k1')
    assert.equal(state.chats['root:om_thread_k2'].directory, undefined)

    // 只读历史：只给曾有会话的绑定；OAR 会话只有元数据
    const impDir = join(layout.memberSessionsDir('lil-k'), 'imported')
    const files = readdirSync(impDir).sort()
    assert.deepEqual(files, ['oc_chat_k1.json', 'root_om_thread_k1.json'])
    const rec = JSON.parse(readFileSync(join(impDir, 'oc_chat_k1.json'), 'utf8'))
    assert.deepEqual({ key: rec.key, kind: rec.kind, chatId: rec.chatId, chatName: rec.chatName, threadId: rec.threadId, title: rec.title, messages: rec.messages }, {
      key: 'oc_chat_k1', kind: 'chat', chatId: 'oc_chat_k1', chatName: '项目群', threadId: null, title: '飞书·20260101·新建会话1', messages: [],
    })
    assert.equal(rec.updatedAt, new Date(1760000000000).toISOString())
    const thread = JSON.parse(readFileSync(join(impDir, 'root_om_thread_k1.json'), 'utf8'))
    assert.equal(thread.kind, 'thread')
    assert.equal(thread.threadId, 'om_thread_k1')

    // pi 会话带上消息快照
    const piRec = JSON.parse(readFileSync(join(layout.memberSessionsDir('lil-p'), 'imported', 'oc_chat_p1.json'), 'utf8'))
    assert.equal(piRec.title, '飞书·20260102·新建会话1')
    assert.deepEqual(piRec.messages.map((m) => [m.role, m.text, m.toolSummary]), [
      ['user', '你好，帮我看看这个仓库', null],
      ['assistant', '这是一个桥接项目。', 'bash'],
      ['user', '第二个问题', null],
    ])

    // T1 的只读会话接口能读到
    const list = (await s.d.api('GET', '/api/members/lil-k/sessions')).json
    assert.equal(list.sessions.filter((x) => x.imported && x.readonly).length, 2)
    const msgs = (await s.d.api('GET', `/api/members/lil-p/sessions/${encodeURIComponent('imported/oc_chat_p1')}/messages`)).json
    assert.equal(msgs.messages.length, 3)

    // 记录与列表
    const imports = (await s.d.api('GET', '/api/migrate/imports')).json.imports
    assert.deepEqual(imports.map((i) => [i.name, i.memberId]), [['lil-k', 'lil-k'], ['lil-p', 'lil-p']])
    assert.ok(!existsSync(join(layout.importsDir, 'backup')), '导入不产生卸载备份')
    const inst = (await s.d.api('GET', '/api/migrate/instances')).json.instances
    assert.deepEqual(inst.filter((i) => i.imported).map((i) => i.name).sort(), ['lil-k', 'lil-p'])

    // 幂等：重复导入不重复创建
    const secretsBefore = s.d.secrets.map.size
    const again = await s.importNames(['lil-k', 'lil-p', 'lil-o'])
    assert.equal(again.state, 'done')
    assert.deepEqual(again.result.skipped.map((x) => [x.name, x.reason]), [['lil-k', 'already_imported'], ['lil-p', 'already_imported']])
    assert.deepEqual(again.result.members.map((m) => m.id), ['lil-o'])
    assert.equal((await s.d.api('GET', '/api/members')).json.members.length, 3)
    assert.equal(s.d.secrets.map.size, secretsBefore + 1, 'lil-o 只新增 appSecret；opencode 密码不导入')
    const preview = (await s.d.api('POST', '/api/migrate/preview', { names: ['lil-k'] })).json.items[0]
    assert.equal(preview.alreadyImported, true)

    assert.equal(hashDir(s.legacy.configRoot), before, '导入前后旧目录哈希不变')
    assert.deepEqual(s.mx.mutating(), [], '导入不执行任何 launchctl 变更命令')
  } finally {
    await s.close()
  }
})

test('导入：未映射的智能体处于需配置状态；缺少飞书凭证则跳过', async () => {
  const s = await setup()
  try {
    const flow = await s.importNames(['lil-x', 'ghost'], true)
    assert.equal(flow.state, 'done')
    const m = flow.result.members[0]
    assert.equal(m.id, 'lil-x')
    assert.deepEqual(m.needsInput.map((n) => n.field).sort(), ['agent.cwd', 'agent.registryId', 'github'])
    assert.equal(m.started, false, '没有可用智能体，旧服务不在运行也不能自动启动')
    assert.equal(m.startSkipped, 'needs_config')
    assert.deepEqual(flow.result.skipped.map((x) => [x.name, x.reason]), [['ghost', 'not_found']])
    const member = JSON.parse(readFileSync(s.d.daemon.ctx.layout.memberJson('lil-x'), 'utf8'))
    assert.equal(member.agent.registryId, 'unmapped')
    assert.equal(member.enabled, false)
    assert.equal(member.toolAccounts[0].valueRef, 'secret://lil-x/tool.my-api-key')
    assert.equal(s.d.secrets.map.get('secret://lil-x/tool.my-api-key'), 'FIXTURE-API-KEY')
    assert.deepEqual(s.started, [])

    // 损坏与缺少凭证
    mkdirSync(join(s.legacy.configRoot, 'opencode-feishu-bridge-bad'), { recursive: true })
    writeFileSync(join(s.legacy.configRoot, 'opencode-feishu-bridge-bad', 'config.json'), '{oops')
    mkdirSync(join(s.legacy.configRoot, 'opencode-feishu-bridge-nocred'), { recursive: true })
    writeFileSync(join(s.legacy.configRoot, 'opencode-feishu-bridge-nocred', 'config.json'), JSON.stringify({ feishu: { appId: 'cli_x' } }))
    const f2 = await s.importNames(['bad', 'nocred'])
    assert.deepEqual(f2.result.skipped.map((x) => [x.name, x.reason]), [['bad', 'config_invalid'], ['nocred', 'no_feishu_credentials']])
    assert.equal((await s.d.api('GET', '/api/members')).json.members.length, 1)
  } finally {
    await s.close()
  }
})

test('导入失败回滚：不留下密钥与成员目录', async () => {
  const s = await setup()
  try {
    const ctx = s.d.daemon.ctx
    const orig = ctx.members.create.bind(ctx.members)
    ctx.members.create = () => { throw new Error('模拟创建失败') }
    const flow = await s.importNames(['lil-p'])
    ctx.members.create = orig
    assert.equal(flow.result.skipped[0].reason, 'import_failed')
    assert.equal(s.d.secrets.map.size, 0)
    assert.equal(existsSync(ctx.layout.memberDir('lil-p')), false)
    assert.equal(existsSync(join(ctx.layout.importsDir, 'lil-p.json')), false)
    // 回滚后可以重新导入
    assert.equal((await s.importNames(['lil-p'])).result.members.length, 1)
  } finally {
    await s.close()
  }
})

test('已导入成员被删除后可以重新导入', async () => {
  const s = await setup()
  try {
    await s.importNames(['lil-p'])
    await s.d.api('DELETE', '/api/members/lil-p')
    const f = await s.importNames(['lil-p'])
    assert.deepEqual(f.result.members.map((m) => m.id), ['lil-p'])
  } finally {
    await s.close()
  }
})

test('卸载旧服务：先备份再移除（mock 执行器），可恢复；旧配置目录不变', async () => {
  const s = await setup()
  try {
    const before = hashDir(s.legacy.configRoot)
    const plistO = join(s.legacy.launchAgentsDir, 'ai.qiguang.ocbridge.lil-o.app.plist')
    const plistS = join(s.legacy.launchAgentsDir, 'ai.qiguang.ocbridge.lil-o.serve.plist')
    const original = readFileSync(plistO, 'utf8')
    const r = await s.d.api('POST', '/api/migrate/instances/lil-o/uninstall-service')
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.ok, true)
    assert.deepEqual(r.json.removed.sort(), [plistO, plistS].sort())
    assert.equal(r.json.backup.restorable, true)
    assert.ok(!existsSync(plistO) && !existsSync(plistS))
    assert.ok(existsSync(join(s.legacy.launchAgentsDir, 'ai.qiguang.ocbridge.lil-k.app.plist')), '其他实例的服务不受影响')
    assert.deepEqual(s.mx.mutating().map((c) => c.join(' ')).sort(), [
      'launchctl bootout gui/501/ai.qiguang.ocbridge.lil-o.app',
      'launchctl bootout gui/501/ai.qiguang.ocbridge.lil-o.serve',
    ])
    const backupDir = join(s.d.daemon.ctx.layout.importsDir, 'backup', 'lil-o')
    assert.equal(readFileSync(join(backupDir, 'ai.qiguang.ocbridge.lil-o.app.plist'), 'utf8'), original)
    const inst = (await s.d.api('GET', '/api/migrate/instances')).json.instances.find((i) => i.name === 'lil-o')
    assert.equal(inst.service.backup.restorable, true)

    // 再次卸载：没有服务可卸
    assert.equal((await s.d.api('POST', '/api/migrate/instances/lil-o/uninstall-service')).status, 404)
    // 未知实例名
    assert.equal((await s.d.api('POST', '/api/migrate/instances/ghost/uninstall-service')).status, 404)

    // 恢复
    const calls0 = s.mx.calls.length
    const rr = await s.d.api('POST', '/api/migrate/instances/lil-o/restore-service')
    assert.equal(rr.status, 200, rr.text)
    assert.equal(readFileSync(plistO, 'utf8'), original)
    assert.deepEqual(s.mx.calls.slice(calls0).map((c) => c.join(' ')).filter((c) => !c.endsWith(' list')).sort(), [
      `launchctl bootstrap gui/501 ${plistO}`,
      `launchctl bootstrap gui/501 ${plistS}`,
    ])
    assert.equal((await s.d.api('POST', '/api/migrate/instances/lil-o/restore-service')).status, 404)
    assert.equal(hashDir(s.legacy.configRoot), before, '卸载与恢复不触碰旧配置目录')
  } finally {
    await s.close()
  }
})

test('卸载：停止失败时整体中止，plist 保留', async () => {
  const s = await setup({ execOpts: { failBootout: true } })
  try {
    const plist = join(s.legacy.launchAgentsDir, 'ai.qiguang.ocbridge.lil-k.app.plist')
    const r = await s.d.api('POST', '/api/migrate/instances/lil-k/uninstall-service')
    assert.equal(r.status, 500)
    assert.equal(r.json.error, 'uninstall_failed')
    assert.ok(existsSync(plist))
  } finally {
    await s.close()
  }
})

test('Windows：任务计划程序的探测、卸载与恢复（mock）', async () => {
  const calls = []
  const exec = async (file, args) => {
    calls.push([file, ...args].join(' '))
    assert.equal(file, 'schtasks')
    if (args[0] === '/Query' && args.includes('/XML')) return { code: 0, stdout: '<Task>x</Task>', stderr: '' }
    if (args[0] === '/Query') return { code: 0, stdout: '"\\ocbridge.lil-o.app","N/A","Running"\n"\\Other","N/A","Ready"\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const l = makeLegacyHome({ instances: ['lil-o'] })
  try {
    const svc = createLegacyServices({ platformId: 'win32', launchAgentsDir: l.launchAgentsDir, uid: 0, exec, backupRoot: join(l.dir, 'backup') })
    const list = await svc.list()
    assert.deepEqual(list.map((x) => [x.label, x.instanceHint, x.running]), [['ocbridge.lil-o.app', 'lil-o', true]])
    const inst = { name: 'lil-o', configDir: join(l.configRoot, 'opencode-feishu-bridge-lil-o') }
    const un = await svc.uninstall(inst)
    assert.deepEqual(un.removed, ['ocbridge.lil-o.app'])
    assert.ok(calls.includes('schtasks /End /TN ocbridge.lil-o.app') && calls.includes('schtasks /Delete /TN ocbridge.lil-o.app /F'))
    await svc.restore(inst)
    assert.ok(calls.some((c) => c.startsWith('schtasks /Create /TN ocbridge.lil-o.app /XML ')))
    assert.ok(calls.includes('schtasks /Run /TN ocbridge.lil-o.app'))
  } finally {
    l.cleanup()
  }
})

test('pi jsonl 解析：只取 user/assistant 文本与工具名，忽略坏行', () => {
  const text = readFileSync(join(FIXTURES, 'lil-p', 'pi-sessions', '20260102T010101_pi-cccc3333.jsonl'), 'utf8')
  const m = parsePiJsonl(text)
  assert.equal(m.length, 3)
  assert.equal(m[1].toolSummary, 'bash')
  assert.equal(m[0].at, '2026-01-02T01:01:05.000Z')
  const many = Array.from({ length: 500 }, (_, i) => JSON.stringify({ type: 'message', message: { role: 'user', content: `m${i}` } })).join('\n')
  assert.equal(parsePiJsonl(many).length, 200)
})

test('导入文件名：只含安全字符且成员内唯一', () => {
  const taken = new Set()
  assert.equal(importedFileName('root:om_x', taken), 'root_om_x')
  assert.equal(importedFileName('root_om_x', taken), 'root_om_x-2')
  assert.match(importedFileName('../../etc/passwd', taken), /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
})
