/**
 * 智体墙：成员卡片、状态实时更新、快捷启停、空状态。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, loadMembers, loadAgents, getAgent, setStatus } from '../core/store.js'
import { deriveStatus, isActive } from '../core/status.js'
import { MemberAvatar, StatusPill, StateBlock, ErrorBlock } from '../ui/blocks.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'

/** 卡片上会显示的全部字段：这些变了才重绘，SSE 推送状态以外的事件不会抖动列表 */
const wallSig = () => {
  if (!store.membersLoaded) return 'loading'
  if (store.membersError) return `error:${store.membersError.message || store.membersError.code || ''}`
  return JSON.stringify(
    store.members.map((m) => [m.id, m.name, m.agent?.registryId, m.status?.state, m.status?.feishu?.connected, m.status?.error?.code, m.status?.error?.message]),
  )
}

export function Wall() {
  useStore(wallSig)
  const [busy, setBusy] = useState([])

  useEffect(() => {
    if (!store.membersLoaded) loadMembers()
    if (!store.agentsLoaded) loadAgents()
  }, [])

  const toggle = async (member) => {
    const agent = getAgent(member.agent.registryId)
    const active = isActive(deriveStatus(member, member.status, agent).key)
    setBusy((b) => [...b, member.id])
    try {
      setStatus(member.id, active ? await api.stopMember(member.id) : await api.startMember(member.id))
    } catch (err) {
      toast(`${active ? t.members.stopFailed : t.members.startFailed}：${err.message}`, 'error')
    } finally {
      setBusy((b) => b.filter((x) => x !== member.id))
    }
  }

  const head = html`<div class="page-head"><h1>${t.members.title}</h1><a class="btn btn-primary" href="#/new">${t.members.add}</a></div>`

  if (!store.membersLoaded) return html`<div class="page">${head}<${StateBlock} kind="loading" /></div>`
  if (store.membersError) return html`<div class="page">${head}<${ErrorBlock} error=${store.membersError} onRetry=${() => loadMembers()} /></div>`
  if (!store.members.length) {
    return html`<div class="page">
      ${head}<${StateBlock}
        kind="empty"
        icon="🤝"
        title=${t.members.emptyTitle}
        text=${t.members.emptyText}
        actions=${html`<a class="btn btn-primary" href="#/welcome">${t.members.add}</a>`}
      />
    </div>`
  }

  return html`<div class="page">
    ${head}
    <div class="wall">
      ${store.members.map((m) => html`<${MemberCard} key=${m.id} member=${m} busy=${busy.includes(m.id)} onToggle=${toggle} />`)}
      <a class="add-card" href="#/new">＋ ${t.members.add}</a>
    </div>
  </div>`
}

function MemberCard({ member: m, busy, onToggle }) {
  const agent = getAgent(m.agent.registryId)
  const s = deriveStatus(m, m.status, agent)
  const active = isActive(s.key)
  const working = busy || s.key === 'stopping'
  const msg = s.error?.code === 'agent_unmapped' ? t.member.unmappedTip : s.error?.message
  return html`<article class="card member-card" data-id=${m.id} data-status=${s.key}>
    <div class="row">
      <${MemberAvatar} member=${m} size=${44} />
      <div class="grow">
        <a class="name stretch ellipsis" href=${`#/m/${m.id}`} style="display:block;color:inherit">${m.name}</a>
        <div class="sub ellipsis">${agent?.name || m.agent.registryId}</div>
      </div>
    </div>
    <div class="foot">
      <span title=${msg || undefined}><${StatusPill} status=${s.key} title=${msg} /></span>
      ${s.error?.code === 'agent_unmapped'
        ? html`<a class="btn btn-sm btn-primary" href=${`#/m/${m.id}/directory`} data-testid="pick-agent">${t.member.fix.pickAgent}</a>`
        : html`<button
            class="btn btn-sm"
            onClick=${() => onToggle(m)}
            data-on=${active ? 1 : 0}
            disabled=${working}
            aria-label=${`${active ? t.members.stop : t.members.start} ${m.name}`}
          >
            ${active ? t.members.stop : t.members.start}
          </button>`}
    </div>
  </article>`
}
