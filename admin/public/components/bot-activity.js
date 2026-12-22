/**
 * 活动（Bot 页「工作台」右栏，docs/product/bot-admin.md §6.2）：状态条、正在运行、会话。
 * 会话详情也在这里：它是「从工作台进去」的下一层，版式与运行详情相同
 * （顶部基本信息 + 下部时间线），所以不再单独维护一份「最近运行」列表。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { onEvent } from '../core/events.js'
import { getMember } from '../core/store.js'
import { botStatus, runCounts } from '../core/status.js'
import { StateBlock, ErrorBlock, StatusPill } from '../ui/blocks.js'
import { IconBack } from '../ui/icons.js'
import { toast } from '../ui/toast.js'
import { botHref, runHref, sessionHref } from '../core/router.js'
import { relTime, clockSeconds, shortDuration, kTokens, chatAppLink } from '../core/util.js'
import { sourceText, tokensText } from '../core/runfmt.js'
import { useStore } from '../core/hooks.js'
import { EventRow } from './run-detail.js'
import { getSessionTrace } from '../core/trace.js'
import { TraceView } from './trace-view.js'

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
  const visibleSessions = compact ? (sessions.sessions || []).slice(0, 3) : sessions.sessions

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
        ${compact && onExpand
          ? html`<div><button class="btn btn-sm" data-testid="workspace-expand" onClick=${onExpand}>${t.workspace.viewAll}</button></div>`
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
 * 会话详情：版式与运行详情一致 —— 顶部会话基本信息 + 下部时间线。
 *
 * 时间线由消息摊平而来：助手消息带 events 就按事件逐条排（思考、工具调用、答复），
 * 旧消息没有 events 就退化成一条正文。user / system 消息只有正文，标出是谁说的。
 */
