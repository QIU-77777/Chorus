/**
 * Agent 统一执行轨迹（docs/product/trace.md §7）。
 * 纯展示组件：调用方负责请求、实时刷新与旧运行降级。
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { ErrorBlock, StateBlock } from '../ui/blocks.js'
import { clockSeconds, clockTime, kTokens, shortDuration } from '../core/util.js'

const LANES = [
  { id: 'input', label: t.trace.lanes.input },
  { id: 'model', label: t.trace.lanes.model },
  { id: 'tool', label: t.trace.lanes.tool },
]
const ROW_HEIGHT = 16
const ROW_GAP = 4
const MIN_BAR_WIDTH = 6
const TOOLTIP_ID = 'trace-event-tooltip'

const timeOf = (value) => {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export function eventLane(event) {
  if (event?.type === 'user' || event?.type === 'context') return 'input'
  if (event?.type === 'tool_call' || event?.type === 'permission') return 'tool'
  if (event?.type === 'error') {
    if (event?.metadata?.lane === 'input' || event?.metadata?.lane === 'model' || event?.metadata?.lane === 'tool') return event.metadata.lane
    return event?.tool || event?.role === 'tool' ? 'tool' : 'model'
  }
  return 'model'
}

function textOf(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function clip(value, length = 140) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > length ? `${text.slice(0, length)}…` : text
}

function eventTitle(event) {
  return event.title || event.tool?.name || t.trace.types[event.type] || t.trace.types.unknown
}

function eventSummary(event) {
  if (event.summary) return event.summary
  if (event.type === 'tool_call') return event.tool?.output ?? event.tool?.input ?? event.content
  return event.content
}

function eventEnd(event, fallback) {
  return timeOf(event.endAt) ?? timeOf(event.startAt) ?? fallback
}

function eventMatches(event, query) {
  if (!query) return true
  const tool = event.tool || {}
  return [
    event.id, event.type, event.role, event.title, event.summary, event.content,
    tool.name, tool.kind, tool.input, tool.output, tool.status,
    event.metadata, event.tokens,
  ].some((value) => textOf(value).toLocaleLowerCase().includes(query))
}

function turnEvents(turn) {
  const events = Array.isArray(turn?.events) ? [...turn.events] : []
  if (turn?.userMessage && !events.some((event) => event.type === 'user')) {
    events.push({
      id: `${turn.runId || 'turn'}-user`,
      type: 'user',
      role: 'user',
      startAt: turn.userMessage.at || turn.startedAt,
      endAt: turn.userMessage.at || turn.startedAt,
      title: turn.userMessage.senderName || t.trace.types.user,
      content: turn.userMessage.text,
      summary: turn.userMessage.text,
    })
  }
  return events
    .map((event, index) => ({ event, index, start: timeOf(event.startAt) }))
    .filter((item) => item.start != null)
    .sort((a, b) => a.start - b.start || a.index - b.index)
}

function domainOf(turns) {
  let start = Infinity
  let end = -Infinity
  for (const turn of turns) {
    const turnStart = timeOf(turn.startedAt)
    const turnEnd = timeOf(turn.endedAt)
    if (turnStart != null) start = Math.min(start, turnStart)
    if (turnEnd != null) end = Math.max(end, turnEnd)
    for (const { event, start: eventStart } of turnEvents(turn)) {
      start = Math.min(start, eventStart)
      end = Math.max(end, eventEnd(event, eventStart))
    }
  }
  if (!Number.isFinite(start)) start = 0
  if (!Number.isFinite(end) || end < start) end = start
  return { start, end, duration: Math.max(1, end - start) }
}

/** 同一泳道内的重叠事件分成子行，避免色块互相遮挡。 */
export function buildTraceLayout(turns) {
  const domain = domainOf(turns)
  const all = turns.flatMap((turn) => turnEvents(turn).map(({ event, start }) => ({ event, turn, start, end: eventEnd(event, start) })))
  const lanes = LANES.map((lane) => {
    const items = all.filter((item) => eventLane(item.event) === lane.id).sort((a, b) => a.start - b.start || a.end - b.end)
    const rows = []
    for (const item of items) {
      let row = rows.find((candidate) => item.start >= candidate.end)
      if (!row) {
        row = { end: -Infinity, items: [] }
        rows.push(row)
      }
      row.items.push(item)
      row.end = Math.max(row.end, item.end)
    }
    return { ...lane, rows, height: Math.max(ROW_HEIGHT, rows.length * ROW_HEIGHT + (rows.length - 1) * ROW_GAP) }
  })
  return { domain, lanes }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  return ms > 0 && ms < 1000 ? `${Math.max(1, Math.round(ms))} ${t.trace.milliseconds}` : shortDuration(ms)
}

