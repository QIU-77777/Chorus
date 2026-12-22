import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../../src/handler.js'
import { FeishuTransport } from '../../src/feishu.js'
import { TopicLog, contextKeyOf } from '../../src/topic-context.js'

const silentLog = { info() {}, warn() {}, error() {} }

test('接力上限：达到上限才拦下，说明只发一次，每次拦截都留运行记录', () => {
  const sent = []
  const records = []
  const bridge = Object.create(Bridge.prototype)
  bridge.cfg = { botChainLimit: 3 }
  bridge.t = { sendText: async (...args) => sent.push(args) }
  bridge.log = silentLog
  bridge.runLog = { append: (r) => records.push(r) }
  bridge.senderLabel = (s) => s.name || 'Bot'
  bridge.memberId = () => 'alice'
  const msg = { isBot: true, chainCount: 2, messageId: 'om_1', sender: { id: 'ou_bot_b', name: 'Bob' } }
  const ctx = { chatId: 'oc_1', replyTo: 'root', key: 'root:root' }
  assert.equal(bridge.chainStopped(msg, ctx), false)
  assert.equal(sent.length, 0)
  assert.equal(bridge.chainStopped({ ...msg, chainCount: 3 }, ctx), true)
  assert.equal(sent.length, 1)
  assert.match(sent[0][1], /连续协作上限/)
  assert.deepEqual(sent[0][2], { replyTo: 'root' })
  assert.equal(bridge.chainStopped({ ...msg, chainCount: 4 }, ctx), true)
  assert.equal(sent.length, 1)
  assert.deepEqual(records.map((r) => r.outcome), ['chain_stopped', 'chain_stopped'])
})

test('接力上限为 0 时不设上限：多长的接力都放行，也不留拦截记录', () => {
  const sent = []
  const records = []
  const bridge = Object.create(Bridge.prototype)
  bridge.cfg = { botChainLimit: 0 }
  bridge.t = { sendText: async (...args) => sent.push(args) }
  bridge.log = silentLog
  bridge.runLog = { append: (r) => records.push(r) }
  bridge.senderLabel = (s) => s.name || 'Bot'
  bridge.memberId = () => 'alice'
  const msg = { isBot: true, chainCount: 0, messageId: 'om_1', sender: { id: 'ou_bot_b', name: 'Bob' } }
  const ctx = { chatId: 'oc_1', replyTo: 'root', key: 'root:root' }
  assert.equal(bridge.chainStopped({ ...msg, chainCount: 3 }, ctx), false)
  assert.equal(bridge.chainStopped({ ...msg, chainCount: 999 }, ctx), false)
  assert.equal(sent.length, 0, '不设上限时不该发暂停说明')
  assert.equal(records.length, 0, '不设上限时不该写 chain_stopped')
})

test('接力计数：只数最后一条用户消息之后的连续 Bot 消息，用户消息清零', () => {
  const transport = Object.create(FeishuTransport.prototype)
  transport.behaviorCfg = { topicContext: true }
  transport.topicLog = new TopicLog()
  const m = { message_id: 'om_now', chat_id: 'oc_1', root_id: 'root', thread_id: 'thread' }
  const key = contextKeyOf(m)
  const push = (id, senderType) => transport.topicLog.push(key, { messageId: id, ts: Date.now(), senderId: id, senderType, kind: 'text', text: id })
  push('u1', 'user'); push('b1', 'app'); push('b2', 'app')
  assert.equal(transport.consecutiveAppCount(m), 2)
  push('u2', 'user'); push('b3', 'app')
  assert.equal(transport.consecutiveAppCount(m), 1)
  push('u3', 'user')
  assert.equal(transport.consecutiveAppCount(m), 0)
})
