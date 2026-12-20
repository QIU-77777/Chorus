import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestDaemon } from './helpers.mjs'
import { startFeishuMock, fakeWs } from './feishu-mock.mjs'
import { gunzipSync } from 'node:zlib'
import { createFeishuHubModule } from '../../src/feishu-hub/index.js'
import { SCOPES } from '../../src/feishu-hub/requirements.js'

const REQUIRED = SCOPES.filter((s) => s.required).map((s) => s.scope)
const ALL = SCOPES.map((s) => s.scope)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn, what, ms = 5000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(10)
  }
  assert.fail(`等待超时：${what}`)
}

async function env({ mockOver = {}, hubDeps = {} } = {}) {
  const mock = await startFeishuMock(mockOver)
  const deps = { ...mock.deps, wsFactory: fakeWs(), permissionPollMs: 15, registrationMinIntervalMs: 2, ...hubDeps }
  const h = await startTestDaemon({ modules: { feishuHub: (ctx) => createFeishuHubModule(ctx, deps) } })
  const flow = async (id) => (await h.api('GET', `/api/flows/${id}`)).json
  /** 轮询到满足条件，超时给出最后一个 flow 便于排查 */
  const until = async (id, pred, ms = 3000) => {
    const t0 = Date.now()
    let f
    while (Date.now() - t0 < ms) {
      f = await flow(id)
      if (pred(f)) return f
      await sleep(10)
    }
    assert.fail(`等待超时，最后状态 ${JSON.stringify(f)}`)
  }
  return { h, mock, flow, until, async close() { await h.close(); await mock.close() } }
}

test('扫码建应用：scan(awaiting_user，带链接与用户码) → permissions → verify → done；拿到创建者 open_id，密钥只以暂存引用出现', async () => {
  const e = await env()
  try {
    // 权限已全部开通
    e.mock.state.scopes.cli_new = ALL
    e.mock.state.apps.cli_new = 'secret-new'
    e.mock.state.bots.cli_new = { open_id: 'ou_bot_new', app_name: '新机器人' }
    e.mock.state.wsReady.cli_new = true
    e.mock.state.registration.pendingPolls = 2

    const r = await e.h.api('POST', '/api/feishu/setup-flows', { domain: 'feishu', name: '小助手' })
    assert.equal(r.status, 202)
    assert.equal(r.json.kind, 'feishu.setup')
    const id = r.json.id

    const scan = await e.until(id, (f) => f.step === 'scan' && f.state === 'awaiting_user')
    const scanUrl = new URL(scan.data.verificationUrl)
    assert.equal(scanUrl.searchParams.get('user_code'), 'ABCD-1234')
    const addons = JSON.parse(gunzipSync(Buffer.from(scanUrl.searchParams.get('addons'), 'base64url')).toString())
    assert.deepEqual(addons.scopes.tenant, ALL)
    assert.deepEqual(addons.events.items.tenant, ['im.message.receive_v1'])
    assert.deepEqual(addons.callbacks.items, ['card.action.trigger'])
    for (const scope of ['im:message.reactions:read', 'im:message.reactions:write_only', 'im:message.pins:read']) assert.ok(ALL.includes(scope), `权限清单缺少 ${scope}`)
    assert.equal(scan.data.userCode, 'ABCD-1234')
    assert.equal(scan.data.qrText, scan.data.verificationUrl)
    assert.ok(Date.parse(scan.data.expiresAt) > Date.now())

    const done = await e.until(id, (f) => f.state === 'done')
    assert.deepEqual(Object.keys(done.result).sort(), ['appId', 'appSecretRef', 'botName', 'botOpenId', 'domain', 'ownerOpenId'])
    assert.equal(done.result.appId, 'cli_new')
    assert.equal(done.result.botOpenId, 'ou_bot_new')
    assert.equal(done.result.botName, '新机器人')
    assert.equal(done.result.ownerOpenId, 'ou_owner')
    assert.equal(done.result.domain, 'feishu')
    assert.match(done.result.appSecretRef, /^secret:\/\/_flow-fl[0-9a-f]+\/feishu\.appSecret$/)
    assert.equal(await e.h.secrets.get(done.result.appSecretRef), 'secret-new')
    // 终态 flow 里没有明文
    assert.ok(!JSON.stringify(done).includes('secret-new'))
    assert.equal(done.data.verificationUrl, null, '扫码阶段数据已清空')

    // begin 请求带的是个人智能体原型与 open_id 请求
    const begin = e.mock.log.find((x) => x.body?.action === 'begin')
    assert.equal(begin.body.archetype, 'PersonalAgent')
    assert.equal(begin.body.request_user_info, 'open_id')

    // 引用可以直接用于创建成员，过户到成员作用域
    const cwd = e.h.mkdir('w')
    const c = await e.h.api('POST', '/api/members', {
      name: 'New Bot', start: false,
      environment: { name: 'New Bot 的环境', dirs: [{ path: cwd }] },
      profile: { agent: { registryId: 'claude-acp' } },
      feishu: { appId: done.result.appId, appSecretRef: done.result.appSecretRef, ownerOpenId: done.result.ownerOpenId, botOpenId: done.result.botOpenId, botName: done.result.botName },
    })
    assert.equal(c.status, 201)
    assert.deepEqual(c.json.feishu.access, { mode: 'owner', allowFrom: [] }, '默认仅创建者本人')
    assert.equal(c.json.feishu.ownerOpenId, 'ou_owner')
    assert.equal(await e.h.secrets.get(c.json.feishu.appSecretRef), 'secret-new')
  } finally { await e.close() }
})

