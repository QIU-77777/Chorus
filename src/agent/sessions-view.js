/**
 * 会话历史的只读视图（GET /api/members/:id/sessions 及其 messages）。
 * 数据来源：state.json 里的话题绑定（key → 桥接会话）、sessions/ 下的消息历史、sessions/imported/ 下迁移而来的只读记录。
 */
import { existsSync, readFileSync } from 'node:fs'
import { SessionIndex } from './sessions.js'

const iso = (ms) => new Date(ms || 0).toISOString()
export const IMPORTED_PREFIX = 'imported/'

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
    items.push({
      key: b.key,
      kind: thread ? 'thread' : 'chat',
      chatId: b.chatId,
      chatName: b.chatName || null,
      threadId: thread ? b.replyTo || String(b.key).slice('root:'.length) : null,
      title: s.title || null,
      updatedAt: iso(s.time?.updated),
      messageCount: s.messageCount || 0,
      readonly: false,
      imported: false,
    })
  }
  for (const r of idx.importedList()) {
    items.push({
      key: IMPORTED_PREFIX + r.importId,
      kind: r.kind === 'thread' ? 'thread' : 'chat',
      chatId: r.chatId || null,
      chatName: r.chatName || null,
      threadId: r.threadId || null,
      title: r.title || null,
      updatedAt: r.updatedAt || iso(0),
      messageCount: Array.isArray(r.messages) ? r.messages.length : 0,
      readonly: true,
      imported: true,
    })
  }
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const start = Math.max(0, Number.parseInt(cursor, 10) || 0)
  const n = Math.min(Math.max(1, Number(limit) || 50), 200)
  const page = items.slice(start, start + n)
  return { sessions: page, nextCursor: start + n < items.length ? String(start + n) : null }
}

/** @returns {{messages:object[], nextBefore:string|null}|null} 找不到该 key 返回 null */
export function listMessages({ layout, live }, id, key, { limit = 100, before = null } = {}) {
  const idx = sessionsOf(layout, id, live)
  let all
  if (key.startsWith(IMPORTED_PREFIX)) {
    const rec = idx.importedList().find((r) => r.importId === key.slice(IMPORTED_PREFIX.length))
    if (!rec) return null
    all = (rec.messages || []).map((m, i) => ({ id: m.id || `${rec.importId}:${i + 1}`, role: m.role, text: m.text || '', senderName: m.senderName || null, at: m.at || null, toolSummary: m.toolSummary || null }))
  } else {
    const b = bindingsOf(layout, id, live).find((x) => x.key === key)
    if (!b?.sessionId || !idx.get(b.sessionId)) return null
    all = idx.messages(b.sessionId)
  }
  const end = before === null || before === undefined || before === '' ? all.length : Math.min(all.length, Math.max(0, Number.parseInt(before, 10) || 0))
  const n = Math.min(Math.max(1, Number(limit) || 100), 500)
  const start = Math.max(0, end - n)
  return { messages: all.slice(start, end), nextBefore: start > 0 ? String(start) : null }
}
