/**
 * 联调：真实守护进程 + 真实身份层 + 真实 ACP 执行层 + 真实飞书层（mock 飞书 HTTP 与长连接）+ 假 ACP 智能体。
 * 只用临时 OCB_HOME 与内存密钥存储；不触达真实飞书、GitHub、Keychain；子进程只有假智能体，测试结束后确认无残留。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createDaemon } from '../../src/daemon/index.js'
import { createPlatform } from '../../src/platform/index.js'
import { createAgentModule } from '../../src/agent/index.js'
import { createIdentityModule } from '../../src/identity/index.js'
import { createFeishuHubModule } from '../../src/feishu-hub/index.js'
import { createMigrateModule } from '../../src/migrate/index.js'
import { memorySecrets, tempHome } from './helpers.mjs'
import { startFeishuMock, fakeWs, groupMsg } from './feishu-mock.mjs'
import { startMockGithub } from './github-mock.mjs'
import { FAKE_AGENT, FAKE_ENTRY, fakeRegistry, fakeCatalog, waitFor, titleOf, cardText } from './agent-helpers.mjs'
import { makeLegacyHome, mockExec, hashDir } from './migrate-helpers.mjs'

const PI_ENTRY = { ...FAKE_ENTRY, id: 'pi-acp', name: 'pi', distribution: { npx: { package: 'fake-pi-acp@1.0.0', args: [] } } }
const RUN_TITLE = /^(⏳ 执行中|✅ 已完成|❌ 失败|⏹ 已中止)/
const ME = { alice: 'ou_bot_a', bob: 'ou_bot_b' }
const NAME = { alice: 'Alice Bot', bob: 'Bob Bot' }

/** 搭建整套环境。boot() 可重复调用，用同一数据目录与密钥存储模拟「守护进程被杀后重启」 */
async function stack({ migrate } = {}) {
  const t = tempHome('ocb-e2e-')
  const mock = await startFeishuMock()
  mock.state.apps.cli_fixture_p = 'FIXTURE-SECRET-P'
  mock.state.bots.cli_fixture_p = { open_id: 'ou_bot_p', app_name: 'Lil_P' }
  mock.state.scopes.cli_fixture_p = null
  mock.state.wsReady.cli_fixture_p = true
  const gh = await startMockGithub()
  const ws = fakeWs()
  const secrets = memorySecrets()
  const home = join(t.dir, 'ocb-home')
  const base = createPlatform({ homeDir: join(t.dir, 'user-home'), env: { OCB_HOME: home }, exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
  const platform = { ...base, secrets }
  let legacy = null
  let legacyExec = null
  if (migrate) {
    legacy = makeLegacyHome()
    legacyExec = mockExec()
  }
  const daemons = []
  const agentPids = new Set()

  async function boot() {
    const d = await createDaemon({
      home, port: 0, platform, publicDir: null,
      modules: {
        agent: (ctx) => {
          const registry = fakeRegistry(ctx.layout, [FAKE_ENTRY, PI_ENTRY])
          const catalog = fakeCatalog(ctx, registry, { bins: { 'fake-acp-agent': FAKE_AGENT, 'fake-pi-acp': FAKE_AGENT } })
          return createAgentModule(ctx, { registry, catalog })
        },
        identity: (ctx) => createIdentityModule(ctx, { githubApiBase: gh.base }),
        feishuHub: (ctx) => createFeishuHubModule(ctx, { ...mock.deps, wsFactory: ws, patchMinIntervalMs: 0 }),
        ...(migrate ? { migrate: (ctx) => createMigrateModule(ctx, { homeDir: legacy.home, platformId: 'darwin', launchAgentsDir: legacy.launchAgentsDir, uid: 501, exec: legacyExec.exec }) } : {}),
      },
    })
    await d.start()
    daemons.push(d)
    const r = await fetch(d.loginUrl(), { redirect: 'manual' })
    const cookie = r.headers.get('set-cookie').split(';')[0]
    const api = async (method, p, body) => {
      const res = await fetch(d.origin + p, { method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined })
      const text = await res.text()
      let json
      try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
      return { status: res.status, json, text }
    }
    return { d, api, ctx: d.ctx }
  }

  /** 把 mock 飞书收到的出站请求还原成消息与卡片：id 的编号规则与 mock 一致（每次创建/回复递增） */
  function outbound() {
    const sent = []
    const patches = []
    let n = 0
    for (const x of mock.log) {
      let m
      if (x.method === 'POST' && (x.path === '/open-apis/im/v1/messages' || /\/reply$/.test(x.path))) {
        const id = `om_${++n}`
        const content = JSON.parse(x.body.content)
        sent.push({ id, type: x.body.msg_type, chatId: x.body.receive_id || x.query.chat_id || null, replyTo: /\/messages\/([^/]+)\/reply$/.exec(x.path)?.[1] || null, card: x.body.msg_type === 'interactive' ? content : null, text: content.text ?? null })
      } else if (x.method === 'PATCH' && (m = /\/messages\/([^/]+)$/.exec(x.path))) {
        patches.push({ id: m[1], card: JSON.parse(x.body.content) })
      }
    }
    const latest = (id) => patches.filter((p) => p.id === id).at(-1)?.card || sent.find((s) => s.id === id)?.card
    return { sent, patches, latest, runCards: () => sent.filter((s) => s.card && RUN_TITLE.test(titleOf(s.card))) }
  }

  const wsOf = (appId) => [...ws.sessions].reverse().find((s) => s.opts.appId === appId && !s.closed)
  const say = (member, appId, id, text, o = {}) =>
    ws.emitMessage(groupMsg({ id, from: 'ou_owner', text, mentions: [{ openId: ME[member], name: NAME[member] }], chat: 'oc_1', ...o }), wsOf(appId))

  async function close() {
    for (const d of daemons.reverse()) await d.stop().catch(() => {})
    await mock.close()
    await gh.close()
    // 无残留：假智能体进程都已退出
    for (const pid of agentPids) {
      const alive = await waitFor(() => { try { process.kill(pid, 0); return false } catch { return true } }, { timeout: 3000, what: `智能体进程 ${pid} 退出` }).then(() => false, () => true)
      assert.equal(alive, false, `智能体进程 ${pid} 仍在运行`)
    }
    legacy?.cleanup()
    t.cleanup()
  }
  return { t, home, mock, gh, ws, secrets, boot, outbound, wsOf, say, close, agentPids, legacy, legacyExec }
}

/** 通过页面 API 创建成员：PAT 先校验暂存，工具账号与飞书密钥都走暂存引用 */
async function createMember(api, s, { id, name, appId, secret, cwd, tools = {}, pat = null, gitName }) {
  const stage = async (key, value) => (await api('POST', '/api/secrets/stage', { key, value })).json.ref
  const body = {
    id, name,
    agent: { registryId: 'fake-acp', cwd },
    feishu: { appId, appSecretRef: await stage('feishu.appSecret', secret), ownerOpenId: 'ou_owner', access: { mode: 'owner', allowFrom: [] }, bots: { enabled: true, blockedAppIds: [] } },
    toolAccounts: [],
    permissions: { askKinds: ['edit'] },
    start: true,
  }
  for (const [envKey, value] of Object.entries(tools)) body.toolAccounts.push({ name: envKey.toLowerCase().replace(/_/g, '-'), envKey, valueRef: await stage(`tool.${envKey.toLowerCase().replace(/_/g, '-')}`, value) })
  if (pat) {
    const v = await api('POST', '/api/github/credentials/verify', { mode: 'pat', token: pat })
    assert.equal(v.json.ok, true, v.text)
    body.github = { mode: 'pat', gitName: gitName || v.json.gitName, gitEmail: v.json.gitEmail, pat: { tokenRef: v.json.stagedRefs.token, login: v.json.login } }
  }
  const r = await api('POST', '/api/members', body)
  assert.equal(r.status, 201, r.text)
  await waitFor(async () => (await api('GET', `/api/members/${id}/status`)).json.state === 'running', { timeout: 15_000, what: `${id} 运行` })
  return r.json
}

test('链路：创建成员 → 启动 → 群里 @ → 流式卡片 → 权限卡片放行 → 终态；无权限的人点按钮被拒绝', async () => {
  const s = await stack()
  try {
    const { api } = await s.boot()
    const cwd = s.t.dir + '/work-a'
    ;(await import('node:fs')).mkdirSync(cwd, { recursive: true })
    const m = await createMember(api, s, { id: 'alice', name: 'Alice', appId: 'cli_a1', secret: 'secret-a1', cwd, pat: 'ghp_goodtoken', tools: { E2E_TOOL_TOKEN: 'tool-alice-1111', FAKE_STATE_DIR: s.t.dir + '/fake-a' } })
    assert.equal(m.github.mode, 'pat')
    // 创建者就是默认的唯一使唤人；机器人身份已回填
    const alice = (await api('GET', '/api/members/alice')).json
    assert.deepEqual(alice.feishu.access, { mode: 'owner', allowFrom: [] })
    assert.equal(alice.feishu.bots.enabled, true)
    assert.equal(alice.feishu.botOpenId, ME.alice)
    assert.equal((await api('GET', '/api/members/alice/status')).json.feishu.connected, true)

    // 流式：慢速输出，卡片先出现「执行中」，随后更新到「已完成」
    await s.say('alice', 'cli_a1', 'om_u1', 'slow 请慢慢来')
    const run = await waitFor(() => s.outbound().runCards()[0], { what: '执行卡片' })
    assert.equal(run.replyTo, 'om_u1', '群里的回复进话题')
    assert.match(titleOf(run.card), /^⏳ 执行中/)
    await waitFor(() => /^✅ 已完成/.test(titleOf(s.outbound().latest(run.id))), { timeout: 15_000, what: '终态' })
    assert.ok(s.outbound().patches.filter((p) => p.id === run.id).length >= 1, '收到卡片更新')
    assert.match(cardText(s.outbound().latest(run.id)), /块19/)

    // 权限：卡片里有按钮；非名单的人点击被拒绝；创建者点击放行，回合收尾
    await s.say('alice', 'cli_a1', 'om_u2', 'perm 写文件', { root: 'om_u2' })
    const perm = await waitFor(() => s.outbound().sent.find((x) => x.card && titleOf(x.card).includes('需要授权')), { what: '权限卡片' })
    const value = JSON.parse(JSON.stringify(perm.card).match(/"value":(\{[^}]*"a":"perm"[^}]*"d":"once"[^}]*\})/)[1])
    const click = (op) => s.wsOf('cli_a1') && s.ws.emitCard({ operator: { open_id: op }, action: { value }, context: { open_chat_id: 'oc_1', open_message_id: perm.id } }, s.wsOf('cli_a1'))
    const denied = await click('ou_stranger')
    assert.equal(denied?.toast?.content, '无权限')
    const allowed = await click('ou_owner')
    assert.equal(allowed?.toast?.content, '已允许一次')
    const run2 = await waitFor(() => s.outbound().runCards().find((c) => c.replyTo === 'om_u2'), { what: '第二个话题的执行卡片' })
    await waitFor(() => /^✅/.test(titleOf(s.outbound().latest(run2.id))), { timeout: 15_000, what: '授权后收尾' })
    assert.match(cardText(s.outbound().latest(run2.id)), /已授权:allow-once/)
    // 点击回调另发一张「授权已处理」卡片（延迟 250 毫秒发出）：等它出现再结束，避免关闭环境后才发出去
    await waitFor(() => s.outbound().sent.find((x) => x.card && titleOf(x.card).includes('授权已处理')), { what: '授权已处理卡片' })
  } finally { await s.close() }
})

