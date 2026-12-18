/** 运行表：写入、终态补成 interrupted、30 天清理与汇总、用量求和、游标分页（规格 §9.4、§14、§15） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempHome } from './helpers.mjs'
import { createRunStore, dayOf } from '../../src/runs.js'

/** 本地时间的中午：加减几十天不会踩到夏令时的边界 */
const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime()
const BASE = at(2026, 3, 15)
const DAY = 24 * 60 * 60 * 1000

function setup({ start = BASE, memberId = 'alice' } = {}) {
  const home = tempHome('chorus-runs-')
  const dir = join(home.dir, 'members', memberId, 'runs')
  let clock = start
  const store = createRunStore({ dir, memberId, now: () => clock })
  return {
    home,
    dir,
    store,
    /** 把时钟往前拨，同一份 store 接着用 */
    tick(ms = 1000) {
      clock += ms
      return clock
    },
    setClock(ms) {
      clock = ms
      return clock
    },
    reopen() {
      return createRunStore({ dir, memberId, now: () => clock })
    },
    cleanup: () => home.cleanup(),
  }
}

const run = (over = {}) => ({
  channel: 'feishu',
  sessionKey: 'root:om_1',
  chatId: 'oc_1',
  chatName: '工程群',
  threadRootId: 'om_1',
  trigger: { type: 'bot', name: '小L', appId: 'cli_b' },
  profileHash: '0123456789ab',
  profileUpdatedAt: '2026-03-15T00:00:00.000Z',
  model: 'claude-opus-5-5',
  thoughtLevel: 'high',
  ...over,
})

test('运行表：开一次运行、写进度、写终态，摘要是固定的一组字段', () => {
  const h = setup()
  try {
    const runId = h.store.start(run())
    assert.match(runId, /^r_[0-9a-f]{6}$/)
    const started = h.store.get(runId)
    assert.equal(started.outcome, null)
    assert.equal(started.endedAt, null)
    assert.equal(started.startedAt, new Date(BASE).toISOString())
    assert.equal(started.day, dayOf(BASE))
    assert.equal(started.channel, 'feishu', '来源频道写入首行')
    assert.equal(started.profileHash, '0123456789ab', '档案哈希写入首行')
    assert.equal(started.profileUpdatedAt, '2026-03-15T00:00:00.000Z', '档案更新时间写入首行')

    h.tick()
    h.store.update(runId, { steps: 24, tokens: { input: 96000, output: 22000, cacheRead: 10000 } })
    h.tick()
    h.store.end(runId, { outcome: 'delivered', delivery: { segments: 2, confirmedAt: new Date(BASE).toISOString(), uncertain: false } })

    const rec = h.store.get(runId)
    assert.equal(rec.steps, 24)
    assert.equal(rec.outcome, 'delivered')
    assert.equal(rec.endedAt, new Date(BASE + 2000).toISOString())
    assert.deepEqual(rec.delivery, { segments: 2, confirmedAt: new Date(BASE).toISOString(), uncertain: false })

    // 摘要只给列表、详情与 SSE 用的字段，不带日期文件这类内部字段
    assert.deepEqual(Object.keys(h.store.summary(runId)).sort(), [
      'channel', 'chatId', 'chatName', 'delivery', 'endedAt', 'memberId', 'model', 'outcome', 'outcomeDetail',
      'profileHash', 'profileUpdatedAt', 'routineId', 'routineName', 'runId', 'sessionKey', 'skippedReason', 'startedAt', 'steps', 'thoughtLevel', 'threadRootId',
      'tokens', 'trigger',
    ])
    assert.equal(h.store.summary(runId).memberId, 'alice')
    assert.deepEqual(h.store.summary(runId).trigger, { type: 'bot', name: '小L', appId: 'cli_b' })

    // 一行一行追加：同一次运行的状态另起一行，读的时候以最后一行为准
    const lines = readFileSync(join(h.dir, `${dayOf(BASE)}.jsonl`), 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[1]).outcome, 'delivered')
  } finally {
    h.cleanup()
  }
})

