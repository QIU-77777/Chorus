/** 例行任务存储、cron 校验、调度和本机触发令牌。 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname } from 'node:path'
import { Cron } from 'croner'
import { ApiError } from './daemon/api-error.js'

export const ROUTINE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const DIRECT_RECEIVE_TYPE = 'open_id'
const ZONES = new Set(Intl.supportedValuesOf('timeZone'))
const bad = (code, message, field) => new ApiError(400, code, message, field ? { field } : undefined)
const fail = (status, code, message) => new ApiError(status, code, message)
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const clone = (v) => JSON.parse(JSON.stringify(v))

export function validateCron(cron, tz) {
  if (typeof cron !== 'string' || cron.trim().split(/\s+/).length !== 5 || /[LW?]/.test(cron)) throw bad('routine_invalid', 'cron 只支持不包含扩展语法的五段表达式', 'schedule.cron')
  if (typeof tz !== 'string' || !ZONES.has(tz)) throw bad('routine_invalid', '时区无效', 'schedule.tz')
  let job
  try { job = new Cron(cron, { timezone: tz }) } catch { throw bad('routine_invalid', 'cron 表达式无效', 'schedule.cron') }
  let cursor = new Date()
  let prior = null
  for (let i = 0; i < 512; i++) {
    const next = job.nextRun(cursor)
    if (!next) break
    if (prior && next.getTime() - prior.getTime() < 5 * 60_000) throw bad('routine_too_frequent', '例行任务的最小间隔为 5 分钟', 'schedule.cron')
    prior = next
    cursor = next
  }
  return true
}

export function nextRun(routine, after = new Date()) {
  return new Cron(routine.schedule.cron, { timezone: routine.schedule.tz }).nextRun(after)?.toISOString() || null
}

export function delegateOf(member) {
  return member?.feishu?.ownerOpenId || null
}

export function assertDelegateAllowed(member, delegate) {
  if (!member?.feishu) throw fail(409, 'routine_feishu_missing', 'Bot 尚未配置飞书连接')
  if (!delegate) throw bad('routine_delegate_missing', '请先绑定创建者或指定代办人', 'delivery.delegate')
  const access = member.feishu.access || { mode: 'owner' }
  if (access.mode === 'owner' && delegate !== member.feishu.ownerOpenId) throw bad('routine_delegate_forbidden', '代办人不在 Bot 的派活范围内', 'delivery.delegate')
  if (access.mode === 'custom' && !access.allowFrom.includes(delegate)) throw bad('routine_delegate_forbidden', '代办人不在 Bot 的派活范围内', 'delivery.delegate')
  return delegate
}

export function normalizeRoutine(raw, member, { prior = null, now = new Date().toISOString() } = {}) {
  if (!obj(raw)) throw bad('routine_invalid', '例行任务必须是对象')
  const id = raw.id ?? prior?.id
  if (typeof id !== 'string' || !ROUTINE_ID_RE.test(id)) throw bad('routine_invalid', 'id 只允许小写字母、数字和连字符，最长 32 位', 'id')
  const name = String(raw.name ?? prior?.name ?? '').trim()
  if (!name || name.length > 80) throw bad('routine_invalid', '名称必填，最长 80 个字符', 'name')
  const instruction = String(raw.instruction ?? prior?.instruction ?? '')
  if (!instruction.trim() || instruction.length > 4000) throw bad('routine_invalid', '指令必填，最长 4000 字', 'instruction')
  const schedule = { ...prior?.schedule, ...raw.schedule }
  if (schedule.type && schedule.type !== 'cron') throw bad('routine_invalid', '只支持 cron 定时', 'schedule.type')
  validateCron(schedule.cron, schedule.tz)
  if (!['skip', 'once'].includes(schedule.catchUp || 'skip')) throw bad('routine_invalid', 'catchUp 只能是 skip 或 once', 'schedule.catchUp')
  const delivery = { ...prior?.delivery, ...raw.delivery }
  if (!['chat', 'topic', 'dm'].includes(delivery.kind)) throw bad('routine_invalid', '去向无效', 'delivery.kind')
  if (delivery.kind !== 'dm' && (typeof delivery.chatId !== 'string' || !/^oc_[A-Za-z0-9]+$/.test(delivery.chatId))) throw bad('routine_invalid', '请选择目标群', 'delivery.chatId')
  if (delivery.fallbackChatId && !/^oc_[A-Za-z0-9]+$/.test(delivery.fallbackChatId)) throw bad('routine_invalid', '回落群无效', 'delivery.fallbackChatId')
  delivery.delegate = delivery.delegate || delegateOf(member)
  const enabled = raw.enabled ?? prior?.enabled ?? false
  if (enabled) assertDelegateAllowed(member, delivery.delegate)
  const approval = raw.approval ?? prior?.approval ?? 'inherit'
  if (!['inherit', 'allow-all', 'ask-all'].includes(approval)) throw bad('routine_invalid', '批准策略无效', 'approval')
  const maxTokens = raw.limits?.maxTokens !== undefined ? raw.limits.maxTokens : prior?.limits?.maxTokens ?? null
  if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens < 1)) throw bad('routine_invalid', 'token 上限必须是正整数', 'limits.maxTokens')
  const pausedBy = raw.pausedBy === undefined ? prior?.pausedBy ?? null : raw.pausedBy
  if (![null, 'user', 'failures'].includes(pausedBy)) throw bad('routine_invalid', '暂停状态无效', 'pausedBy')
  return {
    id, name, enabled: Boolean(enabled), pausedBy: enabled ? null : pausedBy,
    schedule: { type: 'cron', cron: schedule.cron, tz: schedule.tz, catchUp: schedule.catchUp || 'skip' },
    instruction,
    delivery: { kind: delivery.kind, chatId: delivery.kind === 'dm' ? delivery.chatId || null : delivery.chatId, fallbackChatId: delivery.kind === 'dm' ? delivery.fallbackChatId || null : null, delegate: delivery.delegate || null },
    approval, limits: { maxTokens },
    trigger: prior?.trigger || null,
    failures: raw.failures ?? prior?.failures ?? 0,
    lastRunAt: raw.lastRunAt ?? prior?.lastRunAt ?? null,
    nextRunAt: raw.nextRunAt ?? prior?.nextRunAt ?? null,
    createdAt: prior?.createdAt || now,
    updatedAt: now,
  }
}

export class RoutineStore {
  constructor(path, now = () => new Date().toISOString()) {
    this.path = path
    this.now = now
    this.data = { version: 1, routines: {} }
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      if (raw?.version === 1 && obj(raw.routines)) this.data = raw
    } catch { /* 首次使用 */ }
  }
  save() {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = this.path + '.tmp'
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.path)
  }
  list() { return Object.values(this.data.routines).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }
  get(id) { return this.data.routines[id] || null }
  create(routine) {
    if (this.get(routine.id)) throw fail(409, 'routine_exists', '例行任务 id 已存在')
    if (this.list().length >= 20) throw fail(409, 'routine_limit', '每个 Bot 最多创建 20 个例行任务')
    this.data.routines[routine.id] = clone(routine)
    this.save()
    return this.get(routine.id)
  }
  patch(id, patch) {
    const cur = this.get(id)
    if (!cur) throw fail(404, 'routine_not_found', '例行任务不存在')
    this.data.routines[id] = clone({ ...cur, ...patch, id })
    this.save()
    return this.get(id)
  }
  remove(id) {
    if (!this.get(id)) throw fail(404, 'routine_not_found', '例行任务不存在')
    const trigger = this.get(id).trigger
    delete this.data.routines[id]
    this.save()
    return trigger
  }
  appendSkipped(routine, reason, at, append) {
    if (!append) return
    append({ memberId: routine.memberId, sessionKey: `routine:${routine.id}`, trigger: { type: 'schedule', name: '例行任务' }, routineId: routine.id, routineName: routine.name, outcome: 'skipped', skippedReason: reason, startedAt: at, endedAt: at })
  }
}

