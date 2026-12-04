/**
 * 模态对话框。
 *
 * showDialog({title, content, wide}) 的名字与参数不变，content 改成虚节点；
 * 返回 {result, close}，result 在对话框关闭时给出关闭值（Esc / 点遮罩得到 undefined）。
 * <DialogHost /> 挂在 App 根部，用原生 <dialog class="dlg"> 与 showModal()：
 * 顶层渲染、Esc 关闭、焦点圈定都由浏览器负责。
 *
 * 对话框内容里的组件用 useDialogClose() 拿到「关闭并返回值」的函数，
 * 不必知道自己是第几层对话框。
 */
import { createContext } from '../vendor/preact.module.mjs'
import { useContext, useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from './html.js'
import { t } from './i18n.js'
import { IconClose } from './icons.js'

const DlgCtx = createContext(null)

/** 关闭当前所在对话框；不在对话框里时什么也不做 */
export const useDialogClose = () => useContext(DlgCtx) || (() => {})

/** 打开中的对话框；DialogHost 渲染它 */
const open = []
const subs = new Set()
let seq = 0

const notify = () => {
  for (const fn of [...subs]) fn()
}

const encode = (v) => (v === undefined ? '' : `j:${JSON.stringify(v)}`)
const decode = (s) => {
  try {
    return JSON.parse(s.slice(2))
  } catch {
    return undefined
  }
}

function remove(entry) {
  const i = open.indexOf(entry)
  if (i < 0) return
  open.splice(i, 1)
  notify()
}

function settle(entry, value) {
  if (entry.settled) return
  entry.settled = true
  entry.resolve(value)
}

/** 原生 close 事件是唯一的关窗户：Esc、点遮罩、程序关闭都走这里 */
function onClosed(entry) {
  const rv = entry.el?.returnValue ?? ''
  settle(entry, rv === '' ? undefined : decode(rv))
  remove(entry)
}

/**
 * @param {{title?:string, content?:any, wide?:boolean, label?:string}} opts
 * @returns {{result:Promise<any>, close:(v?:any)=>void, el:HTMLDialogElement|null}}
 */
export function showDialog({ title, content, wide = false, label }) {
  const entry = { id: ++seq, title, content, wide, label: label || title || '', el: null, settled: false, resolve: null, downOutside: false }
  entry.result = new Promise((resolve) => (entry.resolve = resolve))
  open.push(entry)
  notify()
  return {
    result: entry.result,
    close: (v) => {
      if (entry.settled) return
      if (entry.el?.open) entry.el.close(encode(v))
      else {
        settle(entry, v)
        remove(entry)
      }
    },
    get el() {
      return entry.el
    },
  }
}

export async function confirmDialog({ title, text, okText, danger = false }) {
  const d = showDialog({ title, content: html`<${ConfirmBody} text=${text} okText=${okText} danger=${danger} />` })
  return (await d.result) === true
}

function ConfirmBody({ text, okText, danger }) {
  const close = useDialogClose()
  return html`<div>
    <p class="dlg-text">${text || ''}</p>
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(false)} autofocus>${t.common.cancel}</button>
      <button class=${`btn ${danger ? 'btn-danger' : 'btn-primary'}`} onClick=${() => close(true)}>${okText || t.common.confirm}</button>
    </div>
  </div>`
}

/** 点击发生在对话框矩形之外（用指针位置判断，避免点到内边距误关） */
const isOutside = (dlg, e) => {
  if (!dlg) return false
  const r = dlg.getBoundingClientRect()
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
}

export function DialogHost() {
  const [, bump] = useState(0)
  useEffect(() => {
    const fn = () => bump((n) => n + 1)
    subs.add(fn)
    return () => subs.delete(fn)
  }, [])
  // 新加入的对话框在挂载后打开；已经打开的不会被重复 showModal
  useEffect(() => {
    for (const d of open) {
      if (d.el && !d.el.open) {
        try {
          d.el.showModal()
        } catch {
          // 已经在顶层或被移除：忽略，交给 close 事件收尾
        }
      }
    }
  })
  return html`<div>
    ${open.map(
      (d) => html`<dialog
        key=${d.id}
        class=${`dlg${d.wide ? ' dlg-wide' : ''}`}
        aria-label=${d.label}
        ref=${(el) => {
          d.el = el
        }}
        onClose=${() => onClosed(d)}
        onPointerDown=${(e) => {
          d.downOutside = isOutside(d.el, e)
        }}
        onPointerUp=${(e) => {
          if (d.downOutside && isOutside(d.el, e)) d.el.close('')
        }}
      >
        <div class="dlg-head">
          <h2>${d.title || ''}</h2>
          <button type="button" class="icon-btn" aria-label=${t.common.close} onClick=${() => d.el.close('')}><${IconClose} /></button>
        </div>
        <div class="dlg-body"><${DlgCtx.Provider} value=${(v) => d.el?.close(encode(v))}>${d.content}</${DlgCtx.Provider}></div>
      </dialog>`,
    )}
  </div>`
}
