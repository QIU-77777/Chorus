/**
 * 成员墙：成员卡片、状态实时更新、快捷启停、空状态。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html } from '../core/util.js'
import { api } from '../core/api.js'
import { store, subscribe, loadMembers, loadAgents, getAgent, setStatus } from '../core/store.js'
import { deriveStatus, isActive } from '../core/status.js'
import { avatar, memberAvatar, statusPill, stateBlock, errorBlock, toast } from './ui.js'
import { navigate } from '../core/router.js'

class OcbWall extends OcbElement {
  mount() {
    this.state = { busy: new Set() }
    this.own(subscribe(() => this.update()))
    if (!store.membersLoaded) loadMembers()
    if (!store.agentsLoaded) loadAgents()
  }

  render() {
    const head = html`<div class="page-head"><h1>${t.members.title}</h1><a class="btn btn-primary" href="#/new">${t.members.add}</a></div>`
    if (!store.membersLoaded) return html`<div class="page">${head}${stateBlock('loading')}</div>`
    if (store.membersError) return html`<div class="page">${head}${errorBlock(store.membersError, 'reload')}</div>`
    if (!store.members.length) {
      return html`<div class="page">${head}${stateBlock('empty', { icon: '🤝', title: t.members.emptyTitle, text: t.members.emptyText, actions: html`<a class="btn btn-primary" href="#/welcome">${t.members.add}</a>` })}</div>`
    }
    return html`<div class="page">${head}<div class="wall">${store.members.map((m) => this.card(m))}<a class="add-card" href="#/new">＋ ${t.members.add}</a></div></div>`
  }

  card(m) {
    const agent = getAgent(m.agent.registryId)
    const s = deriveStatus(m, m.status, agent)
    const active = isActive(s.key)
    const busy = this.state.busy.has(m.id) || s.key === 'stopping'
    const msg = s.error?.code === 'agent_unmapped' ? t.member.unmappedTip : s.error?.message
    return html`<article class="card member-card" data-id="${m.id}" data-status="${s.key}">
      <div class="row">
        ${memberAvatar(m, { size: 44 })}
        <div class="grow"><a class="name stretch ellipsis" href="#/m/${m.id}" style="display:block;color:inherit">${m.name}</a>
          <div class="sub ellipsis">${agent?.name || m.agent.registryId}</div></div>
      </div>
      <div class="foot">
        <span title="${msg || ''}">${statusPill(s.key, msg)}</span>
        ${s.error?.code === 'agent_unmapped'
          ? html`<a class="btn btn-sm btn-primary" href="#/m/${m.id}/directory" data-testid="pick-agent">${t.member.fix.pickAgent}</a>`
          : html`<button class="btn btn-sm" data-act="toggle" data-id="${m.id}" data-on="${active ? 1 : 0}" ${busy ? 'disabled' : ''} aria-label="${active ? t.members.stop : t.members.start} ${m.name}">${active ? t.members.stop : t.members.start}</button>`}
      </div>
    </article>`
  }

  actions = {
    reload: () => loadMembers(),
    toggle: async (e, el) => {
      e.stopPropagation()
      const id = el.dataset.id
      const on = el.dataset.on === '1'
      this.state.busy.add(id)
      this.update()
      try {
        setStatus(id, on ? await api.stopMember(id) : await api.startMember(id))
      } catch (err) {
        toast(`${on ? t.members.stopFailed : t.members.startFailed}：${err.message}`, 'error')
      } finally {
        this.state.busy.delete(id)
        this.update()
      }
    },
  }
}
define('ocb-wall', OcbWall)
export { navigate }