export function renderInstruction(routine, { date, time, lastRun = '', input = '' } = {}) {
  const vars = { date, time, lastRun, input, routine: routine.name }
  return routine.instruction.split(/\r?\n/).filter((line) => {
    const emptied = line.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] || '')
    return !/^\s*\{\{\w+\}\}\s*$/.test(line) || Boolean(emptied.trim())
  }).join('\n').replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] || '') +
    '\n\n这是一次例行运行，没有人正在看。没有新内容时最终答复只写 [PASS]；需要人决策时把问题写清楚，桥接会把它交到代办人那里。'
}

export function tokenRef(memberId, routineId) { return `secret://${memberId}/routine.${routineId}.token` }
export function tokenHash(token) { return createHash('sha256').update(String(token || '')).digest('hex') }
export function sameToken(a, b) {
  const x = Buffer.from(tokenHash(a)), y = Buffer.from(tokenHash(b))
  return x.length === y.length && timingSafeEqual(x, y)
}
export function makeTriggerToken() { return randomBytes(24).toString('base64url') }

export class RoutineScheduler {
  constructor({ store = null, entries = null, run, skipped, now = () => Date.now(), pauseMs = 30_000 }) {
    this.store = store
    this.entries = entries
    this.run = run
    this.skipped = skipped
    this.now = now
    this.pauseMs = pauseMs
    this.timer = null
    this.ticking = false
  }
  start() {
    if (this.timer) return
    this.timer = setInterval(() => this.tick().catch(() => {}), this.pauseMs)
    this.timer.unref?.()
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null }
  async tick() {
    if (this.ticking) return
    this.ticking = true
    try {
      const at = this.now()
      const entries = this.entries ? this.entries() : this.store.list().map((routine) => ({ routine, store: this.store, memberId: null }))
      for (const { routine, store, memberId } of entries) {
        if (!routine.enabled || routine.pausedBy || !routine.nextRunAt) continue
        const due = Date.parse(routine.nextRunAt)
        if (!Number.isFinite(due) || due > at) continue
        const occurrences = []
        const job = new Cron(routine.schedule.cron, { timezone: routine.schedule.tz })
        let cursor = new Date(due)
        while (cursor.getTime() <= at && occurrences.length < 10000) {
          occurrences.push(cursor.toISOString())
          const next = job.nextRun(cursor)
          if (!next || next.getTime() <= cursor.getTime()) break
          cursor = next
        }
        const selected = routine.schedule.catchUp === 'once' ? occurrences.slice(-1) : occurrences
        const scanToleranceMs = 2 * this.pauseMs
        for (const occurrence of selected) {
          const withinScanTolerance = at - Date.parse(occurrence) <= scanToleranceMs
          if (routine.schedule.catchUp === 'skip' && !withinScanTolerance) this.skipped(routine, '错过时间点', occurrence, memberId)
          else {
            try { await this.run(routine, { type: 'schedule', at: occurrence }, memberId) }
            catch (err) {
              if (!err?.recorded) this.skipped(routine, err?.code === 'routine_rate_limited' ? '触发频率超限' : `触发失败：${err?.message || '未知错误'}`, occurrence, memberId)
            }
          }
        }
        store.patch(routine.id, { nextRunAt: nextRun(routine, new Date(at)) })
      }
    } finally { this.ticking = false }
  }
}

