import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createIdentityModule } from '../../src/identity/index.js'
import { createGithubApi } from '../../src/identity/github/api.js'
import { signAppJwt, getInstallationToken, assertPrivateKey } from '../../src/identity/github/token.js'
import { startTestDaemon, memberInput, tempHome } from './helpers.mjs'
import { startMockGithub } from './github-mock.mjs'

async function harness({ repos, installations } = {}) {
  const gh = await startMockGithub({ repos, installations })
  const h = await startTestDaemon({
    modules: { identity: (ctx) => createIdentityModule(ctx, { githubApiBase: gh.base, githubWebBase: 'https://github.test', githubPollMs: 40 }) },
  })
  return { gh, h, close: async () => { await h.close(); await gh.close() } }
}

const waitFlow = async (h, id, pred, ms = 5000) => {
  const end = Date.now() + ms
  for (;;) {
    const f = (await h.api('GET', `/api/flows/${id}`)).json
    if (pred(f)) return f
    if (Date.now() > end) throw new Error(`flow 超时：${JSON.stringify(f)}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** 解析 manifest 页面里的表单：返回提交地址、state 与 manifest 对象 */
function parseManifestPage(html) {
  const action = /<form id="f" method="post" action="([^"]+)"/.exec(html)[1].replace(/&amp;/g, '&')
  const manifestRaw = /name="manifest" value="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  return { action, state: new URL(action).searchParams.get('state'), manifest: JSON.parse(manifestRaw) }
}

test('PAT 校验：成功时暂存令牌并返回署名；错误令牌返回 ok:false 且不暂存', async () => {
  const x = await harness()
  try {
    const ok = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'pat', token: 'ghp_goodtoken' })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.login, 'octo')
    assert.equal(ok.json.gitEmail, '7+octo@users.noreply.github.com')
    assert.match(ok.json.stagedRefs.token, /^secret:\/\/_flow-s[0-9a-f]+\/github\.pat$/)
    assert.equal(await x.h.secrets.get(ok.json.stagedRefs.token), 'ghp_goodtoken')
    assert.ok(!JSON.stringify(ok.json).includes('ghp_goodtoken'), '响应不含明文')
    const before = x.h.secrets.map.size
    const bad = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'pat', token: 'ghp_wrong' })
    assert.equal(bad.json.ok, false)
    assert.equal(bad.json.error.code, 'github_unauthorized')
    assert.deepEqual(bad.json.stagedRefs, {})
    assert.equal(x.h.secrets.map.size, before)
    assert.equal((await x.h.api('POST', '/api/github/credentials/verify', { mode: 'x' })).status, 400)
    assert.equal((await x.h.api('POST', '/api/github/credentials/verify', { mode: 'pat' })).status, 400)
  } finally { await x.close() }
})

test('已有 App 校验：取回 [bot] 署名与安装仓库；私钥格式错误与 App 不匹配给出明确错误码', async () => {
  const x = await harness({ repos: ['acme/app', 'acme/web'] })
  x.gh.addInstallation(555, 'acme')
  try {
    const ok = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '4242', privateKey: x.gh.state.pem, installationId: '555' })
    assert.equal(ok.json.ok, true, JSON.stringify(ok.json))
    assert.equal(ok.json.botLogin, 'chorus-test-app[bot]')
    assert.equal(ok.json.gitName, 'chorus-test-app[bot]')
    assert.equal(ok.json.gitEmail, '9001+chorus-test-app[bot]@users.noreply.github.com')
    assert.equal(ok.json.installations[0].account, 'acme')
    assert.deepEqual(ok.json.installations[0].repositories.map((r) => r.fullName), ['acme/app', 'acme/web'])
    assert.equal(await x.h.secrets.get(ok.json.stagedRefs.privateKey), x.gh.state.pem)
    assert.ok(!JSON.stringify(ok.json).includes('BEGIN PRIVATE KEY'))
    const badPem = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '4242', privateKey: 'not a pem' })
    assert.equal(badPem.json.error.code, 'invalid_private_key')
    const wrongApp = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '1', privateKey: x.gh.state.pem })
    assert.equal(wrongApp.json.error.code, 'github_unauthorized')
    const noInst = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '4242', privateKey: x.gh.state.pem, installationId: '999' })
    assert.equal(noInst.json.error.code, 'installation_not_found')
  } finally { await x.close() }
})

test('已有 App 校验：安装 ID 可留空但要已安装；没有任何安装时返回 github_not_installed 且不暂存私钥', async () => {
  const x = await harness({ repos: ['acme/app'] })
  try {
    const before = x.h.secrets.map.size
    const none = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '4242', privateKey: x.gh.state.pem })
    assert.equal(none.status, 200)
    assert.equal(none.json.ok, false)
    assert.equal(none.json.error.code, 'github_not_installed')
    assert.match(none.json.error.message, /尚未安装/)
    assert.deepEqual(none.json.stagedRefs, {})
    assert.equal(x.h.secrets.map.size, before, '未安装时不应暂存私钥')

    x.gh.addInstallation(555, 'acme')
    const ok = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '4242', privateKey: x.gh.state.pem })
    assert.equal(ok.json.ok, true, JSON.stringify(ok.json))
    assert.equal(ok.json.installationId, '555')
    assert.equal(ok.json.installations.length, 1)
    assert.equal(ok.json.installations[0].id, '555')
  } finally { await x.close() }
})

test('安装 ID 留空自动选中首个安装：字符串保存、数字兼容、旧 null 配置运行时兜底', async () => {
  const x = await harness({ repos: ['acme/app'] })
  x.gh.addInstallation(555, 'acme')
  try {
    const v = await x.h.api('POST', '/api/github/credentials/verify', { mode: 'app', appId: '4242', privateKey: x.gh.state.pem })
    assert.equal(v.json.ok, true, JSON.stringify(v.json))
    assert.equal(v.json.installationId, '555')
    assert.equal(v.json.installations[0].id, '555')

    const cwd = x.h.mkdir('work')
    const fs1 = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const payload = {
      mode: 'app', gitName: v.json.gitName, gitEmail: v.json.gitEmail, pat: null,
      app: {
        appId: '4242', slug: 'chorus-test-app', botLogin: v.json.botLogin,
        installationId: v.json.installations[0].id,
        privateKeyRef: v.json.stagedRefs.privateKey, clientSecretRef: null, webhookSecretRef: null,
      },
    }
    const c1 = await x.h.api('POST', '/api/members', {
      ...memberInput(cwd, { id: 'auto1', name: 'auto1', feishu: { appId: 'cli_auto1', appSecretRef: fs1.json.ref } }),
      github: payload, start: false,
    })
    assert.equal(c1.status, 201, c1.text)
    assert.equal(c1.json.github.app.installationId, '555')
    assert.equal((await x.h.api('GET', '/api/members/auto1/github')).json.tokenValid, true)

    // 兼容直接传数字的旧调用方：规范化后保存为字符串
    await x.h.secrets.set('secret://auto2/github.privateKey', x.gh.state.pem)
    const fs2 = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const c2 = await x.h.api('POST', '/api/members', {
      ...memberInput(cwd, { id: 'auto2', name: 'auto2', feishu: { appId: 'cli_auto2', appSecretRef: fs2.json.ref } }),
      github: { ...payload, app: { ...payload.app, installationId: 555, privateKeyRef: 'secret://auto2/github.privateKey' } }, start: false,
    })
    assert.equal(c2.status, 201, c2.text)
    assert.equal(c2.json.github.app.installationId, '555')

    // 旧坏配置 installationId=null：不报尚未选择安装，运行时自动使用第一个安装
    await x.h.secrets.set('secret://auto3/github.privateKey', x.gh.state.pem)
    const fs3 = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const c3 = await x.h.api('POST', '/api/members', {
      ...memberInput(cwd, { id: 'auto3', name: 'auto3', feishu: { appId: 'cli_auto3', appSecretRef: fs3.json.ref } }),
      github: { ...payload, app: { ...payload.app, installationId: null, privateKeyRef: 'secret://auto3/github.privateKey' } }, start: false,
    })
    assert.equal(c3.status, 201, c3.text)
    const st3 = await x.h.api('GET', '/api/members/auto3/github')
    assert.equal(st3.json.tokenValid, true, JSON.stringify(st3.json))
    assert.equal(st3.json.error, null)

    // 一个安装都没有时，运行时兜底给出明确错误
    x.gh.state.installations.length = 0
    await x.h.secrets.set('secret://auto4/github.privateKey', x.gh.state.pem)
    const fs4 = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const c4 = await x.h.api('POST', '/api/members', {
      ...memberInput(cwd, { id: 'auto4', name: 'auto4', feishu: { appId: 'cli_auto4', appSecretRef: fs4.json.ref } }),
      github: { ...payload, app: { ...payload.app, installationId: null, privateKeyRef: 'secret://auto4/github.privateKey' } }, start: false,
    })
    assert.equal(c4.status, 201, c4.text)
    const st4 = await x.h.api('GET', '/api/members/auto4/github')
    assert.equal(st4.json.tokenValid, false)
    assert.equal(st4.json.error.code, 'github_not_installed')
  } finally { await x.close() }
})

test('App Manifest 全流程：manifest 页 → 回调换凭证 → 安装回调 → 检测 → 完成，成员创建时密钥过户', async () => {
  const x = await harness({ repos: ['acme/app'] })
  try {
    const created = await x.h.api('POST', '/api/github/app-flows', { appName: 'chorus-alice', owner: { type: 'user' } })
    assert.equal(created.status, 202)
    const flow = created.json
    assert.equal(flow.kind, 'github.app')
    const f1 = await waitFlow(x.h, flow.id, (f) => f.step === 'open_manifest')
    assert.equal(f1.state, 'awaiting_user')
    assert.equal(f1.data.openUrl, `${x.h.daemon.origin}/github/manifest/${flow.id}`)

    // 页面需要会话；内容自动提交 manifest 到 GitHub
    assert.equal((await x.h.raw(`/github/manifest/${flow.id}`)).status, 401)
    const page = await x.h.api('GET', `/github/manifest/${flow.id}`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type'), /text\/html/)
    const { action, state, manifest } = parseManifestPage(page.text)
    assert.equal(action.split('?')[0], 'https://github.test/settings/apps/new')
    assert.equal(manifest.name, 'chorus-alice')
    assert.equal(manifest.redirect_url, `${x.h.daemon.origin}/github/callback`)
    assert.equal(manifest.setup_url, `${x.h.daemon.origin}/github/installed`)
    assert.equal(manifest.public, false)
    assert.equal(manifest.default_permissions.contents, 'write')

    // 校验失败：回通用页面，不泄漏 flow 信息
    const bad = await x.h.raw(`/github/callback?code=good-code&state=${'0'.repeat(48)}`)
    assert.equal(bad.status, 400)
    const badText = await bad.text()
    assert.ok(!badText.includes(flow.id) && !badText.includes(state))
    assert.equal((await x.h.raw('/github/callback?code=good-code')).status, 400)
    // 在创建回调之前的安装回调无效
    assert.equal((await x.h.raw(`/github/installed?installation_id=555&state=${state}`)).status, 400)

    // GitHub 重定向回来（不带 Cookie）
    const cb = await x.h.raw(`/github/callback?code=good-code&state=${state}`)
    assert.equal(cb.status, 200)
    assert.match(await cb.text(), /应用已创建/)
    assert.equal((await x.h.raw(`/github/callback?code=good-code&state=${state}`)).status, 400, 'state 对回调只能用一次')

    const f2 = await waitFlow(x.h, flow.id, (f) => f.step === 'install')
    assert.equal(f2.data.appSlug, 'chorus-test-app')
    assert.equal(f2.data.botLogin, 'chorus-test-app[bot]')
    assert.equal(f2.data.installUrl, `https://github.test/apps/chorus-test-app/installations/new?state=${state}`)
    assert.ok(!JSON.stringify(f2).includes('BEGIN PRIVATE KEY') && !JSON.stringify(f2).includes('cs_secret_value'))

    x.gh.addInstallation(555, 'octo')
    const inst = await x.h.raw(`/github/installed?installation_id=555&state=${state}&setup_action=install`)
    assert.equal(inst.status, 200)
    const done = await waitFlow(x.h, flow.id, (f) => f.state === 'done')
    const g = done.result.github
    assert.equal(g.mode, 'app')
    assert.equal(g.app.appId, '4242')
    assert.equal(g.app.slug, 'chorus-test-app')
    assert.equal(g.app.botLogin, 'chorus-test-app[bot]')
    assert.equal(g.app.installationId, '555')
    assert.equal(g.gitName, 'chorus-test-app[bot]')
    assert.deepEqual(done.result.repositories, [{ fullName: 'acme/app' }])
    for (const k of ['privateKeyRef', 'clientSecretRef', 'webhookSecretRef']) assert.match(g.app[k], /^secret:\/\/_flow-fl[0-9a-f]+\//, k)
    assert.equal(await x.h.secrets.get(g.app.privateKeyRef), x.gh.state.pem)
    assert.ok(!JSON.stringify(done).includes('BEGIN PRIVATE KEY'))
    assert.equal(x.h.daemon.ctx.modules.identity.routes !== undefined, true)

    // 结果可直接作为成员 github 字段；创建时暂存密钥过户到成员作用域
    const cwd = x.h.mkdir('work')
    const staged = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const c = await x.h.api('POST', '/api/members', { ...memberInput(cwd, { name: 'alice', id: 'alice', feishu: { appId: 'cli_a', appSecretRef: staged.json.ref } }), github: g, start: false })
    assert.equal(c.status, 201, c.text)
    assert.equal(c.json.github.app.privateKeyRef, 'secret://alice/github.privateKey')
    assert.equal(await x.h.secrets.get('secret://alice/github.privateKey'), x.gh.state.pem)
    assert.equal(await x.h.secrets.get(g.app.privateKeyRef), null)

    // 成员 GitHub 状态与安装仓库
    const st = await x.h.api('GET', '/api/members/alice/github')
    assert.deepEqual({ ...st.json, checkedAt: undefined }, { mode: 'app', botLogin: 'chorus-test-app[bot]', installationId: '555', tokenValid: true, checkedAt: undefined, error: null })
    const ins = await x.h.api('GET', '/api/members/alice/github/installations')
    assert.deepEqual(ins.json.installations.map((i) => ({ id: i.id, account: i.account, repos: i.repositories.map((r) => r.fullName) })), [{ id: '555', account: 'octo', repos: ['acme/app'] }])

    // 身份预览：只含名字与来源
    const idv = await x.h.api('GET', '/api/members/alice/identity')
    assert.equal(idv.status, 200)
    assert.ok(idv.json.env.some((e) => e.key === 'GH_TOKEN' && e.secret))
    assert.ok(!idv.text.includes('ghs_token') && !idv.text.includes('BEGIN PRIVATE KEY'))
    assert.equal(idv.json.github.botLogin, 'chorus-test-app[bot]')
  } finally { await x.close() }
})

test('组织创建走 organizations 地址；App 名称与组织名校验', async () => {
  const x = await harness()
  try {
    assert.equal((await x.h.api('POST', '/api/github/app-flows', { appName: '', owner: { type: 'user' } })).status, 400)
    assert.equal((await x.h.api('POST', '/api/github/app-flows', { appName: 'x'.repeat(35), owner: { type: 'user' } })).status, 400)
    assert.equal((await x.h.api('POST', '/api/github/app-flows', { appName: 'x', owner: { type: 'org', login: '../evil' } })).status, 400)
    assert.equal((await x.h.api('POST', '/api/github/app-flows', { appName: 'x', owner: { type: 'team' } })).status, 400)
    assert.equal((await x.h.api('POST', '/api/github/app-flows', { appName: 'x', owner: { type: 'user' }, memberId: 'ghost' })).status, 404)
    const f = (await x.h.api('POST', '/api/github/app-flows', { appName: 'org-app', owner: { type: 'org', login: 'acme' } })).json
    const page = await x.h.api('GET', `/github/manifest/${f.id}`)
    assert.equal(parseManifestPage(page.text).action.split('?')[0], 'https://github.test/organizations/acme/settings/apps/new')
    await x.h.api('DELETE', `/api/flows/${f.id}`)
    assert.equal((await x.h.api('GET', `/github/manifest/${f.id}`)).status, 400, '取消后页面失效')
  } finally { await x.close() }
})

test('安装检测靠轮询也能前进；仓库为空时停在 verify，补选后 recheck 前进；取消会清理暂存密钥', async () => {
  const x = await harness({ repos: [] })
  try {
    const flow = (await x.h.api('POST', '/api/github/app-flows', { appName: 'poll-app', owner: { type: 'user' } })).json
    const { state } = parseManifestPage((await x.h.api('GET', `/github/manifest/${flow.id}`)).text)
    await x.h.raw(`/github/callback?code=good-code&state=${state}`)
    await waitFlow(x.h, flow.id, (f) => f.step === 'install')
    x.gh.addInstallation(777, 'octo') // 不走浏览器回调
    const v = await waitFlow(x.h, flow.id, (f) => f.step === 'verify' && f.data.message === 'no_repositories')
    assert.equal(v.state, 'awaiting_user')
    x.gh.state.repos.push('acme/late')
    const r = await x.h.api('POST', `/api/flows/${flow.id}/recheck`, {})
    assert.equal(r.status, 200)
    const done = await waitFlow(x.h, flow.id, (f) => f.state === 'done')
    assert.equal(done.result.github.app.installationId, '777')
    assert.deepEqual(done.result.repositories, [{ fullName: 'acme/late' }])

    // 取消：已暂存的凭证被清掉（新建的 App 还没有安装）
    x.gh.state.installations.length = 0
    const f2 = (await x.h.api('POST', '/api/github/app-flows', { appName: 'cancel-app', owner: { type: 'user' } })).json
    const s2 = parseManifestPage((await x.h.api('GET', `/github/manifest/${f2.id}`)).text).state
    await x.h.raw(`/github/callback?code=good-code&state=${s2}`)
    const at = await waitFlow(x.h, f2.id, (f) => f.step === 'install')
    assert.ok(at)
    const refs = [...x.h.secrets.map.keys()].filter((k) => k.includes(`_flow-${f2.id}`))
    assert.equal(refs.length, 3)
    await x.h.api('DELETE', `/api/flows/${f2.id}`)
    assert.equal([...x.h.secrets.map.keys()].filter((k) => k.includes(`_flow-${f2.id}`)).length, 0)
  } finally { await x.close() }
})

test('Manifest 换取失败：flow 进入 failed 并带 GitHub 错误码', async () => {
  const x = await harness()
  try {
    const flow = (await x.h.api('POST', '/api/github/app-flows', { appName: 'bad-code', owner: { type: 'user' } })).json
    const { state } = parseManifestPage((await x.h.api('GET', `/github/manifest/${flow.id}`)).text)
    await x.h.raw(`/github/callback?code=expired-code&state=${state}`)
    const f = await waitFlow(x.h, flow.id, (fl) => fl.state === 'failed')
    assert.equal(f.error.code, 'github_not_found')
  } finally { await x.close() }
})

test('成员 GitHub 状态：off、PAT 有效/失效、非 App 无安装信息', async () => {
  const x = await harness()
  try {
    const cwd = x.h.mkdir('work')
    const fs = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const off = await x.h.api('POST', '/api/members', { ...memberInput(cwd, { id: 'off1', name: 'off1', feishu: { appId: 'c1', appSecretRef: fs.json.ref } }), start: false })
    assert.equal(off.status, 201)
    assert.deepEqual((await x.h.api('GET', '/api/members/off1/github')).json, { mode: 'off', botLogin: null, installationId: null, tokenValid: null, checkedAt: null, error: null })
    assert.equal((await x.h.api('GET', '/api/members/off1/github/installations')).json.error, 'github_not_app')

    const pat = (await x.h.api('POST', '/api/github/credentials/verify', { mode: 'pat', token: 'ghp_goodtoken' })).json
    const fs2 = await x.h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'fs' })
    const m = await x.h.api('POST', '/api/members', { ...memberInput(cwd, { id: 'pat1', name: 'pat1', feishu: { appId: 'c2', appSecretRef: fs2.json.ref } }), github: { mode: 'pat', gitName: 'octo', gitEmail: 'o@x', pat: { tokenRef: pat.stagedRefs.token, login: 'octo' } }, start: false })
    assert.equal(m.status, 201, m.text)
    const s1 = (await x.h.api('GET', '/api/members/pat1/github')).json
    assert.equal(s1.tokenValid, true)
    assert.equal(s1.botLogin, 'octo')
    await x.h.secrets.set('secret://pat1/github.pat', 'ghp_revoked')
    const s2 = (await x.h.api('GET', '/api/members/pat1/github')).json
    assert.equal(s2.tokenValid, false)
    assert.equal(s2.error.code, 'github_unauthorized')
    assert.equal((await x.h.api('GET', '/api/members/nobody/github')).status, 404)
  } finally { await x.close() }
})