test('扫码建应用：权限缺失时进入 awaiting_user/permissions，给出缺失项、可粘贴的清单与应用直达链接；配好后后台检测自动前进', async () => {
  const e = await env()
  try {
    e.mock.state.apps.cli_new = 'secret-new'
    e.mock.state.bots.cli_new = { open_id: 'ou_bot_new', app_name: 'N' }
    e.mock.state.scopes.cli_new = ['im:message', 'im:chat:readonly']
    e.mock.state.wsReady.cli_new = false
    e.mock.state.registration.pendingPolls = 0

    const { json } = await e.h.api('POST', '/api/feishu/setup-flows', {})
    const f = await e.until(json.id, (x) => x.step === 'permissions' && x.state === 'awaiting_user')
    assert.ok(f.data.missingScopes.includes('im:message:send_as_bot'))
    assert.ok(!f.data.missingScopes.includes('im:message'))
    assert.deepEqual(f.data.missingEvents, ['im.message.receive_v1'])
    assert.equal(f.data.consoleUrl, 'https://open.feishu.cn/app/cli_new')
    assert.match(f.data.copyText, /im:message:send_as_bot/)
    assert.ok(!/"im:chat:readonly"/.test(f.data.copyText), '清单只列缺失项')
    assert.match(f.data.copyText, /im\.message\.receive_v1/)
    assert.ok(Array.isArray(JSON.parse(f.data.copyText.split('\n\n')[0].split('\n').slice(1).join('\n')).scopes.tenant))

    // 用户在开放平台配好之后，不需要点任何按钮，flow 自动前进到 done
    e.mock.state.scopes.cli_new = ALL
    e.mock.state.wsReady.cli_new = true
    const done = await e.until(json.id, (x) => x.state === 'done')
    assert.equal(done.result.botOpenId, 'ou_bot_new')
  } finally { await e.close() }
})

