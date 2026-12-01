/**
 * 首次引导：自动扫描本机的本地智能体，按「可添加 / 去登录 / 更多」分组；选择后进入成员创建向导。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html } from '../core/util.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, subscribe, loadAgents } from '../core/store.js'
import { stateBlock, errorBlock, spinner } from './ui.js'
import { agentCard, agentIcon, officialLink, openAgentLogin, installBlock, handleCopyCmd } from './agents.js'

class OcbWelcome extends OcbElement {
  mount() {
    this.state = { scanning: false }
    this.own(subscribe(() => this.update()))
    if (!store.agentsLoaded) loadAgents()
  }

  render() {
    if (!store.agentsLoaded) return html`<div class="page page-narrow">${stateBlock('loading')}</div>`
    const head = html`<div class="page-head"><h1>${t.welcome.title}</h1>
      <button class="btn" data-act="rescan" ${this.state.scanning ? 'disabled' : ''}>${this.state.scanning ? spinner() : ''}${this.state.scanning ? t.welcome.scanning : t.welcome.rescan}</button></div>`
    if (store.agentsError) return html`<div class="page page-narrow">${head}${errorBlock(store.agentsError, 'reload')}</div>`
    const by = (g) => store.agents.filter((a) => (a.group || groupOf(a)) === g)
    const ready = by('available')
    const login = by('login')
    const more = by('more')
    return html`<div class="page page-narrow">
      ${head}
      <p class="muted">${t.welcome.pick}</p>
      <div class="group-title">${t.welcome.groupReady}</div>
      ${ready.length
        ? html`<div class="agents">${ready.map((a) => html`<div class="agent-card">${agentIcon(a)}<span class="meta"><span class="t">${a.name}</span><br><span class="d ellipsis">${a.version ? `${t.welcome.version} ${a.version}` : a.description || ''}</span></span><button class="btn btn-primary btn-sm" data-act="pick" data-id="${a.registryId}">${t.welcome.add}</button></div>`)}</div>`
        : stateBlock('empty', { title: t.welcome.noneReady, text: t.welcome.noneReadyText })}
      ${login.length
        ? html`<div class="group-title">${t.welcome.groupLogin}</div>
          <div class="agents">${login.map((a) => html`<div class="agent-card">${agentIcon(a)}<span class="meta"><span class="t">${a.name}</span><br><span class="d ellipsis">${a.description || ''}</span></span><button class="btn btn-sm" data-act="login" data-id="${a.registryId}">${t.welcome.login}</button></div>`)}</div>`
        : ''}
      ${more.length
        ? html`<details class="fold" style="margin-top:22px"><summary>${t.welcome.groupMore} · ${more.length}</summary>
          <div class="fold-body stack">${more.map((a) => html`<div class="stack-sm"><div class="row">${agentIcon(a)}<div class="grow"><div class="t">${a.name}</div><div class="agent-desc"><span class="muted ellipsis" title="${a.description || ''}">${a.description || ''}</span>${officialLink(a, 'agent-link')}</div></div></div>${installBlock(a)}</div>`)}</div></details>`
        : ''}
    </div>`
  }

  actions = {
    reload: () => loadAgents(),
    pick: (_e, el) => navigate(`/new?agent=${encodeURIComponent(el.dataset.id)}`),
    login: async (_e, el) => {
      const a = store.agents.find((x) => x.registryId === el.dataset.id)
      if (a) await openAgentLogin(a)
      loadAgents()
    },
    'copy-cmd': (_e, el) => handleCopyCmd(el),
    rescan: async () => {
      this.setState({ scanning: true })
      try {
        await api.scanAgents()
      } catch {}
      // 扫描结果经 SSE agents.updated 推送；兜底再主动拉一次
      setTimeout(async () => {
        await loadAgents()
        this.setState({ scanning: false })
      }, 1500)
    },
  }
}
define('ocb-welcome', OcbWelcome)

function groupOf(a) {
  if (a.state === 'ready') return 'available'
  if (a.state === 'needs_login') return 'login'
  return 'more'
}
