/**
 * 跟踪向导类长流程（契约 §5.4）：SSE 的 flow.updated 推送 + 1.5 秒轮询兜底。
 * 两路都在，是因为 SSE 在代理或休眠恢复后可能漏事件，而轮询开销很小。
 */
import { api } from './api.js'
import { onEvent } from './events.js'

export const FINAL = new Set(['done', 'failed', 'cancelled'])
export const isFinal = (f) => FINAL.has(f?.state)

/**
 * @param {string|object} flowOrId 初始 Flow 或 id
 * @param {(flow:object)=>void} onUpdate
 * @returns {{stop():void, recheck():Promise<void>, flow:()=>object}}
 */
export function watchFlow(flowOrId, onUpdate, { interval = 1500 } = {}) {
  const id = typeof flowOrId === 'string' ? flowOrId : flowOrId.id
  let last = typeof flowOrId === 'string' ? null : flowOrId
  let stopped = false
  let timer = null
  let version = ''

  const accept = (f) => {
    if (stopped || !f) return
    const v = `${f.state}|${f.step}|${f.updatedAt}`
    if (v === version) return
    version = v
    last = f
    onUpdate(f)
    if (isFinal(f)) stop()
  }
  const poll = async () => {
    if (stopped) return
    try {
      accept(await api.flow(id))
    } catch (err) {
      if (err.status === 404) {
        accept({ ...(last || { id }), state: 'failed', error: { code: 'flow_not_found', message: '流程已过期，请重新开始' }, updatedAt: String(Date.now()) })
        return
      }
    }
    if (!stopped) timer = setTimeout(poll, interval)
  }
  const off = onEvent('flow.updated', ({ flow }) => {
    if (flow?.id === id) accept(flow)
  })
  function stop() {
    stopped = true
    clearTimeout(timer)
    off()
  }
  if (last) accept(last)
  timer = setTimeout(poll, interval)
  return {
    stop,
    flow: () => last,
    async recheck() {
      try {
        accept(await api.recheckFlow(id))
      } catch {}
    },
  }
}