test('运行表：旧记录保留 profileVersion，新记录不写版本号', () => {
  const h = setup()
  try {
    const file = join(h.dir, `${dayOf(BASE)}.jsonl`)
    mkdirSync(h.dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ runId: 'r_legacy', memberId: 'alice', profileVersion: 6, startedAt: new Date(BASE).toISOString(), day: dayOf(BASE) }) + '\n')
    const again = h.reopen()
    const legacy = again.summary('r_legacy')
    assert.equal(legacy.profileVersion, 6)
    assert.equal(legacy.profileHash, null)
    const current = again.start(run())
    assert.equal('profileVersion' in again.get(current), false)
    assert.equal(again.summary(current).profileHash, '0123456789ab')
    assert.equal(again.summary(current).profileUpdatedAt, '2026-03-15T00:00:00.000Z')
    assert.equal('profileVersion' in again.summary(current), false)
  } finally { h.cleanup() }
})

test('运行表：重启时把没有终态的行补成 interrupted，已有终态的不动', () => {
  const h = setup()
  try {
    const finished = h.store.start(run())
    h.store.end(finished, { outcome: 'pass' })
    const interrupted = h.store.start(run({ sessionKey: 'oc_p2p' }))
    // 模拟进程在运行时被杀：第二行没有终态就已经落盘
    assert.equal(h.store.get(interrupted).outcome, null)

    const again = h.reopen()
    const fixed = again.get(interrupted)
    assert.equal(fixed.outcome, 'interrupted')
    assert.match(fixed.outcomeDetail, /守护进程/)
    assert.equal(again.get(finished).outcome, 'pass')

    // 补写过一次就不再重复补：文件里只多一行（开一次、写终态、再开一次、补一次）
    const lines = readFileSync(join(h.dir, `${dayOf(BASE)}.jsonl`), 'utf8').trim().split('\n')
    assert.equal(lines.length, 4)
    const third = h.reopen()
    assert.equal(third.get(interrupted).outcome, 'interrupted')
    assert.equal(readFileSync(join(h.dir, `${dayOf(BASE)}.jsonl`), 'utf8').trim().split('\n').length, 4)
  } finally {
    h.cleanup()
  }
})

test('运行表：明细保留 30 天，删除之前先把那一天并进 usage.json', () => {
  const h = setup({ start: BASE - 40 * DAY })
  try {
    const old = h.store.start(run())
    h.store.update(old, { tokens: { input: 100, output: 20, cacheRead: 5 } })
    h.store.end(old, { outcome: 'delivered' })
    const older = h.store.start(run())
    h.store.end(older, { outcome: 'failed' })

    // 31 天前也要被清掉，29 天前的留着
    h.setClock(BASE - 31 * DAY)
    const justOver = h.store.start(run())
    h.store.end(justOver, { outcome: 'pass' })
    h.setClock(BASE - 29 * DAY)
    const kept = h.store.start(run())
    h.store.end(kept, { outcome: 'pass' })

    h.setClock(BASE)
    const reopened = h.reopen()
    // 整理发生在第一次读这个目录时
    reopened.list()
    assert.equal(existsSync(join(h.dir, `${dayOf(BASE - 40 * DAY)}.jsonl`)), false)
    assert.equal(existsSync(join(h.dir, `${dayOf(BASE - 31 * DAY)}.jsonl`)), false)
    assert.equal(existsSync(join(h.dir, `${dayOf(BASE - 29 * DAY)}.jsonl`)), true)

    const usage = JSON.parse(readFileSync(join(h.dir, '..', 'usage.json'), 'utf8'))
    assert.equal(usage.version, 1)
    const day = usage.days[dayOf(BASE - 40 * DAY)]
    assert.equal(day.runs, 2)
    assert.deepEqual(day.outcomes, { delivered: 1, failed: 1 })

    // 明细删了，列表里也不再出现；用量还在，从汇总读
    assert.deepEqual(reopened.list().runs.map((r) => r.startedAt.slice(0, 10)), [dayOf(BASE - 29 * DAY)])
    const days = reopened.usage({ days: 45 })
    const rolled = days.find((d) => d.date === dayOf(BASE - 40 * DAY))
    assert.equal(rolled.runs, 2)

    // 再启动一次不会把同一天算两遍
    const again = createRunStore({ dir: h.dir, memberId: 'alice', now: () => BASE })
    again.usage({ days: 45 })
    assert.equal(JSON.parse(readFileSync(join(h.dir, '..', 'usage.json'), 'utf8')).days[dayOf(BASE - 40 * DAY)].runs, 2)
  } finally {
    h.cleanup()
  }
})

