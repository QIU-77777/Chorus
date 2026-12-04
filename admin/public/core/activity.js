/**
 * 左栏与列表页的一行活动摘要（docs/product/bot-admin.md §5）。
 *
 * 摘要要用到「当前任务前 20 字」，那来自会话标题；MemberView 里只有计数与最近一次运行。
 * 所以这里给每个 Bot 缓存最近一页运行记录与会话列表：第一次用到时各拉一次，
 * 运行事件到达（run.started/updated/ended）时只刷新那个 Bot。
 */
import { api } from './api.js'
import { onEvent } from './events.js'
import { t } from '../ui/i18n.js'
import { relTime, thoughtLabel } from './util.js'
import { outcomeText } from './runfmt.js'

const cache = new Map() // memberId -> { runs, sessions, at }
const inflight = new Map()
const subs = new Set()

const notify = () => {
  for (const fn of subs) fn()
}

export function subscribeActivity(fn) {
  subs.add(fn)
  return () => subs.delete(fn)
}

export const activityOf = (id) => cache.get(id) || { runs: [], sessions: [], at: 0 }

export async function loadActivity(id) {
  if (!id) return
  if (inflight.has(id)) return inflight.get(id)
  const p = (async () => {
    const [runs, sessions] = await Promise.allSettled([api.runs(id), api.sessions(id)])
    const prev = cache.get(id)
    cache.set(id, {
      runs: runs.status === 'fulfilled' ? runs.value.runs || [] : prev?.runs || [],
      sessions: sessions.status === 'fulfilled' ? sessions.value.sessions || [] : prev?.sessions || [],
      error: runs.status === 'rejected' ? runs.reason : null,
      at: Date.now(),
    })
    notify()
  })().finally(() => {
    inflight.delete(id)
  })
  inflight.set(id, p)
  return p
}

let wired = false
/** 运行事件到达时刷新对应 Bot 的缓存（每秒最多一次） */
export function initActivityEvents() {
  if (wired) return
  wired = true
  const pending = new Map()
  for (const type of ['run.started', 'run.updated', 'run.ended']) {
    onEvent(type, ({ run } = {}) => {
      const id = run?.memberId
      if (!id || pending.has(id)) return
      pending.set(
        id,
        setTimeout(() => {
          pending.delete(id)
          if (cache.has(id)) loadActivity(id)
        }, 1000),
      )
    })
  }
}

const cut = (s, n = 20) => {
  const chars = [...String(s || '')]
  return chars.length > n ? `${chars.slice(0, n).join('')}…` : chars.join('')
}

/**
 * 本地智能体上报的可选项（模型名、思考强度名）：列表与头部只需要把 id 换成名字，
 * 每个智能体取一次，取到后通知订阅者重绘。
 */
const caps = new Map()
export function agentCaps(registryId) {
  if (!registryId || registryId === 'unmapped') return null
  if (caps.has(registryId)) return caps.get(registryId)
  caps.set(registryId, null)
  api
    .agentModels(registryId)
    .then((r) => {
      caps.set(registryId, r || null)
      notify()
    })
    .catch(() => {})
  return null
}

const nameIn = (list, id) => (list || []).find((x) => x.id === id)?.name || id

export const modelName = (registryId, id) => (id ? nameIn(agentCaps(registryId)?.models, id) : null)
export const thoughtName = (registryId, id) => (id ? thoughtLabel(nameIn(agentCaps(registryId)?.thoughtLevel?.options, id)) : null)

/**
 * 左栏那一行：工作中显示当前任务的会话标题（前 20 字），空闲显示最近一次运行，停止显示停止原因。
 * @param {object} member MemberView
 * @param {{runs:object[], sessions:object[]}} data activityOf(member.id)
 */
export function activityLine(member, data = { runs: [], sessions: [] }) {
  const st = member?.status || {}
  const runs = data.runs || []
  const active = runs.filter((r) => !r.outcome)
  if (active.length) {
    const run = active[0]
    const session = (data.sessions || []).find((x) => x.key === run.sessionKey)
    const title = session?.title || run.chatName
    return title ? cut(title) : t.status.working
  }
  if (st.state === 'running') {
    const last = member.lastRun
    return last ? `${relTime(last.at)} · ${outcomeText(last)}` : t.status.idle
  }
  if (st.state === 'starting' || st.state === 'stopping') return t.status[st.state]
  if (member?.agent?.registryId === 'unmapped') return t.bot.fix.pickAgent
  if (st.error?.message) return st.error.message
  return t.status.stopped
}

/** 本地智能体与模型的一行小字：Claude Code · Opus 5.5 */
export function harnessLine(member, agent) {
  const rid = member?.agent?.registryId
  if (!rid || rid === 'unmapped') return ''
  const name = agent?.name || rid
  return [name, modelName(rid, member?.agent?.model)].filter(Boolean).join(' · ')
}
