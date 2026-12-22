import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge } from '../../src/handler.js'
import { TaskDelivery } from '../../src/task-delivery.js'
import { RunState } from '../../src/render.js'
import { Store } from '../../src/store.js'
import { FeishuTransport } from '../../src/feishu.js'
import { createEventTranslator } from '../../src/agent/events.js'
import * as cards from '../../src/cards.js'
import { startFeishuMock, groupMsg } from './feishu-mock.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function env(t, { appId = 'cli_a1', mock: shared, storePath, emptyAnswerGraceMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-delivery-'))
  const mock = shared || await startFeishuMock()
  const store = new Store(storePath || join(dir, 'state.json'))
  const config = { feishu: { appId, appSecret: mock.state.apps[appId], botOpenId: appId === 'cli_a1' ? 'ou_bot_a' : 'ou_bot_b', requireMention: true }, agent: { defaultDirectory: '/tmp' }, behavior: { streamIntervalMs: 1, maxParallel: 0, idleTimeoutMs: 0, topicContext: true, emptyAnswerGraceMs } }
  const prompts = []
  const backend = { health: async () => ({ ok: true }), location: async () => ({ directory: '/tmp' }), subscribe: () => () => {}, createSession: async () => ({ id: `s${prompts.length}`, location: { directory: '/tmp' } }), getSession: async (id) => ({ id, location: { directory: '/tmp' } }), prompt: async (...args) => { prompts.push(args) }, interrupt: async () => true }
  let bridge
  const transport = new FeishuTransport(config, { client: mock.deps.clientFactory({ appId, appSecret: config.feishu.appSecret }), onMessage: (msg) => bridge.onMessage(msg), onCardAction: () => {}, memberId: appId, logger: { info() {}, warn() {}, error() {} } })
  transport.cards = cards
  bridge = new Bridge({ store, config, oc: backend, transport, logger: { info() {}, warn() {}, error() {} } })
  const translate = createEventTranslator()
  const emit = (type, data = {}, sid = [...bridge.runs.keys()].at(-1)) => {
    for (const event of translate({ type, sessionId: sid, data })) bridge.onEvent(event)
  }
  const query = (id = 'q1', extra = {}) => bridge.onMessage({ text: '处理任务', messageId: id, chatId: 'oc_1', isGroup: true, sender: { id: 'ou_u1' }, ...extra })
  const settle = async () => {
    await Promise.all([...bridge.runs.values()].map((r) => r.deliveryPromise))
  }
  t.after(async () => { bridge.stop(); store.close(); if (!shared) await mock.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, mock, store, config, prompts, backend, transport, bridge, emit, query, settle }
}
const replies = (h) => h.mock.log.filter((x) => x.method === 'POST' && (x.path.endsWith('/reply') || x.path === '/open-apis/im/v1/messages'))
const additions = (h) => h.mock.log.filter((x) => x.method === 'POST' && x.path.endsWith('/reactions'))

test('迟到助手文字：运行结束后按原会话追加，保持顺序并且 messageId 幂等', async (t) => {
  const h = await env(t)
  await h.query('origin', { rootId: 'old-root' })
  const run = h.bridge.runs.get('s0')
  h.emit('text', { messageId: 'answer', delta: '原始答复' })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const event = (messageId, text, at = Date.now()) => h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId, text, at },
  })
  const firstAt = Date.now()
  await Promise.all([event('late-1', '第一段', firstAt), event('late-2', '第二段', firstAt)])
  await event('late-1', '第一段', firstAt)
  assert.equal(h.prompts.length, 1)
  assert.deepEqual(replies(h).map((x) => JSON.parse(x.body.content).text), ['原始答复', '第一段', '第二段'])
  assert.ok(replies(h).every((x) => x.path.endsWith('/old-root/reply')))
  assert.equal(new Set(replies(h).map((x) => x.body.uuid)).size, 3)

  // 原运行对象已经清理时，仍从持久化的投递位置恢复。
  h.bridge.runs.delete('s0')
  await event('late-3', '第三段')
  assert.equal(replies(h).at(-1).path, '/open-apis/im/v1/messages/old-root/reply')
  assert.equal(JSON.parse(replies(h).at(-1).body.content).text, '第三段')
  assert.equal(h.prompts.length, 1)
})

test('迟到文字交付异常被记录，后续 continuation 继续发送', async (t) => {
  const h = await env(t)
  await h.query('origin', { rootId: 'root' })
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  const warnings = []
  h.bridge.log.warn = (message) => warnings.push(message)
  const append = h.bridge.delivery.append.bind(h.bridge.delivery)
  let fail = true
  t.mock.method(h.bridge.delivery, 'append', async (...args) => {
    if (fail) {
      fail = false
      throw new Error('追加失败')
    }
    return append(...args)
  })
  const event = (messageId, text) => h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId, text, at: Date.now() },
  })
  await event('failed-late', '失败片段')
  await event('next-late', '后续片段')
  assert.ok(warnings.some((message) => message.includes('追加失败')))
  assert.deepEqual(replies(h).map((x) => JSON.parse(x.body.content).text), ['执行已结束，未返回文字答复。（end_turn）', '后续片段'])
})

test('重复迟到消息不重复交付，新片段使用稳定 UUID', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-followup-delivery-'))
  const store = new Store(join(dir, 'state.json'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const sent = []
  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    splitText: (text) => [text],
    sendText: async (_chatId, text, options) => { sent.push({ text, options }); return `om_${sent.length}` },
  }
  const delivery = new TaskDelivery(store, transport, { warn() {} })
  const record = await delivery.accept({ messageId: null }, { chatId: 'oc_1', replyTo: 'root' })
  record.status = 'done'
  record.phase = 'returned'
  const first = await delivery.append(record, '后续文字', { messageId: 'late-1', originRunId: 'r_1', at: 1 })
  const uuid = record.pieces[0].uuid
  const second = await delivery.append(record, '后续文字', { messageId: 'late-1', originRunId: 'r_1', at: 1 })
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(await delivery.append(record, '后续文字', { messageId: 'late-1', originRunId: 'r_1', at: 999 }), false)
  assert.equal(record.pieces.length, 1)
  assert.equal(record.pieces[0].uuid, uuid)
  await delivery.deliver(record)
  assert.deepEqual(sent.map((x) => x.text), ['后续文字'])
  assert.equal(sent[0].options.uuid, uuid)
  assert.equal(sent[0].options.replyTo, 'root')
  assert.equal(record.phase, 'returned')
  assert.equal(record.continuations[0].messageId, 'late-1')
  assert.equal(await delivery.append(record, '后续文字第二块', { messageId: 'late-1', originRunId: 'r_1', at: 1 }), true)
  await delivery.deliver(record)
  assert.deepEqual(sent.map((x) => x.text), ['后续文字', '后续文字第二块'])
  assert.equal(new Set(sent.map((x) => x.options.uuid)).size, 2)
})

