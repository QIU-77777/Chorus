/**
 * 活动（Bot 页默认标签页，docs/product/bot-admin.md §6.2）：状态条、正在运行、会话、最近运行。
 * 运行详情与会话详情也在这里：两者都是「从活动进去」的下一层。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { onEvent } from '../core/events.js'
import { getMember } from '../core/store.js'
import { botStatus, runCounts } from '../core/status.js'
import { StateBlock, ErrorBlock, StatusPill, OutcomeTag } from '../ui/blocks.js'
import { IconBack } from '../ui/icons.js'
import { toast } from '../ui/toast.js'
import { botHref, runHref, sessionHref, navigate } from '../core/router.js'
import { relTime, clockTime, shortDuration, kTokens, chatAppLink } from '../core/util.js'
import { triggerText, sourceText, elapsedMs, tokensText, startClock } from '../core/runfmt.js'
import { useStore } from '../core/hooks.js'

/** 一起运行的任务：每秒刷新一次耗时 */
function useNow(active) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function useRuns(memberId) {
  const [state, setState] = useState({ runs: [], next: null, loading: true, error: null })
  const load = async (cursor) => {
    setState((s) => ({ ...s, loading: true }))
    try {
      const r = await api.runs(memberId, cursor)
      setState((s) => ({
        runs: cursor ? [...s.runs, ...(r.runs || [])] : r.runs || [],
        next: r.nextCursor || null,
        loading: false,
        error: null,
      }))
    } catch (err) {
      setState((s) => ({ ...s, loading: false, error: err }))
    }
  }
  useEffect(() => {
    load()
  }, [memberId])
  // 运行事件到达时重拉第一页：活动页要的是「现在」，翻旧页的游标在这里没意义
  useEffect(() => {
    let timer = null
    const off = onEvent('*', (data, type) => {
      if (!/^run\.(started|updated|ended)$/.test(type)) return
      const id = data?.run?.memberId || data?.id
      if (id !== memberId) return
      clearTimeout(timer)
      timer = setTimeout(() => load(), 800)
    })
    return () => {
      clearTimeout(timer)
      off()
    }
  }, [memberId])
  return { ...state, reload: load }
}

function useSessions(memberId) {
  const [state, setState] = useState({ sessions: null, error: null })
  useEffect(() => {
    let alive = true
    api
      .sessions(memberId)
      .then((r) => alive && setState({ sessions: r.sessions || [], error: null }))
      .catch((error) => alive && setState({ sessions: null, error }))
    return () => {
      alive = false
    }
  }, [memberId])
  return state
}

