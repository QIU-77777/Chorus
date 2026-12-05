/**
 * SSE 事件通道（契约 §5.5）。EventSource 自带断线重连与 Last-Event-ID；
 * hello 事件带 resync:true 时说明缓冲区已放不下漏掉的事件，通知订阅者重新拉取列表。
 */
import { isMock, mock } from './api.js'

const handlers = new Map() // type 或 '*' -> Set<fn>
let source = null
const statusHandlers = new Set()
let connected = false

function dispatch(type, data) {
  for (const fn of handlers.get(type) || []) fn(data, type)
  for (const fn of handlers.get('*') || []) fn(data, type)
}

const TYPES = ['member.created', 'member.updated', 'member.removed', 'member.status', 'flow.updated', 'agents.updated', 'member.message', 'admin.message', 'admin.card', 'run.started', 'run.updated', 'run.ended', 'trace.updated', 'inbox.updated']

function setConnected(v) {
  if (connected === v) return
  connected = v
  for (const fn of statusHandlers) fn(v)
}

export function startEvents() {
  if (source) return
  if (isMock) {
    mock.subscribe((type, data) => dispatch(type, data))
    setConnected(true)
    return
  }
  source = new EventSource('/api/events')
  source.addEventListener('hello', (e) => {
    setConnected(true)
    let d = {}
    try {
      d = JSON.parse(e.data)
    } catch {}
    if (d.resync) dispatch('resync', {})
  })
  for (const t of TYPES) {
    source.addEventListener(t, (e) => {
      try {
        dispatch(t, JSON.parse(e.data))
      } catch {}
    })
  }
  source.onerror = () => setConnected(false)
}

export function stopEvents() {
  source?.close()
  source = null
  setConnected(false)
}

/** 订阅某类事件（'*' 为全部）；返回取消函数 */
export function onEvent(type, fn) {
  if (!handlers.has(type)) handlers.set(type, new Set())
  handlers.get(type).add(fn)
  return () => handlers.get(type)?.delete(fn)
}

export function onConnection(fn) {
  statusHandlers.add(fn)
  return () => statusHandlers.delete(fn)
}
export const isConnected = () => connected