test('兜底文案带上结束原因，方便区分空回答与正常收尾', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-fallback-reason-'))
  const store = new Store(join(dir, 'state.json'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const sent = []
  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    splitText: (text) => [text],
    sendText: async (_chatId, text) => { sent.push(text); return `om_${sent.length}` },
  }
  const delivery = new TaskDelivery(store, transport, { warn() {} }, { emptyAnswerGraceMs: 0 })
  const record = await delivery.accept({ messageId: null }, { chatId: 'oc_1', replyTo: 'root' })
  await delivery.finish(record, { status: 'done', finalText: '', stopReason: 'empty_answer' })
  await delivery.deliver(record)
  assert.deepEqual(sent, ['执行已结束，未返回文字答复。（empty_answer）'])
})

test('最终文字只取最后一条助手消息，旧消息 ended 不能覆盖新消息', () => {
  const state = new RunState('s')
  const apply = (type, data = {}) => state.apply({ type, data: { sessionID: 's', ...data } })
  apply('session.step.started', { assistantMessageID: 'a' })
  apply('session.text.delta', { delta: '旧消息' })
  apply('session.step.started', { assistantMessageID: 'b' })
  apply('session.text.delta', { delta: '新消息第一段' })
  apply('session.text.segment.started')
  apply('session.text.delta', { delta: '新消息第二段' })
  apply('session.text.ended', { text: '旧消息' })
  assert.equal(state.finalText, '新消息第一段新消息第二段')
  apply('session.text.ended', { text: '新消息第二段权威全文' })
  assert.equal(state.finalText, '新消息第一段新消息第二段权威全文')
  apply('session.step.started', { assistantMessageID: 'c' })
  assert.equal(state.finalText, '')
  apply('session.text.delta', { delta: '同一消息工具前' })
  apply('session.tool.input.started', { id: 'tool', name: 'read' })
  apply('session.text.delta', { delta: '同一消息工具后' })
  assert.equal(state.finalText, '同一消息工具前同一消息工具后')

  const passed = new RunState('s')
  passed.apply({ type: 'session.step.started', data: { sessionID: 's', assistantMessageID: 'pass' } })
  passed.apply({ type: 'session.text.delta', data: { sessionID: 's', delta: '[' } })
  passed.apply({ type: 'session.text.delta', data: { sessionID: 's', delta: 'PASS]' } })
  assert.equal(passed.finalText, '[PASS]')
})

test('无助手消息 ID 的旧分段在纯 text.ended 时仍保留空行', () => {
  const state = new RunState('s')
  state.apply({ type: 'session.text.segment.started', data: { sessionID: 's' } })
  state.apply({ type: 'session.text.ended', data: { sessionID: 's', text: '第一段。' } })
  state.apply({ type: 'session.text.segment.started', data: { sessionID: 's' } })
  state.apply({ type: 'session.text.ended', data: { sessionID: 's', text: '第二段。' } })
  assert.equal(state.text, '第一段。\n\n第二段。')
})

test('驱动终态映射：后台与状态超时失败，空回答和 finalText 覆盖进度文字', async (t) => {
  const tr = createEventTranslator()
  const translate = (stopReason, finalText) => tr({ type: 'done', sessionId: 's', data: { stopReason, ...(finalText !== undefined ? { finalText } : {}) } })
  for (const [reason, pattern] of [['background_timeout', /后台.*超时/], ['unknown_timeout', /状态.*超时/]]) {
    const [event] = translate(reason)
    assert.equal(event.type, 'session.execution.failed')
    assert.match(event.data.error.message, pattern)
  }
  const [empty] = translate('empty_answer')
  assert.equal(empty.type, 'session.execution.succeeded')
  assert.equal(empty.data.finalText, '')
  const [ordinary] = translate('end_turn', '驱动最终文字')
  assert.equal(ordinary.data.finalText, '驱动最终文字')
  const limited = translate('max_tokens', '部分答复').at(-1)
  assert.equal(limited.data.finalText, '部分答复\n\n_（输出长度达到上限，回答可能不完整）_')

  const state = new RunState('s')
  state.apply({ type: 'session.text.delta', data: { sessionID: 's', delta: '后台进度' } })
  state.apply(empty)
  assert.equal(state.status, 'done')
  assert.equal(state.finalText, '')
  const overridden = new RunState('s')
  overridden.apply({ type: 'session.text.delta', data: { sessionID: 's', delta: '后台进度' } })
  overridden.apply(ordinary)
  assert.equal(overridden.finalText, '驱动最终文字')
})

test('委托交付记录超过保留期后在重启恢复时清理', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-delegation-delivery-'))
  const store = new Store(join(dir, 'state.json'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    sendText: async () => 'om_1',
    setTaskStatus: async () => 'r1',
    clearTaskStatus: async () => {},
    findTaskStatus: async () => null,
  }
  store.saveDelivery({ taskId: 'delegation-old', ownerId: 'app', memberId: 'bot', messageId: null, chatId: 'oc_1', phase: 'returned', status: 'done', delegationTaskId: 'del_1', returnedAt: Date.now() - 8 * 86400000, pieces: [] })
  const delivery = new TaskDelivery(store, transport, { warn() {} })
  await delivery.reconcile()
  assert.equal(store.data.deliveries['delegation-old'], undefined)
})