export function ActivityPanel({ memberId, agent, compact = false, onExpand }) {
  useStore(() =>
    JSON.stringify([
      getMember(memberId)?.status?.state,
      getMember(memberId)?.status?.activeRuns,
      getMember(memberId)?.status?.queuedRuns,
      getMember(memberId)?.status?.pendingApprovals,
      getMember(memberId)?.lastRun?.at,
    ]),
  )
  const m = getMember(memberId)
  const runs = useRuns(memberId)
  const sessions = useSessions(memberId)
  const active = (runs.runs || []).filter((r) => !r.outcome)
  const now = useNow(active.length > 0)

  if (runs.loading && !runs.runs.length) return html`<${StateBlock} kind="loading" />`
  if (runs.error && !runs.runs.length) return html`<${ErrorBlock} error=${runs.error} onRetry=${() => runs.reload()} />`

  const counts = runCounts(m)
  const day = Date.now() - 86400e3
  const today = runs.runs.filter((r) => Date.parse(r.startedAt) >= day)
  const tokens24 = today.reduce((n, r) => n + (r.tokens ? (r.tokens.input || 0) + (r.tokens.output || 0) + (r.tokens.cacheRead || 0) : 0), 0)
  const s = botStatus(m, m?.status, agent)
  const done = runs.runs.filter((r) => r.outcome)
  const visibleSessions = compact ? (sessions.sessions || []).slice(0, 3) : sessions.sessions
  const visibleRuns = compact ? done.slice(0, 5) : done

  return html`<div class="stack">
    <div class="status-bar" data-testid="activity-status">
      <${StatusPill} status=${s.key} />
      ${active.length || counts.activeRuns
        ? html`<span>${new Set(active.map((r) => r.sessionKey)).size || counts.activeRuns} ${t.activity.stat.sessions}</span>`
        : null}
      ${counts.queuedRuns ? html`<span>· ${t.activity.stat.queue} ${counts.queuedRuns}</span>` : null}
      <span class="muted">· ${t.activity.stat.recent} ${today.length} ${t.activity.stat.runs}</span>
      <span class="muted">· ${kTokens(tokens24)} token</span>
      ${counts.pendingApprovals ? html`<a href="#/inbox">· ${t.activity.stat.pending} ${counts.pendingApprovals}</a>` : null}
    </div>

    <section class="card">
      <div class="section">
        <h2>${t.activity.running}</h2>
        ${active.length
          ? html`<div class="list" data-testid="running-list">
              ${active.map((r) => html`<${RunningRow} key=${r.runId} run=${r} memberId=${memberId} now=${now} sessions=${sessions.sessions || []} onCancelled=${() => runs.reload()} />`)}
            </div>`
          : html`<div class="muted">${t.activity.noRunning}</div>`}
      </div>
    </section>

    <section class="card">
      <div class="section">
        <h2>${t.activity.sessions}</h2>
        ${sessions.error
          ? html`<${ErrorBlock} error=${sessions.error} />`
          : sessions.sessions == null
            ? html`<${StateBlock} kind="loading" />`
            : visibleSessions.length
              ? html`<div class="list" data-testid="session-list">
                  ${visibleSessions.map(
                    (x) => html`<a class="list-item list-link" key=${x.key} href=${sessionHref(memberId, x.key)}>
                      <div class="grow">
                        <div class="ellipsis">${x.title || x.chatName || t.sessions.untitled}</div>
                        <div class="muted ellipsis">
                          ${x.chatName || ''}${x.kind === 'thread' ? ` · ${t.sessions.thread}` : ''} · ${x.messageCount} ${t.sessions.messages} · ${relTime(x.updatedAt)}
                        </div>
                      </div>
                      <span class="muted">›</span>
                    </a>`,
                  )}
                </div>`
              : html`<div class="muted">${t.activity.emptySessions}</div>`}
      </div>
    </section>

    <section class="card">
      <div class="section">
        <h2>${t.activity.recent}</h2>
        ${visibleRuns.length
          ? html`<table class=${`runs${compact ? ' runs-compact' : ''}`} data-testid="run-list">
              <thead>
                <tr>
                  <th>${t.run.cols.time}</th>
                  <th>${t.run.cols.trigger}</th>
                  <th>${t.run.cols.source}</th>
                  <th>${t.run.cols.outcome}</th>
                  <th>${t.run.cols.duration}</th>
                  <th class="num">${t.run.cols.steps}</th>
                  <th class="num">${t.run.cols.tokens}</th>
                </tr>
              </thead>
              <tbody>
                ${visibleRuns.map(
                  (r) => html`<tr key=${r.runId} class="run-row" data-run-id=${r.runId} onClick=${() => navigate(runHref(memberId, r.runId).replace(/^#/, ''))}>
                    <td class="mono">${startClock(r.startedAt)}</td>
                    <td class="ellipsis">${triggerText(r)}</td>
                    <td class="ellipsis">${sourceText(r)}</td>
                    <td><${OutcomeTag} run=${r} /></td>
                    <td class="mono">${shortDuration(elapsedMs(r))}</td>
                    <td class="num mono">${r.steps}</td>
                    <td class="num mono">${tokensText(r)}</td>
                  </tr>`,
                )}
              </tbody>
            </table>`
          : html`<div class="muted">${t.activity.emptyRuns}</div>`}
        ${compact && onExpand
          ? html`<div><button class="btn btn-sm" data-testid="workspace-expand" onClick=${onExpand}>${t.workspace.viewAll}</button></div>`
          : runs.next
            ? html`<div><button class="btn btn-sm" onClick=${() => runs.reload(runs.next)} disabled=${runs.loading}>${t.activity.more}</button></div>`
            : null}
      </div>
    </section>
  </div>`
}

