/**
 * Bot 页外壳：头部（头像、名称、职责、状态、本地智能体·模型·思考强度、启停与更多操作）+ 五个标签页。
 * 标签页内容在 bot-*.js；这里只管头部、重启提示与切换。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { navigate, botHref, BOT_TABS, DEFAULT_TAB } from '../core/router.js'
import { store, loadMembers, loadAgents, getMember, getAgent, setStatus, refreshMember } from '../core/store.js'
import { botStatus, isActive } from '../core/status.js'
import { BotAvatar, StatusPill, StateBlock } from '../ui/blocks.js'
import { brandOf } from '../core/brands.js'
import { IconMore } from '../ui/icons.js'
import { toast } from '../ui/toast.js'
import { confirmDialog, showDialog, useDialogClose } from '../ui/dialog.js'
import { useStore } from '../core/hooks.js'
import { copyText } from '../core/util.js'
import { harnessLine, thoughtName, subscribeActivity } from '../core/activity.js'
import { openAgentLogin } from './agents.js'
import { IdentityFields } from './bot-identity.js'
import { WorkspacePanel } from './bot-workspace.js'
import { ProfilePanel } from './bot-profile.js'
import { EnvironmentPanel } from './bot-environment.js'
import { CollaboratePanel } from './bot-collaborate.js'
import { AccountPanel } from './bot-account.js'
import { RoutinesPanel } from './bot-routines.js'

const PANELS = { workspace: WorkspacePanel, profile: ProfilePanel, environment: EnvironmentPanel, collaborate: CollaboratePanel, account: AccountPanel, routines: RoutinesPanel }

/** 头部会显示的全部字段 */
const headSig = (id) => {
  const m = getMember(id)
  const agent = getAgent(m?.agent?.registryId)
  const s = botStatus(m, m?.status, agent)
  return JSON.stringify([m?.name, m?.avatar, m?.agent?.registryId, m?.agent?.model, m?.agent?.role, s.key, s.fix, s.error?.code, s.error?.message, agent?.name, m?.pendingApprovals, store.membersLoaded, store.agents.length])
}