test('M01 M02 M03 M04 M10 M16: accepted source, silent execution, final segment, ordered terminal, late events', async (t) => {
  const h = await env(t)
  await h.query('q1', { rootId: 'root' })
  await h.query('q1', { rootId: 'root' })
  assert.equal(replies(h).length, 0)
  assert.equal(additions(h).length, 1)
  assert.equal(additions(h)[0]?.path, '/open-apis/im/v1/messages/q1/reactions')
  assert.equal(additions(h)[0]?.body.reaction_type.emoji_type, 'Get')
  h.emit('turn_started')
  h.emit('text', { messageId: 'assistant-1', delta: '先检查文件。' })
  h.emit('thought', { delta: '推理' })
  h.emit('tool_call', { id: 'tool1', kind: 'read', status: 'in_progress' })
  h.emit('tool_update', { id: 'tool1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '工具结果' } }] })
  h.emit('text', { messageId: 'assistant-2', delta: '最终\n```js\nconst a = 1\n```\nhttps://example.com' })
  h.emit('model', { model: 'real-model' })
  h.emit('usage', { tokens: { input: 10, output: 20 } })
  await sleep(10)
  assert.equal(replies(h).length, 0)
  h.emit('done', { stopReason: 'end_turn' })
  h.emit('done', { stopReason: 'end_turn' })
  h.emit('text', { delta: '迟到内容' })
  await Promise.all([h.bridge.flushRun('s0'), h.bridge.flushRun('s0')])
  await h.settle()
  const sent = replies(h)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].body.msg_type, 'text')
  assert.equal(sent[0].path, '/open-apis/im/v1/messages/root/reply')
  const text = JSON.parse(sent[0].body.content).text
  assert.equal(text, '最终\n```js\nconst a = 1\n```\nhttps://example.com')
  assert.doesNotMatch(text, /先检查|工具结果|推理|迟到|<at/)
  const del = h.mock.log.findIndex((x) => x.method === 'DELETE' && x.path.includes('/q1/reactions/'))
  const done = h.mock.log.findIndex((x) => x.body?.reaction_type?.emoji_type === 'DONE')
  assert.ok(del > h.mock.log.indexOf(sent[0]) && done > del)
  assert.equal(h.store.inflightList().length, 0)
})

test('M05: failed, interrupted and tool-level failure have separate terminal effects', async (t) => {
  for (const [type, data, emoji] of [['error', { message: '执行错误' }, 'CrossMark'], ['done', { stopReason: 'cancelled' }, null], ['done', { stopReason: 'end_turn' }, 'DONE']]) {
    const h = await env(t)
    await h.query()
    h.emit('tool_call', { id: 't', status: 'failed', kind: 'read' })
    assert.equal(h.bridge.runs.get('s0').state.status, 'running')
    h.emit('text', { delta: '已处理' })
    h.emit(type, data)
    await h.settle()
    assert.equal(replies(h).length, 1)
    assert.deepEqual(additions(h).map((x) => x.body.reaction_type.emoji_type), emoji ? ['Get', emoji] : ['Get'])
  }
})

test('M06: two applications independently own reactions on one query', async (t) => {
  const a = await env(t)
  const b = await env(t, { appId: 'cli_b2', mock: a.mock })
  await a.query(); await b.query()
  a.emit('done', { stopReason: 'end_turn' }); await a.settle()
  assert.ok(a.mock.state.reactions.some((x) => x.operator.operator_id === 'cli_b2' && x.reaction_type.emoji_type === 'Get'))
  b.emit('done', { stopReason: 'end_turn' }); await b.settle()
  assert.equal(a.mock.state.reactions.filter((x) => x.reaction_type.emoji_type === 'DONE').length, 2)
})

test('M07: unmentioned peer text enters context and only a later mention executes', async (t) => {
  const h = await env(t)
  await h.transport.handleImMessage(groupMsg({ id: 'peer', from: 'ou_bot_b', senderType: 'app', text: '同伴最终答复' }))
  assert.equal(h.prompts.length, 0)
  assert.equal(additions(h).length, 0)
  await h.transport.handleImMessage(groupMsg({ id: 'q', text: '继续', mentions: [{ openId: 'ou_bot_a', name: 'A' }] }))
  assert.equal(h.prompts.length, 1)
  assert.match(h.prompts[0][1], /同伴最终答复/)
})