test('权限检测：仅缺可选权限（如 im:message.group_msg）时向导也停下并说明缺哪项、影响什么，可去开通后自动前进或确认「仍然继续」', async () => {
  const e = await env({ hubDeps: { permissionPollMs: 60_000 } })
  try {
    e.mock.state.scopes.cli_a1 = REQUIRED
    e.mock.state.wsReady.cli_a1 = true
    // 路径一：向导停在 permissions，列出缺失的可选项与用途；确认后放行
    let r = await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecret: 'secret-a1' })
    let f = await e.until(r.json.id, (x) => x.step === 'permissions' && x.state === 'awaiting_user')
    assert.equal(f.data.optionalOnly, true)
    assert.deepEqual(f.data.missingScopes, [])
    assert.deepEqual(f.data.missingOptionalScopes, ['im:message.group_msg', 'im:message:readonly', 'im:message.pins:read'])
    assert.deepEqual(f.data.missingOptionalDetails[0], { scope: 'im:message.group_msg', reason: '补充话题近况、未 @ 时接手' })
    assert.match(f.data.copyText, /im:message\.group_msg/)
    assert.equal(f.data.consoleUrl, 'https://open.feishu.cn/app/cli_a1')
    // 不确认就 recheck 不会跳过
    await e.h.api('POST', `/api/flows/${r.json.id}/recheck`)
    f = await e.flow(r.json.id)
    assert.equal(f.state, 'awaiting_user')
    const go = await e.h.api('POST', `/api/flows/${r.json.id}/input`, { confirm: true })
    assert.equal(go.status, 200)
    await e.until(r.json.id, (x) => x.state === 'done')

    // 路径二：到开放平台补齐可选权限后，无需确认自动前进
    r = await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecret: 'secret-a1' })
    await e.until(r.json.id, (x) => x.step === 'permissions' && x.state === 'awaiting_user')
    e.mock.state.scopes.cli_a1 = ALL
    await e.h.api('POST', `/api/flows/${r.json.id}/recheck`)
    await e.until(r.json.id, (x) => x.state === 'done')
  } finally { await e.close() }
})

test('recheck 立即重新检测；接口查不到已开通权限（indeterminate）时可由用户确认放行', async () => {
  const e = await env({ hubDeps: { permissionPollMs: 60_000 } })
  try {
    e.mock.state.apps.cli_new = 'secret-new'
    e.mock.state.bots.cli_new = { open_id: 'ou_b', app_name: 'N' }
    e.mock.state.scopes.cli_new = ['im:message']
    e.mock.state.wsReady.cli_new = true
    e.mock.state.registration.pendingPolls = 0
    const { json } = await e.h.api('POST', '/api/feishu/setup-flows', {})
    await e.until(json.id, (x) => x.step === 'permissions' && x.state === 'awaiting_user')
    // 轮询间隔很长：只有 recheck 能让它前进
    e.mock.state.scopes.cli_new = ALL
    let r = await e.h.api('POST', `/api/flows/${json.id}/recheck`)
    assert.equal(r.status, 200)
    await e.until(json.id, (x) => x.state === 'done')

    // indeterminate：scopes 接口不可用
    e.mock.state.scopes.cli_new = null
    e.mock.state.wsReady.cli_new = true
    e.mock.state.registration.pendingPolls = 0
    const r2 = await e.h.api('POST', '/api/feishu/setup-flows', {})
    const f2 = await e.until(r2.json.id, (x) => x.step === 'permissions' && x.state === 'awaiting_user')
    assert.equal(f2.data.indeterminate, true)
    assert.deepEqual(f2.data.missingScopes.sort(), REQUIRED.slice().sort())
    r = await e.h.api('POST', `/api/flows/${r2.json.id}/input`, { confirm: 'yes' })
    assert.equal(r.status, 400)
    r = await e.h.api('POST', `/api/flows/${r2.json.id}/input`, { confirm: true })
    assert.equal(r.status, 200)
    await e.until(r2.json.id, (x) => x.state === 'done')
  } finally { await e.close() }
})

