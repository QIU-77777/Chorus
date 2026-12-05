import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoutineManager, normalizeRoutine } from '../../src/routines.js'
import { createRunStore } from '../../src/runs.js'

const member = { id: 'alice', feishu: { ownerOpenId: 'ou_owner', access: { mode: 'owner' } } }
function setup({ concurrency = 2, now = () => Date.parse('2026-12-05T00:00:00Z') } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'routine-run-'))
  const runs = createRunStore({ dir: join(dir, 'runs'), memberId: 'alice', now })
  const calls = []
  const live = { bridge: { routineRun: async (routine, trigger) => { calls.push(routine.id); return 'delivered' } } }
  const manager = new RoutineManager({ layout: { memberRoutinesJson: () => join(dir, 'routines.json') }, secrets: {}, getMember: () => member, members: () => [member], liveOf: () => live, runsOf: () => runs, now, concurrency })
  return { dir, runs, calls, manager, live }
}
const raw = (id, extra = {}) => ({ id, name: id, enabled: true, schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai' }, instruction: '检查', delivery: { kind: 'dm', delegate: 'ou_owner' }, ...extra })

test('立即运行记录 manual，串行跳过与失败三次暂停、恢复清零', async () => {
  const ctx = setup()
  try {
    await ctx.manager.save('alice', raw('audit'))
    let release
    ctx.live.bridge.routineRun = async (routine) => { ctx.calls.push(routine.id); await new Promise((resolve) => { release = resolve }); return 'delivered' }
    await ctx.manager.trigger('alice', 'audit', { type: 'manual' })
    await Promise.resolve()
    await assert.rejects(() => ctx.manager.trigger('alice', 'audit'), (e) => e.code === 'routine_busy')
    release()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(ctx.runs.list().runs.length, 0)
    assert.equal(ctx.calls.length, 1)
    for (let i = 0; i < 3; i++) await ctx.manager.finished('alice', ctx.manager.storeOf('alice').get('audit'), 'failed', '失败')
    assert.equal(ctx.manager.get('alice', 'audit').pausedBy, 'failures')
    await assert.rejects(() => ctx.manager.trigger('alice', 'audit'), (e) => e.code === 'routine_disabled')
    await ctx.manager.recover('alice', 'audit')
    assert.equal(ctx.manager.get('alice', 'audit').failures, 0)
  } finally { rmSync(ctx.dir, { recursive: true, force: true }) }
})

test('并发上限排队，超时跳过；频率超限记 skipped', async () => {
  let now = Date.parse('2026-12-05T00:00:00Z')
  const ctx = setup({ concurrency: 1, now: () => now })
  try {
    await ctx.manager.save('alice', raw('one'))
    await ctx.manager.save('alice', raw('two'))
    ctx.live.bridge.routineRun = async (r) => { ctx.calls.push(r.id); if (r.id === 'one') await new Promise((resolve) => { ctx.release = resolve }); return 'delivered' }
    await ctx.manager.trigger('alice', 'one')
    await Promise.resolve()
    await ctx.manager.trigger('alice', 'two')
    assert.equal(ctx.manager.queues.get('alice').length, 1)
    now += 11 * 60_000
    ctx.release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(ctx.runs.list({ outcome: 'skipped' }).runs.some((r) => r.skippedReason === '排队超过 10 分钟'))
    let limited = false
    for (let i = 0; i < 13; i++) await ctx.manager.trigger('alice', 'two').catch((e) => { if (e.code === 'routine_rate_limited') limited = true })
    assert.equal(limited, true)
    assert.ok(ctx.runs.list({ outcome: 'skipped' }).runs.some((r) => r.skippedReason === '触发频率超限'))
  } finally { rmSync(ctx.dir, { recursive: true, force: true }) }
})

test('批准超时按失败处理并通知代办人私聊', async () => {
  const { Bridge } = await import('../../src/handler.js')
  const sent = []
  const transport = { label: 'test', workspace: 'feishu', cards: { permissionCard: (x) => x, textCard: (title, text) => ({ title, text }) }, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendDirectCard: async (id, card) => { sent.push({ id, card }); return 'card' }, sendDirectText: async () => 'om_1', splitText: (t) => [t] }
  const store = { data: { chats: { 'routine:a': { key: 'routine:a', chatId: 'ou_owner', sessionId: 's1' } }, deliveries: {}, queue: {} }, get: () => null, set() {}, saveDelivery() {}, clearDelivery() {}, flush() {}, setInflight() {}, clearInflight() {}, promptMarks: () => ({}), setPromptMarks() {}, nextSessionSeq: () => 1, chatsBySession: () => [{ key: 'routine:a', chatId: 'ou_owner' }] }
  const session = { id: 's1', location: { directory: '/tmp' } }
  const oc = { createSession: async () => session, getSession: async () => session, prompt: async () => {}, interrupt: async () => true, replyPermission: async () => {}, routineApprovals: new Map() }
  const bridge = new Bridge({ oc, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: {}, getPrompts: () => null, getPersona: () => ({}) }, transport })
  const routine = normalizeRoutine(raw('approval', { delivery: { kind: 'dm', delegate: 'ou_owner' } }), member)
  await bridge.routineRun(routine, { type: 'manual' })
  bridge.onPermissionEvent({ type: 'session.permission.asked', data: { sessionID: 's1', request: { id: 'p1', kind: 'execute', options: [] } } })
  await bridge.expireRoutineApproval('s1', 'p1')
  assert.equal(bridge.runs.get('s1').state.status, 'failed')
  assert.equal(bridge.runs.get('s1').state.error.message, '等待批准超时')
  assert.equal(sent[0].id, 'ou_owner')
  assert.match(sent[1].card.text, /等待批准超时/)
  bridge.stop()
})

test('单次 token 上限由 usage 累加中止', async () => {
  const { Bridge } = await import('../../src/handler.js')
  const sent = []
  const transport = { label: 'test', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendText: async (...args) => { sent.push(args); return 'm1' }, splitText: (t) => [t] }
  const store = { data: { chats: {}, deliveries: {}, queue: {} }, get: () => null, set() {}, saveDelivery() {}, clearDelivery() {}, flush() {}, setInflight() {}, clearInflight() {}, promptMarks: () => ({}), setPromptMarks() {}, nextSessionSeq: () => 1 }
  const session = { id: 's1', location: { directory: '/tmp' } }
  const oc = { createSession: async () => session, getSession: async () => session, prompt: async () => {}, interrupt: async () => true, routineApprovals: new Map(), subscribe: () => () => {}, health: async () => ({}), location: async () => ({}) }
  const cfg = { agent: { defaultDirectory: '/tmp' }, behavior: {}, getPrompts: () => null, getPersona: () => ({}) }
  const bridge = new Bridge({ oc, store, config: cfg, transport })
  const routine = normalizeRoutine(raw('limited', { limits: { maxTokens: 10 }, delivery: { kind: 'chat', chatId: 'oc_test' } }), member)
  await bridge.routineRun(routine, { type: 'manual' })
  bridge.onEvent({ type: 'session.usage.updated', data: { sessionID: 's1', tokens: { input: 8, output: 8, cacheRead: 0 } } })
  const run = bridge.runs.get('s1')
  assert.equal(run.state.status, 'failed')
  assert.equal(run.state.error.message, '超出单次用量上限')
  bridge.stop()
})
