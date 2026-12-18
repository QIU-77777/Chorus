/**
 * Bot 列表（#/）：按创建顺序排列，状态变化不重排。
 * 每个 Bot 一行：头像、名称与职责、一行活动摘要、本地智能体与模型、状态、启停。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, loadMembers, loadAgents, getAgent, setStatus } from '../core/store.js'
import { botStatus, isActive } from '../core/status.js'
import { BotAvatar, StatusPill, StateBlock, ErrorBlock } from '../ui/blocks.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { botHref } from '../core/router.js'
import { activityLine, activityOf, harnessLine, loadActivity, subscribeActivity } from '../core/activity.js'

const listSig = () =>
  JSON.stringify([
    store.membersLoaded,
    store.membersError?.message || null,
    store.agents.length,
    store.members.map((m) => [m.id, m.name, m.avatar, m.agent?.registryId, m.agent?.model, m.agent?.role, m.status?.state, m.status?.error?.code, m.lastRun?.at, m.activeRuns, m.pendingApprovals]),
  ])

export function Wall() {
  useStore(listSig)
  const [, setTick] = useState(0)
  const [busy, setBusy] = useState([])

  useEffect(() => {
    if (!store.membersLoaded) loadMembers()
    if (!store.agentsLoaded) loadAgents()
    return subscribeActivity(() => setTick((n) => n + 1))
  }, [])

  useEffect(() => {
    for (const m of store.members) loadActivity(m.id)
  }, [store.members.map((m) => m.id).join(',')])

  const toggle = async (member) => {
    const agent = getAgent(member.agent?.registryId)
    const active = isActive(botStatus(member, member.status, agent).key)
    setBusy((b) => [...b, member.id])
    try {
      setStatus(member.id, active ? await api.stopMember(member.id) : await api.startMember(member.id))
    } catch (err) {
      toast(`${active ? t.bots.stopFailed : t.bots.startFailed}：${err.message}`, 'error')
    } finally {
      setBusy((b) => b.filter((x) => x !== member.id))
    }
  }

  const head = html`<div class="page-head">
    <h1>${t.bots.title}</h1>
    <a class="btn btn-primary" href="#/new" data-testid="new-bot">${t.bots.add}</a>
  </div>`

  if (!store.membersLoaded) return html`<div class="page">${head}<${StateBlock} kind="loading" /></div>`
  if (store.membersError) return html`<div class="page">${head}<${ErrorBlock} error=${store.membersError} onRetry=${() => loadMembers()} /></div>`
  if (!store.members.length) {
    return html`<div class="page">
      ${head}<${StateBlock}
        kind="empty"
        icon="🤝"
        title=${t.bots.emptyTitle}
        text=${t.bots.emptyText}
        actions=${html`<a class="btn btn-primary" href="#/new">${t.bots.add}</a>`}
      />
    </div>`
  }

  return html`<div class="page">
    ${head}
    <div class="list bot-rows" data-testid="bot-rows">
      ${store.members.map((m) => html`<${BotRow} key=${m.id} member=${m} busy=${busy.includes(m.id)} onToggle=${toggle} />`)}
    </div>
  </div>`
}

function BotRow({ member: m, busy, onToggle }) {
  const agent = getAgent(m.agent?.registryId)
  const s = botStatus(m, m.status, agent)
  const active = isActive(s.key)
  const line = activityLine(m, activityOf(m.id))
  return html`<div class="bot-row" data-id=${m.id} data-status=${s.key}>
    <${BotAvatar} member=${m} agent=${agent} size=${40} />
    <div class="bot-row-main">
      <a class="bot-row-name" href=${botHref(m.id)}>${m.name}</a>
      ${m.agent?.role ? html`<span class="tag">${m.agent.role}</span>` : null}
    </div>
    <span class="bot-row-harness muted ellipsis">${harnessLine(m, agent)}</span>
    <span class="bot-row-fill" aria-hidden="true"></span>
    <span class="bot-row-activity ellipsis" title=${line}>${line}</span>
    <${StatusPill} status=${s.key} title=${s.error?.message} />
    <button class="btn btn-sm" onClick=${() => onToggle(m)} disabled=${busy} aria-label=${`${active ? t.bots.stop : t.bots.start} ${m.name}`}>
      ${active ? t.bots.stop : t.bots.start}
    </button>
  </div>`
}
