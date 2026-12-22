/**
 * Agent 统一执行轨迹（docs/product/trace.md §7）。
 * 纯展示组件：调用方负责请求、实时刷新与旧运行降级。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { ErrorBlock, StateBlock } from '../ui/blocks.js'
import { kTokens, shortDuration } from '../core/util.js'

const INSPECTOR_NARROW_WIDTH = 840

const timeOf = (value) => {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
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

function eventTitle(event) {
  return event.title || event.tool?.name || t.trace.types[event.type] || t.trace.types.unknown
}

function eventMatches(event, query) {
  if (!query) return true
  if (event.events?.length) return event.events.some((item) => eventMatches(item, query))
  const tool = event.tool || {}
  return [
    event.id, event.type, event.role, event.title, event.summary, event.content,
    tool.name, tool.kind, tool.input, tool.output, tool.status,
    event.metadata, event.tokens,
  ].some((value) => textOf(value).toLocaleLowerCase().includes(query))
}

function groupAssistantEvents(events) {
  const groups = []
  for (const event of events) {
    if (event.type === 'usage') continue
    const assistant = event.type === 'thought' || event.type === 'message'
    const last = groups.at(-1)
    if (assistant && last?.type === 'assistant') {
      last.events.push(event)
      last.endAt = event.endAt || last.endAt
    } else if (assistant) {
      groups.push({ ...event, id: `assistant-${event.id || event.startAt || groups.length}`, type: 'assistant', events: [event] })
    } else {
      groups.push(event)
    }
  }
  for (const group of groups) {
    if (group.type !== 'assistant') continue
    const text = (type) => group.events.filter((event) => event.type === type).map((event) => textOf(event.content || event.summary || '')).filter(Boolean).join('\n\n')
    group.thoughtText = text('thought')
    group.answerText = text('message')
    group.content = group.answerText || group.thoughtText
    group.summary = group.thoughtText
    const titleEvent = group.events.find((event) => event.type === (group.answerText ? 'message' : 'thought'))
    group.title = titleEvent?.title || (group.answerText ? t.trace.assistantText : t.trace.thought)
  }
  return groups
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  return ms > 0 && ms < 1000 ? `${Math.max(1, Math.round(ms))} ${t.trace.milliseconds}` : shortDuration(ms)
}

function formatTimestamp(value) {
  const ms = timeOf(value)
  if (ms == null) return '—'
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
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

function turnNumber(turn) {
  return turn?.index === 0 ? 1 : turn?.index ?? '—'
}

function inspectorTitle(event) {
  return event.title || event.tool?.name || t.trace.openDetail
}

function eventDomId(turn, event) {
  return `trace-${encodeURIComponent(turn.runId || 'turn')}-${encodeURIComponent(event.id || 'event')}`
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

function userEvent(turn) {
  const user = turnUser(turn)
  if (!user) return null
  const event = (turn.events || []).find((item) => item.type === 'user')
  return {
    id: 'user-message',
    type: 'user',
    title: t.trace.types.user,
    content: user.text ?? user.content ?? event?.content ?? '',
    senderName: user.senderName ?? null,
    startAt: user.at ?? event?.startAt ?? turn.startedAt,
  }
}

function taskText(turn) {
  const user = turnUser(turn)
  return textOf(user?.text || user?.content || turn.runId || t.trace.types.user).trim() || t.trace.types.user
}

function taskFirstLine(turn) {
  return taskText(turn).split(/\r?\n/).map((line) => line.trim()).find(Boolean) || t.trace.types.user
}

function eventLabel(event) {
  if (event.type === 'user') return t.trace.eventLabels.user
  if (event.type === 'context') return t.trace.eventLabels.system
  if (event.type === 'tool_call' || event.type === 'permission' || (event.type === 'error' && (event.tool || event.role === 'tool'))) return t.trace.eventLabels.tool
  return t.trace.eventLabels.assistant
}

function eventLabelClass(event) {
  if (event.type === 'user') return 'user'
  if (event.type === 'context') return 'system'
  if (event.type === 'tool_call' || event.type === 'permission' || (event.type === 'error' && (event.tool || event.role === 'tool'))) return 'tool'
  return 'assistant'
}

function toolObject(tool) {
  const input = tool?.input ?? {}
  if (typeof input === 'string') return input
  return input.path || input.file_path || input.filePath || input.command || input.query || input.url || tool?.name || t.trace.types['tool_call']
}

function eventBody(event) {
  if (event.type === 'context') return t.trace.viewPrompt
  if (event.type === 'assistant') return event.answerText || event.thoughtText || eventTitle(event)
  if (event.type === 'thought') return event.content || event.summary || eventTitle(event)
  if (event.type === 'tool_call') {
    const tool = event.tool || {}
    const object = toolObject(tool)
    return [tool.name || event.title || t.trace.types['tool_call'], object, tool.status].filter(Boolean).join(' · ')
  }
  if (event.type === 'usage') return null
  if (event.type === 'error') return `执行错误 · ${event.content || event.summary || eventTitle(event)}`
  if (event.type === 'permission') {
    const decision = event.metadata?.decision || event.decision
    return ['权限请求', event.content || event.summary || eventTitle(event), decision].filter(Boolean).join(' · ')
  }
  return event.content || event.summary || eventTitle(event)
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
  actions = null,
  scrollToLatest = false,
}) {
  const list = useMemo(() => (turns || (turn ? [turn] : [])).filter(Boolean), [turns, turn])
  const grouped = useMemo(() => list.map((item) => ({ turn: item, events: groupAssistantEvents(item.events || []) })), [list])
  const [innerQuery, setInnerQuery] = useState('')
  const [selectionIds, setSelectionIds] = useState(null)
  const [narrow, setNarrow] = useState(false)
  const [viewTop, setViewTop] = useState(0)
  const viewRef = useRef(null)
  const workspaceRef = useRef(null)
  const jumpedRef = useRef(false)
  const query = controlledQuery ?? innerQuery
  const normalizedQuery = query.trim().toLocaleLowerCase()

  const selection = useMemo(() => {
    if (!selectionIds) return null
    const selected = grouped.find((item) => (item.turn.runId ?? null) === (selectionIds.runId ?? null))
    const selectedEvent = selectionIds.user
      ? selected && userEvent(selected.turn)
      : selected?.events?.find((event) => (event.id || 'event') === selectionIds.eventId)
    return selectedEvent ? { turn: selected.turn, event: selectedEvent } : null
  }, [grouped, selectionIds])

  useLayoutEffect(() => {
    const element = viewRef.current
    if (!element) return
    const update = () => {
      const rect = element.getBoundingClientRect()
      setNarrow(rect.width <= INSPECTOR_NARROW_WIDTH)
      setViewTop(Math.max(0, rect.top))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update)
    }
  }, [list.length])

  useEffect(() => {
    if (selectionIds && !selection) setSelectionIds(null)
  }, [selectionIds, selection])

  // 会话详情默认从最近一轮看起：首次拿到轨迹时把滚动容器定位到最后一轮。
  // 只定位一次——之后的实时刷新和「加载更早轨迹」都不抢用户当前的位置。
  useLayoutEffect(() => {
    if (!scrollToLatest || jumpedRef.current || !list.length) return
    const workspace = workspaceRef.current
    const last = workspace?.querySelector('.trace-turn:last-of-type')
    if (!workspace || !last) return
    workspace.scrollTop += last.getBoundingClientRect().top - workspace.getBoundingClientRect().top
    jumpedRef.current = true
  }, [scrollToLatest, list.length])

  const setQuery = (value) => {
    if (controlledQuery === undefined) setInnerQuery(value)
    onQueryChange?.(value)
  }

  const filtered = useMemo(() => grouped.map((item) => {
    const events = item.events.filter((event) => eventMatches(event, normalizedQuery))
    const userText = [item.turn.userMessage?.text, item.turn.userMessage?.senderName].map(textOf).join(' ').toLocaleLowerCase()
    const userMatch = !!normalizedQuery && userText.includes(normalizedQuery)
    const match = !normalizedQuery || userMatch || events.length > 0
    return { turn: item.turn, events, match }
  }).filter((item) => item.match), [grouped, normalizedQuery])

  const selectEvent = (id) => {
    let found = null
    for (const item of grouped) {
      const event = item.events.find((candidate) => eventDomId(item.turn, candidate) === id)
      if (event) { found = { runId: item.turn.runId ?? null, eventId: event.id || 'event' }; break }
    }
    if (!found) return
    setSelectionIds(found)
  }

  if (loading && !list.length) return html`<${StateBlock} kind="loading" />`
  if (error && !list.length) return html`<${ErrorBlock} error=${error} />`
  if (!list.length) return emptyFallback || html`<${StateBlock} kind="empty" title=${t.trace.empty} />`

  const eventCount = grouped.reduce((count, item) => count + item.events.filter((event) => event.type !== 'user').length, 0)
  const matchingEvents = filtered.reduce((count, item) => count + item.events.length, 0)

  return html`<section ref=${viewRef} style=${{ '--trace-top': `${viewTop}px` }} class=${`trace-view ${selection ? 'has-inspector' : ''} ${narrow ? 'is-narrow' : ''} ${className}`.trim()} data-testid="trace-view">
    <div class="trace-toolbar">
      ${truncated ? html`<div class="trace-notice" role="status">${t.trace.truncated}</div>` : null}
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
      ${actions ? html`<div class="trace-actions">${actions}</div>` : null}
    </div>
    <div class="trace-workspace" ref=${workspaceRef}>
      ${filtered.length
        ? html`<div class="trace-turns" data-testid="trace-turns">
            ${filtered.map(({ turn: item, events }) => html`<${TraceTurnDetail} key=${item.runId || item.startedAt} turn=${item} events=${events} activeId=${selection ? eventDomId(selection.turn, selection.event) : null} onSelect=${selectEvent} onUserSelect=${() => setSelectionIds({ runId: item.runId ?? null, user: true })} />`)}
          </div>`
        : html`<${StateBlock} kind="empty" title=${t.trace.noResults} />`}
    </div>
    <${TraceInspector} selection=${selection} onClose=${() => setSelectionIds(null)} />
  </section>`
}

function TraceTurnDetail({ turn, events, activeId, onSelect, onUserSelect }) {
  const duration = turn.startedAt ? Math.max(0, (timeOf(turn.endedAt) ?? Date.now()) - timeOf(turn.startedAt)) : null
  const tokens = turnTokens(turn)
  const user = userEvent(turn)
  const userId = user ? eventDomId(turn, user) : null
  const active = !!userId && activeId === userId
  const Head = user ? 'button' : 'span'

  return html`<article class="trace-turn" data-testid="trace-turn" data-run-id=${turn.runId || ''}>
    <header>
      <h3 class="trace-turn-heading">
        <${Head}
          type=${user ? 'button' : undefined}
          id=${userId || undefined}
          class=${`trace-turn-head${user ? ' trace-turn-trigger' : ''}${active ? ' is-active' : ''}`}
          aria-haspopup=${user ? 'dialog' : undefined}
          aria-expanded=${user ? String(active) : undefined}
          onClick=${user ? onUserSelect : undefined}
        >
          <span class="trace-turn-title">
            <span class="trace-event-label trace-label-user">${t.trace.eventLabels.user}</span>
            <span class="trace-turn-query">${taskText(turn)}</span>
          </span>
          <span class="trace-turn-facts">
            <span class="trace-turn-number">${t.trace.turn.replace('{n}', turnNumber(turn))}</span>
            <span class="trace-status" data-status=${turn.status || 'unknown'}>${statusText(turn.status)}</span>
            <span>${duration == null ? '—' : formatDuration(duration)}</span>
            <span>${t.trace.tokens.replace('{n}', kTokens(tokens))}</span>
          </span>
        <//>
      </h3>
    </header>
    <div class="trace-events">
      ${events.filter((event) => event.type !== 'user' && event.type !== 'usage').map((event) => html`<${TraceEventRow} key=${event.id || `${event.type}-${event.startAt}`} event=${event} turn=${turn} active=${activeId === eventDomId(turn, event)} onSelect=${onSelect} />`)}
    </div>
  </article>`
}

function TraceEventRow({ event, turn, active, onSelect }) {
  const id = eventDomId(turn, event)
  const body = eventBody(event)
  const elapsed = timeOf(event.endAt) - timeOf(event.startAt)
  return html`<button
    type="button"
    id=${id}
    class=${`trace-event-row trace-event-${event.type}${active ? ' is-active' : ''}`}
    data-trace-event=${id}
    data-event-type=${event.type}
    onClick=${() => onSelect(id)}
  >
    <span class=${`trace-event-label trace-label-${eventLabelClass(event)}`}>${eventLabel(event)}</span>
    <span class="trace-event-body">${body}</span>
    <span class="trace-event-time">${elapsed > 0 ? formatDuration(elapsed) : relativeTime(event, turn)}</span>
  </button>`
}

function TraceInspector({ selection, onClose }) {
  const dialogRef = useRef(null)
  const bodyRef = useRef(null)
  const triggerRef = useRef(null)
  const suppressClose = useRef(false)

  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [selection?.turn.runId, selection?.event.id])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (selection) {
      if (!dialog.open) {
        triggerRef.current = document.activeElement
        dialog.show()
      }
    } else if (dialog.open) {
      suppressClose.current = true
      dialog.close()
    }
  }, [selection])

  const close = () => {
    const dialog = dialogRef.current
    if (!dialog?.open) return
    suppressClose.current = true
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
  const turnStart = timeOf(selectedTurn?.startedAt)
  const turnEnd = timeOf(selectedTurn?.endedAt)
  const turnDuration = turnStart != null && turnEnd != null ? turnEnd - turnStart : null
  const facts = selectedEvent?.type === 'user' ? html`<dl class="trace-inspector-facts">
    <div><dt>${t.trace.sender}</dt><dd>${selectedEvent.senderName || '—'}</dd></div>
    <div><dt>${t.trace.sentAt}</dt><dd class="mono">${formatTimestamp(selectedEvent.startAt)}</dd></div>
  </dl>` : html`<dl class="trace-inspector-facts">
    <div><dt>${t.trace.startedAt}</dt><dd class="mono">${formatTimestamp(selectedTurn?.startedAt)}</dd></div>
    <div><dt>${t.trace.endedAt}</dt><dd class="mono">${formatTimestamp(selectedTurn?.endedAt)}</dd></div>
    <div><dt>${t.trace.duration}</dt><dd>${formatDuration(turnDuration)}</dd></div>
    <div><dt>${t.trace.totalTokens}</dt><dd>${kTokens(turnTokens(selectedTurn))} token</dd></div>
  </dl>`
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
      <div class="trace-inspector-title">
        <span class=${`trace-event-label trace-label-${eventLabelClass(selectedEvent)}`}>${eventLabel(selectedEvent)}</span>
        <h2 id="trace-inspector-title" title=${inspectorTitle(selectedEvent)}>${inspectorTitle(selectedEvent)}</h2>
        <p>${t.trace.turn.replace('{n}', turnNumber(selectedTurn))}</p>
      </div>
      <button type="button" class="icon-btn" aria-label=${t.trace.closeDetail} onClick=${close}>×</button>
    </header>
    <div ref=${bodyRef} class="trace-inspector-body" tabindex="0" role="region" aria-labelledby="trace-inspector-title">
      ${facts}
      ${selectedEvent.type === 'user' ? html`<div class="trace-prose">${textOf(selectedEvent.content)}</div>` : null}
      ${selectedEvent.type === 'assistant' ? html`
        ${selectedEvent.thoughtText ? html`<${InspectorSection} title=${t.trace.thought}><div class="trace-reasoning">${selectedEvent.thoughtText}</div><//>` : null}
        ${selectedEvent.answerText ? html`<${InspectorSection} title=${t.trace.assistantText}><div class="trace-prose">${selectedEvent.answerText}</div><//>` : null}
      ` : null}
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
      ${!['user', 'assistant', 'context', 'thought', 'tool_call', 'message', 'permission', 'error', 'usage'].includes(selectedEvent.type) && selectedEvent.content ? html`<${InspectorSection} title=${eventTitle(selectedEvent)}><pre class="trace-pre">${textOf(selectedEvent.content)}</pre><//>` : null}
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
