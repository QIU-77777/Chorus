import test from 'node:test'
import assert from 'node:assert/strict'
import { HandoffArbiter } from '../../src/feishu-hub/handoff.js'
import { startTestDaemon } from './helpers.mjs'
import { startFeishuMock, fakeWs, groupMsg } from './feishu-mock.mjs'
import { createFeishuHubModule } from '../../src/feishu-hub/index.js'

const readerFor = (senders, pins, { fail = false, inChat = true } = {}) => ({
  listPins: async () => {
    if (fail) throw new Error('pin denied')
    return pins
  },
  fetchSender: async (id) => senders[id] || null,
  isBotInChat: async () => inChat,
})
const app = (id) => ({ id, senderType: 'app' })
const person = (id = 'ou_u1') => ({ id, senderType: 'user' })
const feishuApp = (id) => ({ id, id_type: 'app_id', sender_type: 'app' })
const feishuPerson = (id = 'ou_u1') => ({ id, id_type: 'open_id', sender_type: 'user' })

test('默认接手人：最新一条 Bot 发的 Pin，人发的 Pin 跳过', async () => {
  const a = new HandoffArbiter()
  const reader = readerFor(
    { p_human: person(), p_bot: app('cli_b2') },
    [{ messageId: 'p_human', create_time: '300' }, { messageId: 'p_bot', create_time: '200' }],
  )
  assert.equal(await a.defaultOf('oc_1', reader), 'cli_b2')
  assert.equal(await a.defaultOf('oc_1', reader), 'cli_b2')
})

test('默认接手人：没有 Pin、读取失败、发送者不在群里，都按没有设置处理', async () => {
  const a = new HandoffArbiter()
  assert.equal(await a.defaultOf('oc_1', readerFor({}, [])), null)
  assert.equal(await a.defaultOf('oc_1', readerFor({}, [], { fail: true })), null)
  assert.equal(await a.defaultOf('oc_1', readerFor({ p: app('cli_b2') }, [{ messageId: 'p', create_time: '1' }], { inChat: false })), null)
})

test('接手顺序：话题最后发言的 Bot 优先于 Pin；同一条消息只裁决一次', async () => {
  const a = new HandoffArbiter()
  let reads = 0
  const reader = readerFor({ p: app('cli_b2') }, [{ messageId: 'p', create_time: '1' }])
  const list = reader.listPins
  reader.listPins = async (chat) => { reads++; return list(chat) }
  a.noteSpeaker({ chatId: 'oc_1', threadKey: 'root:om_t', appId: 'cli_a1' })
  const first = await a.choose({ messageId: 'om_1', chatId: 'oc_1', threadKey: 'root:om_t', reader })
  assert.deepEqual(first, { appId: 'cli_a1', source: 'thread', cached: false })
  const second = await a.choose({ messageId: 'om_1', chatId: 'oc_1', threadKey: 'root:om_t', reader })
  assert.deepEqual(second, { appId: 'cli_a1', source: 'thread', cached: true })
  assert.equal(reads, 0)
  assert.deepEqual(await a.choose({ messageId: 'om_2', chatId: 'oc_1', threadKey: 'root:om_other', reader }), { appId: 'cli_b2', source: 'pin', cached: false })
  assert.equal(reads, 1)
})

test('冷启动：表为空时按需回填话题历史里的最后一条 Bot 发言', async () => {
  const a = new HandoffArbiter()
  let calls = 0
  const reader = {
    ...readerFor({}, []),
    lastBotInThread: async ({ threadId }) => {
      calls++
      assert.equal(threadId, 'omt_1')
      return 'cli_a1'
    },
  }
  const first = await a.choose({ messageId: 'om_1', chatId: 'oc_1', threadKey: 'root:om_root', threadId: 'omt_1', reader })
  assert.deepEqual(first, { appId: 'cli_a1', source: 'history', cached: false })
  // 回填过之后表里就有了，后续消息走「话题最后发言」不再翻历史
  const second = await a.choose({ messageId: 'om_2', chatId: 'oc_1', threadKey: 'root:om_root', threadId: 'omt_1', reader })
  assert.deepEqual(second, { appId: 'cli_a1', source: 'thread', cached: false })
  assert.equal(calls, 1)
})

test('冷启动：历史里没有 Bot 发言时回落到 Pin，且空结果按话题缓存', async () => {
  const a = new HandoffArbiter()
  let calls = 0
  const reader = {
    ...readerFor({ p: app('cli_b2') }, [{ messageId: 'p', create_time: '1' }]),
    lastBotInThread: async () => { calls++; return '' },
  }
  assert.deepEqual(await a.choose({ messageId: 'om_1', chatId: 'oc_1', threadKey: 'root:om_root', threadId: 'omt_1', reader }), { appId: 'cli_b2', source: 'pin', cached: false })
  // 回填不到也缓存：同一个话题的下一条消息不再请求历史
  assert.deepEqual(await a.choose({ messageId: 'om_2', chatId: 'oc_1', threadKey: 'root:om_root', threadId: 'omt_1', reader }), { appId: 'cli_b2', source: 'pin', cached: false })
  assert.equal(calls, 1)
})

test('冷启动：没有 threadId 或回填失败时不回填，行为与改动前一致', async () => {
  const a = new HandoffArbiter()
  let calls = 0
  const reader = {
    ...readerFor({}, []),
    lastBotInThread: async () => { calls++; throw new Error('denied') },
  }
  assert.deepEqual(await a.choose({ messageId: 'om_1', chatId: 'oc_1', threadKey: 'root:om_root', reader }), { appId: null, source: null, cached: false })
  assert.equal(calls, 0)
  assert.deepEqual(await a.choose({ messageId: 'om_2', chatId: 'oc_1', threadKey: 'root:om_root', threadId: 'omt_1', reader }), { appId: null, source: null, cached: false })
  assert.equal(calls, 1)
})

