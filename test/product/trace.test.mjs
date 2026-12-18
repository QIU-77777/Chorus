import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { TraceStore } from '../../src/agent/trace.js'
import { AcpBackend } from '../../src/agent/backend.js'
import { SessionIndex } from '../../src/agent/sessions.js'
import { tempHome } from './helpers.mjs'

const DAY = 24 * 60 * 60 * 1000
const event = (type, data = {}, extra = {}) => ({ type, sessionId: 'session-1', data, ...extra })

function setup(now = Date.parse('2026-12-05T10:00:00.000Z')) {
  const home = tempHome('chorus-trace-')
  let clock = now
  const emitted = []
  const store = new TraceStore({
    membersDir: join(home.dir, 'members'),
    now: () => clock,
    flushMs: 650,
    emit: (type, data) => emitted.push({ type, data }),
  })
  return {
    home, store, emitted,
    file: (runId) => join(home.dir, 'members', 'alice', 'traces', `${runId}.json`),
    tick: (ms) => { clock += ms },
    start: (over = {}) => store.start({ runId: 'r_one', memberId: 'alice', sessionKey: 'chat:one', startedAt: new Date(now).toISOString(), userMessage: { text: '完整用户消息', senderName: 'Alice', at: new Date(now).toISOString() }, ...over }),
    cleanup: () => home.cleanup(),
  }
}