test('用量：按天求和 token 与结果，没有运行的天给零，从早到晚排列', () => {
  const h = setup()
  try {
    const a = h.store.start(run())
    h.store.update(a, { tokens: { input: 10, output: 2, cacheRead: 1 } })
    h.store.end(a, { outcome: 'delivered' })
    h.tick()
    const b = h.store.start(run())
    h.store.end(b, { outcome: 'pass' })
    h.tick()
    h.setClock(BASE - 2 * DAY)
    const c = h.store.start(run())
    h.store.update(c, { tokens: { input: 5, output: 5 } })
    h.store.end(c, { outcome: 'delivered' })
    h.setClock(BASE)

    const days = h.store.usage({ days: 3 })
    assert.deepEqual(days.map((d) => d.date), [dayOf(BASE - 2 * DAY), dayOf(BASE - DAY), dayOf(BASE)])
    assert.equal(days[0].runs, 1)
    assert.deepEqual(days[0].tokens, { input: 5, output: 5, cacheRead: 0 })
    assert.equal(days[1].runs, 0)
    assert.deepEqual(days[1].outcomes, {})
    assert.equal(days[2].runs, 2)
    assert.deepEqual(days[2].outcomes, { delivered: 1, pass: 1 })
  } finally {
    h.cleanup()
  }
})

test('运行表：游标分页最新在前，可以只取某一种结果', () => {
  const h = setup()
  try {
    const ids = []
    for (let i = 0; i < 5; i++) {
      ids.push(h.store.start(run()))
      h.store.end(ids.at(-1), { outcome: i === 1 ? 'chain_stopped' : 'delivered' })
      h.tick()
    }
    const first = h.store.list({ limit: 2 })
    assert.deepEqual(first.runs.map((r) => r.runId), [ids[4], ids[3]])
    assert.equal(first.nextCursor, '2')
    const second = h.store.list({ limit: 2, cursor: first.nextCursor })
    assert.deepEqual(second.runs.map((r) => r.runId), [ids[2], ids[1]])
    const last = h.store.list({ limit: 2, cursor: second.nextCursor })
    assert.deepEqual(last.runs.map((r) => r.runId), [ids[0]])
    assert.equal(last.nextCursor, null)

    const chain = h.store.list({ outcome: 'chain_stopped' })
    assert.deepEqual(chain.runs.map((r) => r.runId), [ids[1]])
  } finally {
    h.cleanup()
  }
})

test('运行表：没有生命周期的记录只写一行，确认时间可补写', () => {
  const h = setup()
  try {
    const runId = h.store.append({
      channel: 'admin',
      profileHash: '0123456789ab',
      profileUpdatedAt: '2026-03-15T00:00:00.000Z',
      outcome: 'chain_stopped',
      chatId: 'oc_1',
      chatName: '工程群',
      outcomeDetail: '连续 5 次由 Bot 触发',
      trigger: { type: 'bot', name: '小L', appId: 'cli_b' },
    })
    const rec = h.store.get(runId)
    assert.equal(rec.outcome, 'chain_stopped')
    assert.equal(rec.channel, 'admin')
    assert.equal(rec.profileHash, '0123456789ab')
    assert.equal(rec.profileUpdatedAt, '2026-03-15T00:00:00.000Z')
    assert.equal(rec.endedAt, rec.startedAt)
    assert.equal(rec.acknowledgedAt, undefined)

    h.tick()
    h.store.ack(runId)
    assert.equal(h.store.get(runId).acknowledgedAt, new Date(BASE + 1000).toISOString())
    assert.equal(h.store.get(runId).outcome, 'chain_stopped')
    assert.equal(h.store.ack('r_不存在'), null)
  } finally {
    h.cleanup()
  }
})

test('运行表：损坏的行跳过，不影响同一文件里的其它运行', () => {
  const h = setup()
  try {
    const runId = h.store.start(run())
    h.store.end(runId, { outcome: 'delivered' })
    const file = join(h.dir, `${dayOf(BASE)}.jsonl`)
    writeFileSync(file, readFileSync(file, 'utf8') + '{"runId":"r_broken"')
    const again = h.reopen()
    assert.equal(again.list().runs.length, 1)
    assert.equal(again.get(runId).outcome, 'delivered')
  } finally {
    h.cleanup()
  }
})

