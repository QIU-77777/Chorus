import test from 'node:test'
import assert from 'node:assert/strict'
import { AdminTransport } from '../../src/channels/admin.js'
import { ChannelTransport } from '../../src/channels/index.js'
import * as cards from '../../src/cards.js'

function feishuStub() {
  const calls = []
  const card = cards.textCard('标题', '正文')
  return {
    calls,
    label: '飞书',
    cards,
    workspace: 'feishu',
    nameOf: () => '',
    taskIdentity: () => ({ ownerId: 'cli_test', memberId: 'alice' }),
    sendText: async (...args) => { calls.push(['sendText', ...args]); return 'feishu-text' },
    sendCard: async (...args) => { calls.push(['sendCard', ...args]); return 'feishu-card' },
    patchCard: async (...args) => { calls.push(['patchCard', ...args]); return true },
    setTaskStatus: async () => 'reaction',
    clearTaskStatus: async () => {},
    findTaskStatus: async () => null,
    splitText: (text) => [text],
  }
}

test('AdminTransport 发送文本与卡片，并在内存中保留每个成员的卡片', async () => {
  const events = []
  const admin = new AdminTransport({ memberId: 'alice', emit: (type, data) => events.push({ type, data }) })
  const textId = await admin.sendText('admin:alice', '你好', { replyTo: null })
  const cardId = await admin.sendCard('admin:alice', cards.permissionCard({ request: { id: 'req_1' } }), {})
  assert.match(textId, /^adm_msg_/)
  assert.match(cardId, /^adm_card_/)
  assert.deepEqual(admin.cardsOf('alice').map((item) => item.id), [cardId])
  assert.deepEqual(admin.cardsOf('bob'), [])
  assert.deepEqual(Object.keys(admin).filter((key) => ['setTaskStatus', 'clearTaskStatus', 'findTaskStatus'].includes(key)), [])
  assert.equal(events[0].type, 'admin.message')
  assert.deepEqual(Object.keys(events[0].data).sort(), ['at', 'chatId', 'id', 'memberId', 'text'].sort())
  assert.equal(events[1].type, 'admin.card')
  assert.equal(events[1].data.cardId, undefined)

  const replacement = cards.textCard('已处理', '允许一次')
  assert.equal(await admin.patchCard(cardId, replacement), true)
  assert.deepEqual(admin.cardsOf('alice')[0].card, { type: 'info', title: '已处理', detail: '允许一次', actions: [], status: 'pending' })
  const update = events.at(-1)
  assert.equal(update.type, 'admin.card')
  assert.equal(update.data.id, cardId)
  assert.deepEqual(update.data.card, { type: 'info', title: '已处理', detail: '允许一次', actions: [], status: 'pending' })
})

test('AdminTransport 卡片动作只派发给本成员的有效卡片', async () => {
  const received = []
  const admin = new AdminTransport({
    memberId: 'alice',
    onCardAction: async (action) => { received.push(action); return { toast: { content: '已处理' } } },
  })
  const cardId = await admin.sendCard('admin:alice', cards.textCard('标题', '正文'))
  const action = { a: 'perm', r: 'req_1', s: 'session_1', d: 'once' }
  const result = await admin.dispatchCardAction({ cardId, chatId: 'admin:alice', action })
  assert.deepEqual(result, { toast: { content: '已处理' } })
  assert.deepEqual(received, [{ memberId: 'alice', chatId: 'admin:alice', userId: 'admin', messageId: cardId, action }])
  await assert.rejects(admin.dispatchCardAction({ cardId, chatId: 'admin:bob', action }), /卡片不存在/)
})

test('ChannelTransport 按 chatId 路由，两个频道共用 Bridge 卡片构造器', async () => {
  const events = []
  const feishu = feishuStub()
  const admin = new AdminTransport({ memberId: 'alice', emit: (type, data) => events.push({ type, data }) })
  const transport = new ChannelTransport({ memberId: 'alice', feishu, admin, emit: (type, data) => events.push({ type, data }) })
  assert.equal(transport.label, '飞书')
  assert.equal(transport.cards, cards)
  const adminMessageId = await transport.sendText('admin:alice', '本地')
  assert.match(adminMessageId, /^adm_msg_/)
  assert.equal(await transport.sendText('oc_chat', '飞书'), 'feishu-text')
  assert.match(await transport.sendCard('admin:alice', cards.textCard('本地', '卡片')), /^adm_card_/)
  assert.equal(await transport.sendCard('oc_chat', cards.textCard('飞书', '卡片')), 'feishu-card')
  assert.equal(await transport.patchCard(transport.admin.cardsOf('alice')[0].id, cards.textCard('本地', '更新')), true)
  assert.equal(await transport.patchCard('feishu-card', cards.textCard('飞书', '更新')), true)
  assert.equal(await transport.setTaskStatus(adminMessageId, 'accepted'), null)
  assert.equal(await transport.findTaskStatus(adminMessageId, 'accepted'), null)
  await transport.clearTaskStatus(adminMessageId, null)
  assert.equal(await transport.setTaskStatus('feishu-message', 'accepted'), 'reaction')
  assert.equal(transport.taskIdentity().memberId, 'alice')
  assert.equal(feishu.calls.filter(([name]) => name === 'sendText').length, 1)
  assert.equal(feishu.calls.filter(([name]) => name === 'sendCard').length, 1)
  assert.equal(events.filter((event) => event.type === 'admin.message').length, 1)
  assert.equal(events.filter((event) => event.type === 'admin.card').length, 2)
})

test('ChannelTransport 仅对飞书会话解析纯文本 mention，admin 保持原文', async () => {
  const feishu = feishuStub()
  feishu.resolveMentions = async (chatId, text) => `<at user_id="ou_bot"></at> ${text}`
  const transport = new ChannelTransport({ memberId: 'alice', feishu, emit: () => {} })
  assert.equal(await transport.resolveMentions('admin:alice', '@Bob'), '@Bob')
  assert.equal(await transport.resolveMentions('oc_chat', '@Bob'), '<at user_id="ou_bot"></at> @Bob')
  const adminOnly = new ChannelTransport({ memberId: 'alice', feishu: null, emit: () => {} })
  assert.equal(await adminOnly.resolveMentions('admin:alice', '@Bob'), '@Bob')
})

test('ChannelTransport 没有飞书连接时只提供 admin 能力', async () => {
  const transport = new ChannelTransport({ memberId: 'alice', feishu: null, emit: () => {} })
  assert.equal(transport.label, '本地对话')
  assert.match(await transport.sendText('admin:alice', '你好'), /^adm_msg_/)
  await assert.rejects(transport.sendText('oc_chat', '不该发送'), /未连接飞书/)
  assert.equal(transport.admin.memberId, 'alice')
})