export function MemberPage({ route }) {
  const id = route.params.id
  const tab = BOT_TABS.includes(route.params.tab) ? route.params.tab : DEFAULT_TAB
  useStore(() => headSig(id))
  const [loaded, setLoaded] = useState(false)
  const [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [restart, setRestart] = useState(false)
  const [profile, setProfile] = useState(null)
  const [, setTick] = useState(0)
  useEffect(() => subscribeActivity(() => setTick((n) => n + 1)), [])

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

  // 头部要显示思考强度，来自档案；换 Bot 时重新取
  const reloadProfile = async () => {
    try {
      setProfile(await api.profile(id))
    } catch {
      setProfile(null)
    }
  }
  useEffect(() => {
    reloadProfile()
  }, [id])

  const onChanged = (detail) => {
    if (detail?.restartRequired) setRestart(true)
    if (detail?.profile) reloadProfile()
  }

  const toggle = async () => {
    const m = getMember(id)
    const on = isActive(botStatus(m, m.status, getAgent(m.agent?.registryId)).key)
    setBusy(true)
    try {
      setStatus(id, on ? await api.stopMember(id) : await api.startMember(id))
      if (on) setRestart(false)
    } catch (err) {
      toast(`${on ? t.bots.stopFailed : t.bots.startFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const restartNow = async () => {
    setBusy(true)
    try {
      setStatus(id, await api.restartMember(id))
      setRestart(false)
    } catch (err) {
      toast(`${t.bots.startFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const login = async () => {
    const m = getMember(id)
    const agent = getAgent(m.agent?.registryId)
    if (agent) await openAgentLogin(agent)
    loadAgents()
  }

  /** 编辑名称与头像：和向导共用身份表单，保存走 PATCH /api/members/:id */
  const editIdentity = async () => {
    const m = getMember(id)
    const next = await showDialog({
      title: t.bot.rename,
      wide: true,
      content: html`<${IdentityEditForm} name=${m.name} avatar=${m.avatar} brand=${brandOf(m.agent?.registryId)} />`,
    }).result
    if (!next) return
    const name = next.name.trim()
    if (!name || (name === m.name && JSON.stringify(next.avatar) === JSON.stringify(m.avatar || null))) return
    try {
      await api.patchMember(id, { name, avatar: next.avatar })
      await refreshMember(id)
      toast(t.bot.saved, 'ok')
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const copyId = async () => {
    if (await copyText(id)) toast(t.bot.copyIdDone)
  }

  const remove = async () => {
    const m = getMember(id)
    if (!(await confirmDialog({ title: `${t.bot.delete} · ${m.name}`, text: t.bot.deleteConfirm, okText: t.bot.delete, danger: true }))) return
    try {
      await api.deleteMember(id)
      await loadMembers()
      toast(t.bot.deleteOk, 'ok')
      navigate('/')
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  if (!loaded || !store.membersLoaded) return html`<div class="page"><${StateBlock} kind="loading" /></div>`
  const m = getMember(id)
  if (missing || !m) {
    return html`<div class="page">
      <${StateBlock} kind="empty" title=${t.bot.notFound} actions=${html`<a class="btn" href="#/">${t.bot.back}</a>`} />
    </div>`
  }

  const agent = getAgent(m.agent?.registryId)
  const s = botStatus(m, m.status, agent)
  const active = isActive(s.key)
  const working = busy || s.key === 'stopping'
  const unmapped = s.error?.code === 'agent_unmapped'
  const msg = unmapped ? t.bot.unmappedTip : s.error?.message
  // 需要用户处理的状态：给出直达修复位置的入口（契约 §5.3 的「去处」）
  const fixLabel = unmapped ? t.bot.fix.pickAgent : s.fix ? t.bot.fix[s.fix] : ''
  const fix =
    !s.fix || !fixLabel ? null : s.fix === 'login' ? (
      html`<button class="btn btn-sm" onClick=${login} style="margin-top:6px">${fixLabel}</button>`
    ) : (
      html`<a class="btn btn-sm" href=${botHref(m.id, s.fix)} data-testid="member-fix" style="margin-top:6px">${fixLabel}</a>`
    )
  const Panel = PANELS[tab]
  const prof = profile?.profile || null
  const thought = prof?.agent?.thoughtLevel || null
  const meta = [harnessLine(m, agent), thought ? `${t.profile.thoughtLevel} ${thoughtName(m.agent?.registryId, thought)}` : null].filter(Boolean).join(' · ')

  return html`<div class="page form-page">
    <div class="bot-head">
      <${BotAvatar} member=${m} agent=${agent} size=${56} />
      <div class="title">
        <div class="row" style="gap:10px">
          <h1>${m.name}</h1>
          ${m.agent?.role ? html`<span class="tag" data-testid="bot-role">${m.agent.role}</span>` : null}
          <${StatusPill} status=${s.key} title=${msg} />
        </div>
        <div class="bot-meta">${meta}</div>
        ${msg && (s.key === 'error' || s.key === 'needsLogin' || s.key === 'needsConfig')
          ? html`<div class="field-error" data-testid="member-error" style="margin-top:4px">${msg}</div>`
          : null}${fix ? html`<div>${fix}</div>` : null}
      </div>
      <div class="row">
        <button class="btn" onClick=${toggle} data-testid="member-toggle" disabled=${working}>${active ? t.bots.stop : t.bots.start}</button>
        ${active ? html`<button class="btn" onClick=${restartNow} disabled=${working} data-testid="member-restart">${t.bots.restart}</button>` : null}
        <${Menu} label=${t.bot.menu}>
          <button class="menu-item" onClick=${editIdentity} data-testid="bot-edit">${t.bot.rename}</button>
          <button class="menu-item" onClick=${copyId}>${t.bot.copyId}</button>
          <button class="menu-item menu-danger" onClick=${remove} data-testid="member-delete">${t.bot.delete}</button>
        <//>
      </div>
    </div>
    <div class="banner banner-warn" hidden=${!restart} style="margin-bottom:16px">
      <span class="grow">${t.bot.restartNeeded}</span
      ><button class="btn btn-sm" onClick=${restartNow}>${t.bot.restartNow}</button>
    </div>
    <nav class="tabs" aria-label=${m.name}>
      ${BOT_TABS.map(
        (k) => html`<a key=${k} href=${botHref(m.id, k)} data-tab=${k} aria-current=${tab === k ? 'page' : undefined}>${t.bot.tabs[k]}</a>`,
      )}
    </nav>
    <div class="member-panel">${Panel ? html`<${Panel} key=${tab} memberId=${id} agent=${agent} profile=${profile} route=${route} onChanged=${onChanged} />` : null}</div>
  </div>`
}

/** 「⋯」菜单：点菜单项或菜单外任意处都收起 */
function Menu({ label, children }) {
  const ref = useRef(null)
  useEffect(() => {
    const onDoc = (e) => {
      const el = ref.current
      if (el?.open && !el.contains(e.target)) el.open = false
    }
    document.addEventListener('click', onDoc)
    return () => document.removeEventListener('click', onDoc)
  }, [])
  return html`<details class="menu" ref=${ref}>
    <summary class="btn btn-ghost" aria-label=${label} data-testid="bot-menu"><${IconMore} /></summary>
    <div
      class="menu-pop"
      onClick=${() => {
        if (ref.current) ref.current.open = false
      }}
    >
      ${children}
    </div>
  </details>`
}

/** 身份编辑对话框：名称 + 头像，保存时把两者一起交回；没改动时禁用保存 */
function IdentityEditForm({ name: initialName, avatar: initialAvatar, brand = null }) {
  const close = useDialogClose()
  const [name, setName] = useState(initialName || '')
  const [avatar, setAvatar] = useState(initialAvatar || null)
  const changed = name.trim() !== (initialName || '') || JSON.stringify(avatar) !== JSON.stringify(initialAvatar || null)
  const canSave = !!name.trim() && changed
  return html`<form
    class="stack"
    onSubmit=${(e) => {
      e.preventDefault()
      if (canSave) close({ name: name.trim(), avatar })
    }}
  >
    <${IdentityFields}
      name=${name}
      onName=${setName}
      avatar=${avatar}
      onAvatar=${setAvatar}
      brand=${brand}
      nameId="identity-name"
      nameTestId="identity-name"
    />
    <div class="dlg-actions">
      <button class="btn" type="button" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" type="submit" disabled=${!canSave} data-testid="identity-save">${t.common.save}</button>
    </div>
  </form>`
}
