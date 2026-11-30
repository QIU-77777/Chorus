/**
 * 应用外壳：认证检查、顶栏、路由到各视图、连接状态条。
 * 视图元素由外壳按路由命令式替换，外壳自身只在认证阶段变化时重新渲染，避免打断视图里的输入。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, setHtml } from '../core/util.js'
import { api, ApiError, onUnauthorized, isMock } from '../core/api.js'
import { parseHash, navigate, onRoute } from '../core/router.js'
import { startEvents, onConnection, isConnected } from '../core/events.js'
import { store, loadMembers, loadAgents, loadFavorites, initStoreEvents } from '../core/store.js'
import { spinner } from './ui.js'

const VIEWS = { wall: 'ocb-wall', welcome: 'ocb-welcome', wizard: 'ocb-wizard', member: 'ocb-member', settings: 'ocb-settings' }

class OcbApp extends OcbElement {
  mount() {
    this.state = { phase: 'boot', offline: false }
    this.own(onUnauthorized(() => this.state.phase !== 'login' && this.setState({ phase: 'login' })))
    this.own(onRoute((r) => this.showRoute(r)))
    this.own(
      onConnection((ok) => {
        const b = this.querySelector('.conn-banner')
        if (b) b.hidden = ok
      }),
    )
    this.boot()
  }

  async boot() {
    try {
      await api.session()
    } catch (err) {
      this.setState({ phase: 'login', offline: err instanceof ApiError && err.status === 0 })
      return
    }
    initStoreEvents()
    await Promise.all([loadMembers(), loadAgents(), loadFavorites()])
    startEvents()
    // 首次进入且没有成员：走欢迎引导
    const r = parseHash()
    if (r.name === 'wall' && store.membersLoaded && !store.members.length && !store.membersError && !sessionStorage.getItem('ocb.skipWelcome')) {
      navigate('/welcome', { replace: true })
    }
    this.setState({ phase: 'ready' })
  }

  render() {
    const { phase, offline } = this.state
    if (phase === 'boot') return html`<div class="page">${spinner()}</div>`
    if (phase === 'login') return html`<ocb-login ${offline ? html`offline` : ''}></ocb-login>`
    return html`
      <header class="topbar">
        <a class="brand" href="#/"><img src="/favicon.svg" alt="" width="24" height="24">${t.brand}</a>
        <nav class="topnav" aria-label="主导航">
          <a href="#/" data-nav="wall">${t.nav.members}</a>
          <a href="#/settings" data-nav="settings">${t.nav.settings}</a>
        </nav>
        ${isMock ? html`<span class="tag">模拟数据</span>` : ''}
        <button class="btn btn-ghost btn-sm" data-act="logout">${t.nav.logout}</button>
      </header>
      <div class="conn-banner" role="status" ${isConnected() ? 'hidden' : ''}>${t.common.connectionLost}</div>
      <main id="view"></main>`
  }

  afterRender() {
    if (this.state.phase === 'ready') this.showRoute(parseHash())
  }

  showRoute(route) {
    if (this.state.phase !== 'ready') return
    const host = this.querySelector('#view')
    if (!host) return
    const tag = VIEWS[route.name] || 'ocb-wall'
    const key = `${tag}|${route.params.id || ''}`
    const cur = host.firstElementChild
    // 同一成员内切换标签页只更新参数，不销毁视图
    if (cur && cur.localName === tag && cur.dataset.key === key) {
      cur.route = route
      cur.onRouteChange?.(route)
    } else {
      const el = document.createElement(tag)
      el.dataset.key = key
      el.route = route
      host.replaceChildren(el)
    }
    const nav = route.name === 'settings' ? 'settings' : 'wall'
    for (const a of this.querySelectorAll('[data-nav]')) {
      if (a.dataset.nav === nav) a.setAttribute('aria-current', 'page')
      else a.removeAttribute('aria-current')
    }
    window.scrollTo({ top: 0 })
  }

  actions = {
    logout: async () => {
      try {
        await api.logout()
      } catch {}
      this.setState({ phase: 'login' })
    },
  }
}
define('ocb-app', OcbApp)

/** 未登录页：引导用户从终端打开，或粘贴登录链接 / 令牌 */
class OcbLogin extends OcbElement {
  mount() {
    this.state = { value: '', error: '' }
  }
  render() {
    const offline = this.hasAttribute('offline')
    return html`<div class="page page-narrow">
      <div class="card card-pad stack" style="margin-top:12vh">
        <div class="row"><img src="/favicon.svg" alt="" width="28" height="28"><h1>${offline ? t.login.offline : t.login.title}</h1></div>
        ${offline ? '' : html`<p class="muted">${t.login.text}</p>`}
        <form class="stack-sm" data-submit="submit">
          <div class="field">
            <label for="login-token">${t.login.pasteLabel}</label>
            <input id="login-token" class="input" data-bind="value" placeholder="${t.login.pastePlaceholder}" autocomplete="off" spellcheck="false" ${this.state.error ? 'aria-invalid="true"' : ''}>
            ${this.state.error ? html`<span class="field-error">${this.state.error}</span>` : ''}
          </div>
          <div><button class="btn btn-primary" type="submit">${t.login.submit}</button></div>
        </form>
      </div>
    </div>`
  }
  actions = {
    submit: () => {
      const raw = this.state.value.trim()
      let token = raw
      try {
        if (/^https?:/i.test(raw)) token = new URL(raw).searchParams.get('token') || ''
      } catch {
        token = ''
      }
      if (!token || !/^[\w.~-]{8,}$/.test(token)) {
        this.setState({ error: t.login.invalid })
        return
      }
      // 目标固定为本站的换取接口，next 固定为站内根路径，令牌只作为查询参数
      const target = new URL('/auth/exchange', location.origin)
      target.searchParams.set('token', token)
      target.searchParams.set('next', '/')
      if (target.origin === location.origin) location.assign(target)
    },
  }
}
define('ocb-login', OcbLogin)
export { setHtml }