function tokensOf(value) {
  if (typeof value === 'number') return value
  if (!value || typeof value !== 'object') return 0
  return (value.input || 0) + (value.output || 0) + (value.cacheRead || 0)
}

function turnTokens(turn) {
  if (turn?.tokens != null) return tokensOf(turn.tokens)
  return (turn?.events || []).reduce((total, event) => total + tokensOf(event.tokens), 0)
}

function statusText(status) {
  return t.trace.status[status] || t.trace.status.unknown
}

function eventDomId(turn, event) {
  return `trace-${encodeURIComponent(turn.runId || 'turn')}-${encodeURIComponent(event.id || 'event')}`
}

function turnUserId(turn) {
  const event = (turn.events || []).find((item) => item.type === 'user')
  return eventDomId(turn, event || { id: `${turn.runId || 'turn'}-user` })
}

function locateEvent(id, active) {
  const element = document.getElementById(id)
  if (!element) return
  const disclosure = element.closest('details')
  if (disclosure) disclosure.open = true
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  element.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' })
  element.focus({ preventScroll: true })
  active(id)
}

export function TraceView({
  turn = null,
  turns = null,
  truncated = false,
  loading = false,
  error = null,
  emptyFallback = null,
  title = t.trace.title,
  query: controlledQuery,
  onQueryChange,
  className = '',
}) {
  const list = useMemo(() => (turns || (turn ? [turn] : [])).filter(Boolean), [turns, turn])
  const [innerQuery, setInnerQuery] = useState('')
  const [activeId, setActiveId] = useState(null)
  const pendingLocate = useRef(null)
  const query = controlledQuery ?? innerQuery
  const normalizedQuery = query.trim().toLocaleLowerCase()

  const setQuery = (value) => {
    if (controlledQuery === undefined) setInnerQuery(value)
    onQueryChange?.(value)
  }

  const filtered = useMemo(() => list.map((item) => {
    const events = (item.events || []).filter((event) => eventMatches(event, normalizedQuery))
    const userText = [item.userMessage?.text, item.userMessage?.senderName].map(textOf).join(' ').toLocaleLowerCase()
    const userMatch = !!normalizedQuery && userText.includes(normalizedQuery)
    const match = !normalizedQuery || userMatch || events.length > 0
    return { turn: item, events, match }
  }).filter((item) => item.match), [list, normalizedQuery])

  const visibleIds = useMemo(() => new Set(filtered.flatMap(({ turn: item, events }) => [
    ...events.map((event) => eventDomId(item, event)),
    ...(item.userMessage || item.events?.some((event) => event.type === 'user') ? [turnUserId(item)] : []),
  ])), [filtered])

  useEffect(() => {
    if (!pendingLocate.current) return
    const id = pendingLocate.current
    pendingLocate.current = null
    if (visibleIds.has(id)) locateEvent(id, setActiveId)
  }, [visibleIds])

  const locate = (id) => {
    if (!visibleIds.has(id)) {
      pendingLocate.current = id
      setQuery('')
      return
    }
    locateEvent(id, setActiveId)
  }

  if (loading && !list.length) return html`<${StateBlock} kind="loading" />`
  if (error && !list.length) return html`<${ErrorBlock} error=${error} />`
  if (!list.length) return emptyFallback || html`<${StateBlock} kind="empty" title=${t.trace.empty} />`

  const eventCount = list.reduce((count, item) => count + (item.events || []).length, 0)
  const matchingEvents = filtered.reduce((count, item) => count + item.events.length, 0)

  return html`<section class=${`trace-view ${className}`.trim()} data-testid="trace-view">
    ${truncated ? html`<div class="trace-notice" role="status">${t.trace.truncated}</div>` : null}
    <${TraceTimeline} turns=${list} onLocate=${locate} />
    <div class="trace-details-head">
      <div>
        <h2>${title}</h2>
        <p class="muted">${t.trace.summary.replace('{turns}', list.length).replace('{events}', eventCount)}</p>
      </div>
      <label class="trace-search">
        <span class="sr-only">${t.trace.searchLabel}</span>
        <input
          type="search"
          value=${query}
          placeholder=${t.trace.searchPlaceholder}
          aria-label=${t.trace.searchLabel}
          onInput=${(event) => setQuery(event.currentTarget.value)}
          data-testid="trace-search"
        />
        ${query ? html`<button type="button" class="trace-search-clear" aria-label=${t.trace.clearSearch} onClick=${() => setQuery('')}>×</button>` : null}
      </label>
    </div>
    ${normalizedQuery ? html`<p class="trace-result-count" role="status">${t.trace.results.replace('{turns}', filtered.length).replace('{events}', matchingEvents)}</p>` : null}
    ${filtered.length
      ? html`<div class="trace-turns" data-testid="trace-turns">
          ${filtered.map(({ turn: item, events }) => html`<${TraceTurnDetail} key=${item.runId || item.startedAt} turn=${item} events=${events} activeId=${activeId} onLocate=${locate} />`)}
        </div>`
      : html`<${StateBlock} kind="empty" title=${t.trace.noResults} />`}
  </section>`
}

