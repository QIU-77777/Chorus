/**
 * 成员详情：头部（名称、状态、启停、删除）+ 标签页（身份、工作目录、权限、加入群聊、会话、日志）。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, setHtml } from '../core/util.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, subscribe, loadMembers, loadAgents, getMember, getAgent, setStatus, refreshMember } from '../core/store.js'
import { deriveStatus, isActive } from '../core/status.js'
import { avatar, memberAvatar, statusPill, stateBlock, toast, confirmDialog, showDialog, closeDialog } from './ui.js'
import { openAgentLogin } from './agents.js'
import './member-panels.js'

const TABS = ['identity', 'directory', 'access', 'chats', 'sessions', 'logs']
const PANEL = { identity: 'ocb-member-identity', directory: 'ocb-member-directory', access: 'ocb-member-access', chats: 'ocb-member-chats', sessions: 'ocb-member-sessions', logs: 'ocb-member-logs' }

class OcbMember extends OcbElement {
  mount() {
    this.state = { busy: false, restart: false, missing: false }
    this.own(subscribe(() => this.paintHead()))
    this.addEventListener('member-changed', (e) => {
      if (e.detail?.restartRequired || e.target.localName === 'ocb-tool-accounts') this.setState({ restart: true })
    })
    this.init()
  }

  get id() {
    return this.route.params.id
  }
  get tab() {
    return TABS.includes(this.route.params.tab) ? this.route.params.tab : 'identity'
  }

  async init() {
    if (!store.membersLoaded) await loadMembers()
    if (!store.agentsLoaded) loadAgents()
    if (!getMember(this.id)) await refreshMember(this.id)
    this.setState({ missing: !getMember(this.id) })
  }

  onRouteChange() {
    this.paintTabs()
  }

  render() {
    if (!store.membersLoaded) return stateBlock('loading')
    if (this.state.missing || (!getMember(this.id) && store.membersLoaded && this.state.missing !== undefined && this._inited)) {
      return html`<div class="page">${stateBlock('empty', { title: t.member.notFound, actions: html`<a class="btn" href="#/">${t.member.back}</a>` })}</div>`
    }
    const m = getMember(this.id)
    if (!m) return html`<div class="page">${stateBlock('loading')}</div>`
    this._inited = true
    return html`<div class="page">
      <p style="margin-bottom:12px"><a href="#/">← ${t.member.back}</a></p>
      <div class="member-head" data-slot="head"></div>
      <div class="banner banner-warn" data-slot="restart" ${this.state.restart ? '' : 'hidden'} style="margin-bottom:16px"><span class="grow">${t.member.restartNeeded}</span><button class="btn btn-sm" data-act="restart">${t.member.restartNow}</button></div>
      <nav class="tabs" aria-label="${m.name}">${TABS.map((k) => html`<a href="#/m/${encodeURIComponent(m.id)}/${k}" data-tab="${k}">${t.member.tabs[k]}</a>`)}</nav>
      <div data-slot="panel"></div>
    </div>`
  }

  afterRender() {
    this.paintHead()
    this.paintTabs()
  }

  paintHead() {
    const slot = this.querySelector('[data-slot="head"]')
    const m = getMember(this.id)
    if (!slot || !m) return
    const agent = getAgent(m.agent.registryId)
    const s = deriveStatus(m, m.status, agent)
    const active = isActive(s.key)
    const busy = this.state.busy || s.key === 'stopping'
    const unmapped = s.error?.code === 'agent_unmapped'
    const msg = unmapped ? t.member.unmappedTip : s.error?.message
    // 需要用户处理的状态：给出直达修复位置的按钮（契约 §5.3 的「去处」）
    const fixLabel = unmapped ? t.member.fix.pickAgent : s.fix ? t.member.fix[s.fix] : ''
    const fix = !s.fix || !fixLabel ? '' : s.fix === 'login'
      ? html`<button class="btn btn-sm" data-act="login" style="margin-top:6px">${fixLabel}</button>`
      : html`<a class="btn btn-sm" href="#/m/${encodeURIComponent(m.id)}/${s.fix}" data-testid="member-fix" style="margin-top:6px">${fixLabel}</a>`
    const tpl = html`${memberAvatar(m, { size: 56 })}
      <div class="title"><h1>${m.name} ${statusPill(s.key, msg)}</h1><div class="muted">${agent?.name || m.agent.registryId}</div>
        ${msg && (s.key === 'error' || s.key === 'needsLogin' || s.key === 'needsConfig') ? html`<div class="field-error" data-testid="member-error" style="margin-top:4px">${msg}</div>` : ''}${fix ? html`<div>${fix}</div>` : ''}</div>
      <div class="row">
        <button class="btn" data-act="toggle" data-testid="member-toggle" ${busy ? 'disabled' : ''}>${active ? t.members.stop : t.members.start}</button>
        ${active ? html`<button class="btn" data-act="restart" ${busy ? 'disabled' : ''}>${t.members.restart}</button>` : ''}
        <button class="btn btn-ghost" data-act="rename">${t.member.rename}</button>
        <button class="btn btn-ghost" style="color:var(--danger)" data-act="delete" data-testid="member-delete">${t.member.delete}</button>
      </div>`
    setHtml(slot, tpl)
  }

  paintTabs() {
    const tab = this.tab
    for (const a of this.querySelectorAll('[data-tab]')) {
      if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page')
      else a.removeAttribute('aria-current')
    }
    const slot = this.querySelector('[data-slot="panel"]')
    if (!slot || !getMember(this.id)) return
    if (slot.firstElementChild?.dataset.tab === tab) return
    const el = document.createElement(PANEL[tab])
    el.memberId = this.id
    el.dataset.tab = tab
    slot.replaceChildren(el)
  }

  actions = {
    login: async () => {
      const m = getMember(this.id)
      const agent = getAgent(m.agent.registryId)
      if (agent) await openAgentLogin(agent)
      loadAgents()
    },
    toggle: async () => {
      const m = getMember(this.id)
      const on = isActive(deriveStatus(m, m.status, getAgent(m.agent.registryId)).key)
      this.setState({ busy: true })
      try {
        setStatus(this.id, on ? await api.stopMember(this.id) : await api.startMember(this.id))
        if (on) this.state.restart = false
      } catch (err) {
        toast(`${on ? t.members.stopFailed : t.members.startFailed}：${err.message}`, 'error')
      }
      this.setState({ busy: false })
      this.paintHead()
    },
    restart: async () => {
      this.setState({ busy: true })
      try {
        setStatus(this.id, await api.restartMember(this.id))
        this.state.restart = false
      } catch (err) {
        toast(`${t.members.startFailed}：${err.message}`, 'error')
      }
      this.setState({ busy: false })
    },
    rename: async () => {
      const m = getMember(this.id)
      const box = document.createElement('form')
      const input = document.createElement('input')
      input.className = 'input'
      input.value = m.name
      input.maxLength = 40
      input.setAttribute('aria-label', t.wizard.name)
      const actions = document.createElement('div')
      actions.className = 'dlg-actions'
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.className = 'btn'
      cancel.textContent = t.common.cancel
      const ok = document.createElement('button')
      ok.className = 'btn btn-primary'
      ok.textContent = t.common.save
      actions.append(cancel, ok)
      box.append(input, actions)
      const d = showDialog({ title: t.member.rename, content: box })
      cancel.addEventListener('click', () => d.close())
      box.addEventListener('submit', (e) => {
        e.preventDefault()
        d.close(input.value.trim())
      })
      const name = await d.result
      if (name && name !== m.name) {
        try {
          await api.patchMember(this.id, { name })
          await refreshMember(this.id)
          toast(t.member.saved, 'ok')
        } catch (err) {
          toast(err.message, 'error')
        }
      }
    },
    delete: async () => {
      const m = getMember(this.id)
      if (!(await confirmDialog({ title: `${t.member.delete} · ${m.name}`, text: t.member.deleteConfirm, okText: t.member.delete, danger: true }))) return
      try {
        await api.deleteMember(this.id)
        await loadMembers()
        toast(t.member.deleteOk, 'ok')
        navigate('/')
      } catch (err) {
        toast(err.message, 'error')
      }
    },
  }
}
define('ocb-member', OcbMember)
export { closeDialog }