test('M08: permission requests retain approval cards, terminal output is text', async (t) => {
  const h = await env(t); await h.query()
  h.bridge.onEvent({ type: 'session.permission.asked', data: { sessionID: 's0', request: { id: 'p', kinds: ['allow_once'], action: 'read' } } })
  await sleep(30)
  assert.equal(replies(h)[0].body.msg_type, 'interactive')
  h.emit('text', { delta: '批准后完成' }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.equal(replies(h).at(-1).body.msg_type, 'text')
})

test('M09: queue acceptance, dequeue and cancel preserve their own source status', async (t) => {
  const h = await env(t); await h.query('first')
  await h.query('queued', { rootId: 'first' })
  assert.equal(h.store.queueLength('root:first'), 1)
  assert.equal(additions(h).filter((x) => x.path.includes('/queued/')).length, 1)
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  await h.bridge.drainQueue('root:first')
  assert.equal(h.prompts.length, 2)
  assert.equal(additions(h).filter((x) => x.path.includes('/queued/')).length, 1)
  await h.query('cancel', { rootId: 'first' })
  await h.bridge.onCardAction({ chatId: 'oc_1', sender: { id: 'ou_u1' }, action: { a: 'drop', k: 'root:first', q: 'cancel' } })
  assert.equal(h.store.queueLength('root:first'), 0)
  assert.ok(!h.mock.state.reactions.some((x) => x.message_id === 'cancel' && x.reaction_type.emoji_type === 'Get'))
})

test('M09 M15: cancelling before the queued card ID is recorded still refreshes that card', async (t) => {
  const h = await env(t); await h.query('first')
  // 等执行卡片先发出去，后面的延迟只作用在排队卡片上
  await sleep(20)
  const before = h.mock.log.length
  h.mock.state.failures.reply = [{ delay: 120, response: { code: 0, data: { message_id: 'om_queued_card' } } }]
  const queued = h.query('queued', { rootId: 'first' })
  while (h.store.queueLength('root:first') === 0) await sleep(1)
  // 卡片已经在飞书上可见，但 sendCard 的返回值还没回来：队列项上还没有 cardId
  assert.equal(h.store.data.queue['root:first'][0].cardId, undefined)
  const r = await h.bridge.onCardAction({ chatId: 'oc_1', action: { a: 'drop', k: 'root:first', q: 'queued' }, messageId: 'om_queued_card' })
  assert.match(r.toast.content, /已取消/)
  assert.equal(h.store.queueLength('root:first'), 0)
  await queued
  const patch = h.mock.log.slice(before).find((x) => x.method === 'PATCH' && x.path === '/open-apis/im/v1/messages/om_queued_card')
  assert.ok(patch, '取消时用回调里的卡片 ID 翻新了排队卡片')
  assert.match(JSON.parse(patch.body.content).header.title.content, /已取消/)
  // 旧卡再点一次：提示要说明可能已经取消，而不只是「已经发出」
  const again = await h.bridge.onCardAction({ chatId: 'oc_1', action: { a: 'drop', k: 'root:first', q: 'queued' }, messageId: 'om_queued_card' })
  assert.match(again.toast.content, /不在队列里/)
  assert.match(again.toast.content, /取消/)
})

test('M11: Get deletion failure retains cleanup without stacking DONE and permits next task', async (t) => {
  const h = await env(t); await h.query()
  h.mock.state.failures.reactionDelete = [{ response: { code: 99991672 } }]
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.equal(replies(h).length, 1)
  assert.equal(additions(h).filter((x) => x.body.reaction_type.emoji_type === 'DONE').length, 0)
  assert.ok(Object.values(h.store.data.deliveries || {}).some((x) => x.phase === 'cleanup'))
  await h.query('next', { rootId: 'q1' }); assert.equal(h.prompts.length, 2)
})

test('M12 M14: missing message ID retains pending delivery; restart reuses uuid without ACP rerun', async (t) => {
  const h = await env(t); await h.query()
  h.mock.state.failures.reply = Array.from({ length: 3 }, () => ({ response: { code: 0, data: {} } }))
  h.emit('text', { delta: '待交付' }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.equal(additions(h).filter((x) => x.body.reaction_type.emoji_type === 'DONE').length, 0)
  assert.ok(Object.values(h.store.data.deliveries || {}).some((x) => x.phase === 'pending'))
  const uuids = replies(h).map((x) => x.body.uuid)
  assert.ok(uuids[0]); assert.equal(new Set(uuids).size, 1)
  h.store.close(); h.bridge.stop()
  const r = await env(t, { mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight()
  assert.equal(r.prompts.length, 0)
  assert.equal(replies(h).at(-1).body.uuid, uuids[0])
  assert.equal(additions(h).at(-1).body.reaction_type.emoji_type, 'DONE')
})

test('M13: serialized-size splitting preserves Unicode and active mention', async (t) => {
  const h = await env(t); await h.query()
  const text = ('中文😀\\"\n'.repeat(26000)) + '<at user_id="ou_bot_b">同伴</at>' + '尾部'
  h.emit('text', { delta: text }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  const sent = replies(h)
  assert.ok(sent.length > 1)
  assert.equal(new Set(sent.map((x) => x.body.uuid)).size, sent.length)
  const parts = sent.map((x) => JSON.parse(x.body.content).text)
  assert.equal(parts.join(''), text)
  assert.ok(sent.every((x) => Buffer.byteLength(JSON.stringify(x.body)) <= 150 * 1024))
  assert.ok(parts.some((x) => x.includes('<at user_id="ou_bot_b">同伴</at>')))
  assert.ok(parts.every((x) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(x)))
})

test('M14: restart running aborts once, delivered cleanup never resends', async (t) => {
  const h = await env(t); await h.query()
  h.store.close(); h.bridge.stop()
  const r = await env(t, { mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight(); await r.bridge.reconcileInflight()
  assert.equal(r.prompts.length, 0)
  assert.equal(replies(h).length, 1)
  assert.match(JSON.parse(replies(h)[0].body.content).text, /中断|中止/)
  assert.ok(!h.mock.state.reactions.some((x) => x.reaction_type.emoji_type === 'Get' || x.reaction_type.emoji_type === 'DONE'))
})

test('M15: legacy inflight closes; identity rebinding never operates old records', async (t) => {
  const h = await env(t); await h.query()
  h.store.setInflight('legacy', { cardId: 'old-card', chatId: 'oc_1' }); h.store.flush()
  h.store.close(); h.bridge.stop()
  const before = h.mock.log.length
  const r = await env(t, { appId: 'cli_b2', mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight()
  assert.ok(!h.mock.log.slice(before).some((x) => x.path.includes('/q1/reactions') || x.path.endsWith('/q1/reply')))
  assert.ok(h.mock.log.slice(before).some((x) => x.method === 'PATCH' && x.path.endsWith('/old-card')))
})

test('M12: first attempt is durable; uncertain expiry pauses following pieces without extending window', async (t) => {
  const h = await env(t); await h.query()
  const observed = []
  h.mock.state.onRequest = (rec) => {
    if (rec.path.endsWith('/reply')) {
      const disk = JSON.parse(readFileSync(h.store.path, 'utf8'))
      observed.push(Object.values(disk.deliveries || {})[0]?.pieces[0]?.attemptedAt)
    }
  }
  h.mock.state.failures.reply = Array.from({ length: 3 }, () => ({ response: { code: 0, data: {} } }))
  h.emit('text', { delta: '长答复'.repeat(60000) }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.ok(observed[0] > 0)
  assert.equal(new Set(observed).size, 1)
  const record = Object.values(h.store.data.deliveries || {})[0]
  assert.ok(record.pieces.length > 1)
  const firstAttempt = record.pieces[0].attemptedAt
  let now = firstAttempt + 1000
  t.mock.method(Date, 'now', () => now)
  h.mock.state.failures.reply = Array.from({ length: 3 }, () => ({ response: { code: 0, data: {} } }))
  await h.bridge.reconcileInflight()
  assert.equal(record.pieces[0].attemptedAt, firstAttempt)
  assert.equal(new Set(observed).size, 1)
  now = firstAttempt + 60 * 60_000
  const before = replies(h).length
  await h.bridge.reconcileInflight()
  assert.equal(replies(h).length, before)
  assert.ok(record.pieces.every((x) => !x.messageId))
  await h.query('independent', { rootId: 'q1' })
  assert.equal(h.prompts.length, 2)
})

test('M11: reaction rate limiting, timeout, permanent errors and withdrawn reply have bounded effects', async (t) => {
  const h = await env(t)
  h.mock.state.failures.reactionAdd = [{ response: { code: 230020, retry_after: 0.001 } }]
  await h.query()
  assert.equal(h.prompts.length, 1)
  assert.equal(additions(h).length, 2)
  h.mock.state.failures.reply = [{ response: { code: 230011, msg: 'message recalled' } }]
  h.mock.state.failures.reactionDelete = [{ response: { code: 230110 } }]
  h.emit('text', { delta: '回到原群' }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.equal(replies(h).at(-1).body.receive_id, 'oc_1')
  assert.equal(additions(h).filter((x) => x.body.reaction_type.emoji_type === 'DONE').length, 0)
  const prior = h.mock.log.length
  await h.bridge.reconcileInflight()
  assert.equal(h.mock.log.length, prior)
})

test('M03: ACP without message IDs separates final answer at actual tool boundaries', async (t) => {
  const h = await env(t); await h.query()
  h.emit('text', { delta: '执行前叙述' })
  h.emit('tool_call', { id: 't1', kind: 'read', status: 'completed' })
  h.emit('text', { delta: '第二段过程' })
  h.emit('tool_call', { id: 't2', kind: 'execute', status: 'completed' })
  h.emit('text', { delta: '最终段第一行\n' }); h.emit('text', { delta: '最终段第二行' })
  const state = h.bridge.runs.get('s0').state
  assert.match(state.text, /执行前叙述[\s\S]*第二段过程[\s\S]*最终段/)
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.equal(JSON.parse(replies(h)[0].body.content).text, '最终段第一行\n最终段第二行')
})

test('M14: already delivered cleanup is recovered without repeating text', async (t) => {
  const h = await env(t); await h.query()
  h.mock.state.failures.reactionDelete = Array.from({ length: 3 }, () => ({ response: { code: 230020, retry_after: 0.001 } }))
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.equal(replies(h).length, 1)
  h.store.close(); h.bridge.stop()
  const r = await env(t, { mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight()
  assert.equal(replies(h).length, 1)
  assert.equal(additions(h).at(-1).body.reaction_type.emoji_type, 'DONE')
})

test('M11: timeouts on Get do not block execution and only own recovered reaction is removed', async (t) => {
  const h = await env(t)
  const oldTimeout = process.env.CHORUS_SDK_TIMEOUT_MS
  process.env.CHORUS_SDK_TIMEOUT_MS = '10'
  t.after(() => { if (oldTimeout === undefined) delete process.env.CHORUS_SDK_TIMEOUT_MS; else process.env.CHORUS_SDK_TIMEOUT_MS = oldTimeout })
  h.mock.state.failures.reactionAdd = Array.from({ length: 3 }, () => ({ delay: 20, response: { code: 0, data: {} } }))
  await h.query()
  assert.equal(h.prompts.length, 1)
  process.env.CHORUS_SDK_TIMEOUT_MS = '1000'
  h.mock.state.reactions.push({ message_id: 'q1', reaction_id: 'other-r', operator: { operator_type: 'app', operator_id: 'cli_b2' }, reaction_type: { emoji_type: 'Get' } })
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.ok(h.mock.state.reactions.some((x) => x.reaction_id === 'other-r'))
  assert.equal(additions(h).filter((x) => x.body.reaction_type.emoji_type === 'DONE').length, 0)
  h.mock.state.reactions.push({ message_id: 'q1', reaction_id: 'own-late', operator: { operator_type: 'app', operator_id: 'cli_a1' }, reaction_type: { emoji_type: 'Get' } })
  await h.bridge.reconcileInflight()
  assert.ok(!h.mock.state.reactions.some((x) => x.reaction_id === 'own-late'))
  assert.equal(additions(h).at(-1).body.reaction_type.emoji_type, 'DONE')
})

test('M15: queue buttons after application rebinding do not modify old application entries', async (t) => {
  const h = await env(t); await h.query('first'); await h.query('queued', { rootId: 'first' })
  h.config.feishu.appId = 'cli_b2'
  const before = h.mock.log.length
  await h.bridge.onCardAction({ chatId: 'oc_1', action: { a: 'drop', k: 'root:first', q: 'queued' } })
  assert.equal(h.store.queueLength('root:first'), 1)
  assert.equal(h.mock.log.length, before)
})

test('M01 M14: replaying an accepted source after restart does not run it again', async (t) => {
  const h = await env(t); await h.query()
  h.store.close(); h.bridge.stop()
  const r = await env(t, { mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight()
  await r.query()
  assert.equal(r.prompts.length, 0)
})

test('M10: a tagged terminal or text from the prior run cannot change the new run', async (t) => {
  const h = await env(t); await h.query()
  const previous = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  await h.query('next', { rootId: 'q1' })
  const current = h.bridge.runs.get('s0')
  assert.notEqual(current, previous)
  h.bridge.onEvent({ type: 'session.text.delta', data: { sessionID: 's0', turnId: previous.task.taskId, delta: '旧任务文字' } })
  h.bridge.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 's0', turnId: previous.task.taskId } })
  assert.equal(current.state.status, 'running')
  assert.equal(current.state.finalText, '')
})

test('M09 M11: delayed failed queue acceptance still drains after the running task finishes', async (t) => {
  const h = await env(t); await h.query('first')
  h.mock.state.failures.reactionAdd = [{ delay: 60, response: { code: 99991672 } }]
  const queued = h.query('queued', { rootId: 'first' })
  await sleep(10)
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  await queued
  await sleep(1700)
  assert.equal(h.prompts.length, 2)
  assert.equal(h.store.queueLength('root:first'), 0)
})

test('M09 M10: concurrent queue drains run only the head and retain the next source', async (t) => {
  const h = await env(t); await h.query('first')
  await h.query('second', { rootId: 'first' }); await h.query('third', { rootId: 'first' })
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  await Promise.all([h.bridge.drainQueue('root:first'), h.bridge.drainQueue('root:first')])
  assert.equal(h.prompts.length, 2)
  assert.equal(h.store.data.queue['root:first'][0].messageId, 'third')
  assert.equal(replies(h).filter((x) => x.body.msg_type === 'interactive').length, 2)
})

test('M14: restart skips confirmed long-answer pieces and sends only the remainder', async (t) => {
  const h = await env(t); await h.query()
  h.mock.state.failures.reply = [null, ...Array.from({ length: 3 }, () => ({ response: { code: 0, data: {} } }))]
  h.emit('text', { delta: '答复😀'.repeat(40000) }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  const record = Object.values(h.store.data.deliveries)[0]
  assert.ok(record.pieces[0].messageId)
  assert.ok(!record.pieces[1].messageId)
  const firstUuid = record.pieces[0].uuid
  const pendingUuid = record.pieces[1].uuid
  h.store.close(); h.bridge.stop()
  const r = await env(t, { mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight()
  assert.equal(replies(h).filter((x) => x.body.uuid === firstUuid).length, 1)
  assert.equal(replies(h).filter((x) => x.body.uuid === pendingUuid).length, 4)
  assert.equal(r.prompts.length, 0)
  assert.equal(Object.values(r.store.data.deliveries).length, 0)
})

test('M09 M14: restart drains a saved queue without adding Get again', async (t) => {
  const h = await env(t); await h.query('first'); await h.query('queued', { rootId: 'first' })
  h.store.close(); h.bridge.stop()
  const r = await env(t, { mock: h.mock, storePath: h.store.path })
  await r.bridge.reconcileInflight()
  await r.bridge.drainQueue('root:first')
  assert.equal(r.prompts.length, 1)
  assert.equal(additions(h).filter((x) => x.path.includes('/queued/')).length, 1)
  assert.equal(r.bridge.runs.get('s1')?.task.messageId || [...r.bridge.runs.values()][0].task.messageId, 'queued')
})

test('M15: identity change during delivery pauses subsequent cleanup requests', async (t) => {
  const h = await env(t); await h.query()
  h.mock.state.onRequest = (rec) => {
    if (rec.path.endsWith('/reply')) {
      h.config.feishu.appId = 'cli_b2'
      h.transport.client = h.mock.deps.clientFactory({ appId: 'cli_b2', appSecret: h.mock.state.apps.cli_b2 })
    }
  }
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.ok(!h.mock.log.some((x) => x.auth === 'Bearer t-cli_b2' && x.path.includes('/q1/reactions')))
  assert.ok(Object.values(h.store.data.deliveries).some((x) => x.phase === 'cleanup'))
})

test('M10 M11: terminal watchdog keeps pending delivery and drains the independent queue', async (t) => {
  const h = await env(t); await h.query('first'); await h.query('second', { rootId: 'first' })
  h.mock.state.failures.reply = [{ delay: 100, response: { code: 0, data: { message_id: 'confirmed-old' } } }]
  const old = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  const future = old.terminalAt + 2 * 60_000 + 1
  t.mock.method(Date, 'now', () => future)
  h.bridge.checkIdle(0)
  assert.ok(Object.values(h.store.data.deliveries).some((x) => x.taskId === old.task.taskId))
  await old.deliveryPromise
  await sleep(1700)
  assert.equal(h.prompts.length, 2)
  assert.notEqual(h.bridge.runs.get('s0'), old)
  assert.equal(h.bridge.runs.get('s0').state.status, 'running')
})

test('看门狗：等待后台任务时不按 5 分钟模型静默阈值误杀', async (t) => {
  const h = await env(t)
  await h.query('waiting-background')
  const run = h.bridge.runs.get('s0')
  h.emit('turn_state', { state: 'waiting_background' })
  assert.equal(run.state.turnState, 'waiting_background')
  run.state.updatedAt = Date.now() - 6 * 60_000
  h.bridge.checkIdle(5 * 60_000)
  assert.equal(run.state.status, 'running')
})

test('M09 M10: delayed initial Get preserves one active task and arrival-order queue', async (t) => {
  const h = await env(t)
  h.store.set('root:first', { sessionId: 's0', chatId: 'oc_1', replyTo: 'first', directory: '/tmp' }); h.store.flush()
  h.mock.state.failures.reactionAdd = [{ delay: 60, response: { code: 99991672 } }]
  let reached
  const requestStarted = new Promise((resolve) => { reached = resolve })
  h.mock.state.onRequest = (rec) => { if (rec.path.endsWith('/first/reactions')) reached() }
  const first = h.query('first', { rootId: 'first' })
  await requestStarted
  const second = h.query('second', { rootId: 'first' })
  await Promise.all([first, second])
  assert.equal(h.prompts.length, 1)
  assert.equal(h.bridge.runs.get('s0').task.messageId, 'first')
  assert.equal(h.store.queueLength('root:first'), 1)
  assert.equal(h.store.data.queue['root:first'][0].messageId, 'second')
})

test('M09 M14: queued source is on disk before its Get network request begins', async (t) => {
  const h = await env(t); await h.query('first')
  h.mock.state.failures.reactionAdd = [{ delay: 60, response: { code: 99991672 } }]
  let queuedAtRequest
  h.mock.state.onRequest = (rec) => {
    if (rec.path.endsWith('/queued/reactions')) {
      const disk = JSON.parse(readFileSync(h.store.path, 'utf8'))
      queuedAtRequest = disk.queue?.['root:first']?.[0]
    }
  }
  await h.query('queued', { rootId: 'first' })
  assert.equal(queuedAtRequest?.messageId, 'queued')
  assert.equal(queuedAtRequest?.text, '处理任务')
  assert.ok(queuedAtRequest?.taskId)
})

test('M09 M14: updating a queued card does not delay starting its durable task', async (t) => {
  const h = await env(t); await h.query('first'); await h.query('queued', { rootId: 'first' })
  h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  let release, entered
  const waiting = new Promise((resolve) => { release = resolve })
  const patchStarted = new Promise((resolve) => { entered = resolve })
  t.after(() => release())
  t.mock.method(h.transport.client.im.v1.message, 'patch', async () => {
    entered(); await waiting; return { code: 0 }
  })
  const draining = h.bridge.drainQueue('root:first')
  await patchStarted; await sleep(10)
  const startedBeforePatchFinished = h.prompts.length
  const disk = JSON.parse(readFileSync(h.store.path, 'utf8'))
  const phaseBeforePatchFinished = Object.values(disk.deliveries || {}).find((x) => x.messageId === 'queued')?.phase
  release(); await draining
  assert.equal(startedBeforePatchFinished, 2)
  assert.equal(phaseBeforePatchFinished, 'running')
})

test('M11 M14: reaction lookup respects the API page limit and finds the owned Get', async (t) => {
  const h = await env(t); await h.query()
  const own = h.mock.state.reactions.find((x) => x.operator.operator_id === 'cli_a1')
  const id = await h.transport.findTaskStatus('q1', 'accepted')
  assert.equal(id, own.reaction_id)
  const request = h.mock.log.findLast((x) => x.method === 'GET' && x.path.endsWith('/q1/reactions'))
  assert.equal(request.query.page_size, '50')
  assert.equal(request.query.reaction_type, 'Get')
})

test('M11 M13: an indivisible oversized mention preserves the answer without blocking the next task', async (t) => {
  const h = await env(t); await h.query()
  const body = '<at user_id="ou_bot_b">' + '内容'.repeat(30000) + '</at>'
  h.emit('text', { delta: body })
  assert.doesNotThrow(() => h.emit('done', { stopReason: 'end_turn' }))
  await h.settle()
  const record = Object.values(h.store.data.deliveries)[0]
  assert.ok(record.pieces[0].text.startsWith(body))
  assert.equal(replies(h).length, 0)
  assert.ok(record.pieces[0].blocked)
  await h.query('independent', { rootId: 'q1' })
  assert.equal(h.prompts.length, 2)
})

test('纯文本 mention：成功最终答复在分片前解析，失败系统文本不解析', async (t) => {
  const h = await env(t)
  const seen = []
  h.transport.resolveMentions = async (chatId, text) => {
    seen.push({ chatId, text })
    return text.replace('@Lil_O', '<at user_id="ou_lil"></at>')
  }
  await h.query('mention', { rootId: 'root' })
  h.emit('text', { delta: '@Lil_O 请检查' }); h.emit('done', { stopReason: 'end_turn' }); await h.settle()
  assert.deepEqual(seen, [{ chatId: 'oc_1', text: '@Lil_O 请检查' }])
  assert.equal(JSON.parse(replies(h)[0].body.content).text, '<at user_id="ou_lil"></at> 请检查')
  assert.equal(replies(h)[0].path, '/open-apis/im/v1/messages/root/reply')

  await h.query('failed', { rootId: 'failed-root' })
  h.emit('text', { delta: '@Lil_O 不发送' }); h.emit('error', { message: '@Lil_O 失败' }); await h.settle()
  assert.equal(seen.length, 1)
  assert.match(JSON.parse(replies(h).at(-1).body.content).text, /@Lil_O 失败/)
})

test('M17: [PASS] 不区分大小写，三种写法都不发文本，只换完成表情', async (t) => {
  for (const text of ['[PASS]', '[pass]', ' [Pass] ']) {
    const h = await env(t)
    await h.query('silent')
    h.emit('text', { messageId: 'a', delta: text })
    h.emit('done', { stopReason: 'end_turn' })
    await h.settle()
    assert.equal(replies(h).length, 0, text)
    assert.deepEqual(additions(h).map((x) => x.body.reaction_type.emoji_type), ['Get', 'DONE'], text)
  }
})

test('收活回执：receipt 打 FISTBUMP，结束后不换 DONE 也不清除', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-receipt-'))
  const store = new Store(join(dir, 'state.json'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const calls = []
  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    sendText: async () => 'om_sent',
    setTaskStatus: async (id, status) => { calls.push(['set', id, status]); return `r_${status}` },
    clearTaskStatus: async (id, rid) => { calls.push(['clear', id, rid]) },
    findTaskStatus: async () => null,
  }
  const delivery = new TaskDelivery(store, transport, { warn() {} })
  const record = await delivery.accept(
    { messageId: null, reactionMessageId: 'om_result', internal: true },
    { chatId: 'oc_1' },
    'running',
    null,
    { internal: true, receipt: true, reactionMessageId: 'om_result' },
  )
  assert.deepEqual(calls, [['set', 'om_result', 'receipt']])
  await delivery.finish(record, { status: 'done', finalText: '已转达', endedAt: Date.now() })
  await delivery.deliver(record)
  assert.deepEqual(calls, [['set', 'om_result', 'receipt']])
})

test('排队中的第二个委托回传仍给执行方结果消息添加 FISTBUMP', async (t) => {
  const h = await env(t)
  await h.query('first', { rootId: 'root' })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()

  const returnMessage = (messageId, taskId) => ({
    text: '委托结果',
    messageId,
    rootId: 'root',
    chatId: 'oc_1',
    isGroup: true,
    isBot: true,
    mentionedMe: true,
    sender: { id: 'ou_bot_child' },
    delegationReturnId: taskId,
  })
  await h.bridge.onMessage(returnMessage('result-1', 'del_1'))
  await h.bridge.onMessage(returnMessage('result-2', 'del_2'))

  assert.equal(h.store.queueLength('root:root'), 1)
  assert.deepEqual(
    additions(h).filter((x) => x.path.includes('/result-')).map((x) => [x.path.match(/\/messages\/([^/]+)\/reactions/)[1], x.body.reaction_type.emoji_type]),
    [['result-1', 'FISTBUMP'], ['result-2', 'FISTBUMP']],
  )

  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  await h.bridge.drainQueue('root:root')
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()

  assert.deepEqual(
    h.mock.state.reactions.filter((x) => ['result-1', 'result-2'].includes(x.message_id)).map((x) => [x.message_id, x.reaction_type.emoji_type]),
    [['result-1', 'FISTBUMP'], ['result-2', 'FISTBUMP']],
  )
})

function emptyAnswerDelivery(t, graceMs) {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-empty-answer-'))
  const store = new Store(join(dir, 'state.json'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const sent = []
  const reactions = []
  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    sendText: async (_chatId, text) => { sent.push(text); return `om_${sent.length}` },
    setTaskStatus: async (id, status) => { reactions.push(['set', id, status]); return `r_${status}` },
    clearTaskStatus: async (id, rid) => { reactions.push(['clear', id, rid]) },
  }
  const delivery = new TaskDelivery(store, transport, { warn() {} }, { emptyAnswerGraceMs: graceMs })
  return { delivery, store, sent, reactions }
}

test('空回答等待迟到文字，收到真实回答后取消占位文案', async (t) => {
  const { delivery, sent, reactions } = emptyAnswerDelivery(t, 80)
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  await delivery.deliver(record)

  assert.equal(record.awaitingEmptyAnswer, true)
  assert.equal(sent.length, 0)
  assert.deepEqual(reactions.filter((x) => x[0] === 'set').map((x) => x[2]), ['accepted', 'done'])

  await delivery.append(record, '真实回答', { messageId: 'late-answer', at: Date.now() })
  await delivery.deliver(record)
  await sleep(160)

  assert.equal(record.awaitingEmptyAnswer, false)
  assert.deepEqual(sent, ['真实回答'])
})

test('空回答超过宽限期后仍发送占位文案', async (t) => {
  const { delivery, sent } = emptyAnswerDelivery(t, 20)
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  await delivery.deliver(record)
  await sleep(50)

  assert.equal(record.awaitingEmptyAnswer, false)
  assert.deepEqual(sent, ['执行已结束，未返回文字答复。'])
})

test('延迟兜底文案保留结束原因', async (t) => {
  const { delivery, sent } = emptyAnswerDelivery(t, 20)
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', stopReason: 'end_turn', endedAt: Date.now() })
  await delivery.deliver(record)
  await sleep(50)

  assert.equal(record.awaitingEmptyAnswer, false)
  assert.deepEqual(sent, ['执行已结束，未返回文字答复。（end_turn）'])
})

test('兜底定时器与状态清理并发时仍会交付兜底文字', async (t) => {
  const { delivery, store, sent } = emptyAnswerDelivery(t, 20)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  delivery.t.clearTaskStatus = async () => { await gate }
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  const firstDelivery = delivery.deliver(record)
  await sleep(40)
  release()
  await firstDelivery
  await sleep(20)

  assert.deepEqual(sent, ['执行已结束，未返回文字答复。'])
  assert.ok(store.data.deliveries[record.taskId].pieces.every((piece) => piece.messageId))
})

test('桥接空回答终态后，迟到真实文字取消占位文案', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 500 })
  await h.query('empty')
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()

  assert.equal(replies(h).length, 0)
  assert.equal(run.task.awaitingEmptyAnswer, true)

  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'late-answer', text: '真实回答', at: Date.now() },
  })
  await sleep(300)

  assert.deepEqual(replies(h).map((x) => JSON.parse(x.body.content).text), ['真实回答'])
  assert.equal(run.task.awaitingEmptyAnswer, false)
})

test('桥接空回答终态后，迟到真实文字取消占位文案', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 500 })
  await h.query('empty')
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()

  assert.equal(replies(h).length, 0)
  assert.equal(run.task.awaitingEmptyAnswer, true)

  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'late-answer', text: '真实回答', at: Date.now() },
  })
  await sleep(300)

  assert.deepEqual(replies(h).map((x) => JSON.parse(x.body.content).text), ['真实回答'])
  assert.equal(run.task.awaitingEmptyAnswer, false)
})

test('迟到文字在状态清理期间到达时也取消空回答兜底', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 500 })
  h.transport.clearTaskStatus = async () => { await sleep(60) }
  await h.query('empty')
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  const settling = h.settle()
  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'late-answer', text: '真实回答', at: Date.now() },
  })
  await settling
  await sleep(300)

  assert.deepEqual(replies(h).map((x) => JSON.parse(x.body.content).text), ['真实回答'])
})

