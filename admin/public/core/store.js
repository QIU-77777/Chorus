/**
 * 页面级共享数据：成员列表（含运行状态）与本地智能体目录。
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
  onEvent('resync', () => {
    loadMembers()
    loadAgents()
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