/** 每个 Bot 一个实例，负责频率、串行、并发队列和失败暂停。 */
export class RoutineManager {
  constructor({ layout, secrets, getMember, members = () => [], liveOf, runsOf, now = () => Date.now(), logger = console, concurrency = 2, maxGlobalPerMinute = 10 }) {
    this.layout = layout
    this.secrets = secrets
    this.getMember = getMember
    this.memberList = members
    this.liveOf = liveOf
    this.runsOf = runsOf
    this.now = now
    this.log = logger
    this.concurrency = concurrency
    this.maxGlobalPerMinute = maxGlobalPerMinute
    this.stores = new Map()
    this.running = new Map()
    this.activeRoutines = new Set()
    this.queues = new Map()
    this.globalStarts = []
    this.scheduler = null
    this.routineStarts = new Map()
  }
  storeOf(id) {
    if (!this.stores.has(id)) this.stores.set(id, new RoutineStore(this.layout.memberRoutinesJson(id), () => new Date(this.now()).toISOString()))
    return this.stores.get(id)
  }
  list(id) { return this.storeOf(id).list().map((r) => this.view(id, r)) }
  get(id, routineId) {
    const r = this.storeOf(id).get(routineId)
    if (!r) throw fail(404, 'routine_not_found', '例行任务不存在')
    return this.view(id, r)
  }
  view(id, routine) {
    if (!routine.nextRunAt && routine.enabled && !routine.pausedBy) routine.nextRunAt = nextRun(routine)
    return { ...routine, nextRunAt: routine.nextRunAt || null, tokenGenerated: Boolean(routine.trigger?.tokenRef) }
  }
  async save(id, raw, priorId = null) {
    const member = this.getMember(id)
    const store = this.storeOf(id)
    const prior = priorId ? store.get(priorId) : null
    if (priorId && !prior) throw fail(404, 'routine_not_found', '例行任务不存在')
    const routine = normalizeRoutine(raw, member, { prior, now: new Date(this.now()).toISOString() })
    if (routine.enabled) await this.assertChats(member, routine)
    if (prior) store.patch(prior.id, routine)
    else store.create(routine)
    await this.refreshSchedule(id, routine.id)
    return this.get(id, routine.id)
  }
  async remove(id, routineId) {
    const trigger = this.storeOf(id).remove(routineId)
    if (trigger?.tokenRef) await this.secrets.delete(trigger.tokenRef)
    this.queues.set(id, (this.queues.get(id) || []).filter((q) => q.routine.id !== routineId))
    return { ok: true }
  }
  async assertChats(member, routine) {
    const live = this.liveOf(member.id)
    const chats = live?.transport?.feishu?.listChats ? await live.transport.feishu.listChats() : live?.feishuHub?.listChats?.() || []
    const ids = new Set((Array.isArray(chats) ? chats : []).map((c) => c.chat_id || c.chatId))
    const targetChats = new Set([routine.delivery.kind === 'dm' ? routine.delivery.fallbackChatId : routine.delivery.chatId, routine.delivery.fallbackChatId].filter(Boolean))
    for (const chatId of targetChats) {
      if (ids.size && !ids.has(chatId)) throw fail(409, 'routine_chat_unavailable', 'Bot 不在目标群')
    }
  }
  async rotateToken(id, routineId) {
    const routine = this.storeOf(id).get(routineId)
    if (!routine) throw fail(404, 'routine_not_found', '例行任务不存在')
    const token = makeTriggerToken()
    const ref = tokenRef(id, routineId)
    await this.secrets.set(ref, token)
    this.storeOf(id).patch(routineId, { trigger: { tokenRef: ref, createdAt: new Date(this.now()).toISOString() } })
    return { token, tokenRef: ref }
  }
  async authenticate(authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization || '')
    if (!match) throw fail(401, 'routine_trigger_unauthorized', '触发令牌无效')
    for (const member of this.members()) {
      for (const routine of this.storeOf(member.id).list()) {
        if (!routine.trigger?.tokenRef) continue
        const token = await this.secrets.get(routine.trigger.tokenRef)
        if (token && sameToken(token, match[1])) return { member, routine }
      }
    }
    throw fail(401, 'routine_trigger_unauthorized', '触发令牌无效')
  }
  async trigger(id, routineId, { type = 'manual', input = '', at = null } = {}) {
    const routine = this.storeOf(id).get(routineId)
    if (!routine) throw fail(404, 'routine_not_found', '例行任务不存在')
    if (!routine.enabled || routine.pausedBy) throw fail(409, 'routine_disabled', '例行任务尚未启用')
    const live = this.liveOf(id)
    if (!live?.bridge) throw fail(409, 'member_not_running', '请先启动 Bot')
    const member = this.getMember(id)
    assertDelegateAllowed(member, routine.delivery.delegate || delegateOf(member))
    await this.assertChats(member, routine)
    if (this.activeRoutines.has(`${id}:${routineId}`) || (this.queues.get(id) || []).some((q) => q.routine.id === routineId)) throw fail(409, 'routine_busy', '上一次仍在运行')
    if (type === 'trigger') {
      const recent = this.routineStarts.get(`${id}:${routineId}`) || []
      if (this.now() - recent.at(-1) < 60_000) throw fail(429, 'routine_rate_limited', '本机触发过于频繁')
    }
    const reason = this.limitReason(id, routineId)
    if (reason) {
      this.skip(id, routine, '触发频率超限')
      const err = fail(429, 'routine_rate_limited', '触发频率超限')
      err.recorded = true
      throw err
    }
    const queue = this.queues.get(id) || []
    if ((this.running.get(id) || 0) >= this.concurrency) {
      if (queue.length >= 20) throw fail(429, 'routine_rate_limited', '例行任务队列已满')
      queue.push({ routine, type, input, at: at || new Date(this.now()).toISOString(), queuedAt: this.now() })
      this.queues.set(id, queue)
      this.pump(id)
      return { queued: true }
    }
    void this.execute(id, routine, { type, input, at })
    return { queued: false }
  }
  limitReason(id, routineId) {
    const now = this.now()
    this.globalStarts = this.globalStarts.filter((t) => now - t < 60_000)
    if (this.globalStarts.length >= this.maxGlobalPerMinute) return '全局频率超限'
    const key = `${id}:${routineId}`
    const own = (this.routineStarts.get(key) || []).filter((t) => now - t < 3_600_000)
    if (own.length >= 12) return '例行任务频率超限'
    const records = this.runsOf(id).list({ limit: 200, since: now - 3_600_000 }).runs.filter((r) => r.trigger?.type !== 'manual')
    if (records.filter((r) => r.routineId === routineId).length >= 12) return '例行任务频率超限'
    if (records.filter((r) => r.routineId).length >= 60) return 'Bot 频率超限'
    return null
  }
  noteStart(id, routineId) {
    const now = this.now()
    this.globalStarts.push(now)
    const key = `${id}:${routineId}`
    const own = (this.routineStarts.get(key) || []).filter((t) => now - t < 3_600_000)
    own.push(now)
    this.routineStarts.set(key, own)
  }
  skip(id, routine, reason, at = null) {
    const record = { memberId: id, sessionKey: `routine:${routine.id}`, trigger: { type: 'schedule', name: '例行任务' }, routineId: routine.id, routineName: routine.name, outcome: 'skipped', skippedReason: reason, startedAt: at || new Date(this.now()).toISOString() }
    this.runsOf(id).append({ ...record, channel: 'feishu', profileHash: null })
  }
  async execute(id, routine, trigger) {
    const live = this.liveOf(id)
    if (!live?.bridge) {
      await this.finished(id, routine, 'failed', 'Bot 未运行')
      return
    }
    this.running.set(id, (this.running.get(id) || 0) + 1)
    this.activeRoutines.add(`${id}:${routine.id}`)
    this.noteStart(id, routine.id)
    try {
      const started = await live.bridge.routineRun?.(routine, trigger)
      if (started?.routineOutcome === 'failed') {
        await this.finished(id, routine, 'failed', started.outcomeDetail || '例行运行启动失败')
        return
      }
      if (started?.routineOutcome === 'queued') {
        await this.finished(id, routine, 'delivered', null)
        return
      }
      const outcome = typeof started === 'string' ? started : await new Promise((resolve) => {
        const deadline = Date.now() + 30 * 60_000
        let seenActive = false
        let misses = 0
        const check = () => {
          const active = [...(live.bridge.runs?.values() || [])].find((r) => r.routineId === routine.id)
          if (active) {
            seenActive = true
            misses = 0
            if (active.endedLogged) return resolve(this.runsOf(id).get(active.runId)?.outcome || 'delivered')
          } else {
            misses++
            // 始终未出现运行实例（如被拦截/跳过）或已超时：立即退出等待，防止永久占用槽位
            if ((!seenActive && misses >= 20) || seenActive) return resolve('failed')
          }
          if (Date.now() >= deadline) return resolve('failed')
          const timer = setTimeout(check, 100)
          timer.unref?.()
        }
        check()
      })
      await this.finished(id, routine, outcome || 'delivered', this.runsOf(id).list({ routineId: routine.id, limit: 1 }).runs[0]?.outcomeDetail)
    } catch (err) {
      this.log.warn?.(`例行任务 ${id}/${routine.id} 失败：${err.message}`)
      await this.finished(id, routine, 'failed', err.message)
    } finally {
      this.activeRoutines.delete(`${id}:${routine.id}`)
      this.running.set(id, Math.max(0, (this.running.get(id) || 1) - 1))
      this.pump(id)
    }
  }
  async finished(id, routine, outcome, detail = null) {
    const store = this.storeOf(id)
    const cur = store.get(routine.id)
    if (!cur) return
    const failed = outcome === 'failed'
    const failures = failed ? cur.failures + 1 : 0
    const pausedBy = failures >= 3 ? 'failures' : cur.pausedBy
    store.patch(cur.id, { failures, pausedBy, lastRunAt: new Date(this.now()).toISOString(), nextRunAt: pausedBy ? null : nextRun(cur, new Date(this.now())) })
    if (failures >= 3 && cur.pausedBy !== 'failures') {
      const live = this.liveOf(id)
      await live?.bridge?.notifyRoutine?.(cur, `例行任务连续失败 3 次，已暂停。最近原因：${detail || '运行失败'}。可在管理页恢复。`).catch?.(() => {})
    }
  }
  async recover(id, routineId) {
    const cur = this.storeOf(id).get(routineId)
    if (!cur) throw fail(404, 'routine_not_found', '例行任务不存在')
    const enabled = true
    normalizeRoutine({ ...cur, enabled, failures: 0, pausedBy: null }, this.getMember(id))
    this.storeOf(id).patch(routineId, { enabled, failures: 0, pausedBy: null, nextRunAt: nextRun(cur) })
    return this.get(id, routineId)
  }
  pump(id) {
    const queue = this.queues.get(id) || []
    while (queue.length && (this.running.get(id) || 0) < this.concurrency) {
      const item = queue.shift()
      if (this.now() - item.queuedAt > 10 * 60_000) { this.skip(id, item.routine, '排队超过 10 分钟', item.at); continue }
      const reason = this.limitReason(id, item.routine.id)
      if (reason) { this.skip(id, item.routine, reason, item.at); continue }
      void this.execute(id, item.routine, item)
    }
    this.queues.set(id, queue)
  }
  async refreshSchedule(id, routineId) {
    const routine = this.storeOf(id).get(routineId)
    if (!routine) return
    this.storeOf(id).patch(routineId, { nextRunAt: routine.enabled && !routine.pausedBy ? nextRun(routine) : null })
  }
  async start() {
    if (this.scheduler) return
    this.scheduler = new RoutineScheduler({
      entries: () => this.members().flatMap((member) => this.storeOf(member.id).list().map((routine) => ({ routine, store: this.storeOf(member.id), memberId: member.id }))),
      now: this.now,
      run: (routine, trigger, memberId) => this.trigger(memberId, routine.id, { ...trigger, type: 'schedule' }),
      skipped: (routine, reason, at, memberId) => this.skip(memberId, routine, reason, at),
    })
    this.scheduler.start()
  }
  members() { return this.memberList?.() || [] }
  stop() { this.scheduler?.stop(); this.scheduler = null }
}
