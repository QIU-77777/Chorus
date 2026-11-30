/**
 * 成员创建向导：飞书身份 → 本地智能体 → GitHub 身份 → 工具账号 → 确认并启动。
 *
 * 各步骤的面板只创建一次并用 hidden 切换显示：面板里有进行中的扫码、创建 App 等流程，
 * 销毁重建会丢失进度。向导自身因此不走基类的整体重渲染，改为 paint() 局部刷新侧栏与底栏。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, setHtml, pathBase } from '../core/util.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, subscribe, loadMembers, loadAgents, getAgent } from '../core/store.js'
import { stateBlock, confirmDialog, toast, avatar } from './ui.js'
import { agentCard } from './agents.js'
import './feishu-setup.js'
import './github-setup.js'
import './tool-accounts.js'
import './dirs.js'

const STEPS = ['feishu', 'agent', 'github', 'tools', 'confirm']

/** 第二步：选择本地智能体、模型、工作目录 */
class OcbAgentStep extends OcbElement {
  mount() {
    this.state = { registryId: this.initialId || null, models: null, model: '', cwd: '' }
    this.own(subscribe(() => this.update()))
    if (!store.agentsLoaded) loadAgents()
    if (this.state.registryId) this.loadModels()
  }
  ready() {
    return store.agents.filter((a) => a.state === 'ready')
  }
  async loadModels() {
    const id = this.state.registryId
    this.setState({ models: null, model: '' })
    try {
      const r = await api.agentModels(id)
      if (this.state.registryId !== id) return
      this.setState({ models: r.models || [], model: '' })
    } catch {
      if (this.state.registryId === id) this.setState({ models: [] })
    }
  }
  emit() {
    const { registryId, model, cwd } = this.state
    this.dispatchEvent(new CustomEvent('agent-change', { detail: { registryId, model: model || null, cwd }, bubbles: true }))
  }
  render() {
    if (!store.agentsLoaded) return stateBlock('loading')
    const list = this.ready()
    if (!list.length) return stateBlock('empty', { title: t.agent.none, text: t.agent.noneText, actions: html`<a class="btn" href="#/welcome">${t.agent.goWelcome}</a>` })
    if (!this.state.registryId) {
      this.state.registryId = list[0].registryId
      this.loadModels()
      queueMicrotask(() => this.emit())
    }
    const { registryId, models, model } = this.state
    return html`<div class="stack">
      <div class="stack-sm"><span class="label">${t.agent.pick}</span>
        <div class="agents">${list.map((a) => agentCard(a, { act: 'agent', selected: a.registryId === registryId }))}</div></div>
      <div class="field"><label for="as-model">${t.agent.model}</label>
        <select id="as-model" class="input" data-bind="model" data-rerender ${models == null ? 'disabled' : ''}>
          <option value="">${models == null ? t.agent.modelLoading : t.agent.modelDefault}</option>
          ${(models || []).map((m) => html`<option value="${m.id}" ${m.id === model ? 'selected' : ''}>${m.name || m.id}</option>`)}
        </select></div>
      <div class="field"><span class="label">${t.agent.dir}<ocb-hint text="${t.agent.dirHint}"></ocb-hint></span><ocb-dir-field value="${this.state.cwd}"></ocb-dir-field></div>
    </div>`
  }
  onBind() {
    this.emit()
  }
  actions = {
    agent: (_e, el) => {
      if (this.state.registryId === el.dataset.id) return
      this.state.registryId = el.dataset.id
      this.loadModels()
      this.emit()
    },
  }
  connectedCallback() {
    super.connectedCallback()
    this.addEventListener('dir-change', (e) => {
      this.state.cwd = e.detail
      this.emit()
    })
  }
}
define('ocb-agent-step', OcbAgentStep)