/** 解析假智能体 whoami 的回复：收集卡片里所有文本，从 WHOAMI 之后取出 JSON */
function whoami(card) {
  const texts = []
  JSON.stringify(card, (_k, v) => { if (typeof v === 'string') texts.push(v); return v })
  const all = texts.join('\n')
  const i = all.indexOf('WHOAMI')
  assert.ok(i >= 0, `卡片里没有 whoami 回复：${all.slice(0, 300)}`)
  const start = all.indexOf('{', i)
  // 卡片渲染会在 markdown 里保持原文，括号配对取出完整 JSON
  let depth = 0
  for (let j = start; j < all.length; j++) {
    if (all[j] === '{') depth++
    else if (all[j] === '}' && --depth === 0) return JSON.parse(all.slice(start, j + 1))
  }
  throw new Error('whoami JSON 不完整')
}

test('隔离：两个成员并行运行，环境变量、HOME、gh 配置、git 署名、lark-cli 配置目录互不串', async () => {
  const s = await stack()
  const realHome = process.env.HOME
  const envBefore = { GH_TOKEN: process.env.GH_TOKEN, HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME }
  try {
    const { api, ctx } = await s.boot()
    const fs = await import('node:fs')
    const mk = (n) => { const d = `${s.t.dir}/work-${n}`; fs.mkdirSync(d, { recursive: true }); return d }
    await createMember(api, s, { id: 'alice', name: 'Alice', appId: 'cli_a1', secret: 'secret-a1', cwd: mk('a'), pat: 'ghp_goodtoken', gitName: 'alice-git', tools: { E2E_TOOL_TOKEN: 'tool-alice-1111', FAKE_STATE_DIR: `${s.t.dir}/fake-a` } })
    await createMember(api, s, { id: 'bob', name: 'Bob', appId: 'cli_b2', secret: 'secret-b2', cwd: mk('b'), tools: { E2E_TOOL_TOKEN: 'tool-bob-2222', FAKE_STATE_DIR: `${s.t.dir}/fake-b` } })

    // 两个成员同时回答
    await Promise.all([s.say('alice', 'cli_a1', 'om_w1', 'whoami'), s.say('bob', 'cli_b2', 'om_w2', 'whoami')])
    const done = async (replyTo) => {
      const c = await waitFor(() => s.outbound().runCards().find((x) => x.replyTo === replyTo), { what: `${replyTo} 执行卡片` })
      await waitFor(() => /^✅/.test(titleOf(s.outbound().latest(c.id))), { timeout: 15_000, what: `${replyTo} 收尾` })
      return s.outbound().latest(c.id)
    }
    const [ca, cb] = await Promise.all([done('om_w1'), done('om_w2')])
    const a = whoami(ca)
    const b = whoami(cb)
    s.agentPids.add(a.pid)
    s.agentPids.add(b.pid)
    assert.notEqual(a.pid, b.pid)

    const L = ctx.layout
    for (const [x, id, appId, tool, gitName] of [[a, 'alice', 'cli_a1', 'tool-alice-1111', 'alice-git'], [b, 'bob', 'cli_b2', 'tool-bob-2222', 'Bob']]) {
      assert.equal(x.env.HOME, L.memberHome(id))
      assert.equal(x.env.USERPROFILE, L.memberHome(id))
      assert.equal(x.env.XDG_CONFIG_HOME, join(L.memberHome(id), '.config'))
      assert.equal(x.env.GH_CONFIG_DIR, L.memberGhDir(id))
      assert.equal(x.env.LARKSUITE_CLI_CONFIG_DIR, L.memberLarkCliDir(id))
      assert.equal(x.env.FEISHU_APP_ID, appId)
      assert.equal(x.env.E2E_TOOL_TOKEN, tool)
      assert.equal(x.env.GIT_AUTHOR_NAME, gitName)
      assert.equal(x.env.GIT_COMMITTER_NAME, gitName)
      assert.equal(x.cwd, join(s.t.dir, `work-${id === 'alice' ? 'a' : 'b'}`))
      assert.ok(!x.envKeys.includes('SSH_AUTH_SOCK'), '不透传 ssh 代理')
      assert.notEqual(x.env.HOME, realHome, '不是真实 HOME')
    }
    // 互不串：对方的目录、令牌、署名都没出现
    assert.equal(a.env.GH_TOKEN, 'ghp_goodtoken', 'alice 有 PAT')
    assert.equal(b.env.GH_TOKEN, null, 'bob 没有配置 GitHub，不会拿到 alice 的令牌')
    assert.equal(b.env.GIT_AUTHOR_NAME !== a.env.GIT_AUTHOR_NAME, true)
    for (const v of Object.values(b.env)) assert.ok(!String(v ?? '').includes('alice') || b.env.PATH === v, `bob 的环境里出现了 alice：${v}`)
    assert.ok(!JSON.stringify(b).includes('tool-alice-1111') && !JSON.stringify(a).includes('tool-bob-2222'))
    assert.ok(!JSON.stringify(b).includes('secret-a1') && !JSON.stringify(a).includes('secret-b2'))

    // lark-cli 配置目录：各含自己的应用，不含对方
    const cfgA = readFileSync(join(L.memberLarkCliDir('alice'), 'config.json'), 'utf8')
    const cfgB = readFileSync(join(L.memberLarkCliDir('bob'), 'config.json'), 'utf8')
    assert.ok(cfgA.includes('cli_a1') && !cfgA.includes('cli_b2'))
    assert.ok(cfgB.includes('cli_b2') && !cfgB.includes('cli_a1'))
    // 身份预览接口只含变量名与路径，不含明文
    const idv = await api('GET', '/api/members/alice/identity')
    assert.equal(idv.status, 200)
    assert.ok(!idv.text.includes('ghp_goodtoken') && !idv.text.includes('secret-a1') && !idv.text.includes('tool-alice-1111'))

    // 守护进程自己的环境没有被改动
    assert.equal(process.env.GH_TOKEN, envBefore.GH_TOKEN)
    assert.equal(process.env.HOME, envBefore.HOME)
    assert.equal(process.env.XDG_CONFIG_HOME, envBefore.XDG)

    // 日志里没有明文密钥
    for (const id of ['alice', 'bob']) {
      const log = existsSync(L.memberLog(id)) ? readFileSync(L.memberLog(id), 'utf8') : ''
      assert.ok(!/ghp_goodtoken|secret-a1|secret-b2|tool-alice-1111|tool-bob-2222/.test(log), `${id} 的成员日志含明文`)
    }
    const dlog = readFileSync(L.daemonLog, 'utf8')
    assert.ok(!/ghp_goodtoken|secret-a1|secret-b2|tool-alice-1111|tool-bob-2222/.test(dlog), '守护进程日志含明文')
  } finally { await s.close() }
})

