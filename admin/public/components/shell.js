/**
 * 应用外壳：左栏 + 主区（docs/product/bot-admin.md §5）。
 *
 * 左栏常驻：待处理（带角标）、Bot 列表（行内一行活动摘要，随状态变，但不重排）、新建 Bot、
 * 底部三项环境、本地智能体、设置。主区滚动，由路由决定内容。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { isMock } from '../core/api.js'
import { t } from '../ui/i18n.js'
import { store, inboxTotal, loadInbox, loadEnvironments } from '../core/store.js'
import { useStore } from '../core/hooks.js'
import { botHref } from '../core/router.js'
import { botStatus, isActive } from '../core/status.js'
import { getAgent } from '../core/store.js'
import { MemberAvatar, StatusGlyph } from '../ui/blocks.js'
import { IconPlus } from '../ui/icons.js'
import { activityLine, activityOf, harnessLine, loadActivity, initActivityEvents, subscribeActivity } from '../core/activity.js'

/** 左栏会显示的全部字段：这些变了才重绘 */
const sideSig = () =>
  JSON.stringify([
    store.members.map((m) => [m.id, m.name, m.avatar, m.agent?.registryId, m.agent?.model, m.agent?.role, m.status?.state, m.status?.error?.code, m.status?.activeRuns, m.pendingApprovals, m.lastRun?.at]),
    store.inbox.counts,
    store.environments.length,
    store.agents.length,
    store.agents.filter((a) => a.state === 'needs_login').map((a) => a.registryId),
  ])

export function Shell({ route, onLogout, children }) {
  useStore(sideSig)
  const [tick, setTick] = useState(0)

  // 左栏的「待处理」与「环境」在任一页面都能看到数字，所以在这里拉一次
  useEffect(() => {
    loadInbox()
    loadEnvironments()
    initActivityEvents()
    return subscribeActivity(() => setTick((n) => n + 1))
  }, [])

  // 每个 Bot 的运行摘要：一次拉一页运行记录与会话
  const ids = store.members.map((m) => m.id).join(',')
  useEffect(() => {
    for (const m of store.members) loadActivity(m.id)
  }, [ids])

  const total = inboxTotal()
  const needsLogin = store.agents.filter((a) => a.state === 'needs_login').length
  const nav = route.name === 'settings' ? 'settings' : route.name === 'agents' || route.name === 'welcome' ? 'agents' : route.name === 'inbox' ? 'inbox' : route.name === 'envs' || route.name === 'env' ? 'envs' : ''

  return html`<div class="shell">
    <aside class="side">
      <a class="side-brand" href="#/">${t.brand}${isMock ? html`<span class="tag">${t.shell.mock}</span>` : null}</a>
      <nav class="side-nav" aria-label=${t.shell.main}>
        <a class="side-inbox" href="#/inbox" data-testid="nav-inbox" aria-current=${nav === 'inbox' ? 'page' : undefined}>
          <span class="grow">${t.nav.inbox}</span>
          ${total ? html`<span class="badge" data-testid="inbox-badge">${total}</span>` : null}
        </a>
      </nav>
      <div class="side-group">
        <div class="side-title">${t.bots.title}</div>
        <ul class="side-bots" data-testid="bot-list">
          ${store.members.map((m) => {
            const agent = getAgent(m.agent?.registryId)
            const s = botStatus(m, m.status, agent)
            const active = route.name === 'member' && route.params.id === m.id
            const line = activityLine(m, activityOf(m.id))
            return html`<li key=${m.id}>
              <a
                class="side-bot"
                href=${botHref(m.id)}
                data-id=${m.id}
                data-status=${s.key}
                aria-current=${active ? 'page' : undefined}
                title=${line}
              >
                <${MemberAvatar} member=${m} size=${28} />
                <span class="side-bot-main">
                  <span class="side-bot-title">
                    <${StatusGlyph} status=${s.key} title=${s.error?.message} />
                    <span class="ellipsis">${m.name}</span>
                    ${m.agent?.role ? html`<span class="tag">${m.agent.role}</span>` : null}
                  </span>
                  <span class="side-bot-sub">
                    <span class="ellipsis">${line}</span>
                    <span class="side-bot-harness ellipsis">${harnessLine(m, agent)}</span>
                  </span>
                </span>
              </a>
            </li>`
          })}
        </ul>
        <a class="side-add" href="#/new" data-testid="side-new"><${IconPlus} /> ${t.shell.newBot}</a>
      </div>
      <div class="side-foot">
        <a href="#/envs" data-testid="nav-envs" aria-current=${nav === 'envs' ? 'page' : undefined}>
          <span class="grow">${t.nav.envs}</span>${store.environments.length ? html`<span class="side-count">${store.environments.length}</span>` : null}
        </a>
        <a href="#/agents" data-testid="nav-agents" aria-current=${nav === 'agents' ? 'page' : undefined}>
          <span class="grow">${t.nav.agents}</span>${needsLogin ? html`<span class="badge">${needsLogin}</span>` : null}
        </a>
        <a href="#/settings" data-testid="nav-settings" aria-current=${nav === 'settings' ? 'page' : undefined}>${t.nav.settings}</a>
        <button class="side-logout" onClick=${onLogout}>${t.nav.logout}</button>
      </div>
    </aside>
    <main id="view" class="main">${children}</main>
  </div>`
}

/** 侧栏之外的状态点也用它：判断是否需要显示「启动」按钮 */
export const isBotActive = (m) => isActive(botStatus(m, m?.status, getAgent(m?.agent?.registryId)))
