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

/** 运行耗时：几秒到几分钟，取到秒与分两级 */
export function shortDuration(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const rest = s % 60
  if (m < 60) return rest ? `${m} 分 ${rest} 秒` : `${m} 分钟`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`
}

/** 只显示时分，运行表与时间线用 */
export function clockOnly(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** 秒级时分秒，运行详情的时间段用 */
export function clockSeconds(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

/** token 数：千位以上用 k，百万以上用 M */
export function kTokens(n) {
  const v = Number(n) || 0
  if (v <= 0) return '0'
  if (v < 1000) return String(v)
  if (v < 1e6) return `${Math.round(v / 1000)}k`
  return `${(v / 1e6).toFixed(1)}M`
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

/** 名字映射到固定色相，同一个 Bot 颜色稳定 */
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

/**
 * 思考强度显示名。不同 runtime 上报的名字不统一：
 * "Thinking: high"、"Thinking High"、"High" 都要归一成 "high"。
 * 只去掉 Thinking 前缀并统一小写，选项值本身保持原样。
 */
export function thoughtLabel(option) {
  const raw = typeof option === 'string' ? option : option?.name || option?.id || ''
  return String(raw).replace(/^thinking(?:\s*[:：]\s*|\s+|$)/i, '').toLowerCase()
}

/**
 * 深度相等，忽略对象键的顺序。用于「有没有未保存的改动」这类比对。
 *
 * 不能用 JSON.stringify 直接比：对象展开后被改写的那个键会排到末尾，
 * 值改回原样、键序变了，stringify 就判定为不同 —— 表现为「改回原值后
 * 保存按钮仍然是亮的」。数组顺序有意义，照常按顺序比。
 */
export function deepEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]))
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
}

/**
 * 在飞书里打开一个群聊（docs/product/bot-admin.md §6.8「去飞书」）。
 * 域名是 lark 时换成国际版 applink。
 */
export function chatAppLink(chatId, domain = 'feishu') {
  if (!chatId) return null
  const host = domain === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
}
