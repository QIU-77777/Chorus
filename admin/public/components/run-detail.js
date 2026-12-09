/**
 * 运行详情（docs/product/bot-admin.md §6.3）：事实头 + 事件时间线。
 * 运行还在进行时按 run.updated 增量追加，结束后停止订阅。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { onEvent } from '../core/events.js'
import { loadMembers, getMember, getAgent } from '../core/store.js'
import { StateBlock, ErrorBlock, OutcomeTag } from '../ui/blocks.js'
import { IconBack } from '../ui/icons.js'
import { toast } from '../ui/toast.js'
import { botHref } from '../core/router.js'
import { clockSeconds, kTokens } from '../core/util.js'
import { spanText, tokensDetail } from '../core/runfmt.js'
import { modelName, thoughtName, subscribeActivity } from '../core/activity.js'
import { getRunTrace } from '../core/trace.js'
import { TraceView } from './trace-view.js'

export function RunPage({ route }) {
  const { runId, id: memberParam } = route.params
  const [data, setData] = useState(null)
  const [trace, setTrace] = useState(null)
  const [memberId, setMemberId] = useState(memberParam)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [sessions, setSessions] = useState([])
  const [, setTick] = useState(0)
  useEffect(() => subscribeActivity(() => setTick((n) => n + 1)), [])
  const eventsEnd = useRef(null)

  // 从待处理或深链接进来时没有 memberId：用 Bot 列表找一次
  useEffect(() => {
    let alive = true
    ;(async () => {
      if (!getMember(memberParam) && !memberParam) {
        await loadMembers()
        if (!alive) return
      }
      let id = memberParam
      if (!id) {
        // 找不到归属 Bot 时，逐个试一遍运行记录
        for (const m of [...(await api.members()).members]) {
          try {
            const r = await api.run(m.id, runId)
            if (r?.run) {
              id = m.id
              setMemberId(m.id)
              setData(r)
              return
            }
          } catch {
            // 这次运行不属于这个 Bot，继续
          }
        }
        setError({ message: t.run.notFound })
        return
      }
      try {
        const [r, s] = await Promise.all([api.run(id, runId), api.sessions(id).catch(() => ({ sessions: [] }))])
        if (!alive) return
        setData(r)
        setSessions(s.sessions || [])
      } catch (err) {
        if (alive) setError(err)
      }
    })()
    return () => {
      alive = false
    }
  }, [runId, memberParam])

  // 轨迹与运行事实分开加载；旧运行没有轨迹时继续使用事件列表。
  useEffect(() => {
    if (!memberId) return
    let alive = true
    let timer = null
    let requestId = 0
    setTrace(null)
    const refresh = () => {
      const current = ++requestId
      getRunTrace(memberId, runId)
        .then((response) => {
          if (alive && current === requestId) setTrace(response?.turn?.events?.length ? response : null)
        })
        .catch(() => {
          if (alive && current === requestId) setTrace(null)
        })
    }
    refresh()
    const off = onEvent('trace.updated', (payload) => {
      if ((payload?.memberId || payload?.id) !== memberId || payload?.runId !== runId) return
      clearTimeout(timer)
      timer = setTimeout(refresh, 700)
    })
    return () => {
      alive = false
      clearTimeout(timer)
      off()
    }
  }, [memberId, runId])

  // 进行中的运行：run.updated 增量追加，run.ended 收尾
  useEffect(() => {
    if (!memberId) return
    const off = onEvent('*', (payload, type) => {
      if (!/^run\.(updated|ended|started)$/.test(type)) return
      const run = payload?.run
      if (!run || run.runId !== runId) return
      setData((cur) => (cur ? { ...cur, run, events: payload.events || cur.events } : cur))
      if (type === 'run.updated') {
        api
          .run(memberId, runId)
          .then((r) => setData(r))
          .catch(() => {})
      }
    })
    return off
  }, [memberId, runId])

  useEffect(() => {
    const box = eventsEnd.current?.parentElement
    if (box && data?.run && !data.run.outcome) box.scrollTop = box.scrollHeight
  }, [data?.events?.length])

  const m = getMember(memberId)
  const agent = getAgent(m?.agent?.registryId)
  const session = sessions.find((x) => x.key === data?.run?.sessionKey) || null
  const back = m ? botHref(m.id, 'workspace') : '#/'

  if (error && !data) {
    return html`<div class="page">
      <p style="margin-bottom:12px"><a class="back-link" href=${back}><${IconBack} /> ${t.run.back}</a></p>
      <${StateBlock} kind="empty" title=${error.message || t.run.notFound} />
    </div>`
  }
  if (!data) {
    return html`<div class="page">
      <p style="margin-bottom:12px"><a class="back-link" href=${back}><${IconBack} /> ${t.run.back}</a></p>
      <${StateBlock} kind="loading" />
    </div>`
  }
  if (data.__error) return html`<div class="page"><${ErrorBlock} error=${data.__error} /></div>`

  const run = data.run
  const live = !run.outcome
  const title = session?.title || run.chatName || t.sessions.untitled
  const tr = run.trigger || {}
  const where = [run.chatName, run.threadRootId ? t.sessions.thread : null].filter(Boolean).join(' / ') || t.run.dm
  const triggerLine = t.run.triggerBy
    .replace('{name}', tr.name || t.run.triggerType[tr.type] || t.run.triggerType.unknown)
    .replace('{type}', t.run.triggerType[tr.type] || t.run.triggerType.unknown)
    .replace('{chat}', where)
  const rid = m?.agent?.registryId
  const profileLine = [
    run.profileHash ? `${t.run.profileHash} ${String(run.profileHash).slice(0, 8)}` : null,
    agent?.name || null,
    modelName(rid, run.model),
    run.thoughtLevel ? `${t.profile.thoughtLevel} ${thoughtName(rid, run.thoughtLevel)}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const delivery = run.delivery || {}
  const deliveryLine =
    [
      delivery.segments ? t.run.deliverySegments.replace('{n}', delivery.segments) : null,
      delivery.confirmedAt ? clockSeconds(delivery.confirmedAt) : null,
      delivery.uncertain ? t.run.deliveryUncertain : delivery.confirmedAt ? t.run.deliveryConfirmed : live ? t.run.deliveryPending : null,
    ]
      .filter(Boolean)
      .join('，') || (live ? t.run.deliveryPending : t.common.none)

  const cancel = async () => {
    setBusy(true)
    try {
      await api.cancelRun(memberId, runId)
      toast(t.run.cancelled, 'ok')
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }

  return html`<div class="page run-page">
    <p style="margin-bottom:12px"><a class="back-link" href=${back} data-testid="run-back"><${IconBack} /> ${m ? m.name : t.run.back}</a></p>
    <div class="run-head">
      <div class="row" style="gap:12px">
        <h1 class="grow ellipsis">${title}</h1>
        <${OutcomeTag} run=${run} />
        ${live ? html`<button class="btn btn-sm" onClick=${cancel} disabled=${busy} data-testid="run-cancel">${t.run.cancel}</button>` : null}
      </div>
      <dl class="kv run-facts" data-testid="run-facts">
        <dt>${t.run.trigger}</dt>
        <dd>${triggerLine}</dd>
        <dt>${t.run.profile}</dt>
        <dd>${profileLine || '—'}</dd>
        <dt>${t.run.time}</dt>
        <dd>
          ${spanText(run)} · ${run.steps} ${t.run.steps}${run.tokens ? ` · ${kTokens((run.tokens.input || 0) + (run.tokens.output || 0) + (run.tokens.cacheRead || 0))} token` : ''}${tokensDetail(run)
            ? `（${tokensDetail(run)}）`
            : ''}
        </dd>
        <dt>${t.run.delivery}</dt>
        <dd data-testid="run-delivery">${deliveryLine}</dd>
      </dl>
    </div>
    <section class="card">
      <div class=${`section ${trace ? 'trace-page-section' : ''}`}>
        ${trace ? null : html`<h2>${t.run.timeline}</h2>`}
        ${trace
          ? html`<div data-testid="run-trace"><${TraceView} turn=${trace.turn} truncated=${trace.truncated} className="trace-view-page" /></div>`
          : (data.events || []).length
            ? html`<div class="timeline" data-testid="run-timeline">
                ${(data.events || []).map((e, i) => html`<${EventRow} key=${i} event=${e} last=${i === data.events.length - 1} />`)}
                <span ref=${eventsEnd}></span>
              </div>`
            : html`<div class="muted">${t.run.noEvents}</div>`}
      </div>
    </section>
  </div>`
}

const summary = (v) => {
  if (v == null) return ''
  if (typeof v === 'string') return v
  try {
    const json = JSON.stringify(v)
    return json.length > 120 ? `${json.slice(0, 120)}…` : json
  } catch {
    return ''
  }
}

/** 时间线的一行。会话详情复用它：多一个 who（谁说的），运行详情不传。 */
export function EventRow({ event, last, who }) {
  const type = event?.type || 'text'
  const at = event?.at ? clockSeconds(event.at) : ''
  if (type === 'thought') {
    return html`<details class="tl-thought">
      <summary class="tl"><span class="tl-time mono">${at}</span><span class="tl-dot" aria-hidden="true"></span><span class="ellipsis">${summary(event.text)}</span></summary>
      <div class="tl-more">${event.text || ''}</div>
    </details>`
  }
  if (type === 'tool_call') {
    return html`<div class="tl tl-tool" data-kind=${event.kind || ''}>
      <span class="tl-time mono">${at}</span>
      <span class="tl-dot" aria-hidden="true"></span>
      <code>${event.name || ''}</code>
      <span class="muted ellipsis">${summary(event.input)}</span>
    </div>`
  }
  if (type === 'tool_update') {
    return html`<div class="tl tl-tool-update">
      <span class="tl-time mono">${at}</span>
      <span class="tl-dot" aria-hidden="true"></span>
      <span class="muted">${event.name || ''}${event.status ? ` · ${event.status}` : ''}</span>
      <span class="ellipsis">${summary(event.output)}</span>
    </div>`
  }
  if (type === 'permission') {
    return html`<div class="tl tl-perm">
      <span class="tl-time mono">${at}</span>
      <span class="tl-dot" aria-hidden="true"></span>
      <span>${event.toolKind || ''} · ${event.decision || ''}</span>
    </div>`
  }
  if (type === 'plan') {
    return html`<div class="tl tl-plan">
      <span class="tl-time mono">${at}</span>
      <span class="tl-dot" aria-hidden="true"></span>
      <span>${event.text || ''}</span>
    </div>`
  }
  return html`<div class=${`tl tl-text${last ? ' is-last' : ''}`}>
    <span class="tl-time mono">${at}</span>
    <span class="tl-dot" aria-hidden="true"></span>
    <div class="tl-body text">${who ? html`<span class="tl-who">${who}</span>` : null}${event.text || ''}</div>
  </div>`
}
