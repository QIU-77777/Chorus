import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskDelivery } from '../../src/task-delivery.js'
import { FeishuTransport } from '../../src/feishu.js'

function deliveryFixture({ direct, fallback = null, error = null } = {}) {
  const calls = []
  const store = { data: { deliveries: {}, acceptedMessages: [] }, saveDelivery(r) { this.data.deliveries[r.taskId] = r }, clearDelivery(id) { delete this.data.deliveries[id] } }
  const transport = {
    taskIdentity: () => ({ ownerId: 'app', memberId: 'alice' }),
    splitText: (text) => [text],
    sendText: async (id, text, options) => { calls.push({ kind: 'chat', id, text, options }); if (error && !direct) throw error; return 'om_chat' },
    sendDirectText: async (id, text, options) => { calls.push({ kind: 'direct', id, text, options }); if (error) throw error; return 'om_dm' },
  }
  return { calls, delivery: new TaskDelivery(store, transport, console), transport }
}
const record = (extra = {}) => ({ taskId: 't1', ownerId: 'app', memberId: 'alice', messageId: null, chatId: 'ou_owner', receiveIdType: 'open_id', fallbackChatId: null, replyTo: null, key: 'routine:a', phase: 'pending', pieces: [{ text: '结果', uuid: 'u1' }], ...extra })

test('私聊使用 open_id，并传递 uuid、requireMessageId、attemptedAt', async () => {
  const f = deliveryFixture()
  await f.delivery.deliver(record())
  assert.equal(f.calls[0].kind, 'direct')
  assert.equal(f.calls[0].id, 'ou_owner')
  assert.equal(f.calls[0].options.uuid, 'u1')
  assert.equal(f.calls[0].options.requireMessageId, true)
  assert.equal(typeof f.calls[0].options.attemptedAt, 'number')
})

test('未配置回落不回落，明确拒绝后显式回落，结果不明不回落', async () => {
  const permanent = Object.assign(new Error('拒绝'), { permanent: true, deliveryUnknown: false })
  let f = deliveryFixture({ error: permanent })
  await f.delivery.deliver(record())
  assert.equal(f.calls.length, 1)
  f = deliveryFixture({ error: permanent, fallback: 'oc_fallback' })
  await f.delivery.deliver(record({ fallbackChatId: 'oc_fallback' }))
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].kind, 'chat')
  assert.equal(f.calls[1].id, 'oc_fallback')
  f = deliveryFixture({ error: Object.assign(new Error('超时'), { deliveryUnknown: true }), fallback: 'oc_fallback' })
  await f.delivery.deliver(record({ fallbackChatId: 'oc_fallback' }))
  assert.equal(f.calls.length, 1)
})

test('PASS 不产生文本片段，也不调用表情接口', async () => {
  const f = deliveryFixture()
  const rec = record({ phase: 'running', messageId: null })
  await f.delivery.finish(rec, { status: 'done', finalText: '[Pass]' })
  await f.delivery.deliver(rec)
  assert.equal(f.calls.length, 0)
  assert.equal(f.transport.setTaskStatus, undefined)
})

test('飞书直发使用 receive_id_type=open_id', async () => {
  const requests = []
  const transport = new FeishuTransport({ appId: 'app' }, { memberId: 'alice', client: { im: { v1: { message: { create: async (req) => { requests.push(req); return { code: 0, data: { message_id: 'om_1' } } } } } } } })
  const id = await transport.sendDirectText('ou_1', 'hello', { uuid: 'u', requireMessageId: true, attemptedAt: Date.now() })
  assert.equal(id, 'om_1')
  assert.equal(requests[0].params.receive_id_type, 'open_id')
  assert.equal(requests[0].data.receive_id, 'ou_1')
  assert.equal(requests[0].data.uuid, 'u')
})
