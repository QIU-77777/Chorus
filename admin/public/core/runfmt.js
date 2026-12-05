/**
 * 运行记录的展示格式（docs/product/bot-admin.md §6.2、§6.3）。
 * 输入是契约里的 RunSummary；这里只做文字与数字的排版，不发请求。
 */
import { t } from '../ui/i18n.js'
import { shortDuration, kTokens, clockOnly, clockSeconds, clockTime } from './util.js'

/** 结果文案：完成 · 已送达 / 完成 · [PASS] / 失败 · <原因> / 中止 / …；还在跑时是「进行中」 */
export function outcomeText(run) {
  const o = run?.outcome
  if (!o) return t.run.outcome.running
  if (o === 'failed') return run.outcomeDetail ? `${t.run.outcome.failed} · ${run.outcomeDetail}` : t.run.outcome.failed
  if (o === 'skipped') return run.skippedReason ? `${t.run.outcome.skipped} · ${run.skippedReason}` : t.run.outcome.skipped
  return t.run.outcome[o] || o
}

/** 结果分档：成功、未中（[PASS]）、送达不明、失败、中止；样式与筛选都用它 */
export function outcomeKind(run) {
  const o = run?.outcome
  if (!o) return 'live'
  if (o === 'delivered') return 'ok'
  if (o === 'pass') return 'pass'
  if (o === 'uncertain') return 'warn'
  if (o === 'chain_stopped' || o === 'cancelled' || o === 'interrupted' || o === 'skipped') return 'mute'
  return 'error'
}

export function triggerText(run) {
  const tr = run?.trigger || {}
  const type = t.run.triggerType[tr.type] || t.run.triggerType.unknown
  const name = tr.name || type
  return `${name}（${type}）`
}

/** 来源：群名 / 话题，或私聊 */
export function sourceText(run) {
  const tr = run?.trigger || {}
  if (run?.channel === 'admin') return t.connection.adminOnly
  if (tr.type === 'bot' || tr.type === 'user') {
    if (!run?.chatName) return tr.type ? t.run.dm : t.common.unknown
  }
  if (!run?.chatName) return t.common.unknown
  return run.threadRootId ? `${run.chatName} / ${t.sessions.thread}` : run.chatName
}

export const elapsedMs = (run) => Math.max(0, (run?.endedAt ? Date.parse(run.endedAt) : Date.now()) - Date.parse(run?.startedAt || 0))

export const durationText = (run) => (run?.startedAt ? shortDuration(elapsedMs(run)) : '—')

export const tokensText = (run) => {
  const tk = run?.tokens
  if (!tk) return '—'
  return kTokens((tk.input || 0) + (tk.output || 0))
}

export const startClock = (iso) => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toDateString() === new Date().toDateString() ? clockOnly(iso) : clockTime(iso)
}
export const exactClock = (iso) => clockSeconds(iso)

/** 运行详情顶部的时间段：14:22:03 – 14:25:15（3 分 12 秒） */
export function spanText(run) {
  const from = exactClock(run?.startedAt)
  if (!run?.endedAt) return `${from} 起`
  return `${from} – ${exactClock(run.endedAt)}（${shortDuration(elapsedMs(run))}）`
}

/** token 明细：输入 96k / 输出 22k / 缓存读取 10k */
export function tokensDetail(run) {
  const tk = run?.tokens
  if (!tk) return ''
  const parts = []
  if (tk.input != null) parts.push(`${t.run.tokensIn} ${kTokens(tk.input)}`)
  if (tk.output != null) parts.push(`${t.run.tokensOut} ${kTokens(tk.output)}`)
  if (tk.cacheRead != null) parts.push(`${t.run.tokensCache} ${kTokens(tk.cacheRead)}`)
  return parts.join(' / ')
}

export const deliveredSegments = (run) => run?.delivery?.segments || 0
export const isUncertain = (run) => !!run?.delivery?.uncertain