test('令牌：JWT 形状与签名、缓存与到期刷新、绑定安装、失败清缓存', async () => {
  const gh = await startMockGithub()
  const t = tempHome()
  try {
    const jwt = signAppJwt(4242, gh.state.pem)
    const [hd, pl] = jwt.split('.')
    assert.deepEqual(JSON.parse(Buffer.from(hd, 'base64url')), { alg: 'RS256', typ: 'JWT' })
    const payload = JSON.parse(Buffer.from(pl, 'base64url'))
    assert.equal(payload.iss, '4242')
    assert.ok(payload.exp - Math.floor(Date.now() / 1000) <= 540)
    // GitHub 要求整个 JWT 生命周期不超过 10 分钟；留出时钟偏差余量
    assert.ok(payload.exp - payload.iat <= 600)
    assert.ok(payload.iat <= Math.floor(Date.now() / 1000) - 30)
    assert.throws(() => assertPrivateKey('nope'), (e) => e.code === 'invalid_private_key')

    const api = createGithubApi({ apiBase: gh.base })
    const cachePath = join(t.dir, 'cache', 'tok.json')
    const a = await getInstallationToken({ appId: 4242, installationId: 1, privateKey: gh.state.pem, cachePath, api })
    assert.equal(a.fromCache, false)
    const b = await getInstallationToken({ appId: 4242, installationId: 1, privateKey: gh.state.pem, cachePath, api })
    assert.equal(b.fromCache, true)
    assert.equal(b.token, a.token)
    assert.equal(JSON.parse(readFileSync(cachePath, 'utf8')).token, a.token)
    // 换了安装：缓存不能被误用
    const other = await getInstallationToken({ appId: 4242, installationId: 2, privateKey: gh.state.pem, cachePath, api })
    assert.equal(other.fromCache, false)
    // 剩余不足 5 分钟：换新
    writeFileSync(cachePath, JSON.stringify({ token: 'stale', expiresAt: Date.now() + 60_000, appId: '4242', installationId: '2' }))
    const fresh = await getInstallationToken({ appId: 4242, installationId: 2, privateKey: gh.state.pem, cachePath, api })
    assert.equal(fresh.fromCache, false)
    assert.notEqual(fresh.token, 'stale')
    // 并发只换一次
    const before = gh.state.tokenSeq
    writeFileSync(cachePath, '{}')
    const [c1, c2] = await Promise.all([1, 2].map(() => getInstallationToken({ appId: 4242, installationId: 2, privateKey: gh.state.pem, cachePath, api })))
    assert.equal(c1.token, c2.token)
    assert.equal(gh.state.tokenSeq, before + 1)
    // 失败：清缓存并抛带 code 的错误
    await assert.rejects(getInstallationToken({ appId: 1, installationId: 2, privateKey: gh.state.pem, cachePath, api }), (e) => e.code === 'github_unauthorized')
    assert.equal(existsSync(cachePath), false)
    await assert.rejects(getInstallationToken({ appId: 4242, installationId: 2, privateKey: '', cachePath, api }), (e) => e.code === 'github_app_incomplete')
  } finally { await gh.close(); t.cleanup() }
})
