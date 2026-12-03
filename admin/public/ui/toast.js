/**
 * 顶部提示。
 *
 * 同一个提示连点几次不该摞成一列：内容与 kind 相同的提示直接重置计时器，不新增元素；
 * 最多同时显示 3 条，超出的从最旧的开始移除（连点几次权限模式时曾经堆到遮住半个页面）。
 * 提示本身不参与组件状态，模块级保存并在 <Toasts /> 里渲染。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from './html.js'

const MAX_TOASTS = 3
const toasts = []
const subs = new Set()
let seq = 0

const notify = () => {
  for (const fn of [...subs]) fn()
}

function drop(item) {
  const i = toasts.indexOf(item)
  if (i < 0) return
  clearTimeout(item.timer)
  toasts.splice(i, 1)
  notify()
}

/**
 * 显示一条顶部提示。
 * @param {string} message 文案
 * @param {'info'|'ok'|'error'} [kind]
 */
export function toast(message, kind = 'info') {
  const text = String(message ?? '')
  const ttl = kind === 'error' ? 6000 : 3000
  const same = toasts.find((x) => x.message === text && x.kind === kind)
  if (same) {
    clearTimeout(same.timer)
    same.timer = setTimeout(() => drop(same), ttl)
    return same.id
  }
  const item = { id: ++seq, message: text, kind, timer: null }
  item.timer = setTimeout(() => drop(item), ttl)
  toasts.push(item)
  while (toasts.length > MAX_TOASTS) {
    const old = toasts.shift()
    clearTimeout(old.timer)
  }
  notify()
  return item.id
}

/** 提示容器；挂在 App 根部，位置由 styles.css 的 #toasts 决定 */
export function Toasts() {
  const [, bump] = useState(0)
  useEffect(() => {
    const fn = () => bump((n) => n + 1)
    subs.add(fn)
    return () => subs.delete(fn)
  }, [])
  return html`<div id="toasts" role="status" aria-live="polite">
    ${toasts.map((x) => html`<div key=${x.id} class="toast toast-${x.kind}">${x.message}</div>`)}
  </div>`
}