test('运行表：目录还不存在时读得出空表、写得出第一行', () => {
  const home = tempHome('chorus-runs-empty-')
  try {
    const dir = join(home.dir, 'members', 'bob', 'runs')
    mkdirSync(join(home.dir, 'members', 'bob'), { recursive: true })
    const store = createRunStore({ dir, memberId: 'bob', now: () => BASE })
    assert.deepEqual(store.list(), { runs: [], nextCursor: null })
    assert.deepEqual(store.active(), [])
    assert.deepEqual(store.usage({ days: 2 }).map((d) => d.runs), [0, 0])
    const runId = store.start(run())
    assert.equal(store.active().length, 1)
    assert.equal(store.get(runId).memberId, 'bob')
  } finally {
    home.cleanup()
  }
})

// ---------- 桥接写运行记录：结果映射、触发者、SSE 节流（用飞书 mock 走真实交付） ----------

async function bridgeEnv(t, { withTraces = false } = {}) {
  const { Bridge } = await import('../../src/handler.js')
  const { Store } = await import('../../src/store.js')
  const { FeishuTransport } = await import('../../src/feishu.js')
  const { createEventTranslator } = await import('../../src/agent/events.js')
  const cards = await import('../../src/cards.js')
  const { startFeishuMock } = await import('./feishu-mock.mjs')
  const home = tempHome('chorus-runs-bridge-')
  const mock = await startFeishuMock()
  const store = new Store(join(home.dir, 'state.json'))
  const runLog = createRunStore({ dir: join(home.dir, 'runs'), memberId: 'cli_a1' })
  const config = { feishu: { appId: 'cli_a1', appSecret: mock.state.apps.cli_a1, botOpenId: 'ou_bot_a', requireMention: true }, agent: { defaultDirectory: '/tmp' }, behavior: { streamIntervalMs: 1, maxParallel: 0, idleTimeoutMs: 0, topicContext: true, emptyAnswerGraceMs: 0 } }
  let n = 0
  const backend = { health: async () => ({ ok: true }), location: async () => ({ directory: '/tmp' }), subscribe: () => () => {}, setDriverEventSink: (fn) => { onDriverEvent = fn }, createSession: async () => ({ id: `s${n++}`, location: { directory: '/tmp' } }), getSession: async (id) => ({ id, location: { directory: '/tmp' } }), prompt: async () => {}, interrupt: async () => true }
  const quiet = { info() {}, warn() {}, error() {} }
  const traces = withTraces ? new (await import('../../src/agent/trace.js')).TraceStore({ membersDir: join(home.dir, 'members'), emit: (type, data) => emitted.push({ type, data }) }) : null
  let onDriverEvent = null
  let bridge
  const transport = new FeishuTransport(config, { client: mock.deps.clientFactory({ appId: 'cli_a1', appSecret: config.feishu.appSecret }), onMessage: (m) => bridge.onMessage(m), onCardAction: () => {}, memberId: 'cli_a1', logger: quiet })
  transport.cards = cards
  const emitted = []
  bridge = new Bridge({
    store, config, oc: backend, transport, logger: quiet, runs: runLog, traces,
    emit: (type, data) => emitted.push({ type, data }),
    getMember: () => ({ profileVersion: 3, agent: { model: 'opus' } }),
  })
  const translate = createEventTranslator()
  const rawDriver = (type, data = {}, sid = [...bridge.runs.keys()].at(-1)) => {
    const ev = { type, sessionId: sid, data, turnId: bridge.runs.get(sid)?.task?.taskId, runId: bridge.runs.get(sid)?.runId }
    onDriverEvent?.(ev)
    for (const event of translate(ev)) bridge.onEvent(event)
  }
  const emit = rawDriver
  const settle = () => Promise.all([...bridge.runs.values()].map((r) => r.deliveryPromise))
  const query = (id, extra = {}) => bridge.onMessage({ text: '处理任务', messageId: id, chatId: 'oc_1', chatName: '研发群', isGroup: true, sender: { id: 'ou_u1', name: '张三' }, ...extra })
  t.after(async () => { bridge.stop(); store.close(); await mock.close(); home.cleanup() })
  return { bridge, store, runLog, mock, backend, emit, settle, query, emitted, traces }
}