test('扫码建应用：用户取消、二维码过期、飞书不可用、中途取消 flow 都进入明确终态并清理暂存密钥', async () => {
  const e = await env()
  try {
    for (const [failWith, code] of [['access_denied', 'registration_denied'], ['expired_token', 'registration_expired']]) {
      e.mock.state.registration.failWith = failWith
      const { json } = await e.h.api('POST', '/api/feishu/setup-flows', {})
      const f = await e.until(json.id, (x) => x.state === 'failed')
      assert.equal(f.error.code, code)
    }
    e.mock.state.registration.failWith = null
    e.mock.state.registration.beginFails = true
    let { json } = await e.h.api('POST', '/api/feishu/setup-flows', {})
    let f = await e.until(json.id, (x) => x.state === 'failed')
    assert.equal(f.error.code, 'registration_unavailable')
    e.mock.state.registration.beginFails = false

    // 创建成功后在权限步骤取消：暂存的 appSecret 被删除
    e.mock.state.apps.cli_new = 'secret-new'
    e.mock.state.scopes.cli_new = []
    e.mock.state.registration.pendingPolls = 0
    ;({ json } = await e.h.api('POST', '/api/feishu/setup-flows', {}))
    await e.until(json.id, (x) => x.step === 'permissions' && x.state === 'awaiting_user')
    assert.ok([...e.h.secrets.map.keys()].some((k) => k.includes(`_flow-${json.id}`)))
    const c = await e.h.api('DELETE', `/api/flows/${json.id}`)
    assert.equal(c.json.state, 'cancelled')
    // 清理暂存密钥是取消之后的异步动作：条件等待，不靠固定时长
    await waitUntil(() => ![...e.h.secrets.map.keys()].some((k) => k.includes(`_flow-${json.id}`)), '取消后暂存密钥应被清理')
    // 取消后不再有后台检测：先等已在途的那一次检测落地（计数连续两个检测周期不变），再确认之后仍不增长
    const tokenCalls = () => e.mock.calls('POST', '/open-apis/auth/v3/tenant_access_token/internal').length
    let last = -1
    await waitUntil(async () => {
      const cur = tokenCalls()
      const stable = cur === last
      last = cur
      if (!stable) await sleep(60)
      return stable
    }, '取消后后台检测应停止')
    const n = tokenCalls()
    await sleep(80)
    assert.equal(tokenCalls(), n)

    // 请求参数校验
    const bad = await e.h.api('POST', '/api/feishu/setup-flows', { domain: 'x' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error, 'invalid_request')
  } finally { await e.close() }
})

test('国际版：domain=lark 时调用 larksuite 域名；tenant_brand 返回 lark 时结果域名跟随', async () => {
  // 域名选择是纯函数，直接验证
  const { openBase, accountsBase, consoleUrls, botChatLink } = await import('../../src/feishu-hub/requirements.js')
  assert.equal(openBase('lark'), 'https://open.larksuite.com')
  assert.equal(accountsBase('lark'), 'https://accounts.larksuite.com')
  assert.equal(openBase('anything'), 'https://open.feishu.cn')
  assert.equal(consoleUrls('cli_x', 'lark').app, 'https://open.larksuite.com/app/cli_x')
  assert.match(botChatLink('cli_x', 'lark'), /^https:\/\/applink\.larksuite\.com\//)

  const e2 = await env()
  try {
    e2.mock.state.registration.pendingPolls = 0
    e2.mock.state.registration.result = { client_id: 'cli_new', client_secret: 'secret-new', user_info: { open_id: 'ou_o', tenant_brand: 'lark' } }
    e2.mock.state.apps.cli_new = 'secret-new'
    e2.mock.state.scopes.cli_new = ALL
    e2.mock.state.wsReady.cli_new = true
    e2.mock.state.bots.cli_new = { open_id: 'ou_b', app_name: 'N' }
    const { json } = await e2.h.api('POST', '/api/feishu/setup-flows', { domain: 'feishu' })
    const done = await e2.until(json.id, (x) => x.state === 'done')
    assert.equal(done.result.domain, 'lark')
  } finally { await e2.close() }
})

test('已有应用：明文 appSecret 立即暂存、校验凭证、回填 botOpenId 与 botName；ownerOpenId 为空', async () => {
  const e = await env()
  try {
    e.mock.state.scopes.cli_a1 = ALL
    const r = await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecret: 'secret-a1' })
    assert.equal(r.status, 202)
    assert.equal(r.json.kind, 'feishu.verify')
    assert.ok(!JSON.stringify(r.json).includes('secret-a1'))
    const done = await e.until(r.json.id, (f) => f.state === 'done')
    assert.equal(done.result.appId, 'cli_a1')
    assert.equal(done.result.botOpenId, 'ou_bot_a')
    assert.equal(done.result.botName, 'Alice Bot')
    assert.equal(done.result.ownerOpenId, null)
    assert.equal(await e.h.secrets.get(done.result.appSecretRef), 'secret-a1')
    assert.ok(!JSON.stringify(done).includes('secret-a1'))
  } finally { await e.close() }
})

