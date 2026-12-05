/**
 * GitHub App Manifest 流程（kind: github.app）。
 *
 * 1. 前端打开本机 /github/manifest/:flowId，页面自动把 manifest 提交到 GitHub；
 * 2. 用户在 GitHub 点确认，浏览器带 code 与 state 回到本机 /github/callback，服务端换取凭证；
 * 3. 引导用户安装到仓库：浏览器回到 /github/installed，或后台轮询安装列表；
 * 4. 检测令牌与可访问仓库，完成。
 *
 * /github/* 回调来自 GitHub 的跳转，SameSite=Strict 的会话 Cookie 不会带上，
 * 所以用 flow 的一次性 state 校验，校验失败只回通用页面，不泄漏 flow 信息。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { html, ApiError } from '../../daemon/api-error.js'
import { GITHUB_WEB, GithubError } from './api.js'
import { signAppJwt, getInstallationToken } from './token.js'
import { botSignature } from './service.js'

const NAME_MAX = 34 // GitHub 对 App 名称的长度上限
const POLL_MS = 3000

/** App 需要的权限：推送代码、开 PR、读写议题、读检查结果 */
const DEFAULT_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  metadata: 'read',
  actions: 'read',
  checks: 'read',
  statuses: 'read',
  workflows: 'write',
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const page = (title, body, status = 200) =>
  html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center;color:#222}h1{font-size:1.25rem}</style></head><body>${body}</body></html>`, status)

const badPage = () => page('链接无效', '<h1>链接无效或已失效</h1><p>请回到 Chorus 页面重新开始。</p>', 400)