test('委托空回答等待真实文字或兜底后再回传结果', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 500 })
  const calls = []
  h.bridge.delegation = () => ({ onChildDelivery: async (value) => calls.push(value) })
  await h.query('child', { delegationTaskId: 'del_1', internal: true })
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()

  assert.equal(calls.length, 0)
  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'late-answer', text: '真实回答', at: Date.now() },
  })
  await sleep(300)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].finalText, '真实回答')
  assert.equal(calls[0].messageIds.length, 1)
})

test('委托空回答超时后把兜底文字回传给委托方', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 500 })
  const calls = []
  h.bridge.delegation = () => ({ onChildDelivery: async (value) => calls.push(value) })
  await h.query('child', { delegationTaskId: 'del_1', internal: true })
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  await sleep(700)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].finalText, '执行已结束，未返回文字答复。（end_turn）')
  assert.equal(calls[0].messageIds.length, 1)
})

test('委托迟到文字在状态清理期间到达时不会先回传空结果', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 500 })
  h.transport.clearTaskStatus = async () => { await sleep(60) }
  const calls = []
  h.bridge.delegation = () => ({ onChildDelivery: async (value) => calls.push(value) })
  await h.query('child', { delegationTaskId: 'del_1', internal: true })
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  const settling = h.settle()
  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'late-answer', text: '真实回答', at: Date.now() },
  })
  await settling
  await sleep(300)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].finalText, '真实回答')
})

