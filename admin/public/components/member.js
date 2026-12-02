/**
 * 成员详情：头部（名称、状态、启停、删除）+ 标签页（身份、工作目录、权限、加入群聊、会话、日志）。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, loadMembers, loadAgents, getMember, getAgent, setStatus, refreshMember } from '../core/store.js'
import { deriveStatus, isActive } from '../core/status.js'
import { MemberAvatar, StatusPill, StateBlock } from '../ui/blocks.js'
import { toast } from '../ui/toast.js'
import { confirmDialog, showDialog, useDialogClose } from '../ui/dialog.js'
import { useStore } from '../core/hooks.js'
import { openAgentLogin } from './agents.js'
import { IdentityPanel, DirPanel, AccessPanel, ChatsPanel, SessionsPanel, LogsPanel } from './member-panels.js'

const TABS = ['identity', 'directory', 'access', 'chats', 'sessions', 'logs']
const PANELS = { identity: IdentityPanel, directory: DirPanel, access: AccessPanel, chats: ChatsPanel, sessions: SessionsPanel, logs: LogsPanel }

/** 头部会显示的全部字段 */
const headSig = (id) => {
  const m = getMember(id)
  const agent = getAgent(m?.agent?.registryId)
  const s = deriveStatus(m, m?.status, agent)
  return JSON.stringify([m?.name, m?.agent?.registryId, s.key, s.fix, s.error?.code, s.error?.message, agent?.name, store.membersLoaded])
}

export function MemberPage({ route }) {
  const id = route.params.id
  const tab = TABS.includes(route.params.tab) ? route.params.tab : 'identity'
  useStore(() => headSig(id))
  const [loaded, setLoaded] = useState(false)
  const [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [restart, setRestart] = useState(false)

  useEffect(() => {
    let alive = true
    ;(async () => {
      if (!store.membersLoaded) await loadMembers()
      if (!store.agentsLoaded) loadAgents()
      if (!getMember(id)) await refreshMember(id)
      if (!alive) return
      setMissing(!getMember(id))
      setLoaded(true)
    })()
    return () => {
      alive = false
    }
  }, [id])

  const onChanged = (detail) => {
    if (detail?.restartRequired) setRestart(true)
  }

  const toggle = async () => {
    const m = getMember(id)
    const on = isActive(deriveStatus(m, m.status, getAgent(m.agent.registryId)).key)
    setBusy(true)
    try {
      setStatus(id, on ? await api.stopMember(id) : await api.startMember(id))
      if (on) setRestart(false)
    } catch (err) {
      toast(`${on ? t.members.stopFailed : t.members.startFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const restartNow = async () => {
    setBusy(true)
    try {
      setStatus(id, await api.restartMember(id))
      setRestart(false)
    } catch (err) {
      toast(`${t.members.startFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const login = async () => {
    const m = getMember(id)
    const agent = getAgent(m.agent.registryId)
    if (agent) await openAgentLogin(agent)
    loadAgents()
  }

  const rename = async () => {
    const m = getMember(id)
    const name = await showDialog({ title: t.member.rename, content: html`<${RenameForm} name=${m.name} />` }).result
    if (name && name !== m.name) {
      try {
        await api.patchMember(id, { name })
        await refreshMember(id)
        toast(t.member.saved, 'ok')
      } catch (err) {
        toast(err.message, 'error')
      }
    }
  }

  const remove = async () => {
    const m = getMember(id)
    if (!(await confirmDialog({ title: `${t.member.delete} · ${m.name}`, text: t.member.deleteConfirm, okText: t.member.delete, danger: true }))) return
    try {
      await api.deleteMember(id)
      await loadMembers()
      toast(t.member.deleteOk, 'ok')
      navigate('/')
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  if (!loaded || !store.membersLoaded) return html`<div class="page"><${StateBlock} kind="loading" /></div>`
  const m = getMember(id)
  if (missing || !m) {
    return html`<div class="page">
      <${StateBlock} kind="empty" title=${t.member.notFound} actions=${html`<a class="btn" href="#/">${t.member.back}</a>`} />
    </div>`
  }

  const agent = getAgent(m.agent.registryId)
  const s = deriveStatus(m, m.status, agent)
  const active = isActive(s.key)
  const working = busy || s.key === 'stopping'
  const unmapped = s.error?.code === 'agent_unmapped'
  const msg = unmapped ? t.member.unmappedTip : s.error?.message
  // 需要用户处理的状态：给出直达修复位置的按钮（契约 §5.3 的「去处」）
  const fixLabel = unmapped ? t.member.fix.pickAgent : s.fix ? t.member.fix[s.fix] : ''
  const fix =
    !s.fix || !fixLabel ? null : s.fix === 'login' ? (
      html`<button class="btn btn-sm" onClick=${login} style="margin-top:6px">${fixLabel}</button>`
    ) : (
      html`<a class="btn btn-sm" href=${`#/m/${encodeURIComponent(m.id)}/${s.fix}`} data-testid="member-fix" style="margin-top:6px">${fixLabel}</a>`
    )
  const Panel = PANELS[tab]

  return html`<div class="page">
    <p style="margin-bottom:12px"><a href="#/">← ${t.member.back}</a></p>
    <div class="member-head">
      <${MemberAvatar} member=${m} size=${56} />
      <div class="title">
        <h1>${m.name} <${StatusPill} status=${s.key} title=${msg} /></h1>
        <div class="muted">${agent?.name || m.agent.registryId}</div>
        ${msg && (s.key === 'error' || s.key === 'needsLogin' || s.key === 'needsConfig')
          ? html`<div class="field-error" data-testid="member-error" style="margin-top:4px">${msg}</div>`
          : null}${fix ? html`<div>${fix}</div>` : null}
      </div>
      <div class="row">
        <button class="btn" onClick=${toggle} data-testid="member-toggle" disabled=${working}>${active ? t.members.stop : t.members.start}</button>
        ${active ? html`<button class="btn" onClick=${restartNow} disabled=${working}>${t.members.restart}</button>` : null}
        <button class="btn btn-ghost" onClick=${rename}>${t.member.rename}</button>
        <button class="btn btn-ghost" style="color:var(--danger)" onClick=${remove} data-testid="member-delete">${t.member.delete}</button>
      </div>
    </div>
    <div class="banner banner-warn" hidden=${!restart} style="margin-bottom:16px">
      <span class="grow">${t.member.restartNeeded}</span
      ><button class="btn btn-sm" onClick=${restartNow}>${t.member.restartNow}</button>
    </div>
    <nav class="tabs" aria-label=${m.name}>
      ${TABS.map(
        (k) => html`<a key=${k} href=${`#/m/${encodeURIComponent(m.id)}/${k}`} data-tab=${k} aria-current=${tab === k ? 'page' : undefined}
          >${t.member.tabs[k]}</a
        >`,
      )}
    </nav>
    <div>${Panel ? html`<${Panel} key=${tab} memberId=${id} onChanged=${onChanged} />` : null}</div>
  </div>`
}

function RenameForm({ name }) {
  const close = useDialogClose()
  const [value, setValue] = useState(name)
  return html`<form
    onSubmit=${(e) => {
      e.preventDefault()
      close(value.trim())
    }}
  >
    <input class="input" value=${value} maxlength="40" aria-label=${t.wizard.name} onInput=${(e) => setValue(e.target.value)} />
    <div class="dlg-actions">
      <button class="btn" type="button" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" type="submit">${t.common.save}</button>
    </div>
  </form>`
}
