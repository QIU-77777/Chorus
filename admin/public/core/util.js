/**
 * 小工具：转义、时间格式、复制、防抖。
 * 模板渲染交给 ui/html.js 的 htm 绑定；这里的 esc 只留给需要手写字符串的场合。
 */
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c])

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function debounce(fn, ms = 250) {
  let t
  return (...a) => {
    clearTimeout(t)
    t = setTimeout(() => fn(...a), ms)
  }
}

export function relTime(iso, now = Date.now()) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 45) return '刚刚'
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`
  if (s < 86400 * 30) return `${Math.round(s / 86400)} 天前`
  return new Date(t).toLocaleDateString('zh-CN')
}

export function clockTime(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function duration(ms) {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分钟`
  if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分钟`
  return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // 非安全上下文或权限被拒时退回选区复制
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;opacity:0'
    document.body.append(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    ta.remove()
    return ok
  }
}

/** 名字首字（头像用）；英文取首字母大写 */
export function initial(name) {
  const s = String(name || '').trim()
  if (!s) return '?'
  const ch = [...s][0]
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch
}

/** 名字映射到固定色相，同一成员颜色稳定 */
export function hue(name) {
  let h = 0
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360
  return h
}

export function shortId(id) {
  const s = String(id || '')
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s
}

export const pathBase = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p
