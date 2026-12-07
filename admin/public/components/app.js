/**
 * 应用外壳的入口：认证检查、左栏 + 主区、路由到各视图、连接状态条、顶部提示与对话框容器。
 *
 * 视图是纯渲染的组件：外壳自己只在认证阶段变化时重绘，交给 Preact 做差异更新，
 * 所以 SSE 推送不会打断视图里的输入。
 */
import { Fragment } from '../vendor/preact.module.mjs'
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api, ApiError, onUnauthorized } from '../core/api.js'
import { parseHash, useRoute } from '../core/router.js'
import { startEvents, onConnection, isConnected } from '../core/events.js'
import { store, loadMembers, loadAgents, loadFavorites, loadEnvironments, loadInbox, initStoreEvents } from '../core/store.js'
import { navigate } from '../core/router.js'
import { Spinner } from '../ui/blocks.js'
import { Toasts } from '../ui/toast.js'
import { DialogHost } from '../ui/dialog.js'
import { Shell } from './shell.js'
import { Wall } from './wall.js'
import { Welcome } from './welcome.js'
import { Wizard } from './wizard.js'
import { MemberPage } from './member.js'
import { Settings } from './settings.js'
import { InboxPage } from './inbox.js'
import { EnvListPage, EnvEditPage } from './envs.js'
import { AgentsPage } from './agents.js'
import { RunPage } from './run-detail.js'
import { SessionPage } from './bot-activity.js'

/** 有左栏的页面 */
const IN_SHELL = { wall: Wall, wizard: Wizard, member: MemberPage, settings: Settings, inbox: InboxPage, envs: EnvListPage, env: EnvEditPage, agents: AgentsPage, run: RunPage }
/** 没有左栏的页面 */
const FULL_PAGE = { welcome: Welcome }

export function App() {
  const route = useRoute()
  const [phase, setPhase] = useState('boot')
  const [offline, setOffline] = useState(false)
  const [connected, setConnected] = useState(isConnected())

  useEffect(() => {
    const offAuth = onUnauthorized(() => setPhase((p) => (p === 'login' ? p : 'login')))
    const offConn = onConnection(setConnected)

    ;(async () => {
      try {
        await api.session()
      } catch (err) {
        setOffline(err instanceof ApiError && err.status === 0)
        setPhase('login')
        return
      }
      initStoreEvents()
      await Promise.all([loadMembers(), loadAgents(), loadFavorites(), loadEnvironments(), loadInbox()])
      startEvents()
      setConnected(isConnected())
      // 首次进入且没有 Bot：走欢迎引导
      const r = parseHash()
      if (r.name === 'wall' && store.membersLoaded && !store.members.length && !store.membersError && !sessionStorage.getItem('chorus.skipWelcome')) {
        navigate('/welcome', { replace: true })
      }
      setPhase('ready')
    })()

    return () => {
      offAuth()
      offConn()
    }
  }, [])

  // 换页回到顶部（同一 Bot 内换标签页也算换页）
  useEffect(() => {
    window.scrollTo({ top: 0 })
  }, [route.name, route.params.id, route.params.tab, route.params.session, route.params.runId])

  const logout = async () => {
    try {
      await api.logout()
    } catch {
      // 退出接口失败也要回到登录页：本地会话已经不可信
    }
    setPhase('login')
  }

  let body
  if (phase === 'boot') body = html`<div class="page"><${Spinner} /></div>`
  else if (phase === 'login') body = html`<${Login} offline=${offline} />`
  else {
    // 会话详情挂在 Bot 页的路由下，但整页显示消息
    const isSession = route.name === 'member' && route.params.session
    const Full = FULL_PAGE[route.name]
    if (Full) {
      body = html`<${Fragment}><div class="corner"><button class="btn btn-ghost btn-sm" onClick=${logout}>${t.nav.logout}</button></div><main id="view"><${Full} /></main><//>`
    } else {
      const View = isSession ? SessionPage : IN_SHELL[route.name] || Wall
      const key = route.name === 'member' ? `member:${route.params.id}` : route.name === 'run' ? `run:${route.params.runId}` : route.name
      body = html`<${Fragment}>
        <${Shell} route=${route} onLogout=${logout}>
          <div class="conn-banner" role="status" hidden=${connected}>${t.common.connectionLost}</div>
          <${View} key=${key} route=${route} />
        <//>
      <//>`
    }
  }

  return html`<${Fragment}>${body}<${Toasts} /><${DialogHost} /><//>`
}

/** 未登录页：引导用户从终端打开，或粘贴登录链接 / 令牌 */
function Login({ offline }) {
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [requesting, setRequesting] = useState(false)
  const [requestError, setRequestError] = useState('')

  const requestLogin = async () => {
    setRequesting(true)
    setRequestError('')
    try {
      const response = await fetch('/auth/request', { method: 'POST' })
      if (response.status === 404) {
        setRequestError(t.login.restartRequired)
        setRequesting(false)
        return
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json()
      if (!body.url) throw new Error('missing url')
      location.assign(body.url)
    } catch {
      setRequestError(t.login.requestFailed)
      setRequesting(false)
    }
  }

  const submit = (e) => {
    e.preventDefault()
    const raw = value.trim()
    let token = raw
    try {
      if (/^https?:/i.test(raw)) token = new URL(raw).searchParams.get('token') || ''
    } catch {
      token = ''
    }
    if (!token || !/^[\w.~-]{8,}$/.test(token)) {
      setError(t.login.invalid)
      return
    }
    // 目标固定为本站的换取接口，next 固定为站内根路径，令牌只作为查询参数
    const target = new URL('/auth/exchange', location.origin)
    target.searchParams.set('token', token)
    target.searchParams.set('next', '/')
    if (target.origin === location.origin) location.assign(target)
  }

  return html`<div class="page page-narrow">
    <div class="card card-pad stack" style="margin-top:12vh">
      <div class="row"><img src="/logo.png" alt="" width="28" height="28" /><h1>${offline ? t.login.offline : t.login.title}</h1></div>
      ${offline ? null : html`<p class="muted">${t.login.text}</p>`}
      ${offline ? null : html`<div class="stack-sm">
        <button class="btn btn-primary" type="button" disabled=${requesting} onClick=${requestLogin}>
          ${requesting ? t.login.requesting : t.login.requestButton}
        </button>
        ${requestError ? html`<span class="field-error" role="alert">${requestError}</span>` : null}
      </div>`}
      <details class="fold">
        <summary>${t.login.advancedLabel}</summary>
        <div class="fold-body">
          <form class="stack-sm" onSubmit=${submit}>
            <div class="field">
              <label for="login-token">${t.login.pasteLabel}</label>
              <input
                id="login-token"
                class="input"
                value=${value}
                onInput=${(e) => setValue(e.target.value)}
                placeholder=${t.login.pastePlaceholder}
                autocomplete="off"
                spellcheck="false"
                aria-invalid=${error ? 'true' : undefined}
              />
              ${error ? html`<span class="field-error">${error}</span>` : null}
            </div>
            <div><button class="btn btn-primary" type="submit">${t.login.submit}</button></div>
          </form>
        </div>
      </details>
    </div>
  </div>`
}