const sameState = (a, b) => {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

/** 可被回调唤醒、可被中止的等待点 */
function createGate() {
  let resolve
  const p = new Promise((r) => (resolve = r))
  return { wait: () => p, open: (v) => resolve(v), opened: false }
}

/**
 * @param {import('../../daemon/context.js').DaemonContext} ctx
 * @param {{api:object, webBase?:string, pollMs?:number}} deps
 */
export function createAppFlows(ctx, { api, webBase = GITHUB_WEB, pollMs = POLL_MS }) {
  /** state → 运行中的 flow 记录 */
  const byState = new Map()
  /** flowId → 记录（manifest 页面按 flow id 查） */
  const byFlow = new Map()

  const sleep = (ms, signal) => new Promise((r) => {
    const t = setTimeout(r, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true })
  })

  function manifestFor(rec) {
    const origin = ctx.origin()
    return {
      name: rec.appName,
      url: origin,
      hook_attributes: { url: `${origin}/github/webhook-unused`, active: false },
      redirect_url: `${origin}/github/callback`,
      setup_url: `${origin}/github/installed`,
      setup_on_update: false,
      public: false,
      default_permissions: DEFAULT_PERMISSIONS,
      default_events: [],
    }
  }

  function createUrl(rec) {
    const base = rec.owner.type === 'org' ? `${webBase}/organizations/${encodeURIComponent(rec.owner.login)}/settings/apps/new` : `${webBase}/settings/apps/new`
    return `${base}?state=${rec.state}`
  }

  /** POST /api/github/app-flows */
  function create(body) {
    const appName = String(body?.appName ?? '').trim()
    if (!appName || appName.length > NAME_MAX) throw new ApiError(400, 'invalid_request', `App 名称必填，最长 ${NAME_MAX} 个字符`, { field: 'appName' })
    const ownerType = body?.owner?.type ?? 'user'
    if (ownerType !== 'user' && ownerType !== 'org') throw new ApiError(400, 'invalid_request', "owner.type 只能是 'user' 或 'org'", { field: 'owner.type' })
    const login = String(body?.owner?.login ?? '').trim()
    if (ownerType === 'org' && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) throw new ApiError(400, 'invalid_request', '组织名不合法', { field: 'owner.login' })
    if (body?.memberId) ctx.members.require(body.memberId)

    const rec = { state: randomBytes(24).toString('hex'), appName, owner: { type: ownerType, login }, created: createGate(), installed: createGate(), poke: null }
    const flow = ctx.flows.start({
      kind: 'github.app',
      owner: 'T2',
      params: { appName, memberId: body?.memberId ?? null },
      run: (h) => run(h, rec),
      onRecheck: async () => rec.poke?.(),
    })
    rec.flowId = flow.id
    byState.set(rec.state, rec)
    byFlow.set(flow.id, rec)
    return ctx.flows.get(flow.id)
  }

  const forget = (rec) => {
    byState.delete(rec.state)
    byFlow.delete(rec.flowId)
  }

  async function run(h, rec) {
    try {
      // run 在 start 返回后的微任务里才执行，此时 flowId 已写入
      h.update({ state: 'awaiting_user', step: 'open_manifest', data: { openUrl: `${ctx.origin()}/github/manifest/${h.id}`, appName: rec.appName } })
      const abort = new Promise((_, rej) => h.signal.addEventListener('abort', () => rej(new GithubError('flow_cancelled', '已取消')), { once: true }))
      const code = await Promise.race([rec.created.wait(), abort])

      h.update({ state: 'running', step: 'exchange' })
      const conv = await api.convertManifest(code)
      // 转换成功后凭证只在这一次响应里出现：立即进入密钥存储
      const privateKeyRef = await h.storeSecret('github.privateKey', conv.pem)
      const clientSecretRef = conv.client_secret ? await h.storeSecret('github.clientSecret', conv.client_secret) : null
      const webhookSecretRef = conv.webhook_secret ? await h.storeSecret('github.webhookSecret', conv.webhook_secret) : null
      const appId = String(conv.id)
      const sig = await botSignature(api, conv.slug)

      h.update({ state: 'awaiting_user', step: 'install', data: { installUrl: `${webBase}/apps/${conv.slug}/installations/new?state=${rec.state}`, appSlug: conv.slug, botLogin: sig.botLogin } })

      // 安装完成有两个信号：浏览器回调，或轮询到安装列表非空。哪个先到用哪个
      let installationId = null
      rec.installed.wait().then((id) => { installationId ??= id })
      const check = async () => {
        if (installationId) return true
        const list = await api.listInstallations(signAppJwt(appId, conv.pem)).catch(() => [])
        if (list.length) installationId = String(list[0].id)
        return !!installationId
      }
      while (!(await check())) {
        if (h.signal.aborted) throw new GithubError('flow_cancelled', '已取消')
        await Promise.race([sleep(pollMs, h.signal), new Promise((r) => (rec.poke = r))])
        rec.poke = null
      }

      // 检测令牌与仓库：安装时选了「仅选定仓库」但一个都没选，则停在这里等用户补选
      h.update({ state: 'running', step: 'verify', data: { installationId: String(installationId) } })
      let repositories = []
      for (;;) {
        const { token } = await getInstallationToken({ appId, installationId, privateKey: conv.pem, api })
        repositories = await api.listInstallationRepos(token)
        if (repositories.length) break
        h.update({ state: 'awaiting_user', step: 'verify', data: { message: 'no_repositories' } })
        await Promise.race([sleep(pollMs, h.signal), new Promise((r) => (rec.poke = r))])
        rec.poke = null
        if (h.signal.aborted) throw new GithubError('flow_cancelled', '已取消')
      }
      h.succeed({
        github: {
          mode: 'app',
          app: { appId, slug: conv.slug, botLogin: sig.botLogin, installationId: String(installationId), privateKeyRef, clientSecretRef, webhookSecretRef },
          gitName: sig.gitName,
          gitEmail: sig.gitEmail,
        },
        repositories,
      })
    } finally {
      forget(rec)
    }
  }

  /** GET /github/manifest/:flowId（需要会话）：自动提交 manifest 到 GitHub */
  function manifestPage(flowId) {
    const rec = byFlow.get(flowId)
    if (!rec || rec.created.opened) return badPage()
    const manifest = JSON.stringify(manifestFor(rec))
    return page('正在前往 GitHub', `<h1>正在前往 GitHub 创建应用…</h1>
<form id="f" method="post" action="${esc(createUrl(rec))}"><input type="hidden" name="manifest" value="${esc(manifest)}"><noscript><button type="submit">继续</button></noscript></form>
<script>document.getElementById('f').submit()</script>`)
  }

  const find = (state) => {
    const rec = byState.get(String(state || ''))
    return rec && sameState(rec.state, state) ? rec : null
  }

  /** GET /github/callback（state 校验） */
  function callback(query) {
    const rec = find(query.get('state'))
    const code = query.get('code')
    if (!rec || !code || rec.created.opened) return badPage()
    rec.created.opened = true
    rec.created.open(code)
    return page('已创建', '<h1>应用已创建</h1><p>请回到 Chorus 页面继续。</p>')
  }

  /** GET /github/installed（state 校验） */
  function installed(query) {
    const rec = find(query.get('state'))
    const id = query.get('installation_id')
    if (!rec || !rec.created.opened || !/^\d+$/.test(id || '') || rec.installed.opened) return badPage()
    rec.installed.opened = true
    rec.installed.open(id)
    return page('已安装', '<h1>安装完成</h1><p>请回到 Chorus 页面继续。</p>')
  }

  return { create, manifestPage, callback, installed, pending: () => byState.size }
}