test('删除成员：先 teardownSandbox 再删除目录与密钥；状态与会话数据一并消失', async () => {
  const s = await stack()
  try {
    const { api, ctx } = await s.boot()
    const fs = await import('node:fs')
    const cwd = `${s.t.dir}/work-d`
    fs.mkdirSync(cwd, { recursive: true })
    await createMember(api, s, { id: 'alice', name: 'Alice', appId: 'cli_a1', secret: 'secret-a1', cwd, tools: { E2E_TOOL_TOKEN: 'tool-alice-1111', FAKE_STATE_DIR: `${s.t.dir}/fake-a` } })
    await s.say('alice', 'cli_a1', 'om_d1', 'whoami')
    const c = await waitFor(() => s.outbound().runCards()[0], { what: '执行卡片' })
    await waitFor(() => /^✅/.test(titleOf(s.outbound().latest(c.id))), { timeout: 15_000 })
    s.agentPids.add(whoami(s.outbound().latest(c.id)).pid)

    const events = []
    const identity = ctx.modules.identity.identity
    const orig = identity.teardownSandbox
    identity.teardownSandbox = (m) => {
      events.push(['teardown', m.id, existsSync(ctx.layout.memberDir(m.id)), ctx.supervisor.status(m.id).state])
      return orig(m)
    }
    const removeOrig = ctx.members.remove.bind(ctx.members)
    ctx.members.remove = async (id) => {
      events.push(['remove', id])
      return removeOrig(id)
    }
    assert.ok(await s.secrets.has('secret://alice/feishu.appSecret'))
    const del = await api('DELETE', '/api/members/alice')
    assert.equal(del.status, 200, del.text)
    assert.deepEqual(events, [['teardown', 'alice', true, 'stopped'], ['remove', 'alice']], '成员已停止、目录仍在时先摘除沙盒链接，之后才删除')
    assert.equal(existsSync(ctx.layout.memberDir('alice')), false)
    assert.equal(await s.secrets.has('secret://alice/feishu.appSecret'), false)
    assert.equal(await s.secrets.has('secret://alice/tool.e2e-tool-token'), false)
    assert.equal(s.wsOf('cli_a1'), undefined, '长连接已关闭')
    assert.equal((await api('GET', '/api/members')).json.members.length, 0)
  } finally { await s.close() }
})