test('轨迹：合并文本和思考，关联工具输入输出，记录计划、用量、权限和错误', () => {
  const h = setup()
  try {
    const recorder = h.start({ prompt: '完整提示词' })
    recorder.recordDriverEvent(event('text', { delta: '你' }))
    h.tick(10)
    recorder.recordDriverEvent(event('text', { delta: '好' }))
    h.tick(10)
    recorder.recordDriverEvent(event('thought', { delta: '思考' }))
    recorder.recordDriverEvent(event('tool_call', { id: 'tool-1', kind: 'execute', title: '执行命令', input: { command: 'pwd' }, status: 'pending' }))
    h.tick(20)
    recorder.recordDriverEvent(event('tool_update', { id: 'tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '/work' } }] }))
    recorder.recordDriverEvent(event('plan', { entries: [{ content: '完成', priority: 'high', status: 'completed' }] }))
    recorder.recordDriverEvent(event('usage', { tokens: { input: 10, output: 5, cacheRead: 2 }, cost: { amount: 0.01, currency: 'USD' } }))
    recorder.recordDriverEvent(event('permission_request', { id: 'p1', kind: 'execute', title: '执行命令', options: [{ kind: 'allow_once' }] }))
    recorder.recordPermissionDecision('p1', 'allow_once')
    recorder.recordDriverEvent(event('error', { message: '失败原因', code: 'boom' }))
    h.tick(30)
    recorder.finish({ status: 'failed', endedAt: new Date(h.store.now()).toISOString(), error: '失败原因' })

    const doc = h.store.get('alice', 'r_one')
    const { turn } = doc
    assert.equal(turn.status, 'failed')
    assert.equal(turn.userMessage.text, '完整用户消息')
    assert.equal(turn.endedAt, new Date(h.store.now()).toISOString())
    assert.deepEqual(turn.events.map((e) => e.type), ['user', 'context', 'message', 'thought', 'tool_call', 'plan', 'usage', 'permission', 'error'])
    assert.equal(turn.events[2].content, '你好')
    assert.equal(turn.events[2].role, 'assistant')
    assert.equal(turn.events[3].content, '思考')
    assert.deepEqual(turn.events[4].tool.input, { command: 'pwd' })
    assert.equal(turn.events[4].tool.output, '/work')
    assert.equal(turn.events[4].metadata.outputContent[0].content.text, '/work')
    assert.equal(turn.events[4].tool.status, 'completed')
    assert.equal(turn.events[4].endAt, turn.events[4].startAt === turn.events[4].endAt ? turn.events[4].startAt : turn.events[4].endAt)
    assert.equal(turn.events[5].metadata.entries[0].content, '完成')
    assert.deepEqual(turn.tokens, { input: 10, output: 5, cacheRead: 2 })
    assert.equal(turn.events[7].metadata.decision, 'allow_once')
    assert.equal(turn.events[8].content, '失败原因')
    assert.deepEqual(JSON.parse(readFileSync(h.file('r_one'), 'utf8')), doc)
  } finally { h.cleanup() }
})

test('轨迹：完整提示词写入 context；无最终文本也保存；运行中增量写入并防抖广播', async () => {
  const h = setup()
  try {
    const prompt = '<profile>身份与同伴</profile>\n<task>完整用户消息</task>'
    const recorder = h.start({ prompt })
    recorder.recordDriverEvent(event('tool_call', { id: 't1', title: 'read', status: 'pending' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(h.emitted.length, 0, '文本增量不立即广播')
    assert.equal(JSON.parse(readFileSync(h.file('r_one'), 'utf8')).turn.status, 'running')
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(h.emitted.length, 1)
    assert.equal(h.emitted[0].type, 'trace.updated')
    assert.deepEqual(h.emitted[0].data, { memberId: 'alice', runId: 'r_one', sessionKey: 'chat:one', at: new Date(h.store.now()).toISOString() })

    recorder.recordDriverEvent(event('text', { delta: '第一段' }))
    recorder.recordDriverEvent(event('text', { delta: '第二段' }))
    recorder.finish({ status: 'succeeded', endedAt: new Date(h.store.now()).toISOString() })
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(h.emitted.length, 2, '结束时再广播一次')
    const doc = h.store.get('alice', 'r_one')
    const context = doc.turn.events.find((e) => e.type === 'context')
    assert.equal(context.content, prompt)
    assert.equal(context.metadata.prompt, undefined, '前端从 content 展开真实提示词')
    assert.equal(doc.turn.events.find((e) => e.type === 'message').content, '第一段第二段')
    assert.equal(doc.turn.status, 'succeeded')
  } finally { h.cleanup() }
})

test('轨迹：事件和文本超过上限时保留最近内容并标记截断', () => {
  const h = setup()
  try {
    const recorder = h.start({ limits: { maxEvents: 1, maxTextChars: 1600, maxEventChars: 600 } })
    for (let i = 0; i < 6; i++) recorder.recordDriverEvent(event('text', { delta: `文本${i}` }))
    recorder.finish({ status: 'succeeded' })
    const doc = h.store.get('alice', 'r_one')
    assert.equal(doc.truncated, true)
    assert.equal(doc.turn.metadata.truncated, true)
    assert.ok(doc.turn.events.length <= 1)
    assert.ok(Buffer.byteLength(JSON.stringify(doc.turn)) <= 1600)
    assert.ok(doc.turn.events.every((item) => Buffer.byteLength(JSON.stringify(item)) <= 600))
  } finally { h.cleanup() }
})

test('轨迹：迟到助手文字补记进已收尾的运行', () => {
  const h = setup()
  try {
    const recorder = h.start()
    recorder.recordDriverEvent(event('text', { delta: '早期文字' }))
    recorder.finish({ status: 'succeeded' })
    assert.equal(h.store.appendLateText('alice', 'r_one', '迟到的助手回复', { at: h.store.now() + 1000, messageId: 'late-1' }), true)
    const doc = h.store.get('alice', 'r_one')
    const messages = doc.turn.events.filter((e) => e.type === 'message')
    assert.equal(messages.length, 2)
    assert.equal(messages[0].content, '早期文字')
    assert.equal(messages[1].title, '助手文本')
    assert.equal(messages[1].content, '迟到的助手回复')
    assert.equal(messages[1].metadata.late, true)
    assert.equal(messages[1].metadata.messageId, 'late-1')
    assert.equal(doc.turn.status, 'succeeded')
    assert.equal(h.store.appendLateText('alice', 'missing', '无轨迹'), false)
  } finally {
    h.cleanup()
  }
})

test('轨迹：会话分页选取最新记录，页内按开始时间正序；旧运行与损坏文件返回空结构', () => {
  const h = setup()
  try {
    for (let i = 1; i <= 3; i++) {
      const r = h.start({ runId: `r_${i}`, startedAt: new Date(Date.parse('2026-12-05T10:00:00.000Z') + i * 1000).toISOString() })
      r.finish({ status: 'succeeded', endedAt: new Date(Date.parse('2026-12-05T10:00:00.000Z') + i * 1000).toISOString() })
    }
    const first = h.store.listSession('alice', 'chat:one', { limit: 2 })
    assert.deepEqual(first.turns.map((t) => t.runId), ['r_2', 'r_3'])
    assert.equal(first.nextCursor, 'r_2')
    const second = h.store.listSession('alice', 'chat:one', { limit: 2, before: first.nextCursor })
    assert.deepEqual(second.turns.map((t) => t.runId), ['r_1'])
    assert.equal(second.nextCursor, null)
    assert.deepEqual(h.store.get('alice', 'old'), { turn: null, truncated: false })
    writeFileSync(h.file('broken'), '{', 'utf8')
    assert.deepEqual(h.store.get('alice', 'broken'), { turn: null, truncated: false })
    assert.deepEqual(h.store.listSession('alice', 'none'), { turns: [], nextCursor: null })
  } finally { h.cleanup() }
})

test('轨迹：超过 20 轮后按会话全部轨迹数量连续编号', () => {
  const h = setup()
  try {
    for (let i = 1; i <= 22; i++) {
      const startedAt = new Date(Date.parse('2026-12-05T10:00:00.000Z') + i * 1000).toISOString()
      const recorder = h.start({ runId: `r_${i}`, startedAt })
      assert.equal(recorder.snapshot().turn.index, i - 1)
      recorder.finish({ status: 'succeeded', endedAt: startedAt })
    }
    const page = h.store.listSession('alice', 'chat:one', { limit: 20 })
    assert.equal(page.turns.length, 20)
    assert.equal(page.turns[0].runId, 'r_3')
    assert.equal(page.turns.at(-1).runId, 'r_22')
  } finally { h.cleanup() }
})

test('轨迹：大工具事件的完整结构计入单事件与轨迹总大小上限', () => {
  const h = setup()
  try {
    const recorder = h.start({ limits: { maxTextChars: 2400, maxEventChars: 1000 } })
    recorder.recordDriverEvent(event('tool_call', {
      id: 'huge', title: '大工具', status: 'completed',
      input: { command: '输入'.repeat(4000) },
      content: [{ type: 'content', content: { type: 'text', text: '输出'.repeat(4000) } }],
      locations: [{ path: '/路径'.repeat(1000) }],
    }))
    recorder.recordDriverEvent(event('plan', { entries: [{ content: '计划'.repeat(3000) }] }))
    recorder.finish({ status: 'succeeded' })
    const doc = h.store.get('alice', 'r_one')
    assert.equal(doc.truncated, true)
    assert.equal(doc.turn.metadata.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(doc.turn)) <= 2400, JSON.stringify(doc.turn).length)
    assert.ok(doc.turn.events.every((item) => Buffer.byteLength(JSON.stringify(item)) <= 1000))
    const tool = doc.turn.events.find((item) => item.type === 'tool_call')
    assert.ok(tool, '最近的大工具事件需要保留')
    assert.ok(tool.metadata.truncated)
  } finally { h.cleanup() }
})

test('ACP 后端：原始事件和权限决定进入统一轨迹出口', async () => {
  const h = setup()
  try {
    const events = new EventEmitter()
    const driver = { events, prompt: async () => ({}), answerPermission: () => true }
    const sessions = new SessionIndex(join(h.home.dir, 'sessions'))
    const session = sessions.create({ title: '测试', directory: h.home.dir })
    const backend = new AcpBackend({ driver, sessions, defaultDirectory: h.home.dir, registryId: 'fake', label: 'fake', getPermissions: () => ({ kinds: { read: 'ask' } }), logger: { info() {}, warn() {} } })
    const received = []
    backend.setDriverEventSink((ev) => received.push(ev))
    backend.subscribe(() => {})
    await backend.prompt(session.id, '完整提示词', { runId: 'r_one', turnId: 'turn-1' })
    events.emit('event', { type: 'text', sessionId: session.id, turnId: 'turn-1', runId: 'r_one', data: { delta: '答复' } })
    events.emit('event', { type: 'permission_request', sessionId: session.id, turnId: 'turn-1', runId: 'r_one', data: { id: 'p1', kind: 'read', options: [{ optionId: 'once', kind: 'allow_once' }] } })
    assert.equal(received.at(-1).data.id, 'p1')
    await backend.replyPermission(session.id, 'p1', 'once')
    assert.equal(received.at(-1).type, 'permission_decision')
    assert.equal(received.at(-1).data.decision, 'allow_once')
    events.emit('event', { type: 'done', sessionId: session.id, turnId: 'turn-1', runId: 'r_one', data: { stopReason: 'end_turn' } })
    await backend.close()
  } finally { h.cleanup() }
})

test('轨迹：30 天清理使用与运行记录相同的周期', () => {
  const h = setup()
  try {
    const old = h.start({ runId: 'r_old', startedAt: new Date(Date.parse('2026-12-05T10:00:00.000Z') - 31 * DAY).toISOString() })
    old.finish({ status: 'succeeded' })
    const recent = h.start({ runId: 'r_recent', startedAt: new Date(Date.parse('2026-12-05T10:00:00.000Z') - 29 * DAY).toISOString() })
    recent.finish({ status: 'succeeded' })
    utimesSync(h.file('r_old'), new Date(Date.parse('2026-12-05T10:00:00.000Z') - 31 * DAY), new Date(Date.parse('2026-12-05T10:00:00.000Z') - 31 * DAY))
    h.store.sweep()
    assert.equal(existsSync(h.file('r_old')), false)
    assert.equal(existsSync(h.file('r_recent')), true)
  } finally { h.cleanup() }
})
