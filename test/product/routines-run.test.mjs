import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoutineManager, normalizeRoutine } from '../../src/routines.js'
import { createRunStore } from '../../src/runs.js'

const member = { id: 'alice', feishu: { ownerOpenId: 'ou_owner', access: { mode: 'owner' } } }
function setup({ concurrency = 2, maxGlobalPerMinute = 10, now = () => Date.parse('2026-12-05T00:00:00Z') } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'routine-run-'))
  const runs = createRunStore({ dir: join(dir, 'runs'), memberId: 'alice', now })
  const calls = []
  const live = { bridge: { routineRun: async (routine, trigger) => { calls.push(routine.id); return 'delivered' } } }
  const manager = new RoutineManager({ layout: { memberRoutinesJson: () => join(dir, 'routines.json') }, secrets: {}, getMember: () => member, members: () => [member], liveOf: () => live, runsOf: () => runs, now, concurrency, maxGlobalPerMinute })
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

test('管理器识别结构化启动失败并释放槽位、增加失败计数', async () => {
  const ctx = setup()
  try {
    await ctx.manager.save('alice', raw('start-failure'))
    ctx.live.bridge.routineRun = async () => ({ routineOutcome: 'failed', outcomeDetail: '会话创建失败' })
    await ctx.manager.trigger('alice', 'start-failure')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(ctx.manager.activeRoutines.size, 0)
    assert.equal(ctx.manager.running.get('alice') || 0, 0)
    assert.equal(ctx.manager.get('alice', 'start-failure').failures, 1)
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

test('出队重新检查全局频率上限，20 个排队任务最多启动 10 个', async () => {
  const ctx = setup({ concurrency: 2, maxGlobalPerMinute: 10 })
  try {
    for (let i = 0; i < 20; i++) await ctx.manager.save('alice', raw(`task-${i}`))
    const releases = []
    ctx.live.bridge.routineRun = async (routine) => {
      ctx.calls.push(routine.id)
      const index = ctx.calls.length - 1
      if (index < 2) await new Promise((resolve) => releases.push(resolve))
      return 'delivered'
    }
    await ctx.manager.trigger('alice', 'task-0')
    await ctx.manager.trigger('alice', 'task-1')
    for (let i = 2; i < 20; i++) await ctx.manager.trigger('alice', `task-${i}`)
    assert.equal(ctx.manager.queues.get('alice').length, 18)
    for (const release of releases) release()
    for (let i = 0; i < 100 && ((ctx.manager.queues.get('alice') || []).length || (ctx.manager.running.get('alice') || 0)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(ctx.calls.length, 10)
    assert.equal(ctx.manager.queues.get('alice').length, 0)
    assert.equal(ctx.runs.list({ outcome: 'skipped' }).runs.length, 10)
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

test('例行任务会话创建失败仍写失败记录、交付说明并清理运行态', async () => {
  const { Bridge } = await import('../../src/handler.js')
  const dir = mkdtempSync(join(tmpdir(), 'routine-create-failure-'))
  const sent = []
  const traces = []
  const transport = { label: 'test', workspace: 'feishu', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendDirectText: async (id, text) => { sent.push({ id, text }); return 'om_failed' }, splitText: (t) => [t] }
  const store = {
    data: { chats: {}, deliveries: {}, queue: {}, inflight: {} },
    get: () => null, set() {}, saveDelivery(record) { this.data.deliveries[record.taskId] = record }, clearDelivery(id) { delete this.data.deliveries[id] },
    flush() {}, setInflight() {}, clearInflight() {}, inflightList() { return Object.entries(this.data.inflight).map(([sessionId, value]) => ({ sessionId, ...value })) },
    promptMarks: () => ({}), setPromptMarks() {}, nextSessionSeq: () => 1,
  }
  const oc = { createSession: async () => { throw new Error('create failed') }, routineApprovals: new Map() }
  const runLog = createRunStore({ dir: join(dir, 'runs'), memberId: 'alice' })
  const traceStore = { start: (input) => { traces.push(input); return { recordDriverEvent() {}, finish() {} } } }
  const bridge = new Bridge({ oc, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: {}, getPrompts: () => null, getPersona: () => ({}) }, transport, runs: runLog, traces: traceStore })
  try {
    const routine = normalizeRoutine(raw('create-failure', { instruction: '检查 {{input}}', delivery: { kind: 'dm', delegate: 'ou_owner' } }), member)
    await bridge.routineRun(routine, { type: 'trigger', input: '昨天' })
    const run = runLog.last()
    assert.equal(run.outcome, 'failed')
    assert.equal(run.outcomeDetail, '会话创建失败')
    assert.equal(run.routineId, routine.id)
    assert.equal(run.trigger.type, 'trigger')
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /create failed/)
    assert.match(traces[0].userMessage.text, /昨天/)
    assert.deepEqual(store.inflightList(), [])
    assert.deepEqual(store.data.deliveries, {})
  } finally {
    bridge.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('例行任务达到 Bot 并行上限时写失败记录并返回明确失败结果', async () => {
  const { Bridge } = await import('../../src/handler.js')
  const dir = mkdtempSync(join(tmpdir(), 'routine-parallel-failure-'))
  const sent = []
  const transport = { label: 'test', workspace: 'feishu', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendText: async (id, text) => { sent.push({ kind: 'chat', id, text }); return 'om_busy' }, sendDirectText: async (id, text) => { sent.push({ kind: 'direct', id, text }); return 'om_busy_dm' }, splitText: (t) => [t] }
  const store = { data: { chats: {}, deliveries: {}, queue: {} }, get: () => null }
  const oc = { routineApprovals: new Map() }
  const runLog = createRunStore({ dir: join(dir, 'runs'), memberId: 'alice' })
  const bridge = new Bridge({ oc, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: { maxParallel: 1 } }, transport, runs: runLog })
  bridge.runningCount = () => 1
  try {
    const routine = normalizeRoutine(raw('parallel-failure', { delivery: { kind: 'chat', chatId: 'oc_test' } }), member)
    const result = await bridge.routineRun(routine, { type: 'schedule' })
    assert.deepEqual(result, { routineOutcome: 'failed', outcomeDetail: 'Bot 并行任务已达上限' })
    assert.equal(runLog.last().outcome, 'failed')
    assert.equal(runLog.last().routineId, routine.id)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].kind, 'chat')
    const dmRoutine = normalizeRoutine(raw('parallel-dm-failure', { delivery: { kind: 'dm', delegate: 'ou_owner' } }), member)
    const dmResult = await bridge.routineRun(dmRoutine, { type: 'schedule' })
    assert.equal(dmResult.routineOutcome, 'failed')
    assert.equal(sent[1].kind, 'direct')
    assert.equal(sent[1].id, 'ou_owner')
  } finally {
    bridge.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('普通消息达到 Bot 并行上限时仍通过原聊天频道发送提示', async () => {
  const { Bridge } = await import('../../src/handler.js')
  const sent = []
  const transport = { label: 'test', workspace: 'feishu', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendText: async (id, text, options) => { sent.push({ id, text, options }); return 'om_busy' }, splitText: (t) => [t] }
  const store = { data: { chats: {}, deliveries: {}, queue: {} }, get: () => null }
  const bridge = new Bridge({ oc: {}, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: { maxParallel: 1 } }, transport })
  bridge.runningCount = () => 1
  try {
    const result = await bridge.runPrompt({ text: 'hello', sender: { id: 'ou_user' }, isGroup: false, chatId: 'oc_test' }, { key: 'chat:oc_test', chatId: 'oc_test', replyTo: null })
    assert.equal(result, undefined)
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /并行上限/)
  } finally { bridge.stop() }
})

test('内部委托回传达到 Bot 并行上限时不发群提示，只退回 pending', async () => {
  // 回归 #102：委托回传是 internal 消息，被并行上限拒绝后由调度器按 retryMs 重试，
  // 如果每次都往群里发一条提示，几十秒就能刷满话题
  const { Bridge } = await import('../../src/handler.js')
  const sent = []
  const rejected = []
  const transport = { label: 'test', workspace: 'feishu', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendText: async (id, text, options) => { sent.push({ kind: 'chat', id, text, options }); return 'om_busy' }, sendDirectText: async (id, text) => { sent.push({ kind: 'direct', id, text }); return 'om_busy_dm' }, splitText: (t) => [t] }
  const store = { data: { chats: {}, deliveries: {}, queue: {} }, get: () => null }
  const delegation = { onReturnRejected: async (arg) => { rejected.push(arg) } }
  const bridge = new Bridge({ oc: {}, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: { maxParallel: 1 } }, transport, delegation })
  bridge.runningCount = () => 1
  try {
    const result = await bridge.runPrompt({
      text: '【委托任务结果】taskId: del_test',
      isGroup: true, isBot: false, internal: true, delegationReturnId: 'del_test',
      chatId: 'oc_test', rootId: 'om_root',
    }, { key: 'root:om_root', chatId: 'oc_test', replyTo: 'om_root' })
    assert.equal(result, undefined)
    assert.deepEqual(sent, [], '内部回传撞上限不应发任何用户可见提示')
    assert.deepEqual(rejected, [{ taskId: 'del_test', memberId: 'alice' }])
  } finally { bridge.stop() }
})

test('委托下发达到 Bot 并行上限时同样不发群提示', async () => {
  const { Bridge } = await import('../../src/handler.js')
  const sent = []
  const rejected = []
  const transport = { label: 'test', workspace: 'feishu', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendText: async (id, text, options) => { sent.push({ kind: 'chat', id, text, options }); return 'om_busy' }, sendDirectText: async (id, text) => { sent.push({ kind: 'direct', id, text }); return 'om_busy_dm' }, splitText: (t) => [t] }
  const store = { data: { chats: {}, deliveries: {}, queue: {} }, get: () => null }
  const delegation = { onTaskRejected: async (arg) => { rejected.push(arg) } }
  const bridge = new Bridge({ oc: {}, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: { maxParallel: 1 } }, transport, delegation })
  bridge.runningCount = () => 1
  try {
    await bridge.runPrompt({
      text: '【委托任务】delegationTaskId: del_dispatch',
      isGroup: true, isBot: true, internal: true, delegationTaskId: 'del_dispatch',
      chatId: 'oc_test', rootId: 'om_root',
    }, { key: 'root:om_root', chatId: 'oc_test', replyTo: 'om_root' })
    assert.deepEqual(sent, [])
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].taskId, 'del_dispatch')
  } finally { bridge.stop() }
})

test('运行结束时立刻重试被并行上限挡住的委托回传', async () => {
  // 并发额度腾出来的那一刻就该重试，不能等调度器下一个退避周期（最长 30s）
  const { Bridge } = await import('../../src/handler.js')
  const retried = []
  const transport = { label: 'test', workspace: 'feishu', cards: {}, taskIdentity: () => ({ ownerId: 'o', memberId: 'alice' }), sendText: async () => 'om_x', splitText: (t) => [t] }
  const store = { data: { chats: {}, deliveries: {}, queue: {} }, get: () => null, clearInflight() {}, flush() {}, queueLength: () => 0 }
  const delegation = { retryForMember: async (id, opts) => { retried.push({ id, opts }) } }
  const bridge = new Bridge({ oc: {}, store, config: { agent: { defaultDirectory: '/tmp' }, behavior: {} }, transport, delegation })
  try {
    bridge._finalizeRun('ses_1', { flushed: false, state: { sessionId: 'ses_1', status: 'done' }, meta: {}, task: null })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // 只重试被上限拒过的任务：刚完成、还在群内回传等待期的不能抢跑
    assert.deepEqual(retried, [{ id: 'alice', opts: { onlyRejected: true } }])
  } finally { bridge.stop() }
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