test('重启恢复：守护进程退出时回合未完成，重启后成员自动恢复，遗留卡片标为已中断，会话继续', async () => {
  const s = await stack()
  try {
    let { api, d } = await s.boot()
    const fs = await import('node:fs')
    const cwd = `${s.t.dir}/work-r`
    fs.mkdirSync(cwd, { recursive: true })
    await createMember(api, s, { id: 'alice', name: 'Alice', appId: 'cli_a1', secret: 'secret-a1', cwd, tools: { E2E_TOOL_TOKEN: 'tool-alice-1111', FAKE_STATE_DIR: `${s.t.dir}/fake-a` } })
    await s.say('alice', 'cli_a1', 'om_r0', 'whoami')
    const first = await waitFor(() => s.outbound().runCards()[0], { what: '第一张卡' })
    await waitFor(() => /^✅/.test(titleOf(s.outbound().latest(first.id))), { timeout: 15_000 })
    s.agentPids.add(whoami(s.outbound().latest(first.id)).pid)

    // 回合进行到一半时杀掉守护进程（模拟崩溃：不等回合结束）
    await s.say('alice', 'cli_a1', 'om_r1', 'slow 长任务', { root: 'om_r0' })
    const mid = await waitFor(() => s.outbound().runCards().find((c) => c.replyTo === 'om_r0' && c.id !== first.id), { what: '第二张卡' })
    assert.match(titleOf(s.outbound().latest(mid.id)), /^⏳/)
    const before = (await api('GET', '/api/members/alice/sessions')).json.sessions
    await d.stop()
    assert.equal(existsSync(d.ctx.layout.daemonJson), false)

    // 重启：enabled 的成员自动拉起
    ;({ api, d } = await s.boot())
    await waitFor(async () => (await api('GET', '/api/members/alice/status')).json.state === 'running', { timeout: 15_000, what: '重启后自动运行' })
    await waitFor(() => /^⏹/.test(titleOf(s.outbound().latest(mid.id))), { what: '遗留的执行中卡片被标为已中断' })
    assert.match(cardText(s.outbound().latest(mid.id)), /中断/)

    // 会话仍在，新消息接着用同一个话题会话
    await s.say('alice', 'cli_a1', 'om_r2', 'whoami', { root: 'om_r0' })
    const again = await waitFor(() => s.outbound().runCards().find((c) => c.replyTo === 'om_r0' && c.id !== first.id && c.id !== mid.id), { what: '重启后的执行卡片' })
    await waitFor(() => /^✅/.test(titleOf(s.outbound().latest(again.id))), { timeout: 15_000, what: '重启后收尾' })
    s.agentPids.add(whoami(s.outbound().latest(again.id)).pid)
    const after = (await api('GET', '/api/members/alice/sessions')).json.sessions
    assert.equal(after.length, before.length, '没有因为重启多出会话')
  } finally { await s.close() }
})

