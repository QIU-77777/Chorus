/**
 * 会话历史的只读视图（GET /api/members/:id/sessions 及其 messages）。
 * 数据来源：state.json 里的话题绑定（key → 桥接会话）与 sessions/ 下的消息历史。
 */
import { existsSync, readFileSync } from 'node:fs'
import { SessionIndex } from './sessions.js'

const iso = (ms) => new Date(ms || 0).toISOString()

/** 读 state.json 的绑定表；成员运行时优先用内存里的 Store，磁盘落盘有 300ms 防抖 */
function bindingsOf(layout, id, live) {
  if (live?.store) return Object.values(live.store.data.chats || {})
  try {
    if (existsSync(layout.memberStateJson(id))) {
      const raw = JSON.parse(readFileSync(layout.memberStateJson(id), 'utf8'))
      return Object.values(raw.chats || {})
    }
  } catch {
    /* 损坏的状态文件当作没有绑定 */
  }
  return []
}

function sessionsOf(layout, id, live) {
  return live?.sessions || new SessionIndex(layout.memberSessionsDir(id))
}

export function listSessions({ layout, live }, id, { limit = 50, cursor = null } = {}) {
  const idx = sessionsOf(layout, id, live)
  const items = []
  for (const b of bindingsOf(layout, id, live)) {
    const s = b.sessionId ? idx.get(b.sessionId) : null
    if (!s) continue
    const thread = String(b.key).startsWith('root:')
    const admin = String(b.chatId || b.key).startsWith('admin:')
    const routine = b.kind === 'routine' || s.kind === 'routine' || String(b.key).startsWith('routine:')
    items.push({
      key: b.key,
      kind: routine ? 'routine' : admin ? 'admin' : thread ? 'thread' : 'chat',
      routineId: routine ? b.routineId || s.routineId || String(b.key).slice('routine:'.length) : null,
      chatId: b.chatId,
      chatName: b.chatName || null,
      threadId: thread ? b.replyTo || String(b.key).slice('root:'.length) : null,
      title: s.title || null,
      updatedAt: iso(s.time?.updated),
      messageCount: s.messageCount || 0,
    })
  }
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const start = Math.max(0, Number.parseInt(cursor, 10) || 0)
  const n = Math.min(Math.max(1, Number(limit) || 50), 200)
  const page = items.slice(start, start + n)
  return { sessions: page, nextCursor: start + n < items.length ? String(start + n) : null }
}

/**
 * @param {boolean} [withEvents] 连助手消息上的事件时间线一起返回。
 *   会话详情要按时间线展示（与运行详情同一套版式），所以需要 events；
 *   admin 本地对话只要正文，不带。
 * @returns {{messages:object[], nextBefore:string|null}|null} 找不到该 key 返回 null
 */
export function listMessages({ layout, live }, id, key, { limit = 100, before = null, withEvents = false } = {}) {
  const idx = sessionsOf(layout, id, live)
  const b = bindingsOf(layout, id, live).find((x) => x.key === key)
  if (!b?.sessionId || !idx.get(b.sessionId)) return null
  const all = idx.messages(b.sessionId)
  const end = before === null || before === undefined || before === '' ? all.length : Math.min(all.length, Math.max(0, Number.parseInt(before, 10) || 0))
  const n = Math.min(Math.max(1, Number(limit) || 100), 500)
  const start = Math.max(0, end - n)
  return {
    messages: all.slice(start, end).map((m) => (withEvents ? m : (({ events: _events, ...rest }) => rest)(m))),
    nextBefore: start > 0 ? String(start) : null,
  }
}

/**
 * 某次运行在会话历史里留下的事件时间线。运行还在跑时由调用方从内存取；
 * 这里只读落盘的消息，旧运行没有 runId 就没有时间线，不补造（规格 §9.5）。
 */
export function runEvents({ layout, live }, id, sessionKey, runId) {
  if (!sessionKey || !runId) return []
  const idx = sessionsOf(layout, id, live)
  const b = bindingsOf(layout, id, live).find((x) => x.key === sessionKey)
  if (!b?.sessionId) return []
  const out = []
  for (const m of idx.messages(b.sessionId)) {
    if (m.runId !== runId) continue
    out.push(...(Array.isArray(m.events) && m.events.length ? m.events : [{ at: m.at, type: 'text', role: m.role, text: m.text }]))
  }
  return out
}

/** 某次运行的事件时间线：运行中从内存取，已结束读落盘消息 */
export function eventsOfRun({ layout, live }, id, run) {
  if (!run) return []
  const liveEvents = live?.bridge?.liveRunEvents?.(run.runId)
  if (liveEvents) return liveEvents
  return runEvents({ layout, live }, id, run.sessionKey, run.runId)
}
