/**
 * 页面级共享数据：Bot 列表（含运行状态）、本地智能体目录、环境、待处理。
 * SSE 事件直接改写这里的数据并通知订阅者，页面不必各自轮询。
 */
import { api } from './api.js'
import { onEvent } from './events.js'

const subs = new Set()
export const store = {
  members: [],
  membersLoaded: false,
  membersError: null,
  agents: [],
  agentsLoaded: false,
  agentsError: null,
  scannedAt: null,
  /** 常用目录：以守护进程设置里的 favoriteDirs 为准 */
  favoriteDirs: [],
  /** 环境：Bot 与环境页共用一份列表，SSE 与操作后刷新 */
  environments: [],
  envsLoaded: false,
  envsError: null,
  /** 待处理：四类计数与条目 */
  inbox: { counts: { approval: 0, attention: 0, uncertain: 0, chain: 0 }, items: [] },
  inboxLoaded: false,
  inboxError: null,
}

export function subscribe(fn) {
  subs.add(fn)
  return () => subs.delete(fn)
}
const notify = () => {
  for (const fn of subs) fn(store)
}

export async function loadMembers() {
  try {
    const r = await api.members()
    store.members = r.members || []
    store.membersError = null
  } catch (err) {
    store.membersError = err
  }
  store.membersLoaded = true
  notify()
}

export async function loadAgents() {
  try {
    const r = await api.agents()
    store.agents = r.agents || []
    store.scannedAt = r.scannedAt || null
    store.agentsError = null
  } catch (err) {
    store.agentsError = err
  }
  store.agentsLoaded = true
  notify()
}

export async function loadEnvironments() {
  try {
    const r = await api.environments()
    store.environments = r.environments || []
    store.envsError = null
  } catch (err) {
    store.envsError = err
  }
  store.envsLoaded = true
  notify()
}

export async function loadInbox() {
  try {
    const r = await api.inbox()
    store.inbox = { counts: r.counts || store.inbox.counts, items: r.items || [] }
    store.inboxError = null
  } catch (err) {
    store.inboxError = err
  }
  store.inboxLoaded = true
  notify()
}

/** 待处理的条目总数：左栏角标用 */
export function inboxTotal(counts = store.inbox.counts) {
  return (counts.approval || 0) + (counts.attention || 0) + (counts.uncertain || 0) + (counts.chain || 0)
}

const LEGACY_FAV_KEY = 'ocb.favDirs'
const MAX_FAVS = 12

/**
 * 载入常用目录。旧版本把它存在浏览器 localStorage 里：设置里还没有常用目录而本地有时，
 * 一次性迁移进设置并删除本地副本，之后只认设置。
 */
export async function loadFavorites() {
  try {
    const { favoriteDirs = [] } = await api.settings()
    let list = favoriteDirs
    let legacy = []
    try {
      const v = JSON.parse(localStorage.getItem(LEGACY_FAV_KEY) || '[]')
      legacy = Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.startsWith('/')) : []
    } catch {}
    if (legacy.length) {
      if (!list.length) {
        list = [...new Set(legacy)].slice(0, MAX_FAVS)
        await api.patchSettings({ favoriteDirs: list })
      }
      localStorage.removeItem(LEGACY_FAV_KEY)
    }
    store.favoriteDirs = list
  } catch {
    // 读取失败时保留当前列表，目录选择仍可使用
  }
  notify()
}

/** 收藏或取消收藏一个目录；先更新界面，保存失败时回滚 */
export async function toggleFavorite(path) {
  const prev = store.favoriteDirs
  store.favoriteDirs = prev.includes(path) ? prev.filter((x) => x !== path) : [path, ...prev].slice(0, MAX_FAVS)
  notify()
  try {
    const r = await api.patchSettings({ favoriteDirs: store.favoriteDirs })
    store.favoriteDirs = r.favoriteDirs || store.favoriteDirs
  } catch (err) {
    store.favoriteDirs = prev
    throw err
  } finally {
    notify()
  }
}

export const getMember = (id) => store.members.find((m) => m.id === id)
export const getAgent = (rid) => store.agents.find((a) => a.registryId === rid)
export const getEnvironment = (id) => store.environments.find((e) => e.id === id)

function upsert(m) {
  const i = store.members.findIndex((x) => x.id === m.id)
  if (i >= 0) store.members[i] = m
  else store.members.push(m)
}

export async function refreshMember(id) {
  try {
    upsert(await api.member(id))
  } catch (err) {
    if (err.status === 404) store.members = store.members.filter((m) => m.id !== id)
  }
  notify()
}

/** 运行事件很密（每秒最多一条）：按 Bot 合并成一次刷新 */
const pendingRefresh = new Map()
function scheduleRefresh(id) {
  if (!id || pendingRefresh.has(id)) return
  pendingRefresh.set(
    id,
    setTimeout(() => {
      pendingRefresh.delete(id)
      refreshMember(id)
    }, 400),
  )
}

export function initStoreEvents() {
  onEvent('member.created', ({ id }) => refreshMember(id))
  onEvent('member.updated', ({ id }) => refreshMember(id))
  onEvent('member.removed', ({ id }) => {
    store.members = store.members.filter((m) => m.id !== id)
    notify()
  })
  onEvent('member.status', ({ id, status }) => {
    const m = getMember(id)
    if (m) {
      m.status = status
      notify()
    } else refreshMember(id)
  })
  onEvent('agents.updated', () => loadAgents())
  onEvent('inbox.updated', ({ counts }) => {
    if (counts) store.inbox.counts = counts
    // 条目会跟着计数变（例如刚被批准的那一项没了），拉一次完整列表
    loadInbox()
  })
  for (const type of ['run.started', 'run.updated', 'run.ended']) {
    onEvent(type, ({ run } = {}) => scheduleRefresh(run?.memberId))
  }
  onEvent('resync', () => {
    loadMembers()
    loadAgents()
    loadEnvironments()
    loadInbox()
  })
}

/** 乐观地更新本地状态（操作返回后立即显示，不等 SSE） */
export function setStatus(id, status) {
  const m = getMember(id)
  if (m && status) {
    m.status = status
    notify()
  }
}
