/**
 * Agent 统一执行轨迹（docs/product/trace.md §7）。
 * 纯展示组件：调用方负责请求、实时刷新与旧运行降级。
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { ErrorBlock, StateBlock } from '../ui/blocks.js'
import { clockSeconds, kTokens, shortDuration } from '../core/util.js'

const LANES = [
  { id: 'input', label: t.trace.lanes.input },
  { id: 'model', label: t.trace.lanes.model },
  { id: 'tool', label: t.trace.lanes.tool },
]
const ROW_HEIGHT = 6
const ROW_GAP = 2
const MIN_BAR_WIDTH = 6
const TOOLTIP_ID = 'trace-event-tooltip'
const INSPECTOR_NARROW_WIDTH = 840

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
  const events = Array.isArray(turn?.events) ? turn.events.filter((event) => event.type !== 'usage') : []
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

function relativeTime(event, turn) {
  const start = timeOf(event.startAt)
  const turnStart = timeOf(turn?.startedAt)
  if (start == null || turnStart == null) return ''
  const elapsed = Math.max(0, start - turnStart)
  return elapsed < 1000 ? `+${Math.round(elapsed)} ${t.trace.milliseconds}` : `+${shortDuration(elapsed)}`
}

function turnUser(turn) {
  return turn.userMessage || (turn.events || []).find((event) => event.type === 'user')
}

function taskFirstLine(turn) {
  const user = turnUser(turn)
  const text = textOf(user?.text || user?.content || turn.runId || t.trace.types.user)
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || t.trace.types.user
}

function toolObject(tool) {
  const input = tool?.input ?? {}
  if (typeof input === 'string') return input
  return input.path || input.file_path || input.filePath || input.command || input.query || input.url || tool?.name || t.trace.types['tool_call']
}

function eventBody(event) {
  if (event.type === 'context') return t.trace.viewPrompt
  if (event.type === 'thought') return event.content || event.summary || eventTitle(event)
  if (event.type === 'tool_call') {
    const tool = event.tool || {}
    const object = toolObject(tool)
    return [tool.name || event.title || t.trace.types['tool_call'], object, tool.status].filter(Boolean).join(' · ')
  }
  if (event.type === 'usage') return null
  return event.content || event.summary || eventTitle(event)
}

function locateEvent(id) {
  const element = document.getElementById(id)
  if (!element) return
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  element.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' })
  element.focus({ preventScroll: true })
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
  const [selectionIds, setSelectionIds] = useState(null)
  const [narrow, setNarrow] = useState(false)
  const viewRef = useRef(null)
  const pendingLocate = useRef(null)
  const query = controlledQuery ?? innerQuery
  const normalizedQuery = query.trim().toLocaleLowerCase()

  const selection = useMemo(() => {
    if (!selectionIds) return null
    const selectedTurn = list.find((item) => (item.runId ?? null) === (selectionIds.runId ?? null))
    const selectedEvent = selectedTurn?.events?.find((event) => (event.id || 'event') === selectionIds.eventId)
    return selectedEvent ? { turn: selectedTurn, event: selectedEvent } : null
  }, [list, selectionIds])

  useLayoutEffect(() => {
    const element = viewRef.current
    if (!element) return
    const update = () => setNarrow(element.getBoundingClientRect().width <= INSPECTOR_NARROW_WIDTH)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [list.length])

  useEffect(() => {
    if (selectionIds && !selection) setSelectionIds(null)
  }, [selectionIds, selection])

  const setQuery = (value) => {
    if (controlledQuery === undefined) setInnerQuery(value)
    onQueryChange?.(value)
  }

  const filtered = useMemo(() => list.map((item) => {
    const events = (item.events || []).filter((event) => event.type !== 'usage' && eventMatches(event, normalizedQuery))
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
    if (visibleIds.has(id)) locateEvent(id)
  }, [visibleIds])

  const selectEvent = (id) => {
    let found = null
    for (const item of list) {
      const event = (item.events || []).find((candidate) => eventDomId(item, candidate) === id)
      if (event) { found = { runId: item.runId ?? null, eventId: event.id || 'event' }; break }
    }
    if (!found) return
    if (!visibleIds.has(id)) {
      pendingLocate.current = id
      setQuery('')
    }
    setSelectionIds(found)
  }

  if (loading && !list.length) return html`<${StateBlock} kind="loading" />`
  if (error && !list.length) return html`<${ErrorBlock} error=${error} />`
  if (!list.length) return emptyFallback || html`<${StateBlock} kind="empty" title=${t.trace.empty} />`

  const eventCount = list.reduce((count, item) => count + (item.events || []).filter((event) => event.type !== 'usage').length, 0)
  const matchingEvents = filtered.reduce((count, item) => count + item.events.length, 0)

  return html`<section ref=${viewRef} class=${`trace-view ${selection ? 'has-inspector' : ''} ${narrow ? 'is-narrow' : ''} ${className}`.trim()} data-testid="trace-view">
    ${truncated ? html`<div class="trace-notice" role="status">${t.trace.truncated}</div>` : null}
    <${TraceTimeline} turns=${list} onLocate=${selectEvent} />
    <div class="trace-details-head">
      <div class="trace-details-title">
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
    <div class="trace-workspace">
      ${filtered.length
        ? html`<div class="trace-turns" data-testid="trace-turns">
            ${filtered.map(({ turn: item, events }) => html`<${TraceTurnDetail} key=${item.runId || item.startedAt} turn=${item} events=${events} activeId=${selection ? eventDomId(selection.turn, selection.event) : null} onSelect=${selectEvent} />`)}
          </div>`
        : html`<${StateBlock} kind="empty" title=${t.trace.noResults} />`}
    </div>
    <${TraceInspector} selection=${selection} narrow=${narrow} onClose=${() => setSelectionIds(null)} />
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
    return html`<section class="trace-overview"><p class="muted">${t.trace.noTimeline}</p></section>`
  }

  const ticks = Array.from({ length: 5 }, (_, index) => ({
    fraction: index / 4,
    at: domain.start + domain.duration * (index / 4),
  }))

  return html`<section class="trace-overview" aria-label=${t.trace.overview} data-testid="trace-timeline">
    <div class="trace-chart-layout">
      <div class="trace-lane-labels" aria-hidden="true">
        <div class="trace-axis-spacer"></div>
        ${lanes.map((lane) => html`<div key=${lane.id} class="trace-lane-label" style=${{ height: `${lane.height}px` }}>${lane.label}</div>`)}
      </div>
      <div class="trace-chart-scroll" tabindex="0" role="region" aria-label=${t.trace.scrollRegion} onScroll=${() => { if (Date.now() - shownAt.current > 160) hideTooltip() }}>
        <div class="trace-chart">
          <div class="trace-axis">
            ${ticks.map((tick) => html`<span key=${tick.fraction} style=${{ left: `${tick.fraction * 100}%` }}>${clockSeconds(tick.at)}</span>`)}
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

function TraceTurnDetail({ turn, events, activeId, onSelect }) {
  const duration = turn.startedAt ? Math.max(0, (timeOf(turn.endedAt) ?? Date.now()) - timeOf(turn.startedAt)) : null
  const tokens = turnTokens(turn)

  return html`<article class="trace-turn" data-testid="trace-turn" data-run-id=${turn.runId || ''}>
    <header class="trace-turn-head">
      <h3 class="trace-turn-title">${taskFirstLine(turn)}</h3>
      <div class="trace-turn-facts">
        <span class="trace-turn-number">${t.trace.turn.replace('{n}', turn.index ?? '—')}</span>
        <span class="trace-status" data-status=${turn.status || 'unknown'}>${statusText(turn.status)}</span>
        <span>${duration == null ? '—' : formatDuration(duration)}</span>
        <span>${t.trace.tokens.replace('{n}', kTokens(tokens))}</span>
      </div>
    </header>
    ${turnUser(turn) ? html`<p class="trace-user-text">${textOf(turnUser(turn).text || turnUser(turn).content)}</p>` : null}
    <div class="trace-events">
      ${events.filter((event) => event.type !== 'user' && event.type !== 'usage').map((event) => html`<${TraceEventRow} key=${event.id || `${event.type}-${event.startAt}`} event=${event} turn=${turn} active=${activeId === eventDomId(turn, event)} onSelect=${onSelect} />`)}
    </div>
  </article>`
}

function TraceEventRow({ event, turn, active, onSelect }) {
  const id = eventDomId(turn, event)
  const body = eventBody(event)
  const icon = eventIcon(event)
  const elapsed = timeOf(event.endAt) - timeOf(event.startAt)
  return html`<button
    type="button"
    id=${id}
    class=${`trace-event-row trace-event-${event.type}${active ? ' is-active' : ''}`}
    data-trace-event=${id}
    data-event-type=${event.type}
    onClick=${() => onSelect(id)}
  >
    <span class=${`trace-event-icon ${icon}`} aria-hidden="true">${icon === 'thought' ? '◇' : icon === 'tool_call' ? '›' : icon === 'context' ? '‹' : '·'}</span>
    <span class="trace-event-body">${body}</span>
    <span class="trace-event-time">${elapsed > 0 ? formatDuration(elapsed) : relativeTime(event, turn)}</span>
  </button>`
}

function eventIcon(event) {
  if (event.type === 'tool_call' || event.type === 'permission') return 'tool_call'
  if (event.type === 'thought') return 'thought'
  if (event.type === 'context') return 'context'
  return event.type
}

function TraceInspector({ selection, narrow, onClose }) {
  const dialogRef = useRef(null)
  const triggerRef = useRef(null)
  const suppressClose = useRef(false)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (selection) {
      if (!dialog.open) triggerRef.current = document.activeElement
      if (!dialog.open) {
        if (narrow) dialog.showModal()
        else dialog.show()
      } else if (dialog.matches(':modal') !== narrow) {
        suppressClose.current = true
        dialog.close()
        if (narrow) dialog.showModal()
        else dialog.show()
      }
    } else if (dialog.open) dialog.close()
  }, [selection, narrow])

  const close = () => {
    const dialog = dialogRef.current
    if (!dialog?.open) return
    dialog.close()
    onClose()
    if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true })
    triggerRef.current = null
  }

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || !dialogRef.current?.open) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const selectedEvent = selection?.event
  const selectedTurn = selection?.turn
  return html`<dialog
    ref=${dialogRef}
    class="trace-inspector"
    data-testid="trace-inspector"
    aria-labelledby="trace-inspector-title"
    onCancel=${(event) => { event.preventDefault(); close() }}
    onKeyDown=${(event) => { if (event.key === 'Escape') { event.preventDefault(); close() } }}
    onClose=${() => {
      if (suppressClose.current) {
        suppressClose.current = false
        return
      }
      onClose()
    }}
  >
    ${selection ? html`<header class="trace-inspector-head">
      <div>
        <h2 id="trace-inspector-title">${eventTitle(selectedEvent)}</h2>
        <p>${t.trace.types[selectedEvent.type] || t.trace.types.unknown} · ${taskFirstLine(selectedTurn)}</p>
      </div>
      <button type="button" class="icon-btn" aria-label=${t.trace.closeDetail} onClick=${close}>×</button>
    </header>
    <div class="trace-inspector-body">
      <dl class="trace-inspector-facts">
        <div><dt>${t.trace.startedAt}</dt><dd class="mono">${selectedEvent.startAt || '—'}</dd></div>
        <div><dt>${t.trace.endedAt}</dt><dd class="mono">${selectedEvent.endAt || '—'}</dd></div>
        <div><dt>${t.trace.duration}</dt><dd>${formatDuration(timeOf(selectedEvent.endAt) - timeOf(selectedEvent.startAt))}</dd></div>
        <div><dt>${t.trace.totalTokens}</dt><dd>${kTokens(turnTokens(selectedTurn))} token</dd></div>
      </dl>
      ${selectedEvent.type === 'context' ? html`<${InspectorSection} title=${t.trace.fullPrompt}><pre class="trace-pre">${textOf(selectedEvent.metadata?.prompt ?? selectedEvent.content)}</pre><//>` : null}
      ${selectedEvent.type === 'thought' ? html`<${InspectorSection} title=${t.trace.thought}><pre class="trace-pre">${textOf(selectedEvent.content || selectedEvent.summary)}</pre><//>` : null}
      ${selectedEvent.type === 'tool_call' ? html`
        <${InspectorSection} title=${t.trace.toolInput}><pre class="trace-pre">${textOf(selectedEvent.tool?.input ?? selectedEvent.metadata?.input)}</pre><//>
        <${InspectorSection} title=${t.trace.toolOutput}><pre class="trace-pre">${textOf(selectedEvent.tool?.output ?? selectedEvent.content)}</pre><//>
        <${InspectorSection} title=${t.trace.toolStatus}><p>${selectedEvent.tool?.status || '—'}</p><//>
      ` : null}
      ${selectedEvent.type === 'message' ? html`<${InspectorSection} title=${t.trace.assistantText}><div class="trace-prose">${textOf(selectedEvent.content)}</div><//>` : null}
      ${selectedEvent.type === 'permission' ? html`
        <${InspectorSection} title=${t.trace.decisionTitle}><p>${t.trace.decision.replace('{value}', selectedEvent.metadata?.decision || selectedEvent.decision || '—')}</p><//>
        ${selectedEvent.content ? html`<${InspectorSection} title=${t.trace.permission}><pre class="trace-pre">${textOf(selectedEvent.content)}</pre><//>` : null}
      ` : null}
      ${selectedEvent.type === 'error' ? html`<div class="trace-error" role="alert">${textOf(selectedEvent.content || selectedEvent.summary || t.trace.errorFallback)}</div>` : null}
      ${selectedEvent.type === 'usage' ? html`<${InspectorSection} title=${t.trace.totalTokens}><p>${kTokens(turnTokens(selectedTurn))} token</p><//>` : null}
      ${!['context', 'thought', 'tool_call', 'message', 'permission', 'error', 'usage'].includes(selectedEvent.type) && selectedEvent.content ? html`<${InspectorSection} title=${eventTitle(selectedEvent)}><pre class="trace-pre">${textOf(selectedEvent.content)}</pre><//>` : null}
      ${selectedEvent.metadata && typeof selectedEvent.metadata === 'object' && Object.keys(selectedEvent.metadata).length > 0 ? html`<${InspectorSection} title=${t.trace.metadata}><pre class="trace-pre">${textOf(selectedEvent.metadata)}</pre><//>` : null}
      ${selectedEvent.tokens ? html`<${InspectorSection} title=${t.trace.eventTokens}><${TokenFacts} tokens=${selectedEvent.tokens} /><//>` : null}
    </div>` : null}
  </dialog>`
}

function TokenFacts({ tokens }) {
  if (typeof tokens === 'number') return html`<p>${kTokens(tokens)} token</p>`
  return html`<dl class="trace-usage">${['input', 'output', 'cacheRead'].filter((key) => tokens?.[key] != null).map((key) => html`<div key=${key}><dt>${t.trace.tokenKeys[key]}</dt><dd>${kTokens(tokens[key])}</dd></div>`)}</dl>`
}

function InspectorSection({ title, children }) {
  return html`<section class="trace-inspector-section"><h3>${title}</h3>${children}</section>`
}