test('冷启动：同一话题并发到达的多条消息共用一次历史读取', async () => {
  const a = new HandoffArbiter()
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const reader = {
    ...readerFor({}, []),
    lastBotInThread: async () => {
      calls++
      await gate // 卡住第一次请求，让第二、三条消息都撞进「缓存为空」的窗口
      return 'cli_a1'
    },
  }
  const pending = ['om_1', 'om_2', 'om_3'].map((messageId) =>
    a.choose({ messageId, chatId: 'oc_1', threadKey: 'root:om_root', threadId: 'omt_1', reader }))
  release()
  const results = await Promise.all(pending)
  assert.equal(calls, 1, '同一话题的并发裁决只应读取一次历史')
  for (const r of results) assert.deepEqual(r, { appId: 'cli_a1', source: 'history', cached: false })
})

async function hubEnv() {
  const mock = await startFeishuMock({
    pins: { oc_1: [{ message_id: 'pin_human', create_time: '300' }, { message_id: 'pin_bot', create_time: '200' }] },
    messageSenders: { pin_human: feishuPerson(), pin_bot: feishuApp('cli_b2') },
  })
  const ws = fakeWs()
  const deps = { ...mock.deps, wsFactory: ws, patchMinIntervalMs: 0, permissionPollMs: 20, registrationMinIntervalMs: 5 }
  const h = await startTestDaemon({ modules: { feishuHub: (ctx) => createFeishuHubModule(ctx, deps) } })
  const ctx = h.daemon.ctx
  const cwd = h.mkdir('work')
  const mk = async (id, name, appId, openId) => {
    await h.secrets.set(`secret://${id}/feishu.appSecret`, mock.state.apps[appId])
    return ctx.members.create({
      id, name,
      environment: { name: `${name} 的环境`, dirs: [{ path: cwd, primary: true }] },
      profile: { agent: { registryId: 'claude-acp', model: null, thoughtLevel: null, role: '', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
      feishu: { appId, appSecretRef: `secret://${id}/feishu.appSecret`, botOpenId: openId, ownerOpenId: 'ou_owner', access: { mode: 'custom', allowFrom: ['ou_owner', 'ou_u1'] } },
    })
  }
  const alice = await mk('alice', 'Alice', 'cli_a1', 'ou_bot_a')
  const bob = await mk('bob', 'Bob', 'cli_b2', 'ou_bot_b')
  const hub = ctx.modules.feishuHub.hub
  const got = []
  const handlers = (memberId) => ({ onMessage: async (m) => got.push({ memberId, ...m }), onCardAction: async () => ({ toast: { type: 'success', content: 'ok' } }) })
  ctx.supervisor.isRunning = () => true
  await hub.connect(alice, handlers('alice'))
  await hub.connect(bob, handlers('bob'))
  const settle = () => Promise.all([hub.inspect('alice').conn.whenIdle(), hub.inspect('bob').conn.whenIdle()])
  return {
    h, ctx, mock, ws, hub, got, settle,
    async close() { await hub.disconnect('alice'); await hub.disconnect('bob'); await h.close(); await mock.close() },
  }
}

test('未 @ 接手：两个本机 Bot 收到同一条消息，只有 Pin 指定的 Bob 接手', async () => {
  const e = await hubEnv()
  try {
    const ev = groupMsg({ id: 'om_u1', from: 'ou_u1', text: '这条没有 @' })
    await e.ws.emitMessage(ev, e.ws.sessions[0])
    await e.ws.emitMessage(ev, e.ws.sessions[1])
    await e.settle()
    assert.deepEqual(e.got.map((m) => [m.memberId, m.messageId, m.handoff]), [['bob', 'om_u1', true]])
  } finally { await e.close() }
})

test('未 @ 接手：Bot 发的消息与派活范围外的人都不接手', async () => {
  const e = await hubEnv()
  try {
    await e.ws.emitMessage(groupMsg({ id: 'om_bot', from: 'ou_bot_b', senderType: 'app', text: 'Bot 自言自语' }), e.ws.sessions[0])
    await e.ws.emitMessage(groupMsg({ id: 'om_stranger', from: 'ou_stranger', text: '外人说话' }), e.ws.sessions[0])
    await e.settle()
    assert.deepEqual(e.got, [])
  } finally { await e.close() }
})

test('未 @ 接手：话题里最后发言的 Bot 优先于群 Pin', async () => {
  const e = await hubEnv()
  try {
    e.hub.handoff.noteSpeaker({ chatId: 'oc_1', threadKey: 'root:om_t', appId: 'cli_a1' })
    const ev = groupMsg({ id: 'om_t1', from: 'ou_u1', text: '继续刚才的话题', root: 'om_t', thread: 'thread_t' })
    await e.ws.emitMessage(ev, e.ws.sessions[0])
    await e.ws.emitMessage(ev, e.ws.sessions[1])
    await e.settle()
    assert.deepEqual(e.got.map((m) => [m.memberId, m.handoff]), [['alice', true]])
  } finally { await e.close() }
})

test('群列表返回只读的默认接手人', async () => {
  const e = await hubEnv()
  try {
    const res = await e.h.api('GET', '/api/members/alice/chats')
    assert.equal(res.status, 200, res.text)
    assert.deepEqual(res.json.chats[0].defaultHandoff, { appId: 'cli_b2', name: 'Bob Bot', local: true })
  } finally { await e.close() }
})
