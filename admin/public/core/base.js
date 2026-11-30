/**
 * 组件基类。使用 Light DOM（不建 Shadow Root）：全站共用一份 styles.css 与 CSS 变量，
 * 深色模式与主题变量自然生效，也便于测试直接定位元素。
 *
 * 约定：
 *  - state 变化后调用 update()，下一个微任务合并渲染；
 *  - 模板里用 data-act="名称" 声明点击动作，对应 actions[名称](事件, 目标元素)；
 *  - 表单输入用 data-bind="路径" 写入 state（不触发重渲染），data-submit 绑定表单提交；
 *  - 重渲染后恢复焦点与光标，避免输入中途被打断。
 */
import { copy } from '../copy.zh.js'
import { setHtml } from './util.js'

export class OcbElement extends HTMLElement {
  constructor() {
    super()
    this.state = {}
    this.actions = {}
    this._cleanups = []
    this._pending = false
    this._mounted = false
  }

  connectedCallback() {
    if (this._mounted) return
    this._mounted = true
    this.addEventListener('click', (e) => this._onClick(e))
    this.addEventListener('input', (e) => this._onInput(e))
    this.addEventListener('change', (e) => this._onInput(e))
    this.addEventListener('submit', (e) => this._onSubmit(e))
    this.mount?.()
    this.renderNow()
  }

  disconnectedCallback() {
    this._mounted = false
    for (const fn of this._cleanups.splice(0)) {
      try {
        fn()
      } catch {}
    }
    this.unmount?.()
  }

  /** 注册随组件卸载自动执行的清理函数 */
  own(fn) {
    this._cleanups.push(fn)
    return fn
  }

  listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts)
    this.own(() => target.removeEventListener(type, fn, opts))
  }

  every(ms, fn) {
    const t = setInterval(fn, ms)
    this.own(() => clearInterval(t))
  }

  setState(patch) {
    Object.assign(this.state, patch)
    this.update()
  }

  update() {
    if (this._pending || !this._mounted) return
    this._pending = true
    queueMicrotask(() => {
      this._pending = false
      if (this._mounted) this.renderNow()
    })
  }

  renderNow() {
    const active = document.activeElement
    let key = null
    let sel = null
    if (active && this.contains(active)) {
      key = active.dataset?.bind ? `[data-bind="${CSS.escape(active.dataset.bind)}"]` : active.id ? `#${CSS.escape(active.id)}` : active.dataset?.focusKey ? `[data-focus-key="${CSS.escape(active.dataset.focusKey)}"]` : null
      try {
        sel = [active.selectionStart, active.selectionEnd]
      } catch {}
    }
    const out = this.render()
    setHtml(this, out)
    if (key) {
      const el = this.querySelector(key)
      if (el) {
        el.focus({ preventScroll: true })
        if (sel && sel[0] != null) {
          try {
            el.setSelectionRange(sel[0], sel[1])
          } catch {}
        }
      }
    }
    this.afterRender?.()
  }

  /** 事件目标属于哪个组件：向上找到最近的 OcbElement。嵌套组件各自处理自己的事件，不越级响应 */
  _owns(el) {
    for (let n = el.parentElement; n; n = n.parentElement) if (n instanceof OcbElement) return n === this
    return false
  }

  _onClick(e) {
    const el = e.target.closest?.('[data-act]')
    if (!el || !this.contains(el) || !this._owns(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return
    // 复选框与下拉框由 change 事件处理；在 click 里 preventDefault 会让开关无法切换
    if (el.matches('input, select, textarea')) return
    const fn = this.actions[el.dataset.act]
    if (!fn) return
    if (el.tagName === 'A' && !el.getAttribute('href')?.startsWith('#')) return
    e.preventDefault()
    fn.call(this, e, el)
  }

  _onInput(e) {
    const el = e.target
    const path = el?.dataset?.bind
    if (!path || !this._owns(el)) return
    const v = el.type === 'checkbox' ? el.checked : el.value
    setPath(this.state, path, v)
    if (e.type === 'change' && el.dataset.rerender != null) this.update()
    this.onBind?.(path, v, e)
  }

  _onSubmit(e) {
    const form = e.target
    if (!form?.dataset?.submit || !this._owns(form)) return
    e.preventDefault()
    const fn = this.actions[form.dataset.submit]
    fn?.call(this, e, form)
  }
}

export function setPath(obj, path, value) {
  const keys = path.split('.')
  let o = obj
  for (let i = 0; i < keys.length - 1; i++) {
    if (o[keys[i]] == null || typeof o[keys[i]] !== 'object') o[keys[i]] = {}
    o = o[keys[i]]
  }
  o[keys[keys.length - 1]] = value
}
export function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj)
}

export const t = copy

export function define(tag, cls) {
  if (!customElements.get(tag)) customElements.define(tag, cls)
}