test('已有应用：appSecretRef 路径；错误凭证、机器人能力未启用、参数错误各自给出明确结果', async () => {
  const e = await env()
  try {
    e.mock.state.scopes.cli_a1 = ALL
    e.mock.state.scopes.cli_c3 = ALL
    // 先用 /api/secrets/stage 暂存，再走引用
    const st = await e.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'secret-a1' })
    let r = await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecretRef: st.json.ref })
    const done = await e.until(r.json.id, (f) => f.state === 'done')
    assert.equal(done.result.appSecretRef, st.json.ref)

    // 凭证错误
    r = await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecret: 'wrong' })
    const bad = await e.until(r.json.id, (f) => f.state === 'failed')
    assert.equal(bad.error.code, 'invalid_credentials')
    assert.ok(![...e.h.secrets.map.keys()].some((k) => k.includes(`_flow-${r.json.id}`)), '失败后暂存的密钥被清理')

    // 机器人能力未启用：停在 verify 等用户去开放平台开启；开启后自动完成
    r = await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_c3', appSecret: 'secret-c3' })
    const wait = await e.until(r.json.id, (f) => f.step === 'verify' && f.state === 'awaiting_user')
    assert.equal(wait.data.botDisabled, true)
    assert.equal(wait.data.consoleUrl, 'https://open.feishu.cn/app/cli_c3/capability/bot')
    e.mock.state.bots.cli_c3 = { open_id: 'ou_bot_c', app_name: 'C Bot' }
    const ok = await e.until(r.json.id, (f) => f.state === 'done')
    assert.equal(ok.result.botOpenId, 'ou_bot_c')

    // 参数校验
    assert.equal((await e.h.api('POST', '/api/feishu/existing-app/verify', { appSecret: 'x' })).status, 400)
    assert.equal((await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1' })).status, 400)
    assert.equal((await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecret: 'x', appSecretRef: st.json.ref })).status, 400)
    assert.equal((await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecretRef: 'secret://other-member/feishu.appSecret' })).status, 403)
    assert.equal((await e.h.api('POST', '/api/feishu/existing-app/verify', { appId: 'cli_a1', appSecretRef: 'not-a-ref' })).status, 400)
  } finally { await e.close() }
})

test('权限检测 flow：按 appSecretRef 或 memberId，结果含缺失项、清单与直达链接', async () => {
  const e = await env()
  try {
    e.mock.state.scopes.cli_a1 = ['im:message', 'im:message:send_as_bot']
    const st = await e.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'secret-a1' })
    let r = await e.h.api('POST', '/api/feishu/permission-checks', { appId: 'cli_a1', appSecretRef: st.json.ref })
    assert.equal(r.status, 202)
    assert.equal(r.json.kind, 'feishu.permissions')
    let f = await e.until(r.json.id, (x) => x.state === 'done')
    assert.equal(f.result.ok, false)
    assert.ok(f.result.missingScopes.includes('im:chat.members:read'))
    assert.deepEqual(f.result.missingEvents, [])
    assert.match(f.result.copyText, /im:chat\.members:read/)
    assert.equal(f.result.consoleUrl, 'https://open.feishu.cn/app/cli_a1')

    // memberId 路径
    await e.h.secrets.set('secret://alice/feishu.appSecret', 'secret-a1')
    e.h.daemon.ctx.members.create({ id: 'alice', name: 'Alice', agent: { registryId: 'claude-acp', cwd: e.h.mkdir('w') }, feishu: { appId: 'cli_a1', appSecretRef: 'secret://alice/feishu.appSecret' } })
    e.mock.state.scopes.cli_a1 = ALL
    r = await e.h.api('POST', '/api/feishu/permission-checks', { memberId: 'alice' })
    f = await e.until(r.json.id, (x) => x.state === 'done')
    assert.equal(f.result.ok, true)
    assert.deepEqual(f.result.missingScopes, [])

    // 参数
    assert.equal((await e.h.api('POST', '/api/feishu/permission-checks', {})).status, 400)
    assert.equal((await e.h.api('POST', '/api/feishu/permission-checks', { memberId: 'ghost' })).status, 404)
  } finally { await e.close() }
})

