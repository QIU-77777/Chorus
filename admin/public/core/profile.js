/**
 * 档案版本的工具：字段路径的中文名、两版之间的字段差异、文本的行级差异。
 * 字段路径来自后端算好的 changed（例如 agent.model、permissions.kinds.read），这里只翻译与排版。
 */
import { t } from '../ui/i18n.js'
import { rawCopy } from '../copy.zh.js'

const FIELDS = rawCopy.profile.fields

/** 字段路径 → 中文名；没登记过的路径原样显示（例如以后新增、界面上还没有名字的字段） */
export function fieldLabel(path) {
  const p = String(path || '')
  if (FIELDS[p]) return FIELDS[p]
  if (p.startsWith('permissions.kinds')) {
    const kind = p.split('.').pop()
    return `${FIELDS['permissions.kinds']} · ${kind}`
  }
  if (p.startsWith('mcpServers')) return FIELDS.mcpServers
  return p
}

/** changed 列表 → 「模型、权限策略」 */
export function changedText(paths) {
  const list = [...new Set((paths || []).map(fieldLabel))]
  if (!list.length) return ''
  return t.profile.savedKeys.replace('{fields}', list.join('、'))
}

const TEXT_FIELDS = new Set(['agent.instructions', 'agent.role'])

/** 把一个档案摊平成「路径 → 值」，只摊到能比较的粒度 */
export function flatten(profile) {
  const out = {}
  const walk = (v, prefix) => {
    if (v === null || v === undefined) {
      out[prefix] = ''
      return
    }
    if (Array.isArray(v)) {
      out[prefix] = v
        .map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : String(x)))
        .join('\n')
      return
    }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, prefix ? `${prefix}.${k}` : k)
      return
    }
    out[prefix] = String(v)
  }
  walk(profile || {}, '')
  return out
}

/** 两版的字段差异：路径、中文名、前后值（文本字段另外给行级差异） */
export function diffProfiles(before, after) {
  const a = flatten(before)
  const b = flatten(after)
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  const rows = []
  for (const k of keys) {
    if ((a[k] ?? '') === (b[k] ?? '')) continue
    const multi = TEXT_FIELDS.has(k) && ((a[k] ?? '') + (b[k] ?? '')).includes('\n')
    rows.push({ path: k, label: fieldLabel(k), before: a[k] ?? '', after: b[k] ?? '', lines: multi ? lineDiff(a[k] ?? '', b[k] ?? '') : null })
  }
  return rows
}

/**
 * 行级差异（最短编辑脚本的简化版：先去掉公共前后缀，中间按行做 LCS）。
 * 只用于展示，几KB 的文本足够快。
 */
export function lineDiff(before, after) {
  const a = String(before).split('\n')
  const b = String(after).split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const am = a.slice(head, a.length - tail)
  const bm = b.slice(head, b.length - tail)
  const m = am.length
  const n = bm.length
  const lcs = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      lcs[i][j] = am[i] === bm[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const out = []
  for (let i = 0; i < head; i++) out.push({ type: 'same', text: a[i] })
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (am[i] === bm[j]) {
      out.push({ type: 'same', text: am[i] })
      i++
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ type: 'del', text: am[i++] })
    } else {
      out.push({ type: 'add', text: bm[j++] })
    }
  }
  while (i < m) out.push({ type: 'del', text: am[i++] })
  while (j < n) out.push({ type: 'add', text: bm[j++] })
  for (let k = a.length - tail; k < a.length; k++) out.push({ type: 'same', text: a[k] })
  return out
}

/** 权限三态的取值：未出现的类别按放行 */
export const kindValue = (permissions, kind) => permissions?.kinds?.[kind] || 'allow'
