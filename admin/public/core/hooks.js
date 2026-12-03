/**
 * 组件与页面数据的三个 hook。
 *
 * useStore 的选择器返回「这个组件关心什么」：值没变就不重绘，SSE 每次推送也就不会
 * 把整页重绘一遍。比较方式是浅比较（Object.is 优先），因此选择器可以返回
 *  - 一个字段（字符串、数字、布尔）；
 *  - { a, b } 这样的浅对象；
 *  - 组合多个字段时建议返回 JSON 字符串，签名变了才重绘。
 * 选择器返回新对象、新数组也不会抖动，只要里面每个值相等。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { store, subscribe } from './store.js'
import { toast } from '../ui/toast.js'
import { confirmDialog, showDialog, useDialogClose } from '../ui/dialog.js'

function shallowEqual(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!Object.is(a[k], b[k])) return false
  return true
}

/**
 * 订阅 store 的一个切片。
 * @param {(s: typeof store) => any} select 选择器
 */
export function useStore(select) {
  const selRef = useRef(select)
  selRef.current = select
  const [value, setValue] = useState(() => select(store))
  useEffect(() => {
    const check = () =>
      setValue((prev) => {
        const next = selRef.current(store)
        return shallowEqual(prev, next) ? prev : next
      })
    check()
    return subscribe(check)
  }, [])
  return value
}

/** 顶部提示：返回稳定的 toast 函数（见 ui/toast.js） */
export const useToast = () => toast

/** 对话框：打开、确认，以及在对话框内容里关闭自己 */
export const useDialog = () => ({ showDialog, confirmDialog, close: useDialogClose() })
