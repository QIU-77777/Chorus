import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestDaemon } from './helpers.mjs'
import { startFeishuMock, fakeWs, groupMsg, privateMsg } from './feishu-mock.mjs'
import { createFeishuHubModule } from '../../src/feishu-hub/index.js'
import { ChannelTransport } from '../../src/channels/index.js'
import { SCOPES } from '../../src/feishu-hub/requirements.js'
import { readFileSync, writeFileSync } from 'node:fs'

const ALL_SCOPES = SCOPES.map((s) => s.scope)
/** 等某成员已收到的所有消息处理完毕。事件回调立即应答、处理异步进行，固定 sleep 在整套并发运行时会不够 */
const settle = (e, id = 'alice') => e.hub.inspect(id).conn.whenIdle()

/** 起守护进程 + mock 飞书 + 两个成员（alice 在 cli_a1，bob 在 cli_b2） */
async function env({ hubDeps = {}, mockOver = {} } = {}) {
  const mock = await startFeishuMock(mockOver)
  const ws = fakeWs()
  const deps = { ...mock.deps, wsFactory: ws, patchMinIntervalMs: 0, permissionPollMs: 20, registrationMinIntervalMs: 5, ...hubDeps }
  const h = await startTestDaemon({ modules: { feishuHub: (ctx) => createFeishuHubModule(ctx, deps) } })
  const ctx = h.daemon.ctx
  const cwd = h.mkdir('work')
  const mk = async (id, name, appId, extra = {}) => {
    await h.secrets.set(`secret://${id}/feishu.appSecret`, mock.state.apps[appId])
    return ctx.members.create({
      id, name, agent: { registryId: 'claude-acp', cwd },
      feishu: { appId, appSecretRef: `secret://${id}/feishu.appSecret`, ownerOpenId: 'ou_owner', access: { mode: 'custom', allowFrom: ['ou_owner', 'ou_u1'] }, ...extra },
    })
  }
  const alice = await mk('alice', 'Alice', 'cli_a1')
  const bob = await mk('bob', 'Bob', 'cli_b2', { bots: { maxChain: 5 } })
  const hub = ctx.modules.feishuHub.hub
  const got = { messages: [], actions: [] }
  const handlers = {
    onMessage: async (m) => { got.messages.push(m) },
    onCardAction: async (a) => { got.actions.push(a); return { toast: { type: 'success', content: 'ok' } } },
  }
  ctx.supervisor.isRunning = () => true
  return {
    h, ctx, mock, ws, hub, alice, bob, got, handlers,
    async close() { await hub.disconnect('alice'); await hub.disconnect('bob'); await h.close(); await mock.close() },
  }
}

const ME = 'ou_bot_a'

test('同伴名单性能：首条入站消息只读取一次成员列表，发送 mention 复用昵称缓存', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'BobBot' }] } } })
  try {
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({ id: 'om_inbound_counts', text: '介绍同伴', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, 'BobBot')
    assert.match(e.got.messages[0].facts.sender, /张三/)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 1)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 1)
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@张三 请确认'), '<at user_id="ou_u1"></at> 请确认')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 1)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 1)
  } finally { await e.close() }
})

test('同伴名单性能：发送者名字已知时不读取成员列表', async () => {
  const e = await env({ mockOver: { members: { oc_1: null }, chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'BobBot' }] } } })
  try {
    await e.hub.connect(e.alice, e.handlers)
    e.hub.inspect('alice').peers.learn('ou_bob_in_a', 'bob', 'BobBot', 'oc_1')
    await e.ws.emitMessage(groupMsg({ id: 'om_known_sender', from: 'ou_bob_in_a', senderType: 'app', text: '协作', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, 'BobBot')
    assert.match(e.got.messages[0].facts.sender, /BobBot/)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 0)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 1)
  } finally { await e.close() }
})

test('同伴名单性能：新名字刷新不重复查询刚获取的成员名单', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'OldBot' }] } } })
  try {
    await e.hub.connect(e.alice, e.handlers)
    e.hub.inspect('alice').peers.learn('ou_bob_in_a', 'bob', 'OldBot', 'oc_1')
    await e.ws.emitMessage(groupMsg({ id: 'om_cached_bots', from: 'ou_bob_in_a', senderType: 'app', text: '协作', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, 'OldBot')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 0)
    e.mock.state.chatBots.oc_1[0].bot_name = 'NewBot'
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@NewBot 检查'), '<at user_id="ou_bob_in_a"></at> 检查')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 1)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 2)
  } finally { await e.close() }
})

test('同伴名单性能：入站 Bot 消息不等待正在进行的成员查询', async () => {
  let release
  let started
  const memberResponse = new Promise((resolve) => { release = resolve })
  const memberStarted = new Promise((resolve) => { started = resolve })
  const e = await env({ mockOver: {
    chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'BobBot' }] },
    beforeResponse: (request) => {
      if (request.path === '/open-apis/im/v1/chats/oc_1/members') {
        started()
        return memberResponse
      }
    },
  } })
  let outgoing
  let timer
  try {
    await e.hub.connect(e.alice, e.handlers)
    e.hub.inspect('alice').peers.learn('ou_bob_in_a', 'bob', 'BobBot', 'oc_1')
    outgoing = e.hub.transport('alice').resolveMentions('oc_1', '@BobBot 检查')
    await memberStarted
    await e.ws.emitMessage(groupMsg({ id: 'om_pending_members', from: 'ou_bob_in_a', senderType: 'app', text: '协作', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await Promise.race([
      settle(e),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('入站消息等待了不需要的成员查询')), 1000) }),
    ])
    assert.equal(e.got.messages[0].messageId, 'om_pending_members')
    assert.equal(e.got.messages[0].facts.peers, 'BobBot')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 1)
    release()
    assert.equal(await outgoing, '<at user_id="ou_bob_in_a"></at> 检查')
  } finally {
    clearTimeout(timer)
    release()
    await outgoing?.catch(() => {})
    await settle(e)
    await e.close()
  }
})