test('桥接：送达、[PASS]、失败、中止分别写成对应结果，模型与触发者一并记下', async (t) => {
  const h = await bridgeEnv(t)
  const cases = [
    ['q1', [['text', { delta: '答复' }], ['done', { stopReason: 'end_turn' }]], 'delivered'],
    ['q2', [['text', { delta: '[PASS]' }], ['done', { stopReason: 'end_turn' }]], 'pass'],
    ['q3', [['error', { message: '模型挂了' }]], 'failed'],
    ['q4', [['done', { stopReason: 'cancelled' }]], 'cancelled'],
  ]
  for (const [id, events, outcome] of cases) {
    await h.query(id)
    for (const [type, data] of events) h.emit(type, data)
    await h.settle()
    const rec = h.runLog.list({ limit: 1 }).runs[0]
    assert.equal(rec.outcome, outcome, id)
  }
  const [cancelled, failed, passed, delivered] = h.runLog.list().runs
  assert.equal(delivered.delivery.segments, 1)
  assert.ok(delivered.delivery.confirmedAt)
  assert.equal(delivered.delivery.uncertain, false)
  assert.deepEqual(passed.delivery, { segments: 0, confirmedAt: null, uncertain: false })
  assert.equal(failed.error, '模型挂了')
  assert.equal(cancelled.outcome, 'cancelled')
  assert.equal('profileVersion' in delivered, false, '新运行不写档案版本号')
  assert.equal(delivered.model, 'opus')
  assert.equal(delivered.chatName, '研发群')
  assert.equal(delivered.threadRootId, 'q1')
  assert.equal(delivered.sessionKey, 'root:q1')
  assert.deepEqual(delivered.trigger, { type: 'user', name: '张三', openId: 'ou_u1' })
  assert.deepEqual(h.emitted.filter((e) => e.type === 'run.ended').map((e) => e.data.run.outcome), ['delivered', 'pass', 'failed', 'cancelled'])
  assert.ok(h.emitted.every((e) => !e.data.run || e.data.id === 'cli_a1'))
})

test('桥接：迟到文字写回原运行和助手历史，不新增运行记录', async (t) => {
  const h = await bridgeEnv(t)
  const assistantMessages = []
  h.backend.sessions = { appendMessage: (sessionId, message) => assistantMessages.push({ sessionId, ...message }) }
  await h.query('late-run', { rootId: 'late-root' })
  const run = [...h.bridge.runs.values()][0]
  h.emit('text', { messageId: 'answer', delta: '原始答复' })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  h.bridge.runs.delete('s0')
  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'late-message', text: '补充答复', at: Date.now() },
  })
  const rec = h.runLog.get(run.runId)
  assert.equal(rec.outcome, 'delivered')
  const continuation = rec.delivery.continuations[0]
  assert.equal(continuation.messageId, 'late-message')
  assert.equal(continuation.text, '补充答复')
  assert.equal(continuation.originRunId, run.runId)
  assert.equal(continuation.at, new Date(continuation.at).toISOString())
  assert.equal(h.runLog.list().runs.length, 1)
  assert.deepEqual(assistantMessages, [{ sessionId: 's0', role: 'assistant', text: '补充答复', runId: run.runId }])
  const sent = h.mock.log.filter((x) => x.method === 'POST' && x.path.endsWith('/late-root/reply'))
  assert.equal(JSON.parse(sent.at(-1).body.content).text, '补充答复')
})

test('桥接：后台与状态超时写失败，空回答写交付，driver finalText 决定交付正文', async (t) => {
  const h = await bridgeEnv(t)
  const cases = [
    ['timeout-background', 'background_timeout', undefined, 'failed', /后台.*超时/],
    ['timeout-unknown', 'unknown_timeout', undefined, 'failed', /状态.*超时/],
    ['empty', 'empty_answer', undefined, 'delivered', /未返回文字答复/],
    ['final', 'end_turn', 'driver final', 'delivered', /^driver final$/],
  ]
  for (const [id, stopReason, finalText, outcome, pattern] of cases) {
    await h.query(id)
    h.emit('text', { messageId: `${id}-progress`, delta: '后台进度文字' })
    h.emit('done', { stopReason, ...(finalText !== undefined ? { finalText } : {}) })
    await h.settle()
    const rec = h.runLog.list({ limit: 1 }).runs[0]
    assert.equal(rec.outcome, outcome, id)
    const sent = h.mock.log.filter((x) => x.method === 'POST' && (x.path.endsWith('/reply') || x.path === '/open-apis/im/v1/messages')).at(-1)
    assert.match(JSON.parse(sent.body.content).text, pattern, id)
  }
})