class OcbWizard extends OcbElement {
  mount() {
    const q = this.route?.query || {}
    this.w = { step: 0, feishu: null, agent: { registryId: q.agent || null, model: null, cwd: '' }, github: { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }, tools: [], name: '', nameTouched: false, creating: false, error: null, visited: new Set([0]) }
  }

  render() {
    return html`<div class="page">
      <div class="page-head"><h1>${t.wizard.title}</h1><button class="btn btn-ghost" data-act="leave">${t.wizard.leave}</button></div>
      <div class="wizard">
        <ol class="stepper" aria-label="${t.wizard.title}"></ol>
        <div class="wizard-main card">
          <div class="wizard-body">
            <h2 id="wz-title"></h2>
            <div id="wz-panes"></div>
            <div id="wz-error"></div>
          </div>
          <div class="wizard-foot"></div>
        </div>
      </div>
    </div>`
  }

  update() {
    this.paint()
  }

  afterRender() {
    if (this.panes) return
    const host = this.querySelector('#wz-panes')
    const q = this.route?.query || {}
    this.panes = {}
    const feishu = document.createElement('ocb-feishu-setup')
    const agent = document.createElement('ocb-agent-step')
    agent.initialId = q.agent || null
    const github = document.createElement('ocb-github-setup')
    const tools = document.createElement('ocb-tool-accounts')
    tools.hideTitle = true
    const confirm = document.createElement('div')
    confirm.id = 'wz-confirm'
    this.panes = { feishu, agent, github, tools, confirm }
    for (const [k, el] of Object.entries(this.panes)) {
      el.hidden = k !== STEPS[this.w.step]
      el.dataset.pane = k
      host.append(el)
    }
    feishu.addEventListener('feishu-result', (e) => {
      this.w.feishu = e.detail
      if (!this.w.nameTouched) this.w.name = e.detail?.botName || ''
      this.paint()
    })
    agent.addEventListener('agent-change', (e) => {
      this.w.agent = e.detail
      this.paint()
    })
    github.addEventListener('github-change', (e) => {
      this.w.github = e.detail
      this.paint()
    })
    tools.addEventListener('tools-change', (e) => {
      this.w.tools = e.detail
      this.paint()
    })
    this.paint()
  }

  canNext() {
    const w = this.w
    switch (STEPS[w.step]) {
      case 'feishu': return !!w.feishu
      case 'agent': return !!(w.agent.registryId && w.agent.cwd)
      case 'github': return w.github != null
      default: return true
    }
  }

  paint() {
    if (!this.panes) return
    const w = this.w
    const key = STEPS[w.step]
    for (const [k, el] of Object.entries(this.panes)) el.hidden = k !== key
    this.querySelector('#wz-title').textContent = t.wizard.steps[key]
    setHtml(
      this.querySelector('.stepper'),
      STEPS.map((k, i) => html`<li ${i === w.step ? 'aria-current="step"' : ''} class="${i < w.step ? 'done' : ''}" data-step="${k}"><span class="n">${i < w.step ? '✓' : i + 1}</span>${t.wizard.steps[k]}</li>`).map(String).join(''),
    )
    if (key === 'confirm') setHtml(this.panes.confirm, this.confirmView())
    const err = this.querySelector('#wz-error')
    setHtml(err, w.error ? html`<div class="banner banner-error" role="alert">${w.error}</div>` : '')
    const optional = key === 'github' || key === 'tools'
    const empty = key === 'github' ? w.github?.mode === 'off' : key === 'tools' ? !w.tools.length : false
    const foot = key === 'confirm'
      ? html`<button class="btn" data-act="prev">${t.common.back}</button><span class="grow"></span><button class="btn btn-primary" data-act="create" data-testid="wizard-create" ${w.creating || !w.name.trim() ? 'disabled' : ''}>${w.creating ? t.wizard.creating : t.wizard.create}</button>`
      : html`${w.step > 0 ? html`<button class="btn" data-act="prev">${t.common.back}</button>` : ''}<span class="grow"></span>${optional ? html`<span class="muted">${t.wizard.optional}</span>` : ''}<button class="btn btn-primary" data-act="next" data-testid="wizard-next" ${this.canNext() ? '' : 'disabled'}>${optional && empty ? t.common.skip : t.common.next}</button>`
    setHtml(this.querySelector('.wizard-foot'), foot)
  }

