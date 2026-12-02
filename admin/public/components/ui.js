/**
 * 通用界面件：提示气泡、二维码、头像、状态标签、空/加载/错误块、对话框、轻提示。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, raw, esc, setHtml, initial, hue } from '../core/util.js'
import { qrSvg } from '../core/qr.js'
import { brandOf } from '../core/brands.js'

let hintSeq = 0

/** 提示气泡：默认只显示一个小问号，点击或悬停后出现说明。用原生 popover，自带 Esc 与点击空白处关闭。 */
class OcbHint extends OcbElement {
  mount() {
    this.pid = `hint-${++hintSeq}`
  }
  render() {
    const text = this.getAttribute('text') || ''
    return html`<button type="button" class="hint-btn" popovertarget="${this.pid}" popovertargetaction="show" aria-label="${t.common.moreInfo}">?</button
      ><div id="${this.pid}" popover="auto" class="hint-pop" role="tooltip">${text}</div>`
  }
  afterRender() {
    const pop = this.querySelector('[popover]')
    const btn = this.querySelector('button')
    if (!pop || !btn) return

    /**
     * 贴着问号显示。popover 在顶层，绝对定位相对视口而不是问号，所以自己算坐标：
     * 水平居中于问号并夹在视口内，默认放在下方，下方放不下且上方够高时翻到上方。
     */
    const place = () => {
      const r = btn.getBoundingClientRect()
      const w = Math.min(pop.offsetWidth || 280, window.innerWidth - 24)
      const left = Math.round(Math.max(12, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 12)))
      const h = pop.offsetHeight
      const below = r.bottom + 8
      const above = r.top - h - 8
      const top = Math.round(below + h > window.innerHeight - 12 && above > 12 ? above : Math.min(below, Math.max(12, window.innerHeight - h - 12)))
      pop.style.width = `${Math.round(w)}px`
      pop.style.left = `${left}px`
      pop.style.top = `${top}px`
    }

    // beforetoggle 先把位置定好（此时高度还量不到，按默认方向算），打开后再按真实高度校正一次，
    // 这样从第一帧起就在问号旁边，不会先出现在视口其他地方再跳过来
    pop.addEventListener('beforetoggle', (e) => {
      if (e.newState === 'open') place()
    })
    pop.addEventListener('toggle', (e) => {
      if (e.newState === 'open') place()
    })
    btn.addEventListener('mouseenter', () => {
      if (!pop.matches(':popover-open')) pop.showPopover?.()
    })
  }
}
define('ocb-hint', OcbHint)
export const hint = (text) => html`<ocb-hint text="${text}"></ocb-hint>`

/** 二维码：始终黑底白色码点之外使用白底，保证深色模式下可扫描 */
class OcbQr extends OcbElement {
  static get observedAttributes() {
    return ['text']
  }
  attributeChangedCallback() {
    if (this._mounted) this.update()
  }
  render() {
    const text = this.getAttribute('text')
    if (!text) return ''
    const svg = qrSvg(text)
    if (!svg) return html`<div class="qr-fallback">${t.common.qrFailed}</div>`
    return html`<div class="qr" role="img" aria-label="${t.common.qrLabel}">${raw(svg)}</div>`
  }
}
define('ocb-qr', OcbQr)
export const qr = (text) => html`<ocb-qr text="${text}"></ocb-qr>`

/**
 * 头像。有官方头像的品牌用 LobeHub 头像（整张图即头像），其余一律用名字首字。
 *
 * 为什么不再叠注册表单色图标：那个图标是 16px 的简笔字形，缩到圆形头像里既看不清，
 * 又和首字叠成两层。有官方头像的显示头像，没有的显示首字，只有这两种。
 */
export function avatar(name, { size = 40, brand = null } = {}) {
  const h = hue(name)
  if (brand) {
    return html`<span class="avatar avatar-brand" style="--h:${h};--s:${size}px" aria-hidden="true"><img class="avatar-img" src="${brand.avatar}" alt="" width="${size}" height="${size}" loading="lazy" decoding="async"></span>`
  }
  return html`<span class="avatar" style="--h:${h};--s:${size}px" aria-hidden="true">${initial(name)}</span>`
}

/** 按注册表 id 取头像数据；没有官方头像时返回空对象，调用方落到首字 */
function lookOf(registryId) {
  const brand = brandOf(registryId)
  return brand ? { brand } : {}
}

/** 智能体头像 */
export const agentAvatar = (agent, { size = 40 } = {}) =>
  avatar(agent?.name || '', { size, ...lookOf(agent?.registryId) })

/** 成员头像：用这个成员运行的那个本地智能体的品牌图标 */
export const memberAvatar = (member, { size = 44 } = {}) =>
  avatar(member?.name, { size, ...lookOf(member?.agent?.registryId) })

export function statusPill(key, title) {
  const label = t.status[key] || key
  return html`<span class="pill pill-${key}" ${title ? html`title="${title}"` : ''}><i class="dot${key === 'starting' || key === 'stopping' ? ' pulse' : ''}"></i>${label}</span>`
}

export const spinner = (label) => html`<span class="spinner" role="status" aria-label="${label || t.common.loading}"></span>`