test('lark-cli ensure：已安装直接返回版本；未安装时用 npm 装进数据目录；失败给出明确错误；调用都带超时', async () => {
  const calls = []
  let installed = false
  const exec = async (file, args, opts) => {
    calls.push({ file, args, timeoutMs: opts?.timeoutMs })
    // createLarkCli 在 Windows 上把 .cmd 垫片转成 cmd.exe /c，桩按真实参数解包
    const realArgs = file === 'cmd.exe' && /^\/c$/i.test(args[0] || '') ? args.slice(2) : args
    if (realArgs[0] === 'install') { installed = true; return { code: 0, stdout: '', stderr: '' } }
    if (realArgs[0] === '--version') return installed || file === '/usr/local/bin/lark-cli' ? { code: 0, stdout: 'lark-cli version 1.0.90\n', stderr: '' } : { code: 1, stdout: '', stderr: '' }
    return { code: 1, stdout: '', stderr: '' }
  }
  const e = await env({ hubDeps: { exec } })
  try {
    const ctx = e.h.daemon.ctx
    const flows = ctx.modules.feishuHub.flows
    // 1) PATH 里有
    const origWhich = ctx.platform.process.which
    ctx.platform.process.which = (bin) => (bin === 'lark-cli' ? '/usr/local/bin/lark-cli' : '')
    let r = await e.h.api('POST', '/api/feishu/lark-cli/ensure')
    assert.equal(r.status, 202)
    assert.equal(r.json.kind, 'feishu.cli')
    let f = await e.until(r.json.id, (x) => x.state === 'done')
    assert.deepEqual(f.result, { path: '/usr/local/bin/lark-cli', version: '1.0.90', managed: false })

    // 2) 没有 lark-cli 但有 npm：装进数据目录
    ctx.platform.process.which = (bin) => (bin === 'npm' ? '/usr/local/bin/npm' : '')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { join, dirname } = await import('node:path')
    // Windows 上 npm 生成的是 .cmd 垫片，locate/version 按平台取文件名
    const binName = ctx.platform.id === 'win32' ? 'lark-cli.cmd' : 'lark-cli'
    const bin = join(ctx.layout.home, 'tools', 'lark-cli', 'node_modules', '.bin', binName)
    const origExec = exec
    flows.larkCli // 触发闭包使用
    const wrapped = async (file, args, o) => {
      const res = await origExec(file, args, o)
      if (args[0] === 'install') { mkdirSync(dirname(bin), { recursive: true }); writeFileSync(bin, '#!/bin/sh\n') }
      return res
    }
    // 重新创建一个使用 wrapped 的 ensure（模块里的 exec 是创建时注入的）
    const { createLarkCli } = await import('../../src/feishu-hub/lark-cli.js')
    const cli = createLarkCli(ctx, { exec: wrapped })
    const res = await cli.ensure()
    assert.equal(res.managed, true)
    assert.equal(res.path, bin)
    assert.equal(res.version, '1.0.90')
    const install = calls.find((c) => c.args[0] === 'install')
    assert.deepEqual(install.args.slice(0, 3), ['install', '--prefix', join(ctx.layout.home, 'tools', 'lark-cli')])
    assert.ok(install.args.includes('@larksuite/cli'))
    assert.ok(calls.every((c) => c.timeoutMs > 0), '每次子进程调用都有硬超时')

    // 3) 没有 npm：明确错误
    ctx.platform.process.which = () => ''
    const { rmSync } = await import('node:fs')
    rmSync(join(ctx.layout.home, 'tools'), { recursive: true, force: true })
    r = await e.h.api('POST', '/api/feishu/lark-cli/ensure')
    f = await e.until(r.json.id, (x) => x.state === 'failed')
    assert.equal(f.error.code, 'lark_cli_install_failed')
    assert.match(f.error.message, /npm/)
    ctx.platform.process.which = origWhich
  } finally { await e.close() }
})