function RunningRow({ run, memberId, now, sessions, onCancelled }) {
  const session = sessions.find((x) => x.key === run.sessionKey)
  const title = session?.title || run.chatName || t.sessions.untitled
  const [busy, setBusy] = useState(false)
  const cancel = async () => {
    setBusy(true)
    try {
      await api.cancelRun(memberId, run.runId)
      toast(t.activity.cancelled, 'ok')
      onCancelled()
    } catch (err) {
      toast(`${t.activity.cancelFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }
  return html`<div class="list-item" data-testid="running-row" data-run-id=${run.runId}>
    <div class="grow">
      <div class="ellipsis">${title}</div>
      <div class="muted ellipsis">${sourceText(run)} · ${shortDuration(now - Date.parse(run.startedAt))}${run.tokens ? ` · ${tokensText(run)} token` : ''}</div>
    </div>
    <a class="btn btn-sm" href=${runHref(memberId, run.runId)}>${t.activity.open}</a>
    <button class="btn btn-sm" onClick=${cancel} disabled=${busy} data-testid="run-cancel">${t.activity.cancel}</button>
  </div>`
}

/**
 * 中间过程：工具调用与思考，折叠成一条带耗时的胶囊，放在标题与最终答复之间。
 *
 * 新消息带 events 时间线（每条有 at），按顺序渲染；旧消息只有 toolSummary
 * 字符串（后端用「；」拼的工具名），退回成一行文本。
 */
function MessageProcess({ msg }) {
  const events = msg.events || []
  const tools = events.filter((e) => e.type === 'tool_call' || e.type === 'tool_update')
  const thoughts = events.filter((e) => e.type === 'thought' && e.text)
  const calls = tools.filter((e) => e.type === 'tool_call')
  // 耗时：首事件到末事件；没有事件时退回消息时间到末事件
  const span = events.length > 1 ? Date.parse(events[events.length - 1].at) - Date.parse(events[0].at) : 0
  if (!calls.length && !thoughts.length) {
    return msg.toolSummary ? html`<span class="tool">${msg.toolSummary}</span>` : null
  }
  const parts = []
  if (calls.length) parts.push(`${calls.length} ${t.sessions.toolCount}`)
  if (thoughts.length) parts.push(`${thoughts.length} ${t.sessions.thoughtCount}`)
  return html`<details class="process">
    <summary class="process-head">
      <span class="pill process-pill">${t.sessions.process}</span>
      <span class="process-meta">${parts.join(' · ')}${span > 0 ? ` · ${shortDuration(span)}` : ''}</span>
    </summary>
    <div class="process-body">
      ${thoughts.map((e, i) => html`<div class="process-row" key=${`t${i}`}>
        <span class="process-kind">${t.sessions.thinking}</span>
        <span class="process-text">${e.text}</span>
      </div>`)}
      ${tools.map((e, i) => html`<div class="process-row" key=${`c${i}`}>
        <span class=${`process-kind ${e.type === 'tool_update' ? (e.status === 'failed' ? 'is-error' : 'is-ok') : ''}`}
          >${e.type === 'tool_update' ? (e.status === 'failed' ? '✗' : '✓') : '›'}</span
        >
        <span class="process-text">${e.type === 'tool_call' ? e.title || e.name || '' : e.output || ''}</span>
      </div>`)}
    </div>
  </details>`
}

/** 会话详情：顶部一行「在飞书里打开这个话题」，下面是消息 */
export function SessionPage({ route }) {
  const memberId = route.params.id
  const key = route.params.session
  const [session, setSession] = useState(null)
  const [missing, setMissing] = useState(false)
  const [msgs, setMsgs] = useState(null)
  const [nextBefore, setNextBefore] = useState(null)
  const [error, setError] = useState(null)
  const boxRef = useRef(null)

  const loadMessages = async (before) => {
    try {
      const r = await api.sessionMessages(memberId, key, before)
      setMsgs((prev) => (before ? [...(r.messages || []), ...(prev || [])] : r.messages || []))
      setNextBefore(r.nextBefore || null)
    } catch (err) {
      setError(err)
    }
  }

  useEffect(() => {
    let alive = true
    api
      .sessions(memberId)
      .then((r) => {
        if (!alive) return
        const hit = (r.sessions || []).find((x) => x.key === key)
        if (!hit) setMissing(true)
        setSession(hit || null)
      })
      .catch((err) => alive && setError(err))
    loadMessages()
    return () => {
      alive = false
    }
  }, [memberId, key])

  const m = getMember(memberId)
  const link = session?.chatId ? chatAppLink(session.chatId, m?.feishu?.domain) : null

  return html`<div class="page">
    <p style="margin-bottom:12px"><a class="back-link" href=${botHref(memberId, 'activity')}><${IconBack} /> ${t.sessions.back}</a></p>
    ${missing
      ? html`<${StateBlock} kind="empty" title=${t.sessions.notFound} />`
      : html`<div class="card">
          <div class="section">
            <div class="row">
              <h2 class="grow ellipsis">${session?.title || session?.chatName || t.sessions.untitled}</h2>
              ${link ? html`<a class="btn btn-sm" href=${link} target="_blank" rel="noopener noreferrer" data-testid="session-open-chat">${t.sessions.openInFeishu}</a>` : null}
            </div>
            <div class="muted">${session?.chatName || ''}${session?.kind === 'thread' ? ` · ${t.sessions.thread}` : ''}${session ? ` · ${session.messageCount} ${t.sessions.messages} · ${relTime(session.updatedAt)}` : ''}</div>
          </div>
          <div class="section">
            ${error
              ? html`<${ErrorBlock} error=${error} onRetry=${() => loadMessages()} />`
              : msgs == null
                ? html`<${StateBlock} kind="loading" />`
                : html`<div class="messages" data-testid="messages" ref=${boxRef}>
                    ${nextBefore ? html`<button class="btn btn-sm" onClick=${() => loadMessages(nextBefore)}>${t.sessions.older}</button>` : null}
                    ${msgs.length
                      ? msgs.map(
                          (msg) => html`<div class=${`msg ${msg.role}`} key=${msg.id}
                            ><span class="who"
                              >${msg.role === 'user' ? msg.senderName || '' : msg.role === 'system' ? t.sessions.system : m?.name || ''} · ${clockTime(msg.at)}</span
                            >${msg.role === 'assistant' ? html`<${MessageProcess} msg=${msg} />` : null}<div class="bubble">${msg.text}</div></div
                          >`,
                        )
                      : html`<div class="muted">${t.sessions.noMessages}</div>`}
                  </div>`}
          </div>
        </div>`}
  </div>`
}