  confirmView() {
    const w = this.w
    const agent = getAgent(w.agent.registryId)
    const gh = w.github
    const ghText = gh.mode === 'app' ? `${t.github.modeApp} · ${gh.app?.botLogin || gh.app?.appId}` : gh.mode === 'pat' ? `${t.github.modePat}${gh.pat?.login ? ` · ${gh.pat.login}` : ''}` : t.github.noneChosen
    const row = (k, v) => html`<div class="summary-row"><span class="k">${k}</span><span class="grow ellipsis">${v}</span></div>`
    return html`<div class="stack">
      <div class="field"><label for="wz-name">${t.wizard.name}</label><input id="wz-name" class="input" data-bind="name" value="${w.name}" placeholder="${t.wizard.namePlaceholder}" maxlength="40" autocomplete="off"></div>
      <div class="summary">
        ${row(t.wizard.summary.feishu, html`<span class="row">${avatar(w.feishu?.botName || '?', { size: 24 })}${w.feishu?.botName || w.feishu?.appId}</span>`)}
        ${row(t.wizard.summary.agent, agent?.name || w.agent.registryId)}
        ${row(t.wizard.summary.model, w.agent.model || t.agent.modelDefault)}
        ${row(t.wizard.summary.dir, html`<span class="mono" title="${w.agent.cwd}">${pathBase(w.agent.cwd)}</span>`)}
        ${row(t.wizard.summary.github, ghText)}
        ${row(t.wizard.summary.tools, w.tools.length ? w.tools.map((x) => x.name).join('、') : t.common.none)}
      </div>
    </div>`
  }

  onBind(path, v) {
    if (path === 'name') {
      this.w.name = v
      this.w.nameTouched = true
      // 只更新按钮可用状态，不重绘确认页，避免输入框丢失焦点
      const b = this.querySelector('[data-act="create"]')
      if (b) b.disabled = this.w.creating || !v.trim()
    }
  }

  go(step) {
    this.w.step = Math.max(0, Math.min(STEPS.length - 1, step))
    this.w.error = null
    this.paint()
  }

  async create() {
    const w = this.w
    w.creating = true
    w.error = null
    this.paint()
    const feishu = { appId: w.feishu.appId, domain: w.feishu.domain || 'feishu', appSecretRef: w.feishu.appSecretRef, botOpenId: w.feishu.botOpenId || null, botName: w.feishu.botName || null, ownerOpenId: w.feishu.ownerOpenId || null }
    const body = { name: w.name.trim(), agent: { registryId: w.agent.registryId, model: w.agent.model, cwd: w.agent.cwd }, feishu, github: w.github, toolAccounts: w.tools, start: true }
    try {
      const m = await api.createMember(body)
      await loadMembers()
      sessionStorage.setItem('ocb.skipWelcome', '1')
      navigate(`/m/${encodeURIComponent(m.id)}/chats`)
    } catch (err) {
      w.creating = false
      w.error = err.code === 'secret_ref_expired' ? t.wizard.expired : `${t.wizard.createFailed}：${err.message}`
      this.paint()
    }
  }

  actions = {
    prev: () => this.go(this.w.step - 1),
    next: () => this.canNext() && this.go(this.w.step + 1),
    create: () => this.create(),
    leave: async () => {
      if (this.w.feishu && !(await confirmDialog({ title: t.wizard.leave, text: t.wizard.leaveConfirm, okText: t.wizard.leave, danger: true }))) return
      navigate(store.members.length ? '/' : '/welcome')
    },
  }
}
define('ocb-wizard', OcbWizard)
export { toast }