export function SessionPage({ route }) {
  const memberId = route.params.id
  const key = route.params.session
  const [session, setSession] = useState(null)
  const [missing, setMissing] = useState(false)
  const [msgs, setMsgs] = useState(null)
  const [trace, setTrace] = useState(null)
  const [traceLoading, setTraceLoading] = useState(false)
  const [nextBefore, setNextBefore] = useState(null)
  const [error, setError] = useState(null)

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

  // 会话轨迹按 Bot 维度刷新；新载荷带 sessionKey 时只刷新当前会话。
  useEffect(() => {
    let alive = true
    let timer = null
    let requestId = 0
    setTrace(null)
    setTraceLoading(false)
    const refresh = () => {
      const current = ++requestId
      getSessionTrace(memberId, key)
        .then((response) => {
          if (!alive || current !== requestId) return
          if (!response?.turns?.some((turn) => turn?.events?.length)) {
            setTrace(null)
            return
          }
          setTrace((currentTrace) => {
            if (!currentTrace) return response
            const turns = new Map([...currentTrace.turns, ...response.turns].map((turn) => [turn.runId, turn]))
            return { ...response, turns: [...turns.values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)) }
          })
        })
        .catch(() => {
          if (alive && current === requestId) setTrace(null)
        })
    }
    refresh()
    const off = onEvent('trace.updated', (payload) => {
      if (payload?.sessionKey && payload.sessionKey !== key) return
      if ((payload?.memberId || payload?.id) !== memberId) return
      clearTimeout(timer)
      timer = setTimeout(refresh, 700)
    })
    return () => {
      alive = false
      clearTimeout(timer)
      off()
    }
  }, [memberId, key])

  const loadEarlierTrace = async () => {
    if (!trace?.nextCursor || traceLoading) return
    setTraceLoading(true)
    try {
      const response = await getSessionTrace(memberId, key, { limit: 20, before: trace.nextCursor })
      setTrace((current) => {
        const turns = new Map([...(response.turns || []), ...(current?.turns || [])].map((turn) => [turn.runId, turn]))
        return { ...response, turns: [...turns.values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)) }
      })
    } catch {
      toast(t.trace.loadEarlierFailed, 'error')
    }
    setTraceLoading(false)
  }

  const m = getMember(memberId)
  const link = session?.chatId ? chatAppLink(session.chatId, m?.feishu?.domain) : null
  const back = botHref(memberId, 'workspace')
  const title = session?.title || session?.chatName || t.sessions.untitled
  const kindLabel = session?.kind === 'thread' ? t.sessions.thread : session?.kind === 'admin' ? t.sessions.admin : session?.chatName ? t.sessions.chat : null
  const where = [session?.chatName, kindLabel].filter(Boolean).join(' / ') || t.run.dm
  const first = msgs?.[0]?.at
  const last = msgs?.at(-1)?.at
  const span = first && last ? Math.max(0, Date.parse(last) - Date.parse(first)) : 0
  const timeLine = first && last ? `${clockSeconds(first)} – ${clockSeconds(last)}${span ? `（${shortDuration(span)}）` : ''}` : '—'
  const rows = (msgs || []).flatMap((msg) => {
    const who = msg.role === 'user' ? msg.senderName || t.sessions.you : msg.role === 'system' ? t.sessions.system : m?.name || ''
    const events = Array.isArray(msg.events) && msg.events.length ? msg.events : []
    // 事件里的 text 是增量正文；没有覆盖到最终答复时补一行，避免答复丢在详情外。
    // 旧记录没有 events，也退化成一条正文。
    const out = events.map((e) => ({ ...e, who, id: `${msg.id}:${e.at || ''}:${e.type}` }))
    if (!events.some((e) => e.type === 'text' && e.text?.includes(msg.text || '\u0000'))) {
      out.push({ at: msg.at, type: 'text', text: msg.text, who, id: `${msg.id}:text` })
    }
    return out
  })

  if (missing) {
    return html`<div class="page">
      <p style="margin-bottom:12px"><a class="back-link" href=${back}><${IconBack} /> ${t.sessions.back}</a></p>
      <${StateBlock} kind="empty" title=${t.sessions.notFound} />
    </div>`
  }

  return html`<div class="page run-page">
    <p style="margin-bottom:12px"><a class="back-link" href=${back} data-testid="session-back"><${IconBack} /> ${m ? m.name : t.sessions.back}</a></p>
    <div class="run-head">
      <div class="row" style="gap:12px">
        <h1 class="grow ellipsis">${title}</h1>
        ${link ? html`<a class="btn btn-sm" href=${link} target="_blank" rel="noopener noreferrer" data-testid="session-open-chat">${t.sessions.openInFeishu}</a>` : null}
      </div>
      <dl class="kv run-facts" data-testid="session-facts">
        <dt>${t.sessions.facts.source}</dt>
        <dd>${where}</dd>
        <dt>${t.sessions.facts.time}</dt>
        <dd>${timeLine}</dd>
        <dt>${t.sessions.facts.messages}</dt>
        <dd>${session ? `${session.messageCount} ${t.sessions.messages}` : '—'}${session ? ` · ${relTime(session.updatedAt)}` : ''}</dd>
      </dl>
    </div>
    <section class="card">
      <div class=${`section ${trace ? 'trace-page-section' : ''}`}>
        ${trace ? null : html`<h2>${t.sessions.timeline}</h2>`}
        ${trace
          ? html`<div data-testid="session-trace">
              <${TraceView}
                turns=${trace.turns}
                className="trace-view-page"
                scrollToLatest
                actions=${trace.nextCursor
                  ? html`<button class="btn btn-sm" onClick=${loadEarlierTrace} disabled=${traceLoading} data-testid="trace-load-earlier">
                      ${traceLoading ? t.common.loading : t.trace.loadEarlier}
                    </button>`
                  : null}
              />
            </div>`
          : error
            ? html`<${ErrorBlock} error=${error} onRetry=${() => loadMessages()} />`
            : msgs == null
              ? html`<${StateBlock} kind="loading" />`
              : rows.length
                ? html`<div class="timeline" data-testid="session-timeline">
                    ${nextBefore ? html`<div><button class="btn btn-sm" onClick=${() => loadMessages(nextBefore)}>${t.sessions.older}</button></div>` : null}
                    ${rows.map((e, i) => html`<${EventRow} key=${e.id} event=${e} who=${e.who} last=${i === rows.length - 1} />`)}
                  </div>`
                : html`<div class="muted">${t.sessions.noMessages}</div>`}
      </div>
    </section>
  </div>`
}