test('兜底文字解析期间不会提前回传空委托结果', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 20 })
  h.transport.clearTaskStatus = async () => { await sleep(40) }
  h.transport.resolveMentions = async (_chatId, text) => { await sleep(60); return text }
  const calls = []
  h.bridge.delegation = () => ({ onChildDelivery: async (value) => calls.push(value) })
  await h.query('child', { delegationTaskId: 'del_1', internal: true })
  h.emit('done', { stopReason: 'end_turn' })
  const settling = h.settle()
  await sleep(50)
  assert.equal(calls.length, 0)
  await settling
  await sleep(400)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].finalText, '执行已结束，未返回文字答复。（end_turn）')
})

test('空白迟到文字不会取消空回答兜底', async (t) => {
  const h = await env(t, { emptyAnswerGraceMs: 200 })
  await h.query('empty')
  const run = h.bridge.runs.get('s0')
  h.emit('done', { stopReason: 'end_turn' })
  await h.settle()
  await h.bridge.onEvent({
    type: 'followup_text',
    data: { sessionID: 's0', originRunId: run.runId, messageId: 'blank-answer', text: '   ', at: Date.now() },
  })
  await sleep(300)

  assert.deepEqual(replies(h).map((x) => JSON.parse(x.body.content).text), ['执行已结束，未返回文字答复。（end_turn）'])
})

