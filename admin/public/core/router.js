/**
 * 哈希路由。选择哈希而不是历史路由，是因为守护进程只托管静态文件，
 * 刷新任意页面都不需要服务端回退规则。
 *
 * 路径（docs/product/bot-admin.md §5）：
 *   #/  #/welcome  #/new  #/inbox  #/envs  #/envs/:envId  #/agents  #/settings
 *   #/m/:id  #/m/:id/:tab  #/m/:id/sessions/:key  #/runs/:runId?m=<id>
 * 旧的深链接（#/m/:id/identity|directory|access|chats|sessions）换成新标签页。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'

export const BOT_TABS = ['workspace', 'profile', 'environment', 'collaborate', 'account', 'logs']
const LEGACY_TABS = { identity: 'account', directory: 'profile', access: 'collaborate', chats: 'collaborate', chat: 'workspace', activity: 'workspace', sessions: 'workspace' }

export function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#/, '') || '/'
  const [path, qs = ''] = raw.split('?')
  const seg = path.split('/').filter(Boolean).map(decodeURIComponent)
  const query = Object.fromEntries(new URLSearchParams(qs))
  const r = (name, params = {}) => ({ name, params, query })
  if (!seg.length) return r('wall')
  switch (seg[0]) {
    case 'welcome':
      return r('welcome')
    case 'new':
      return r('wizard')
    case 'settings':
      return r('settings')
    case 'inbox':
      return r('inbox')
    case 'agents':
      return r('agents')
    case 'envs':
      return seg[1] ? r('env', { envId: seg[1] }) : r('envs')
    case 'runs':
      return seg[1] ? r('run', { runId: seg[1], id: query.m || null }) : r('wall')
    case 'm': {
      if (!seg[1]) return r('wall')
      const id = seg[1]
      if (seg[2] === 'sessions' && seg[3]) return r('member', { id, tab: 'workspace', session: seg[3] })
      const tab = seg[2] || 'workspace'
      if (LEGACY_TABS[tab]) return { ...r('member', { id, tab: LEGACY_TABS[tab] }), redirect: `/m/${encodeURIComponent(id)}/${LEGACY_TABS[tab]}` }
      return r('member', { id, tab: BOT_TABS.includes(tab) ? tab : 'workspace' })
    }
    default:
      return r('wall')
  }
}

export function navigate(path, { replace = false } = {}) {
  const target = `#${path}`
  if (location.hash === target) {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    return
  }
  if (replace) location.replace(target)
  else location.hash = target
}

/** 当前路由；hash 变化时组件跟着重绘。旧深链接就地换成新地址，不留在历史里 */
export function useRoute() {
  const [route, setRoute] = useState(() => parseHash())
  useEffect(() => {
    const onChange = () => setRoute(parseHash())
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  useEffect(() => {
    if (route.redirect) navigate(route.redirect, { replace: true })
  }, [route.redirect])
  return route
}

export const href = (path) => `#${path}`
export const botHref = (id, tab) => `#/m/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`
export const runHref = (memberId, runId) => `#/runs/${encodeURIComponent(runId)}?m=${encodeURIComponent(memberId)}`
export const sessionHref = (memberId, key) => `#/m/${encodeURIComponent(memberId)}/sessions/${encodeURIComponent(key)}`
