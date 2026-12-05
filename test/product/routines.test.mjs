import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cron } from 'croner'
import { RoutineStore, normalizeRoutine, nextRun, validateCron, delegateOf, RoutineScheduler } from '../../src/routines.js'

const home = () => mkdtempSync(join(tmpdir(), 'chorus-routine-'))
const member = { id: 'alice', feishu: { ownerOpenId: 'ou_owner', access: { mode: 'owner', allowFrom: [] } } }
const input = (extra = {}) => ({ id: 'nightly-audit', name: '每晚审计', enabled: true, schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai', catchUp: 'skip' }, instruction: '检查 {{date}} {{input}}', delivery: { kind: 'topic', chatId: 'oc_test' }, ...extra })

test('cron 计算下一次时间并识别夏令时切换', () => {
  const after = new Date('2026-03-08T04:30:00Z')
  const next = new Cron('30 1 * * *', { timezone: 'America/New_York' }).nextRun(after)
  assert.equal(next.toISOString(), '2026-03-08T06:30:00.000Z')
  assert.equal(new Cron('0 21 * * *', { timezone: 'Asia/Shanghai' }).nextRun(after).toISOString(), '2026-03-08T13:00:00.000Z')
})

test('cron 最小间隔检查覆盖密集边界，时区必须合法', () => {
  assert.throws(() => validateCron('*/4 * * * *', 'Asia/Shanghai'), (e) => e.code === 'routine_too_frequent')
  assert.throws(() => validateCron('0 0 1 * *', 'Mars/Olympus'), (e) => e.code === 'routine_invalid' && e.extra?.field === 'schedule.tz')
  assert.throws(() => validateCron('0 0 * * * *', 'Asia/Shanghai'), (e) => e.code === 'routine_invalid')
  assert.doesNotThrow(() => validateCron('0 0 1 1 *', 'Asia/Shanghai'))
  assert.equal(nextRun({ schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai' } }, new Date('2026-12-31T13:00:00Z')), '2027-01-01T13:00:00.000Z')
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

test('代办人回退、派活范围与飞书校验', () => {
  assert.equal(normalizeRoutine(input({ enabled: false }), member).delivery.delegate, 'ou_owner')
  assert.throws(() => normalizeRoutine(input(), { ...member, feishu: null }), (e) => e.code === 'routine_feishu_missing')
  assert.throws(() => normalizeRoutine(input(), { ...member, feishu: { ownerOpenId: null, access: { mode: 'owner' } } }), (e) => e.code === 'routine_delegate_missing')
  assert.throws(() => normalizeRoutine(input({ delivery: { kind: 'dm', delegate: 'ou_other' } }), member), (e) => e.code === 'routine_delegate_forbidden')
  assert.doesNotThrow(() => normalizeRoutine(input({ delivery: { kind: 'dm', delegate: 'ou_other' } }), { ...member, feishu: { ownerOpenId: 'ou_owner', access: { mode: 'all' } } }))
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
    now += 16 * 60_000
    await scheduler.tick()
    assert.equal(calls.length, 0)
    assert.equal(store.get(routine.id).nextRunAt, '2026-12-05T00:20:00.000Z')
    store.patch(routine.id, { schedule: { cron: '*/5 * * * *', tz: 'Asia/Shanghai', catchUp: 'once' }, nextRunAt: '2026-12-04T16:05:00.000Z' })
    await scheduler.tick()
    assert.deepEqual(calls, ['2026-12-05T00:15:00.000Z'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
