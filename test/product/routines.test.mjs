import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRunStore } from '../../src/runs.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cron } from 'croner'
import { RoutineStore, RoutineManager, normalizeRoutine, nextRun, validateCron, delegateOf, RoutineScheduler } from '../../src/routines.js'

const home = () => mkdtempSync(join(tmpdir(), 'chorus-routine-'))
const member = { id: 'alice', feishu: { ownerOpenId: 'ou_owner', access: { mode: 'owner', allowFrom: [] } } }
const input = (extra = {}) => ({ id: 'nightly-audit', name: '每晚审计', enabled: true, schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai', catchUp: 'skip' }, instruction: '检查 {{date}} {{input}}', delivery: { kind: 'topic', chatId: 'oc_test' }, ...extra })

test('cron 计算下一次时间并识别夏令时切换', () => {
  const after = new Date('2026-03-08T04:30:00Z')
  const next = new Cron('30 1 * * *', { timezone: 'America/New_York' }).nextRun(after)
  assert.equal(next.toISOString(), '2026-03-08T06:30:00.000Z')
  assert.equal(new Cron('0 21 * * *', { timezone: 'Asia/Shanghai' }).nextRun(after).toISOString(), '2026-03-08T13:00:00.000Z')
})

test('nextRun 与 croner 公开 API 在秋季重复小时和春季缺失小时完全一致', () => {
  const cases = [
    { cron: '30 1 * * *', tz: 'America/New_York', after: '2026-11-01T04:30:00.000Z' },
    { cron: '30 1 * * *', tz: 'America/New_York', after: '2026-11-01T05:45:00.000Z' },
    { cron: '30 2 * * *', tz: 'America/New_York', after: '2026-03-08T06:45:00.000Z' },
    { cron: '0 9 * * *', tz: 'Asia/Shanghai', after: '2026-12-05T00:00:00.000Z' },
  ]
  for (const item of cases) {
    const after = new Date(item.after)
    const expected = new Cron(item.cron, { timezone: item.tz }).nextRun(after)?.toISOString() || null
    assert.equal(nextRun({ schedule: { cron: item.cron, tz: item.tz } }, after), expected)
  }
})

test('cron 最小间隔检查覆盖密集边界，时区必须合法', () => {
  assert.throws(() => validateCron('*/4 * * * *', 'Asia/Shanghai'), (e) => e.code === 'routine_too_frequent')
  assert.throws(() => validateCron('0 0 1 * *', 'Mars/Olympus'), (e) => e.code === 'routine_invalid' && e.extra?.field === 'schedule.tz')
  assert.throws(() => validateCron('0 0 * * * *', 'Asia/Shanghai'), (e) => e.code === 'routine_invalid')
  assert.doesNotThrow(() => validateCron('0 0 1 1 *', 'Asia/Shanghai'))
  assert.equal(nextRun({ schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai' } }, new Date('2026-12-31T13:00:00Z')), '2027-01-01T13:00:00.000Z')
})

test('全局调度器只创建一个 30 秒定时器，重复 start 幂等，stop 清理', async () => {
  const originalSet = globalThis.setInterval
  const originalClear = globalThis.clearInterval
  let created = 0
  let cleared = 0
  globalThis.setInterval = (...args) => { created++; return originalSet(...args) }
  globalThis.clearInterval = (...args) => { cleared++; return originalClear(...args) }
  const manager = new RoutineManager({ layout: { memberRoutinesJson: () => join(home(), 'routines.json') }, secrets: {}, getMember: () => member, members: () => [member], liveOf: () => null, runsOf: () => null })
  try {
    await manager.start()
    await manager.start()
    assert.equal(created, 1)
    assert.equal(manager.scheduler.pauseMs, 30_000)
    manager.stop()
    assert.equal(cleared, 1)
    assert.equal(manager.scheduler, null)
  } finally {
    manager.stop()
    globalThis.setInterval = originalSet
    globalThis.clearInterval = originalClear
  }
})

test('单个成员触发失败写 skipped 记录并继续扫描后续成员', async () => {
  const dir = home()
  const now = Date.parse('2026-12-05T00:00:00.000Z')
  const members = [
    { id: 'alice', feishu: { ownerOpenId: 'ou_alice', access: { mode: 'owner' } } },
    { id: 'bob', feishu: { ownerOpenId: 'ou_bob', access: { mode: 'owner' } } },
  ]
  const runs = new Map(members.map((member) => [member.id, createRunStore({ dir: join(dir, member.id, 'runs'), memberId: member.id, now: () => now })]))
  const calls = []
  const manager = new RoutineManager({
    layout: { memberRoutinesJson: (id) => join(dir, id, 'routines.json') }, secrets: {},
    getMember: (id) => members.find((member) => member.id === id), members: () => members,
    liveOf: (id) => id === 'bob' ? { bridge: { routineRun: async (routine) => { calls.push(routine.id); return 'delivered' } } } : null,
    runsOf: (id) => runs.get(id), now: () => now,
  })
  try {
    for (const member of members) {
      await manager.save(member.id, input({ schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai', catchUp: 'once' } }))
      manager.storeOf(member.id).patch('nightly-audit', { nextRunAt: '2026-12-04T16:00:00.000Z' })
    }
    await manager.start()
    await manager.scheduler.tick()
    assert.equal(runs.get('alice').list({ outcome: 'skipped' }).runs.length, 1)
    assert.match(runs.get('alice').list().runs[0].skippedReason, /请先启动 Bot/)
    assert.deepEqual(calls, ['nightly-audit'])
  } finally {
    manager.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('例行任务原子持久化、修改和删除', () => {
  const dir = home()
  try {
    const store = new RoutineStore(join(dir, 'routines.json'), () => '2026-12-05T00:00:00.000Z')
    const routine = store.create(normalizeRoutine(input(), member))
    assert.equal(store.get(routine.id).delivery.delegate, 'ou_owner')
    store.patch(routine.id, { name: '审计' })
    assert.equal(JSON.parse(readFileSync(store.path, 'utf8')).routines[routine.id].name, '审计')
    assert.equal(store.list().length, 1)
    store.remove(routine.id)
    assert.equal(store.list().length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('显式 null 清除 token 上限，未提供 limits 时保留旧值', () => {
  const prior = normalizeRoutine(input({ limits: { maxTokens: 100 } }), member)
  assert.equal(normalizeRoutine({ limits: { maxTokens: null } }, member, { prior }).limits.maxTokens, null)
  assert.equal(normalizeRoutine({}, member, { prior }).limits.maxTokens, 100)
})

test('代办人回退、派活范围与飞书校验', () => {
  assert.equal(normalizeRoutine(input({ enabled: false }), member).delivery.delegate, 'ou_owner')
  assert.throws(() => normalizeRoutine(input(), { ...member, feishu: null }), (e) => e.code === 'routine_feishu_missing')
  assert.throws(() => normalizeRoutine(input(), { ...member, feishu: { ownerOpenId: null, access: { mode: 'owner' } } }), (e) => e.code === 'routine_delegate_missing')
  assert.throws(() => normalizeRoutine(input({ delivery: { kind: 'dm', delegate: 'ou_other' } }), member), (e) => e.code === 'routine_delegate_forbidden')
  assert.doesNotThrow(() => normalizeRoutine(input({ delivery: { kind: 'dm', delegate: 'ou_other' } }), { ...member, feishu: { ownerOpenId: 'ou_owner', access: { mode: 'all' } } }))
})

test('扫描延迟 9 秒时正常执行 due 时间点，不写 skipped', async () => {
  const dir = home()
  try {
    let now = Date.parse('2026-12-05T09:05:09.000Z')
    const store = new RoutineStore(join(dir, 'routines.json'), () => new Date(now).toISOString())
    const routine = store.create(normalizeRoutine(input({ schedule: { cron: '5 17 * * *', tz: 'Asia/Shanghai', catchUp: 'skip' } }), member))
    store.patch(routine.id, { nextRunAt: '2026-12-05T09:05:00.000Z' })
    const calls = [], skipped = []
    const scheduler = new RoutineScheduler({ store, now: () => now, pauseMs: 30_000, run: async (r, trigger) => calls.push(trigger.at), skipped: (r, reason) => skipped.push(reason) })
    await scheduler.tick()
    assert.deepEqual(calls, ['2026-12-05T09:05:00.000Z'])
    assert.deepEqual(skipped, [])
    assert.equal(store.get(routine.id).nextRunAt, '2026-12-06T09:05:00.000Z')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('扫描延迟 5 分钟时写 skipped 且不执行', async () => {
  const dir = home()
  try {
    const now = Date.parse('2026-12-05T09:10:00.000Z')
    const store = new RoutineStore(join(dir, 'routines.json'), () => new Date(now).toISOString())
    const routine = store.create(normalizeRoutine(input({ schedule: { cron: '5 17 * * *', tz: 'Asia/Shanghai', catchUp: 'skip' } }), member))
    store.patch(routine.id, { nextRunAt: '2026-12-05T09:05:00.000Z' })
    const calls = [], skipped = []
    const scheduler = new RoutineScheduler({ store, now: () => now, pauseMs: 30_000, run: async (r, trigger) => calls.push(trigger.at), skipped: (r, reason) => skipped.push(reason) })
    await scheduler.tick()
    assert.deepEqual(calls, [])
    assert.deepEqual(skipped, ['错过时间点'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('catchUp=once 在多个错过时间点中仍只执行最近一次', async () => {
  const dir = home()
  try {
    const now = Date.parse('2026-12-05T09:16:00.000Z')
    const store = new RoutineStore(join(dir, 'routines.json'), () => new Date(now).toISOString())
    const routine = store.create(normalizeRoutine(input({ schedule: { cron: '*/5 * * * *', tz: 'Asia/Shanghai', catchUp: 'once' } }), member))
    store.patch(routine.id, { nextRunAt: '2026-12-05T09:00:00.000Z' })
    const calls = []
    const scheduler = new RoutineScheduler({ store, now: () => now, pauseMs: 30_000, run: async (r, trigger) => calls.push(trigger.at), skipped: () => {} })
    await scheduler.tick()
    assert.deepEqual(calls, ['2026-12-05T09:15:00.000Z'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('错过时间点默认逐次跳过，补跑只跑最近一次，重启读取 nextRunAt', async () => {
  const dir = home()
  try {
    let now = Date.parse('2026-12-05T08:00:00+08:00')
    const store = new RoutineStore(join(dir, 'routines.json'), () => new Date(now).toISOString())
    const routine = store.create(normalizeRoutine(input({ schedule: { cron: '*/5 * * * *', tz: 'Asia/Shanghai', catchUp: 'skip' } }), member))
    routine.nextRunAt = new Date(now).toISOString()
    store.patch(routine.id, { nextRunAt: routine.nextRunAt })
    const calls = []
    const scheduler = new RoutineScheduler({ store, now: () => now, run: async (r, trigger) => calls.push(trigger.at), skipped: (r, reason, at) => store.appendSkipped(r, reason, at) })
    now += 17 * 60_000
    await scheduler.tick()
    assert.equal(calls.length, 0)
    assert.equal(store.get(routine.id).nextRunAt, '2026-12-05T00:20:00.000Z')
    store.patch(routine.id, { schedule: { cron: '*/5 * * * *', tz: 'Asia/Shanghai', catchUp: 'once' }, nextRunAt: '2026-12-04T16:05:00.000Z' })
    await scheduler.tick()
    assert.deepEqual(calls, ['2026-12-05T00:15:00.000Z'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