test('机器人改名：已保存 botOpenId 时连接仍查询最新名字', async () => {
  const e = await env()
  try {
    e.ctx.members.update('alice', { feishu: { botOpenId: ME, botName: '邱琪光的飞书 CLI' } })
    e.mock.state.bots.cli_a1.app_name = 'lil-o'
    await e.hub.connect(e.ctx.members.get('alice'), e.handlers)
    assert.equal(e.ctx.members.get('alice').feishu.botName, 'lil-o')
    assert.equal(e.hub.inspect('alice').conn.self.name, 'lil-o')
    assert.equal(e.mock.calls('GET', '/open-apis/bot/v3/info').length, 1)
    e.mock.state.bots.cli_a1.app_name = 'lil-o-new'
    await e.hub.connect(e.ctx.members.get('alice'), e.handlers)
    assert.equal(e.ctx.members.get('alice').feishu.botName, 'lil-o-new')
  } finally { await e.close() }
})

test('机器人身份：最新身份查询失败时保留已保存的身份', async () => {
  const e = await env()
  try {
    e.ctx.members.update('alice', { feishu: { botOpenId: ME, botName: 'SavedBot' } })
    e.mock.state.bots.cli_a1 = null
    await e.hub.connect(e.ctx.members.get('alice'), e.handlers)
    assert.equal(e.hub.status('alice').connected, true)
    assert.deepEqual(e.hub.inspect('alice').conn.self, { open_id: ME, name: 'SavedBot' })
  } finally { await e.close() }
})

test('机器人改名：注入当前群最新名字与外部 Bot，排除自己及其他群的本地 Bot', async () => {
  const e = await env({
    hubDeps: { mentionChatCacheMs: 0 },
    mockOver: { chatBots: {
      oc_1: [{ bot_id: ME, bot_name: 'lil-o' }, { bot_id: 'ou_c_in_a', bot_name: 'lil-c' }, { bot_id: 'ou_external', bot_name: 'lil-p' }],
      oc_2: [{ bot_id: 'ou_other_chat', bot_name: 'OtherChatBot' }],
    } },
  })
  try {
    e.ctx.members.update('bob', { feishu: { botName: '邱琪光的飞书 CLI' } })
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({ id: 'om_names_1', text: '介绍群里同伴', mentions: [{ openId: ME, name: 'lil-o' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, 'lil-c，lil-p')
    assert.equal(e.ctx.members.get('alice').feishu.botName, 'lil-o')
    assert.equal(e.hub.inspect('alice').conn.self.name, 'lil-o')
    e.mock.state.chatBots.oc_1[1].bot_name = 'lil-c-new'
    e.mock.state.chatBots.oc_1[0].bot_name = 'lil-o-new'
    await e.ws.emitMessage(groupMsg({ id: 'om_names_2', text: '再次介绍', mentions: [{ openId: ME, name: 'lil-o' }] }))
    await settle(e)
    assert.equal(e.got.messages[1].facts.peers, 'lil-c-new，lil-p')
    assert.equal(e.got.messages[1].facts.who, 'lil-o-new')
    assert.equal(e.ctx.members.get('alice').feishu.botName, 'lil-o-new')
    await e.ws.emitMessage(groupMsg({ id: 'om_names_3', chat: 'oc_2', text: '另一个群', mentions: [{ openId: ME, name: 'lil-o' }] }))
    await settle(e)
    assert.equal(e.got.messages[2].facts.peers, 'OtherChatBot')
  } finally { await e.close() }
})

test('机器人改名：注入和发送共用缓存，未匹配的新名字触发一次刷新', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_c_in_a', bot_name: 'OldBot' }] } } })
  try {
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({ id: 'om_shared_names_1', text: '介绍同伴', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, 'OldBot')
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@OldBot 检查'), '<at user_id="ou_c_in_a"></at> 检查')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 1)
    e.mock.state.chatBots.oc_1[0].bot_name = 'lil-c'
    assert.equal(await transport.resolveMentions('oc_1', '@lil-c 你好'), '<at user_id="ou_c_in_a"></at> 你好')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 2)
    await e.ws.emitMessage(groupMsg({ id: 'om_shared_names_2', text: '再次介绍', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[1].facts.peers, 'lil-c')
    assert.equal(await transport.resolveMentions('oc_1', '`@Missing` 示例'), '`@Missing` 示例')
    assert.equal(await transport.resolveMentions('oc_1', '@Missing 检查'), '@Missing 检查')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 2, '未匹配名字的连续刷新需要退避')
  } finally { await e.close() }
})

test('机器人名单：临时查询失败保留成功结果，成功空名单清除旧目标', async () => {
  const e = await env({ hubDeps: { mentionChatCacheMs: 0 }, mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_external', bot_name: 'ExternalBot' }] } } })
  try {
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '<at user_id="ou_external"></at> 检查')
    e.mock.state.chatBots.oc_1 = null
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 再次检查'), '<at user_id="ou_external"></at> 再次检查')
    e.mock.state.chatBots.oc_1 = []
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '@ExternalBot 检查')
    e.mock.state.chatBots.oc_1 = null
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '@ExternalBot 检查')
  } finally { await e.close() }
})

test('机器人名单：失败回退的成功快照超过五分钟后失效', async (t) => {
  const e = await env({ hubDeps: { mentionChatCacheMs: 0 }, mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_external', bot_name: 'ExternalBot' }] } } })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  try {
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '<at user_id="ou_external"></at> 检查')
    now += 5 * 60_000 + 1
    e.mock.state.chatBots.oc_1 = null
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '@ExternalBot 检查')
  } finally { t.mock.restoreAll(); await e.close() }
})

test('机器人名单：失败缓存仍有效时也不能延长成功快照的五分钟期限', async (t) => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_external', bot_name: 'ExternalBot' }] } } })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  try {
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '<at user_id="ou_external"></at> 检查')
    now += 5 * 60_000 - 1000
    e.mock.state.chatBots.oc_1 = null
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '<at user_id="ou_external"></at> 检查')
    now += 1001
    assert.equal(await transport.resolveMentions('oc_1', '@ExternalBot 检查'), '@ExternalBot 检查')
  } finally { t.mock.restoreAll(); await e.close() }
})