test('停止桥接不提前结算空回答等待', async (t) => {
  const { delivery, sent } = emptyAnswerDelivery(t, 20)
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  await delivery.deliver(record)
  let settled = false
  delivery.waitForEmptyAnswer(record).then(() => { settled = true })
  delivery.stop()
  await sleep(40)

  assert.equal(settled, false)
  assert.equal(record.awaitingEmptyAnswer, true)
  assert.deepEqual(sent, [])
})

test('重启时已排队的真实文字优先于空回答兜底', async (t) => {
  const { delivery, store, sent } = emptyAnswerDelivery(t, 20)
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  await delivery.deliver(record)
  await delivery.append(record, '真实回答', { messageId: 'late-answer', at: Date.now() })
  delivery.stop()
  await sleep(30)

  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    sendText: async (_chatId, text) => { sent.push(text); return `om_${sent.length}` },
  }
  const restored = new TaskDelivery(store, transport, { warn() {} }, { emptyAnswerGraceMs: 20 })
  await restored.reconcile()
  await sleep(20)

  assert.deepEqual(sent, ['真实回答'])
  restored.stop()
})

test('文字解析与交付清理并发时不会丢失新增片段', async (t) => {
  const { delivery, sent } = emptyAnswerDelivery(t, 20)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  delivery.t.resolveMentions = async (_chatId, text) => { await gate; return text }
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  await delivery.deliver(record)

  const appending = delivery.append(record, '真实回答', { messageId: 'late-answer', at: Date.now() })
  await delivery.deliver(record)
  release()
  await appending
  await delivery.deliver(record)

  assert.deepEqual(sent, ['真实回答'])
})

test('重启恢复空回答记录后继续等待宽限期并只交付一次兜底', async (t) => {
  const { delivery, store, sent } = emptyAnswerDelivery(t, 30)
  const record = await delivery.accept({ messageId: 'q1', text: '问题' }, { chatId: 'oc_1' })
  await delivery.finish(record, { status: 'done', finalText: '', endedAt: Date.now() })
  await delivery.deliver(record)
  delivery.stop()

  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'bot' }),
    sendText: async (_chatId, text) => { sent.push(text); return `om_${sent.length}` },
  }
  const restored = new TaskDelivery(store, transport, { warn() {} }, { emptyAnswerGraceMs: 30 })
  await restored.reconcile()
  await sleep(60)

  assert.deepEqual(sent, ['执行已结束，未返回文字答复。'])
  restored.stop()
})
