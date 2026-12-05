/**
 * 运行表（规格 docs/product/bot-admin.md §9.4）：members/<id>/runs/<yyyy-mm-dd>.jsonl。
 *
 * 一行一次运行，只追加。同一次运行的终态与「已知悉」另起一行，
 * 同一 runId 以最后一行为准：进程被杀时最坏丢掉最后一行，前面的记录仍然完整。
 * 第一次读这个目录时，把没有终态的运行补成 interrupted。
 *
 * 明细保留 30 天。删除某个日期文件之前，先把那一天的汇总并入 members/<id>/usage.json，
 * 汇总永久保留：用量与趋势图读「汇总 + 最近 30 天明细」，更早的用量也还看得到。
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteJson } from './platform/common.js'

/** 明细保留天数；更早的日期文件删掉，那一天的数字进 usage.json */
const DETAIL_DAYS = 30
const USAGE_VERSION = 1
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const pad = (n) => String(n).padStart(2, '0')
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString())

/** 本地时区的 yyyy-mm-dd：文件名与汇总的日期键都用它，换时区运行也自洽 */
export function dayOf(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 日期键往前推 n 天。走本地日历，跨月与夏令时都不会错位 */
function dayBefore(day, n) {
  const [y, m, d] = day.split('-').map(Number)
  const t = new Date(y, m - 1, d)
  t.setDate(t.getDate() - n)
  return dayOf(t.getTime())
}

/**
 * 触发者（规格 §9.4 的 trigger）。sender.id 是本应用视角下的 open_id；
 * Bot 的 app_id 只有协作空间认出来过才会随消息带上（sender.appId），没认出时缺省。
 * 未 @ 接手（规格 §10.7）记 addressed:false，其余情况不写这个字段。
 */
export function triggerOf(msg, label = '') {
  const s = msg?.sender || {}
  const trigger = { type: s.isBot ? 'bot' : s.id ? 'user' : 'unknown', name: label || s.name || s.id || '' }
  if (s.id) trigger.openId = s.id
  if (s.isBot && s.appId) trigger.appId = s.appId
  if (msg?.handoff === true) trigger.addressed = false
  return trigger
}

/** 运行摘要：列表、详情与 SSE 载荷共用一组固定字段，不把内部字段（日期文件、去重位）漏出去 */
export function summaryOf(rec, memberId = null) {
  if (!rec) return null
  const summary = {
    runId: rec.runId,
    memberId: rec.memberId || memberId || null,
    channel: rec.channel ?? null,
    sessionKey: rec.sessionKey ?? null,
    chatId: rec.chatId ?? null,
    chatName: rec.chatName ?? null,
    threadRootId: rec.threadRootId ?? null,
    trigger: rec.trigger || { type: 'unknown', name: '' },
    routineId: rec.routineId ?? null,
    routineName: rec.routineName ?? null,
    skippedReason: rec.skippedReason ?? null,
    profileHash: rec.profileHash ?? null,
    profileUpdatedAt: rec.profileUpdatedAt ?? null,
    model: rec.model ?? null,
    thoughtLevel: rec.thoughtLevel ?? null,
    startedAt: rec.startedAt ?? null,
    endedAt: rec.endedAt ?? null,
    steps: rec.steps || 0,
    tokens: rec.tokens || null,
    outcome: rec.outcome ?? null,
    outcomeDetail: rec.outcomeDetail ?? null,
    delivery: rec.delivery ?? null,
  }
  if (rec.profileVersion != null) summary.profileVersion = rec.profileVersion
  return summary
}

function blankDay() {
  return { runs: 0, tokens: { input: 0, output: 0, cacheRead: 0 }, outcomes: {} }
}

function addToDay(agg, rec) {
  agg.runs += 1
  const t = rec.tokens || {}
  agg.tokens.input += Number(t.input) || 0
  agg.tokens.output += Number(t.output) || 0
  agg.tokens.cacheRead += Number(t.cacheRead) || 0
  const k = rec.outcome || 'interrupted'
  agg.outcomes[k] = (agg.outcomes[k] || 0) + 1
}

/**
 * @param {{dir:string, usagePath?:string, memberId?:string|null, now?:() => number}} o
 *   dir        members/<id>/runs/
 *   usagePath  汇总文件，缺省取 dir 的同级 usage.json（即 members/<id>/usage.json）
 *   memberId   记进每条运行，列表接口据此填 RunSummary.memberId
 *   now        取时间的函数，测试注入假时钟
 */
export function createRunStore({ dir, usagePath, memberId = null, now = () => Date.now() }) {
  const runsDir = resolve(dir)
  const usageFile = usagePath ? resolve(usagePath) : join(dirname(runsDir), 'usage.json')
  /** runId → 记录（同一 runId 的最后一行为准） */
  const runs = new Map()
  let loaded = false
  /** usage.json 的内容：{version, days:{日期: 汇总}} */
  let usage = null

  const fileOf = (day) => join(runsDir, `${day}.jsonl`)

  function readUsage() {
    if (usage) return usage
    usage = { version: USAGE_VERSION, days: {} }
    try {
      const raw = JSON.parse(readFileSync(usageFile, 'utf8'))
      if (raw && raw.version === USAGE_VERSION && raw.days && typeof raw.days === 'object') usage = raw
    } catch {
      /* 不存在或损坏：从空汇总开始，明细还在，数字不会丢 */
    }
    return usage
  }

  function readDay(day) {
    let text
    try {
      text = readFileSync(fileOf(day), 'utf8')
    } catch {
      return []
    }
    const out = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec && rec.runId) out.push(rec)
      } catch {
        /* 半行（进程在写的时候被杀）：跳过，不影响同文件其它行 */
      }
    }
    return out
  }

  /** 写一行到该运行所属那一天的日期文件：运行跨过午夜也不拆到两个文件里 */
  function writeLine(rec) {
    mkdirSync(runsDir, { recursive: true })
    appendFileSync(fileOf(rec.day), JSON.stringify(rec) + '\n')
  }

  function merge(rec) {
    runs.set(rec.runId, { ...rec, memberId: rec.memberId || memberId })
    return rec
  }

  /** 启动时的一次性整理：先汇总再删过期明细，然后补 interrupted */
  function housekeep() {
    const at = now()
    const cutoff = dayBefore(dayOf(at), DETAIL_DAYS - 1)
    let dates = []
    try {
      dates = readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && DAY_RE.test(f.slice(0, -'.jsonl'.length)))
    } catch {
      dates = []
    }
    const expired = dates.map((f) => f.slice(0, -'.jsonl'.length)).filter((d) => d < cutoff).sort()
    if (expired.length) {
      const u = readUsage()
      for (const day of expired) {
        // 已经汇总过就跳过：启动两次不会把同一天算两遍
        if (!u.days[day]) {
          const agg = blankDay()
          for (const rec of foldDay(readDay(day))) addToDay(agg, rec)
          u.days[day] = agg
        }
        rmSync(fileOf(day), { force: true })
        // 明细已经没了，列表里也不再出现：运行详情的时间线同样读不到了
        for (const [runId, rec] of runs) if (rec.day === day) runs.delete(runId)
      }
      atomicWriteJson(usageFile, u, { mode: 0o600 })
    }
    for (const rec of runs.values()) {
      if (rec.outcome) continue
      const fix = { ...rec, outcome: 'interrupted', outcomeDetail: '守护进程在它跑完之前退出过' }
      writeLine(fix)
      merge(fix)
    }
  }

  /** 同一 runId 多次出现时只留最后一行的状态 */
  function foldDay(list) {
    const byId = new Map()
    for (const rec of list) byId.set(rec.runId, rec)
    return [...byId.values()]
  }

  function ensure() {
    if (loaded) return
    loaded = true
    let dates = []
    try {
      dates = readdirSync(runsDir).filter((f) => f.endsWith('.jsonl')).sort()
    } catch {
      dates = []
    }
    for (const f of dates) for (const rec of readDay(f.slice(0, -'.jsonl'.length))) merge(rec)
    housekeep()
  }

  function find(runId) {
    ensure()
    return runs.get(runId) || null
  }

  return {
    dir: runsDir,

    /** 开一次运行，返回 runId。run 见规格 §9.4 的字段；这里只记启动时的事实 */
    start(run = {}) {
      ensure()
      const at = now()
      let runId = `r_${randomBytes(3).toString('hex')}`
      while (runs.has(runId)) runId = `r_${randomBytes(3).toString('hex')}`
      const rec = {
        runId,
        memberId: run.memberId || memberId,
        channel: run.channel ?? null,
        sessionKey: run.sessionKey ?? null,
        chatId: run.chatId ?? null,
        chatName: run.chatName ?? null,
        threadRootId: run.threadRootId ?? null,
        // 只给本地用：按 sessionId 找运行详情的事件，不写进 RunSummary
        sessionId: run.sessionId ?? null,
        trigger: run.trigger || { type: 'unknown', name: '' },
        routineId: run.routineId ?? null,
        routineName: run.routineName ?? null,
        skippedReason: run.skippedReason ?? null,
        profileHash: run.profileHash ?? null,
        profileUpdatedAt: run.profileUpdatedAt ?? null,
        model: run.model ?? null,
        thoughtLevel: run.thoughtLevel ?? null,
        startedAt: iso(at),
        endedAt: null,
        steps: 0,
        tokens: null,
        outcome: null,
        outcomeDetail: null,
        delivery: null,
        error: null,
        day: dayOf(at),
      }
      writeLine(rec)
      merge(rec)
      return runId
    },

    /**
     * 进度更新（步数、token、实际使用的模型）。只改内存：进度每秒都在变，逐条落盘会把
     * 日期文件写成流水账；终态那一行带上最后的进度，进程中途退出时这次运行反正记为 interrupted。
     */
    update(runId, patch = {}) {
      const cur = find(runId)
      if (!cur) return null
      const next = { ...cur }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || k === 'runId' || k === 'startedAt' || k === 'day') continue
        next[k] = v
      }
      merge(next)
      return next
    },

    /** 写终态。已经写过终态时以后一次为准（重试与恢复都走这里） */
    end(runId, { outcome, outcomeDetail = null, error = null, delivery = null } = {}) {
      const cur = find(runId)
      if (!cur) return null
      const next = {
        ...cur,
        endedAt: iso(now()),
        outcome: outcome || cur.outcome || 'interrupted',
        outcomeDetail: outcomeDetail ?? null,
        error: error ?? null,
        delivery: delivery ?? cur.delivery ?? null,
      }
      writeLine(next)
      merge(next)
      return next
    },

    /** 没有生命周期的记录（例如被接力上限拦下的那一次），只写一行 */
    append(record = {}) {
      ensure()
      const at = now()
      let runId = record.runId
      if (!runId) {
        runId = `r_${randomBytes(3).toString('hex')}`
        while (runs.has(runId)) runId = `r_${randomBytes(3).toString('hex')}`
      }
      const rec = {
        runId,
        memberId: record.memberId || memberId,
        channel: record.channel ?? null,
        sessionKey: record.sessionKey ?? null,
        chatId: record.chatId ?? null,
        chatName: record.chatName ?? null,
        threadRootId: record.threadRootId ?? null,
        sessionId: record.sessionId ?? null,
        trigger: record.trigger || { type: 'unknown', name: '' },
        routineId: record.routineId ?? null,
        routineName: record.routineName ?? null,
        skippedReason: record.skippedReason ?? null,
        profileHash: record.profileHash ?? null,
        profileUpdatedAt: record.profileUpdatedAt ?? null,
        model: record.model ?? null,
        thoughtLevel: record.thoughtLevel ?? null,
        startedAt: record.startedAt || iso(at),
        endedAt: record.endedAt || iso(at),
        steps: record.steps || 0,
        tokens: record.tokens || null,
        outcome: record.outcome || 'interrupted',
        outcomeDetail: record.outcomeDetail ?? null,
        delivery: record.delivery ?? null,
        error: record.error ?? null,
        day: dayOf(at),
      }
      writeLine(rec)
      merge(rec)
      return runId
    },

    /** 正在跑（还没有终态）的运行，最新在前 */
    active() {
      ensure()
      return [...runs.values()].filter((r) => !r.outcome).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    },

    /**
     * 运行列表，最新在前。cursor 是不透明字符串（当前实现为偏移量），
     * 与 GET /api/members/:id/sessions 的做法一致。
     */
    list({ cursor = null, limit = 30, outcome = null, routineId = null } = {}) {
      ensure()
      // 同一毫秒开始的运行按写入先后排，分页不会因为排序不稳定而重复或漏掉
      let all = [...runs.values()].map((r, order) => ({ r, order }))
      if (outcome) all = all.filter(({ r }) => (r.outcome || 'interrupted') === outcome)
      if (routineId) all = all.filter(({ r }) => r.routineId === routineId)
      all.sort((a, b) => String(b.r.startedAt).localeCompare(String(a.r.startedAt)) || b.order - a.order)
      all = all.map(({ r }) => r)
      const n = Math.min(Math.max(1, Number(limit) || 30), 200)
      const start = Math.max(0, Number.parseInt(cursor, 10) || 0)
      const page = all.slice(start, start + n)
      return { runs: page, nextCursor: start + n < all.length ? String(start + n) : null }
    },

    /** 最近一次已经结束的运行：正在跑的不算，成员视图的 lastRun 用它 */
    last() {
      ensure()
      let best = null
      for (const rec of runs.values()) {
        if (!rec.outcome) continue
        if (!best || String(rec.startedAt) > String(best.startedAt)) best = rec
      }
      return best
    },

    get(runId) {
      return find(runId)
    },

    summary(runId) {
      return summaryOf(find(runId), memberId)
    },

    /** 最近 days 天（含今天）的用量，从早到晚；没有运行的天给零，图表不用自己补 */
    usage({ days = 7 } = {}) {
      ensure()
      const n = Math.min(Math.max(1, Number(days) || 7), 366)
      const today = dayOf(now())
      const cutoff = dayBefore(today, DETAIL_DAYS - 1)
      const u = readUsage()
      const out = []
      for (let i = n - 1; i >= 0; i--) {
        const day = dayBefore(today, i)
        if (day < cutoff && u.days[day]) {
          // 明细已删：读永久保留的汇总
          out.push({ date: day, ...copyDay(u.days[day]) })
          continue
        }
        const agg = blankDay()
        for (const rec of foldDay(readDay(day))) addToDay(agg, rec)
        out.push({ date: day, ...agg })
      }
      return out
    },

    /** 「已知悉」：只加一个确认时间，不新建存储；重复确认保留第一次的时间 */
    ack(runId) {
      const cur = find(runId)
      if (!cur) return null
      if (cur.acknowledgedAt) return cur
      const next = { ...cur, acknowledgedAt: iso(now()) }
      writeLine(next)
      merge(next)
      return next
    },
  }
}

function copyDay(agg) {
  if (!agg) return blankDay()
  return {
    runs: agg.runs || 0,
    tokens: { input: agg.tokens?.input || 0, output: agg.tokens?.output || 0, cacheRead: agg.tokens?.cacheRead || 0 },
    outcomes: { ...(agg.outcomes || {}) },
  }
}