function TraceTimeline({ turns, onLocate }) {
  const { domain, lanes } = useMemo(() => buildTraceLayout(turns), [turns])
  const tooltipId = `${TOOLTIP_ID}-${useId()}`
  const [tooltip, setTooltip] = useState(null)
  const tooltipRef = useRef(null)
  const hideTimer = useRef(null)
  const shownAt = useRef(0)

  const clearHide = () => clearTimeout(hideTimer.current)
  const hideTooltip = (delay = 0) => {
    clearHide()
    if (delay) hideTimer.current = setTimeout(() => setTooltip(null), delay)
    else setTooltip(null)
  }
  useEffect(() => () => clearHide(), [])
  useEffect(() => {
    if (!tooltip) return
    const onKeyDown = (event) => { if (event.key === 'Escape') setTooltip(null) }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [tooltip])

  useLayoutEffect(() => {
    const element = tooltipRef.current
    if (!tooltip || !element) return
    if (typeof element.showPopover === 'function' && !element.matches(':popover-open')) element.showPopover()
    const width = Math.min(300, window.innerWidth - 16)
    element.style.inlineSize = `${width}px`
    const height = element.offsetHeight
    const left = Math.min(window.innerWidth - width - 8, Math.max(8, tooltip.rect.left + tooltip.rect.width / 2 - width / 2))
    const above = tooltip.rect.top - height - 8
    const top = above >= 8 ? above : Math.min(window.innerHeight - height - 8, tooltip.rect.bottom + 8)
    element.style.left = `${left}px`
    element.style.top = `${Math.max(8, top)}px`
  }, [tooltip])

  const showTooltip = (element, event, turn) => {
    clearHide()
    shownAt.current = Date.now()
    setTooltip({ event, turn, rect: element.getBoundingClientRect() })
  }

  if (!lanes.some((lane) => lane.rows.length)) {
    return html`<section class="trace-overview card"><div class="section"><h2>${t.trace.overview}</h2><p class="muted">${t.trace.noTimeline}</p></div></section>`
  }

  const ticks = Array.from({ length: 5 }, (_, index) => ({
    fraction: index / 4,
    at: domain.start + domain.duration * (index / 4),
  }))

  return html`<section class="trace-overview card" aria-label=${t.trace.overview} data-testid="trace-timeline">
    <div class="trace-overview-head">
      <h2>${t.trace.overview}</h2>
      <div class="trace-legend" aria-label=${t.trace.legend}>
        ${['user', 'context', 'thought', 'message', 'tool_call'].map((type) => html`<span key=${type}><i class=${`trace-swatch trace-kind-${type}`}></i>${t.trace.types[type]}</span>`)}
      </div>
    </div>
    <div class="trace-chart-layout">
      <div class="trace-lane-labels" aria-hidden="true">
        <div class="trace-axis-spacer"></div>
        ${lanes.map((lane) => html`<div key=${lane.id} class="trace-lane-label" style=${{ height: `${lane.height}px` }}>${lane.label}</div>`)}
      </div>
      <div class="trace-chart-scroll" tabindex="0" role="region" aria-label=${t.trace.scrollRegion} onScroll=${() => { if (Date.now() - shownAt.current > 160) hideTooltip() }}>
        <div class="trace-chart">
          <div class="trace-axis">
            ${ticks.map((tick) => html`<span key=${tick.fraction} style=${{ left: `${tick.fraction * 100}%` }}>${domain.duration >= 86400e3 ? clockTime(tick.at) : clockSeconds(tick.at)}</span>`)}
          </div>
          ${lanes.map((lane) => html`<div key=${lane.id} class="trace-lane" data-lane=${lane.id} style=${{ height: `${lane.height}px` }}>
            ${lane.rows.flatMap((row, rowIndex) => row.items.map(({ event, turn, start, end }) => {
              const id = eventDomId(turn, event)
              const left = ((start - domain.start) / domain.duration) * 100
              const width = ((end - start) / domain.duration) * 100
              const label = `${eventTitle(event)} · ${t.trace.types[event.type] || t.trace.types.unknown} · ${formatDuration(end - start)}`
              return html`<button
                key=${id}
                type="button"
                class=${`trace-bar trace-kind-${event.type}`}
                style=${{ left: `${left}%`, width: `${width}%`, top: `${rowIndex * (ROW_HEIGHT + ROW_GAP)}px`, minInlineSize: `${MIN_BAR_WIDTH}px` }}
                aria-label=${label}
                aria-describedby=${tooltip?.event === event ? tooltipId : undefined}
                data-event-id=${id}
                onMouseEnter=${(e) => showTooltip(e.currentTarget, event, turn)}
                onMouseLeave=${() => hideTooltip(100)}
                onFocus=${(e) => showTooltip(e.currentTarget, event, turn)}
                onBlur=${() => hideTooltip()}
                onKeyDown=${(e) => { if (e.key === 'Escape') hideTooltip() }}
                onClick=${() => { hideTooltip(); onLocate(id) }}
              ></button>`}
            ))}
          </div>`)}
        </div>
      </div>
    </div>
    ${tooltip ? html`<div
      id=${tooltipId}
      ref=${tooltipRef}
      class="trace-tooltip"
      popover="manual"
      role="tooltip"
      onMouseEnter=${clearHide}
      onMouseLeave=${() => hideTooltip(100)}
    >
      <strong>${eventTitle(tooltip.event)}</strong>
      <span>${t.trace.types[tooltip.event.type] || t.trace.types.unknown} · ${formatDuration(eventEnd(tooltip.event, timeOf(tooltip.event.startAt)) - timeOf(tooltip.event.startAt))}</span>
      ${eventSummary(tooltip.event) ? html`<p>${clip(eventSummary(tooltip.event), 220)}</p>` : null}
    </div>` : null}
  </section>`
}

function TraceTurnDetail({ turn, events, activeId, onLocate }) {
  const user = turn.userMessage || (turn.events || []).find((event) => event.type === 'user')
  const userId = turnUserId(turn)
  const duration = turn.startedAt ? Math.max(0, (timeOf(turn.endedAt) ?? Date.now()) - timeOf(turn.startedAt)) : null
  const tokens = turnTokens(turn)

  return html`<article class="trace-turn" data-testid="trace-turn" data-run-id=${turn.runId || ''}>
    <header class="trace-turn-head">
      <div class="trace-turn-title">
        <span class="label-eyebrow">${t.trace.turn.replace('{n}', turn.index ?? '—')}</span>
        <span class="pill trace-status" data-status=${turn.status || 'unknown'}>${statusText(turn.status)}</span>
      </div>
      <div class="trace-turn-facts">
        <span>${turn.startedAt ? clockSeconds(turn.startedAt) : '—'}</span>
        <span>${duration == null ? '—' : formatDuration(duration)}</span>
        <span>${t.trace.tokens.replace('{n}', kTokens(tokens))}</span>
      </div>
    </header>
    ${user ? html`<div
      id=${userId}
      class=${`trace-user-message${activeId === userId ? ' is-active' : ''}`}
      tabindex="-1"
      data-trace-event=${userId}
    >
      <div class="trace-user-meta"><span>${user.senderName || t.trace.types.user}</span><time>${user.at ? clockSeconds(user.at) : ''}</time></div>
      <p>${textOf(user.text || user.content)}</p>
    </div>` : null}
    <div class="trace-events">
      ${events.filter((event) => event.type !== 'user').map((event) => html`<${TraceEventDetail} key=${event.id || `${event.type}-${event.startAt}`} event=${event} turn=${turn} active=${activeId === eventDomId(turn, event)} />`)}
    </div>
  </article>`
}

function EventFrame({ event, turn, active, children }) {
  const id = eventDomId(turn, event)
  return html`<article
    id=${id}
    class=${`trace-event trace-event-${event.type}${active ? ' is-active' : ''}`}
    tabindex="-1"
    data-trace-event=${id}
    data-event-type=${event.type}
  >
    <div class="trace-event-meta">
      <time class="mono">${event.startAt ? clockSeconds(event.startAt) : '—'}</time>
      <span class="trace-event-type">${t.trace.types[event.type] || t.trace.types.unknown}</span>
      <span class="mono">${formatDuration(timeOf(event.endAt) - timeOf(event.startAt))}</span>
      ${event.tool?.status ? html`<span class="tag">${event.tool.status}</span>` : null}
    </div>
    <h4>${eventTitle(event)}</h4>
    ${event.summary ? html`<p class="trace-event-summary">${textOf(event.summary)}</p>` : null}
    ${children}
  </article>`
}

function TraceEventDetail({ event, turn, active }) {
  if (event.type === 'context') {
    const prompt = event.metadata?.prompt ?? event.content ?? ''
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
      <details class="fold trace-disclosure">
        <summary>${t.trace.expandContext}</summary>
        <div class="fold-body"><pre class="trace-pre">${textOf(prompt)}</pre></div>
      </details>
    <//>`
  }
  if (event.type === 'thought') {
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
      <details class="fold trace-disclosure">
        <summary>${t.trace.expandThought}</summary>
        <div class="fold-body"><pre class="trace-pre">${textOf(event.content)}</pre></div>
      </details>
    <//>`
  }
  if (event.type === 'tool_call') {
    const tool = event.tool || {}
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
      <div class="trace-tool-fields">
        <details class="fold trace-disclosure">
          <summary>${t.trace.toolInput}</summary>
          <div class="fold-body"><pre class="trace-pre">${textOf(tool.input ?? event.metadata?.input)}</pre></div>
        </details>
        <details class="fold trace-disclosure">
          <summary>${t.trace.toolOutput}</summary>
          <div class="fold-body"><pre class="trace-pre">${textOf(tool.output ?? event.content)}</pre></div>
        </details>
      </div>
    <//>`
  }
  if (event.type === 'message') {
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}><div class="trace-prose">${textOf(event.content)}</div><//>`
  }
  if (event.type === 'usage') {
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
      <dl class="trace-usage">
        ${['input', 'output', 'cacheRead'].filter((key) => event.tokens?.[key] != null).map((key) => html`<div key=${key}><dt>${t.trace.tokenKeys[key]}</dt><dd>${kTokens(event.tokens[key])}</dd></div>`)}
      </dl>
    <//>`
  }
  if (event.type === 'permission') {
    const decision = event.metadata?.decision || event.decision
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
      ${decision ? html`<p class="trace-decision">${t.trace.decision.replace('{value}', decision)}</p>` : null}
      ${event.content ? html`<pre class="trace-pre">${textOf(event.content)}</pre>` : null}
    <//>`
  }
  if (event.type === 'error') {
    return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
      <div class="trace-error" role="alert">${textOf(event.content || event.summary || t.trace.errorFallback)}</div>
    <//>`
  }
  return html`<${EventFrame} event=${event} turn=${turn} active=${active}>
    ${event.content ? html`<pre class="trace-pre">${textOf(event.content)}</pre>` : null}
  <//>`
}