test('桥接：统一轨迹记录完整提示词和工具执行，无最终答复也保存', async (t) => {
  const h = await bridgeEnv(t, { withTraces: true })
  await h.bridge.start()
  await h.query('trace1')
  const runId = [...h.bridge.runs.values()][0].runId
  h.emit('tool_call', { id: 't1', kind: 'execute', title: '执行命令', input: { command: 'pwd' }, status: 'pending' })
  h.emit('tool_update', { id: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '/work' } }] })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const doc = h.traces.get('cli_a1', runId)
  assert.equal(doc.turn.userMessage.text, '处理任务')
  assert.match(doc.turn.events.find((e) => e.type === 'context').content, /处理任务/)
  assert.equal(doc.turn.events.find((e) => e.type === 'tool_call').tool.output, '/work')
  assert.equal(doc.turn.status, 'succeeded')
  assert.ok(h.emitted.some((e) => e.type === 'trace.updated' && e.data.runId === runId))
})

test('桥接：迟到助手文字补记进执行轨迹', async (t) => {
  const h = await bridgeEnv(t, { withTraces: true })
  await h.bridge.start()
  await h.query('trace-late')
  const run = [...h.bridge.runs.values()][0]
  h.emit('text', { messageId: 'answer', delta: '早期文字' })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const followup = {
    type: 'followup_text',
    data: { sessionID: run.state.sessionId, originRunId: run.runId, messageId: 'late-1', text: '迟到的助手回复', at: Date.now() },
  }
  await h.bridge.onEvent(followup)
  await h.bridge.onEvent(followup)
  const doc = h.traces.get('cli_a1', run.runId)
  const messages = doc.turn.events.filter((e) => e.type === 'message')
  assert.equal(messages.at(-1).content, '迟到的助手回复')
  assert.equal(messages.at(-1).metadata.late, true)
  assert.equal(messages.at(-1).metadata.messageId, 'late-1')
  assert.equal(messages.filter((e) => e.content === '迟到的助手回复').length, 1)
  assert.ok(h.emitted.some((e) => e.type === 'trace.updated' && e.data.runId === run.runId))
})

test('桥接：中止运行的轨迹状态使用前端约定的 cancelled', async (t) => {
  const h = await bridgeEnv(t, { withTraces: true })
  await h.bridge.start()
  await h.query('trace-cancel')
  const runId = [...h.bridge.runs.values()][0].runId
  h.emit('done', { stopReason: 'cancelled' })
  await h.settle()
  assert.equal(h.traces.get('cli_a1', runId).turn.status, 'cancelled')
})

test('桥接：Bot 触发记 appId；未 @ 接手记 addressed:false', async (t) => {
  const h = await bridgeEnv(t)
  await h.query('b1', { sender: { id: 'ou_bot_b', name: '小L', isBot: true, appId: 'cli_b2' } })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  await h.query('b2', { handoff: true })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const [handoff, bot] = h.runLog.list().runs
  assert.deepEqual(bot.trigger, { type: 'bot', name: '小L', openId: 'ou_bot_b', appId: 'cli_b2' })
  assert.deepEqual(handoff.trigger, { type: 'user', name: '张三', openId: 'ou_u1', addressed: false })
})

test('桥接：答复送达结果不明时写 uncertain', async (t) => {
  const h = await bridgeEnv(t)
  await h.query('u1')
  h.mock.state.failures.reply = Array.from({ length: 3 }, () => ({ response: { code: 0, data: {} } }))
  h.emit('text', { delta: '答复' })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const rec = h.runLog.list().runs[0]
  assert.equal(rec.outcome, 'uncertain')
  assert.equal(rec.delivery.uncertain, true)
  assert.equal(rec.delivery.confirmedAt, null)
})

test('桥接：run.updated 同一次运行每秒最多一条，步数与 token 写进终态', async (t) => {
  const h = await bridgeEnv(t)
  await h.query('p1')
  h.emitted.length = 0
  for (let i = 0; i < 20; i++) h.emit('text', { messageId: `m${i}`, delta: `第${i}段` })
  h.emit('usage', { tokens: { input: 30, output: 7, cacheRead: 4 } })
  assert.equal(h.emitted.filter((e) => e.type === 'run.updated').length, 1)
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const rec = h.runLog.list().runs[0]
  assert.equal(rec.steps, 20)
  assert.deepEqual(rec.tokens, { input: 30, output: 7, cacheRead: 4 })
  const ended = h.emitted.find((e) => e.type === 'run.ended')
  assert.deepEqual(ended.data.run.tokens, { input: 30, output: 7, cacheRead: 4 })
})