test('迁移：用旧实例 fixture 导入 → 成员出现在成员墙 → 配置完整的启动，未映射的需配置；旧目录不变', async () => {
  const s = await stack({ migrate: true })
  try {
    const { api } = await s.boot()
    const before = hashDir(s.legacy.configRoot)
    const inst = (await api('GET', '/api/migrate/instances')).json.instances
    const p = inst.find((i) => i.name === 'lil-p')
    assert.equal(p.running, false, 'mock 判定 lil-p 旧服务未运行')
    assert.equal(p.agentRegistryId, 'pi-acp')

    const f = await api('POST', '/api/migrate/import', { names: ['lil-p', 'lil-x'], start: true })
    assert.equal(f.status, 202)
    const flow = await waitFor(async () => { const x = (await api('GET', `/api/flows/${f.json.id}`)).json; return ['done', 'failed'].includes(x.state) ? x : null }, { timeout: 15_000, what: '导入完成' })
    assert.equal(flow.state, 'done', JSON.stringify(flow.error))
    const byId = Object.fromEntries(flow.result.members.map((m) => [m.id, m]))
    assert.equal(byId['lil-p'].started, true)
    assert.equal(byId['lil-x'].startSkipped, 'needs_config')

    // 成员墙数据：两个成员都在；lil-p 运行并连上飞书；lil-x 已停止且智能体未映射
    const members = (await api('GET', '/api/members')).json.members
    assert.deepEqual(members.map((m) => m.id).sort(), ['lil-p', 'lil-x'])
    await waitFor(async () => (await api('GET', '/api/members/lil-p/status')).json.state === 'running', { timeout: 15_000, what: 'lil-p 运行' })
    const lp = (await api('GET', '/api/members/lil-p')).json
    assert.equal(lp.agent.registryId, 'pi-acp')
    assert.equal(lp.github.mode, 'pat')
    assert.deepEqual(lp.feishu.access, { mode: 'custom', allowFrom: ['ou_owner_p'] })
    assert.equal((await api('GET', '/api/members/lil-p/status')).json.feishu.connected, true)

    const x = await api('POST', '/api/members/lil-x/start', {})
    assert.equal(x.status, 409)
    assert.equal(x.json.error, 'agent_unmapped')
    assert.equal((await api('GET', '/api/members/lil-x/status')).json.error.code, 'agent_unmapped')

    // 旧目录与旧服务毫发无损
    assert.equal(hashDir(s.legacy.configRoot), before)
    assert.deepEqual(s.legacyExec.mutating(), [])

    // 导入的成员收到消息能回复（lil-p 的创建者 ou_owner_p）
    await s.ws.emitMessage(groupMsg({ id: 'om_m1', from: 'ou_owner_p', text: 'whoami', mentions: [{ openId: 'ou_bot_p', name: 'Lil_P' }], chat: 'oc_1' }), s.wsOf('cli_fixture_p'))
    const c = await waitFor(() => s.outbound().runCards()[0], { what: '导入成员的执行卡片' })
    await waitFor(() => /^✅/.test(titleOf(s.outbound().latest(c.id))), { timeout: 15_000 })
    const w = whoami(s.outbound().latest(c.id))
    s.agentPids.add(w.pid)
    assert.equal(w.env.HOME, join(s.home, 'members', 'lil-p', 'home'))
    assert.equal(w.env.GH_TOKEN, 'FIXTURE-PAT-P')
    assert.ok(readdirSync(join(s.home, 'members', 'lil-p')).includes('state.json'))
  } finally { await s.close() }
})
