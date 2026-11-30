/**
 * 哈希路由。选择哈希而不是历史路由，是因为守护进程只托管静态文件，
 * 刷新任意页面都不需要服务端回退规则。
 * 路径：#/  #/welcome  #/new  #/m/:id[/:tab]  #/settings
 */
export function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#/, '') || '/'
  const [path, qs = ''] = raw.split('?')
  const seg = path.split('/').filter(Boolean).map(decodeURIComponent)
  const query = Object.fromEntries(new URLSearchParams(qs))
  if (!seg.length) return { name: 'wall', params: {}, query }
  if (seg[0] === 'welcome') return { name: 'welcome', params: {}, query }
  if (seg[0] === 'new') return { name: 'wizard', params: {}, query }
  if (seg[0] === 'settings') return { name: 'settings', params: {}, query }
  if (seg[0] === 'm' && seg[1]) return { name: 'member', params: { id: seg[1], tab: seg[2] || 'identity' }, query }
  return { name: 'wall', params: {}, query }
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

export function onRoute(fn) {
  const h = () => fn(parseHash())
  window.addEventListener('hashchange', h)
  return () => window.removeEventListener('hashchange', h)
}

export const href = (path) => `#${path}`