test('机器人名单：空群明确清空名单，查询不可用时保持未知状态', async () => {
  const e = await env({ hubDeps: { mentionChatCacheMs: 0 }, mockOver: { chatBots: { oc_1: [] } } })
  try {
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({ id: 'om_empty_names', text: '介绍同伴', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, '[]')
    e.mock.state.chatBots.oc_2 = null
    await e.ws.emitMessage(groupMsg({ id: 'om_unknown_names', chat: 'oc_2', text: '另一个群', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[1].facts.peers, '（名单暂不可用）')
  } finally { await e.close() }
})

test('连接：回填 botOpenId 与 botName，状态可查，重复 connect 先断开旧连接', async () => {
  const e = await env()
  try {
    assert.equal(e.hub.status('alice').state, 'disconnected')
    await e.hub.connect(e.alice, e.handlers)
    const st = e.hub.status('alice')
    assert.equal(st.connected, true)
    assert.equal(st.state, 'connected')
    const m = e.ctx.members.get('alice')
    assert.equal(m.feishu.botOpenId, ME)
    assert.equal(m.feishu.botName, 'Alice Bot')
    await e.hub.connect(e.ctx.members.get('alice'), e.handlers)
    assert.equal(e.ws.sessions.length, 2)
    assert.equal(e.ws.sessions[0].closed, true)
    await e.hub.disconnect('alice')
    await e.hub.disconnect('alice') // 幂等
    assert.equal(e.hub.status('alice').state, 'disconnected')
  } finally { await e.close() }
})

test('Hub transport 通过 ChannelTransport 向代办人私聊直发文本与卡片', async () => {
  const e = await env()
  try {
    await e.hub.connect(e.alice, e.handlers)
    const channel = new ChannelTransport({ memberId: 'alice', feishu: e.hub.transport('alice') })
    const attemptedAt = Date.now()
    const textId = await channel.sendDirectText('ou_owner', '私有结果', { uuid: 'routine-direct-text', requireMessageId: true, attemptedAt })
    const cardId = await channel.sendDirectCard('ou_owner', { body: { elements: [{ tag: 'div', text: { tag: 'lark_md', content: '私有卡片' } }] } })
    assert.match(textId, /^om_/)
    assert.match(cardId, /^om_/)
    const sends = e.mock.log.filter((entry) => entry.method === 'POST' && entry.path === '/open-apis/im/v1/messages')
    assert.equal(sends.length, 2)
    assert.deepEqual(sends.map((entry) => entry.query.receive_id_type), ['open_id', 'open_id'])
    assert.deepEqual(sends.map((entry) => entry.body.receive_id), ['ou_owner', 'ou_owner'])
    assert.deepEqual(sends.map((entry) => entry.body.msg_type), ['text', 'interactive'])
    assert.equal(sends[0].body.uuid, 'routine-direct-text')
  } finally { await e.close() }
})

test('连接失败：机器人身份取不到、长连接启动失败都给出错误状态，不退化成「@ 谁都算」', async () => {
  const e = await env()
  try {
    await e.h.secrets.set('secret://carol/feishu.appSecret', 'secret-c3')
    const carol = e.ctx.members.create({ id: 'carol', name: 'Carol', agent: { registryId: 'claude-acp', cwd: e.h.mkdir('w2') }, feishu: { appId: 'cli_c3', appSecretRef: 'secret://carol/feishu.appSecret' } })
    await assert.rejects(e.hub.connect(carol, e.handlers), (err) => err.code === 'bot_identity_unknown' || /机器人身份/.test(err.message))
    assert.equal(e.hub.status('carol').state, 'error')
    assert.equal(e.hub.status('carol').error.code, 'bot_identity_unknown')

    e.ws.failStart = true
    await assert.rejects(e.hub.connect(e.alice, e.handlers), /mock ws start failed/)
    assert.equal(e.hub.status('alice').state, 'error')
    e.ws.failStart = false
    await e.hub.connect(e.alice, e.handlers)
    assert.equal(e.hub.status('alice').connected, true)
  } finally { await e.close() }
})

test('密钥缺失：connect 抛 secret_missing', async () => {
  const e = await env()
  try {
    await e.h.secrets.delete('secret://alice/feishu.appSecret')
    await assert.rejects(e.hub.connect(e.alice, e.handlers), (err) => err.code === 'secret_missing')
  } finally { await e.close() }
})

test('闸门：只放行 allowFrom 里的人；创建者兜底；热生效；群里必须 @ 我本人', async () => {
  const e = await env()
  try {
    await e.hub.connect(e.alice, e.handlers)
    const emit = (ev) => e.ws.emitMessage(ev)
    const flush = () => settle(e)

    // 名单内的人 @ 我 → 放行，且消息已标准化
    await emit(groupMsg({ id: 'om_1', from: 'ou_u1', text: '你好', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await flush()
    assert.equal(e.got.messages.length, 1)
    const msg = e.got.messages[0]
    assert.equal(msg.memberId, 'alice')
    assert.equal(msg.workspace, 'feishu')
    // 名字来自群成员接口
    assert.deepEqual(msg.sender, { id: 'ou_u1', name: '张三', isBot: false })
    assert.equal(msg.mentionedMe, true)
    assert.equal(msg.chatId, 'oc_1')
    assert.equal(msg.isGroup, true)
    assert.equal(msg.key, 'root:om_1')
    assert.match(msg.text, /@Alice Bot 你好/)
    assert.equal(msg.cmdText, '你好')
    assert.equal(msg.userId, 'ou_u1')

    // 名单外的人 @ 我 → 丢弃，且不回复任何内容（含非文本消息的「暂不支持」提示）
    const sendsBefore = e.mock.calls('POST', '/open-apis/im/v1/messages').length + e.mock.log.filter((x) => x.path.endsWith('/reply')).length
    await emit(groupMsg({ id: 'om_2', from: 'ou_stranger', text: 'hi', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await emit(groupMsg({ id: 'om_2b', from: 'ou_stranger', type: 'image', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await flush()
    assert.equal(e.got.messages.length, 1)
    const sendsAfter = e.mock.calls('POST', '/open-apis/im/v1/messages').length + e.mock.log.filter((x) => x.path.endsWith('/reply')).length
    assert.equal(sendsAfter, sendsBefore)

    // @ 的是别人 → 与我无关，名单内的人也不放行
    await emit(groupMsg({ id: 'om_3', from: 'ou_u1', text: 'hi', mentions: [{ openId: 'ou_bot_other', name: 'Other' }] }))
    // 没有 @ → 不放行
    await emit(groupMsg({ id: 'om_4', from: 'ou_u1', text: '闲聊' }))
    await flush()
    assert.equal(e.got.messages.length, 1)

    // 私聊不需要 @，同样按名单放行
    await emit(privateMsg({ id: 'om_5', from: 'ou_u1', text: '私聊' }))
    await emit(privateMsg({ id: 'om_6', from: 'ou_stranger', text: '私聊' }))
    await flush()
    assert.equal(e.got.messages.length, 2)
    assert.equal(e.got.messages[1].isGroup, false)
    assert.equal(e.got.messages[1].mentionedMe, false)

    // 热生效：把陌生人加进自定义名单，下一条立即放行，不用重连
    e.ctx.members.update('alice', { feishu: { access: { mode: 'custom', allowFrom: ['ou_u1', 'ou_stranger'] } } })
    await emit(groupMsg({ id: 'om_7', from: 'ou_stranger', text: 'hi', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await flush()
    assert.equal(e.got.messages.length, 3)

    // 「仅创建者」：创建者放行，其他人不放行
    e.ctx.members.update('alice', { feishu: { access: { mode: 'owner', allowFrom: [] } } })
    await emit(privateMsg({ id: 'om_8', from: 'ou_owner', text: 'x' }))
    await emit(privateMsg({ id: 'om_9', from: 'ou_u1', text: 'x' }))
    await flush()
    assert.deepEqual(e.got.messages.slice(3).map((m) => m.messageId), ['om_8'])
    // 没有创建者：无人可用
    e.ctx.members.update('alice', { feishu: { access: { mode: 'owner', allowFrom: [] }, ownerOpenId: null } })
    await emit(privateMsg({ id: 'om_10', from: 'ou_owner', text: 'x' }))
    await flush()
    assert.equal(e.got.messages.length, 4)
  } finally { await e.close() }
})

test('闸门：群内 Bot mention 无条件允许，旧开关与黑名单不生效；私聊仍拒绝', async () => {
  const e = await env({
    mockOver: {
      messageSenders: {
        om_b1: { id: 'cli_b2', id_type: 'app_id', sender_type: 'app' },
        om_b2: { id: 'cli_b2', id_type: 'app_id', sender_type: 'app' },
        om_x1: { id: 'cli_stranger', id_type: 'app_id', sender_type: 'app' },
        om_x2: { id: 'cli_stranger', id_type: 'app_id', sender_type: 'app' },
        om_u1: { id: 'ou_someone', id_type: 'open_id', sender_type: 'app' },
      },
    },
  })
  try {
    await e.hub.connect(e.alice, e.handlers)
    const botMsg = (id, from) => groupMsg({ id, from, senderType: 'bot', text: '帮我看下', mentions: [{ openId: ME, name: 'Alice Bot' }] })
    const flush = () => settle(e)

    await e.ws.emitMessage(botMsg('om_b1', 'ou_bob_in_a'))
    await e.ws.emitMessage(botMsg('om_x1', 'ou_stranger_bot'))
    await flush()
    assert.equal(e.got.messages.length, 2)
    assert.equal(e.got.messages[0].isBot, true)

    // 直接写入旧配置再重新加载：旧字段应被忽略，且不影响群内 Bot mention
    const file = e.ctx.layout.memberJson('alice')
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    disk.feishu.bots = { enabled: false, blockedAppIds: ['cli_b2', 'cli_stranger'], maxChain: 7 }
    writeFileSync(file, JSON.stringify(disk))
    e.ctx.members.load()
    assert.deepEqual(e.ctx.members.get('alice').feishu.bots, { maxChain: 7 })
    await e.ws.emitMessage(botMsg('om_b2', 'ou_bob_in_a'))
    await e.ws.emitMessage(botMsg('om_x2', 'ou_stranger_bot'))
    await flush()
    assert.equal(e.got.messages.length, 4)

    await e.ws.emitMessage(botMsg('om_u1', 'ou_unresolvable'))
    await flush()
    assert.equal(e.got.messages.length, 5)

    await e.ws.emitMessage({
      sender: { sender_id: { open_id: 'ou_bob_in_a' }, sender_type: 'bot' },
      message: { message_id: 'om_bp', chat_id: 'oc_p2', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '私聊' }), mentions: [], create_time: String(Date.now()) },
    })
    await flush()
    assert.equal(e.got.messages.length, 5)

    await e.ws.emitMessage(groupMsg({ id: 'om_self', from: ME, senderType: 'bot', text: '回流', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await flush()
    assert.equal(e.got.messages.length, 5)

    const peers = e.hub.inspect('alice').peers
    assert.equal(peers.get('ou_bob_in_a').memberId, 'bob')
    assert.equal(e.hub.inspect('alice').botIds.appIdOf('ou_stranger_bot'), 'cli_stranger')
  } finally { await e.close() }
})

test('同伴通讯录：从 @ 的名字认出其他智体，名单持续保留', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'Bob Bot' }] } } })
  try {
    e.ctx.members.update('bob', { feishu: { botName: 'Bob Bot' } })
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({ id: 'om_p1', from: 'ou_u1', text: '你们俩配合一下', mentions: [{ openId: ME, name: 'Alice Bot' }, { openId: 'ou_bob_in_a', name: 'Bob Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages.length, 1)
    // 通讯录落盘（重启不丢）
    const { readFileSync } = await import('node:fs')
    const file = JSON.parse(readFileSync(e.ctx.layout.memberDir('alice') + '/peers.json', 'utf8'))
    assert.equal(file.peers.ou_bob_in_a.memberId, 'bob')
    assert.equal(e.got.messages[0].facts.peers, 'Bob Bot', '当前群名单只给名字，由桥接解析')
    await e.ws.emitMessage(groupMsg({ id: 'om_p2', from: 'ou_u1', text: '再来', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[1].facts.peers, 'Bob Bot', '继续展示可协作 Bot')
  } finally { await e.close() }
})

test('同伴名单：冷启动读取当前群 Bot，合成 key 不进入模型可见名字', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'BobBot' }] } } })
  try {
    e.ctx.members.update('bob', { feishu: { botName: 'BobBot' } })
    e.ctx.members.create({ id: 'local-only', name: 'Local Only', feishu: null })
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({ id: 'om_cold', from: 'ou_u1', text: '你好', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages[0].facts.peers, 'BobBot')
    assert.equal(e.hub.inspect('alice').peers.idOf('bob'), null)
    assert.deepEqual(Object.keys(e.hub.inspect('alice').conn.cfg.names), ['member:bob'])
  } finally { await e.close() }
})

test('发送端：connect 之前即可取 transport；群里回复进话题；卡片更新按最小间隔合并，终态内容不丢', async () => {
  const e = await env({ hubDeps: { patchMinIntervalMs: 80 } })
  try {
    const t = e.hub.transport('alice')
    assert.equal(t.workspace, 'feishu')
    assert.equal(typeof t.cards.runCard, 'function')
    // 未 connect 也能发（Bridge 启动时会补写遗留卡片）
    const id1 = await t.sendCard('oc_1', { schema: '2.0', body: { elements: [] } })
    assert.match(id1, /^om_/)
    const id2 = await t.sendText('oc_1', 'hi', { replyTo: 'om_root' })
    assert.match(id2, /^om_/)
    assert.equal(e.mock.log.filter((x) => x.path === '/open-apis/im/v1/messages/om_root/reply').length, 1)
    assert.equal(e.mock.log.find((x) => x.path.endsWith('/reply')).body.reply_in_thread, true)


    const before = e.mock.calls('PATCH', `/open-apis/im/v1/messages/${id1}`).length
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => t.patchCard(id1, { n })))
    assert.deepEqual(results, [true, true, true, true, true])
    const patches = e.mock.calls('PATCH', `/open-apis/im/v1/messages/${id1}`).slice(before)
    assert.ok(patches.length >= 1 && patches.length < 5, `合并后请求数 ${patches.length}`)
    assert.equal(JSON.parse(patches.at(-1).body.content).n, 5, '最后一帧必须落地')

    // 间隔内再来一次：被推迟而不是丢弃
    const t0 = Date.now()
    await t.patchCard(id1, { n: 6 })
    await t.patchCard(id1, { n: 7 })
    assert.ok(Date.now() - t0 >= 60)
    assert.equal(JSON.parse(e.mock.calls('PATCH', `/open-apis/im/v1/messages/${id1}`).at(-1).body.content).n, 7)

    // 飞书限频错误退避重试，不当失败
    e.mock.state.patchFailOnce = 1
    assert.equal(await t.patchCard(id1, { n: 8 }), true)
    assert.equal(JSON.parse(e.mock.calls('PATCH', `/open-apis/im/v1/messages/${id1}`).at(-1).body.content).n, 8)
  } finally { await e.close() }
})

test('卡片回调：名单内的人点击进入 handler，名单外的人收到「无权限」提示', async () => {
  const e = await env()
  try {
    await e.hub.connect(e.alice, e.handlers)
    const ev = (op) => ({ operator: { open_id: op }, action: { value: { a: 'new', k: 'root:om_1' } }, context: { open_chat_id: 'oc_1', open_message_id: 'om_card' } })
    const ok = await e.ws.emitCard(ev('ou_u1'))
    assert.equal(e.got.actions.length, 1)
    assert.equal(e.got.actions[0].memberId, 'alice')
    assert.equal(e.got.actions[0].userId, 'ou_u1')
    assert.deepEqual(e.got.actions[0].action, { a: 'new', k: 'root:om_1' })
    assert.equal(e.got.actions[0].messageId, 'om_card')
    assert.equal(ok?.toast?.type, 'success')
    const denied = await e.ws.emitCard(ev('ou_stranger'))
    assert.equal(e.got.actions.length, 1)
    assert.equal(denied?.toast?.content, '无权限')
  } finally { await e.close() }
})

test('话题近况：重启后首次被 @ 从接口补一次，自己发的消息不记；发言人行显示名字而不是裸 id', async () => {
  const now = String(Date.now())
  const e = await env({
    mockOver: {
      threadMessages: [
        { message_id: 'om_new', msg_type: 'text', create_time: now, body: { content: JSON.stringify({ text: '最新一条' }) }, sender: { id: 'ou_u2', id_type: 'open_id', sender_type: 'user' }, mentions: [] },
        { message_id: 'om_bob', msg_type: 'text', create_time: now, body: { content: JSON.stringify({ text: '机器人插一句' }) }, sender: { id: 'cli_b2', id_type: 'app_id', sender_type: 'app' }, mentions: [] },
        { message_id: 'om_mine', msg_type: 'text', create_time: now, body: { content: JSON.stringify({ text: '我自己说的' }) }, sender: { id: 'cli_a1', id_type: 'app_id', sender_type: 'app' }, mentions: [] },
        { message_id: 'om_old', msg_type: 'text', create_time: String(Number(now) - 5000), body: { content: JSON.stringify({ text: '更早一条 @_user_1' }) }, sender: { id: 'ou_u1', id_type: 'open_id', sender_type: 'user' }, mentions: [{ key: '@_user_1', id: 'ou_x', id_type: 'open_id', name: '王五' }] },
      ],
    },
  })
  try {
    await e.hub.connect(e.alice, e.handlers)
    const recent = await e.hub.transport('alice').fetchRecent({ chatId: 'oc_1', threadId: 'omt_1', limit: 10 })
    assert.deepEqual(recent.map((r) => r.messageId), ['om_old', 'om_mine', 'om_bob', 'om_new'])
    assert.equal(recent[0].text, '更早一条 @王五')
    assert.equal(recent[1].sender.isBot, true)
    const q = e.mock.calls('GET', '/open-apis/im/v1/messages').at(-1).query
    assert.equal(q.container_id_type, 'thread')
    assert.equal(q.container_id, 'omt_1')

    await e.ws.emitMessage(groupMsg({ id: 'om_cur', from: 'ou_u1', text: '看下', root: 'om_r', thread: 'omt_1', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.got.messages.length, 1)
    const ctxText = e.got.messages[0].facts.topicLines
    assert.match(ctxText, /更早一条 @王五/)
    assert.match(ctxText, /最新一条/)
    assert.ok(!/我自己说的/.test(ctxText))
    // 发言人显示名字：用户走群成员名单，机器人（回填行只有 app_id）走 appId 反查
    assert.match(ctxText, /张三: 更早一条 @王五/)
    assert.match(ctxText, /李四: 最新一条/)
    assert.match(ctxText, /Bob（机器人）: 机器人插一句/)
    assert.ok(!/ou_u1|ou_u2|cli_b2/.test(ctxText), '近况行不应再出现裸 open_id / app_id')
    // 同一话题只补一次
    const n = e.mock.calls('GET', '/open-apis/im/v1/messages').length
    await e.ws.emitMessage(groupMsg({ id: 'om_cur2', from: 'ou_u1', text: '再看', root: 'om_r', thread: 'omt_1', mentions: [{ openId: ME, name: 'Alice Bot' }] }))
    await settle(e)
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/messages').length, n)
  } finally { await e.close() }
})

test('群与人员选择器：智体必须在运行；群列表、群成员（用户与智体分桶）、不在群 404、邀请指引', async () => {
  const e = await env()
  try {
    await e.hub.connect(e.alice, e.handlers)
    e.ctx.supervisor.isRunning = (id) => id === 'alice'
    let r = await e.h.api('GET', '/api/members/alice/chats')
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.chats.map((c) => [c.chatId, c.name]), [['oc_1', '研发群'], ['oc_2', '运营群']])
    assert.equal(r.json.chats[0].avatar, 'a1')
    assert.equal(r.json.chats[1].avatar, null)

    r = await e.h.api('GET', '/api/members/alice/chats/oc_1/members')
    assert.equal(r.status, 200)
    // 用户与机器人分两个桶：用户进白名单，机器人归到「外部机器人」设置
    assert.deepEqual(r.json.users.map((m) => [m.openId, m.name]), [['ou_u1', '张三'], ['ou_u2', '李四']])
    assert.deepEqual(r.json.bots.map((b) => [b.name, b.appId]), [['值班助手', null]])

    r = await e.h.api('GET', '/api/members/alice/chats/oc_nope/members')
    assert.equal(r.status, 404)
    assert.equal(r.json.error, 'chat_not_found')

    r = await e.h.api('GET', '/api/members/bob/chats')
    assert.equal(r.status, 409)
    assert.equal(r.json.error, 'member_not_running')
    r = await e.h.api('GET', '/api/members/ghost/chats')
    assert.equal(r.status, 404)

    r = await e.h.api('GET', '/api/members/alice/invite')
    assert.equal(r.status, 200)
    assert.equal(r.json.botName, 'Alice Bot')
    assert.equal(r.json.appId, 'cli_a1')
    assert.ok(r.json.steps.length >= 3 && r.json.steps.some((s) => s.includes('Alice Bot')))
    assert.match(r.json.deepLink, /appId=cli_a1/)
    assert.equal(r.json.qr, null)
  } finally { await e.close() }
})

test('GET /api/feishu/requirements：权限、事件、回调与可复制清单', async () => {
  const e = await env()
  try {
    const r = await e.h.api('GET', '/api/feishu/requirements')
    assert.equal(r.status, 200)
    assert.ok(r.json.scopes.some((s) => s.scope === 'im:message' && s.reason))
    assert.ok(r.json.scopes.some((s) => s.scope === 'im:message.group_at_msg.include_bot:readonly' && s.required))
    assert.equal(r.json.events[0].event, 'im.message.receive_v1')
    assert.equal(r.json.callbacks[0].callback, 'card.action.trigger')
    assert.match(r.json.copyText, /"im:message"/)
    assert.match(r.json.copyText, /im\.message\.receive_v1/)
    assert.match(r.json.copyText, /card\.action\.trigger/)
    // 批量导入部分是合法 JSON
    const jsonPart = r.json.copyText.split('\n\n')[0].split('\n').slice(1).join('\n')
    assert.deepEqual(JSON.parse(jsonPart).scopes.tenant, ALL_SCOPES)
  } finally { await e.close() }
})

test('纯文本 mention：按当前群解析本地 Bot，缓存群机器人列表并记录未知名字', async (t) => {
  const e = await env({
    mockOver: {
      chatBots: {
        oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'BobBot' }],
        oc_2: [{ bot_id: 'ou_bob_other_a', bot_name: 'BobBot' }],
      },
    },
  })
  try {
    e.ctx.members.update('bob', { feishu: { botName: 'BobBot' } })
    const warnings = []
    t.mock.method(e.ctx.logger, 'warn', (message) => warnings.push(message))
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@BobBot 检查'), '<at user_id="ou_bob_in_a"></at> 检查')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 1)
    assert.equal(await transport.resolveMentions('oc_1', '@Missing 检查'), '@Missing 检查')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members/bots').length, 2)
    assert.equal(await transport.resolveMentions('oc_2', '@BobBot 检查'), '<at user_id="ou_bob_other_a"></at> 检查')
    assert.equal(e.hub.inspect('alice').peers.get('ou_bob_in_a'), null)
    assert.equal(e.hub.inspect('alice').peers.get('ou_bob_other_a'), null)
    assert.ok(warnings.some((x) => x.includes('unknown_mention') && x.includes('oc_1') && x.includes('Missing')))
  } finally { await e.close() }
})

test('纯文本 mention：解析当前群用户姓名并缓存群成员列表', async () => {
  const e = await env({
    mockOver: {
      members: { oc_1: [{ member_id: 'ou_owner', name: '邱琪光' }, { member_id: 'ou_u2', name: '李四' }] },
      chatBots: { oc_1: [{ bot_id: 'ou_bob_in_a', bot_name: 'BobBot' }] },
    },
  })
  try {
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@邱琪光 请确认'), '<at user_id="ou_owner"></at> 请确认')
    assert.equal(await transport.resolveMentions('oc_1', '@BobBot 检查'), '<at user_id="ou_bob_in_a"></at> 检查')
    assert.equal(await transport.resolveMentions('oc_1', '@邱琪光 继续'), '<at user_id="ou_owner"></at> 继续')
    assert.equal(e.mock.calls('GET', '/open-apis/im/v1/chats/oc_1/members').length, 1)
  } finally { await e.close() }
})

test('纯文本 mention：用户与 Bot 同名时按歧义保留原文', async (t) => {
  const e = await env({
    mockOver: {
      members: { oc_1: [{ member_id: 'ou_same_user', name: 'SameName' }] },
      chatBots: { oc_1: [{ bot_id: 'ou_same_bot', bot_name: 'SameName' }] },
    },
  })
  try {
    const warnings = []
    t.mock.method(e.ctx.logger, 'warn', (message) => warnings.push(message))
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@SameName 检查'), '@SameName 检查')
    assert.ok(warnings.some((x) => x.includes('ambiguous_mention') && x.includes('SameName')))
  } finally { await e.close() }
})

test('纯文本 mention：群机器人接口不可用时回退到当前群 PeerBook 映射', async () => {
  const e = await env()
  try {
    await e.hub.connect(e.alice, e.handlers)
    e.hub.inspect('alice').peers.learn('ou_cached', 'bob', 'CachedBot', 'oc_1')
    e.ctx.members.update('bob', { feishu: { botName: 'CachedBot' } })
    e.mock.state.chatBots.oc_1 = null
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@CachedBot 检查'), '<at user_id="ou_cached"></at> 检查')
  } finally { await e.close() }
})

test('纯文本 mention：换绑飞书应用后不使用旧群名单缓存', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_old_view', bot_name: 'BobBot' }] } } })
  try {
    e.ctx.members.update('bob', { feishu: { botName: 'BobBot' } })
    const transport = e.hub.transport('alice')
    assert.equal(await transport.resolveMentions('oc_1', '@BobBot'), '<at user_id="ou_old_view"></at>')
    e.mock.state.chatBots.oc_1 = [{ bot_id: 'ou_new_view', bot_name: 'BobBot' }]
    e.mock.state.bots.cli_c3 = { open_id: 'ou_bot_c', app_name: 'Alice Rebound' }
    await e.h.secrets.set('secret://alice/feishu.appSecret', e.mock.state.apps.cli_c3)
    e.ctx.members.update('alice', { feishu: { appId: 'cli_c3' } })
    await e.hub.connect(e.ctx.members.get('alice'), e.handlers)
    assert.equal(await transport.resolveMentions('oc_1', '@BobBot'), '<at user_id="ou_new_view"></at>')
  } finally { await e.close() }
})

test('纯文本 mention：当前群名单中的外部 Bot 可直接解析', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_external', bot_name: 'ExternalBot' }] } } })
  try {
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@ExternalBot 检查'), '<at user_id="ou_external"></at> 检查')
    assert.equal(e.hub.inspect('alice').peers.get('ou_external'), null)
  } finally { await e.close() }
})

test('纯文本 mention：全局同名但当前群名单只有一个目标时直接解析', async () => {
  const e = await env({ mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_dup', bot_name: 'SameBot' }] } } })
  try {
    await e.h.secrets.set('secret://carol/feishu.appSecret', e.mock.state.apps.cli_c3)
    e.ctx.members.create({ id: 'carol', name: 'Carol', agent: { registryId: 'claude-acp', cwd: e.h.mkdir('carol') }, feishu: { appId: 'cli_c3', appSecretRef: 'secret://carol/feishu.appSecret', botName: 'SameBot' } })
    e.ctx.members.update('bob', { feishu: { botName: 'SameBot' } })
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@SameBot 检查'), '<at user_id="ou_dup"></at> 检查')
  } finally { await e.close() }
})

test('纯文本 mention：当前群名单出现同名 Bot 时按歧义保留原文', async (t) => {
  const e = await env({
    mockOver: { chatBots: { oc_1: [{ bot_id: 'ou_dup_1', bot_name: 'SameBot' }, { bot_id: 'ou_dup_2', bot_name: 'SameBot' }] } },
  })
  try {
    const warnings = []
    t.mock.method(e.ctx.logger, 'warn', (message) => warnings.push(message))
    assert.equal(await e.hub.transport('alice').resolveMentions('oc_1', '@SameBot 检查'), '@SameBot 检查')
    assert.ok(warnings.some((x) => x.includes('ambiguous_mention') && x.includes('SameBot')))
  } finally { await e.close() }
})

test('无飞书连接的成员不会破坏其他成员的机器人群消息路由', async () => {
  const e = await env({
    mockOver: {
      messageSenders: {
        om_bot_route: { id: 'cli_b2', id_type: 'app_id', sender_type: 'app' },
      },
    },
  })
  try {
    await e.ctx.members.create({ id: 'local-only', name: 'Local Only', feishu: null })
    await e.hub.connect(e.alice, e.handlers)
    await e.ws.emitMessage(groupMsg({
      id: 'om_bot_route', from: 'ou_bot_b', senderType: 'bot', text: '帮我看下',
      mentions: [{ openId: ME, name: 'Alice Bot' }],
    }))
    await settle(e)
    assert.equal(e.got.messages.length, 1)
    assert.equal(e.got.messages[0].isBot, true)
    assert.deepEqual(e.hub.botCandidates('alice').map((b) => b.appId).sort(), ['cli_b2'])
  } finally { await e.close() }
})