/** 空/加载/错误三态块。actions 是已经渲染好的按钮 HTML */
export function stateBlock(kind, { title, text, actions, icon } = {}) {
  if (kind === 'loading') return html`<div class="state state-loading">${spinner()}<p>${title || t.common.loading}</p></div>`
  return html`<div class="state state-${kind}">
    ${icon ? html`<div class="state-icon" aria-hidden="true">${icon}</div>` : ''}
    ${title ? html`<h3>${title}</h3>` : ''}
    ${text ? html`<p>${text}</p>` : ''}
    ${actions ? html`<div class="state-actions">${actions}</div>` : ''}
  </div>`
}

/** 把 ApiError 转成一块错误态；501 表示对应能力还没有接入 */
export function errorBlock(err, retryAct = 'retry') {
  const notReady = err?.notReady
  return stateBlock('error', {
    title: notReady ? t.common.notReadyTitle : t.common.errorTitle,
    text: notReady ? t.common.notReadyText : err?.message || t.common.errorText,
    actions: notReady ? '' : html`<button class="btn" data-act="${retryAct}">${t.common.retry}</button>`,
  })
}

// 对话框 ---------------------------------------------------------------

/**
 * 打开一个模态对话框。content 为 DOM 元素或 html 片段。
 * 内容元素里调用 closeDialog(this, value) 关闭并返回结果。
 * @returns {{el:HTMLDialogElement, result:Promise<any>, close:(v?:any)=>void}}
 */
export function showDialog({ title, content, wide = false, label }) {
  const dlg = document.createElement('dialog')
  dlg.className = `dlg${wide ? ' dlg-wide' : ''}`
  dlg.setAttribute('aria-label', label || title || '')
  const head = document.createElement('div')
  head.className = 'dlg-head'
  const h = document.createElement('h2')
  h.textContent = title || ''
  const x = document.createElement('button')
  x.type = 'button'
  x.className = 'icon-btn'
  x.setAttribute('aria-label', t.common.close)
  x.textContent = '✕'
  x.addEventListener('click', () => dlg.close(''))
  head.append(h, x)
  const body = document.createElement('div')
  body.className = 'dlg-body'
  if (content instanceof Node) body.append(content)
  else setHtml(body, content)
  dlg.append(head, body)
  document.body.append(dlg)
  const result = new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      resolve(dlg.returnValue === '' ? undefined : parseReturn(dlg.returnValue))
      dlg.remove()
    })
  })
  // 点击对话框外的遮罩关闭（用指针位置判断，避免点到内边距误关）
  let downOutside = false
  const outside = (e) => {
    const r = dlg.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  dlg.addEventListener('pointerdown', (e) => (downOutside = outside(e)))
  dlg.addEventListener('pointerup', (e) => {
    if (downOutside && outside(e)) dlg.close('')
  })
  dlg.showModal()
  return { el: dlg, result, close: (v) => dlg.close(stringifyReturn(v)) }
}
const stringifyReturn = (v) => (v === undefined ? '' : `j:${JSON.stringify(v)}`)
const parseReturn = (s) => {
  try {
    return JSON.parse(s.slice(2))
  } catch {
    return undefined
  }
}
export function closeDialog(fromEl, value) {
  const dlg = fromEl.closest('dialog')
  dlg?.close(stringifyReturn(value))
}

export async function confirmDialog({ title, text, okText, danger = false }) {
  const box = document.createElement('div')
  setHtml(box, html`<p class="dlg-text">${text || ''}</p>
    <div class="dlg-actions">
      <button class="btn" data-v="0" autofocus>${t.common.cancel}</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-v="1">${okText || t.common.confirm}</button>
    </div>`)
  const d = showDialog({ title, content: box })
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]')
    if (b) d.close(b.dataset.v === '1')
  })
  return (await d.result) === true
}

// 轻提示 ---------------------------------------------------------------

/**
 * 顶部提示。
 *
 * 同一个提示连点几次不该摞成一列：内容相同的提示直接重置计时器，不新增元素；
 * 最多同时显示 3 条，超出的从最旧的开始移除。实测连点几次权限模式，提示会一路
 * 堆到遮住半个页面。
 */
const MAX_TOASTS = 3

export function toast(message, kind = 'info') {
  let host = document.getElementById('toasts')
  if (!host) {
    host = document.createElement('div')
    host.id = 'toasts'
    host.setAttribute('role', 'status')
    host.setAttribute('aria-live', 'polite')
    document.body.append(host)
  }
  const ttl = kind === 'error' ? 6000 : 3000
  const same = [...host.children].find((n) => n.textContent === message && n.dataset.kind === kind)
  if (same) {
    clearTimeout(Number(same.dataset.timer))
    same.dataset.timer = String(setTimeout(() => same.remove(), ttl))
    return
  }
  const el = document.createElement('div')
  el.className = `toast toast-${kind}`
  el.textContent = message
  el.dataset.kind = kind
  host.append(el)
  while (host.children.length > MAX_TOASTS) host.firstElementChild.remove()
  el.dataset.timer = String(setTimeout(() => el.remove(), ttl))
}

export { esc }
