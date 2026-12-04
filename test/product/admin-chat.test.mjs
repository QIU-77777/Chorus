import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentDaemon, waitFor } from './agent-helpers.mjs'

async function createMember(d, { feishu = null, permissions = {} } = {}) {
  const cwd = d.mkdir('work')
  let storedFeishu = feishu
  if (storedFeishu === null) {
    const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec-123456' })
    storedFeishu = { appId: 'cli_test', appSecretRef: stage.json.ref }
  }
  const input = {
    name: '本地 Bot', id: 'local', enabled: false,
    environment: { name: '本地环境', dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'fake-acp' }, permissions: { kinds: permissions }, mcpServers: [] },
    feishu: storedFeishu,
  }
  const response = await d.api('POST', '/api/members', input)
  assert.equal(response.status, 201, response.text)
  if (feishu === null) {
    // 成员存储由另一项改动负责；这里只在运行时视图中模拟已升级的 feishu:null。
    const members = d.daemon.ctx.members
    const originalGet = members.get.bind(members)
    const originalRuntime = members.runtime.bind(members)
    const runtime = originalRuntime('local')
    members.get = (id) => id === 'local' ? { ...originalGet(id), feishu: null } : originalGet(id)
    members.runtime = (id) => id === 'local' ? { ...runtime, feishu: null } : originalRuntime(id)
  }
  return cwd
}

function firstButton(card) {
  if (card?.tag === 'button') return card
  for (const value of Object.values(card || {})) {
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = firstButton(child)
        if (found) return found
      }
    } else if (value && typeof value === 'object') {
      const found = firstButton(value)
      if (found) return found
    }
  }
  return null
}

test('未连接飞书的 Bot 可以启动并通过 admin 对话，历史与运行来源正确', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d)
    const hub = d.daemon.ctx.modules.feishuHub.hub
    const feishuCalls = []
    for (const name of ['transport', 'connect', 'disconnect', 'status']) {
      const original = hub[name].bind(hub)
      hub[name] = (...args) => { feishuCalls.push(name); return original(...args) }
    }
    const started = await d.api('POST', '/api/members/local/start')
    assert.equal(started.status, 200, started.text)
    assert.equal(started.json.state, 'running')
    assert.equal(started.json.feishu, null)
    assert.equal(d.connections.size, 0)

    const sent = await d.api('POST', '/api/members/local/admin/messages', { text: '你好' })
    assert.equal(sent.status, 202, sent.text)
    assert.match(sent.json.messageId, /^adm_msg_/)
    const history = await waitFor(async () => {
      const response = await d.api('GET', '/api/members/local/admin/messages')
      const texts = response.json.messages?.map((message) => message.text) || []
      return texts.includes('echo: 你好') ? response.json : null
    }, { what: 'admin 答复写入历史' })
    assert.equal(history.messages[0].role, 'user')
    assert.ok(history.messages[0].runId)
    assert.equal(history.messages[1].role, 'assistant')
    assert.deepEqual(history.cards, [])
    assert.equal((await d.api('GET', '/api/members/local/admin/messages')).json.messages.length, 2)

    const sessions = (await d.api('GET', '/api/members/local/sessions')).json.sessions
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].key, 'admin:local')
    assert.equal(sessions[0].kind, 'admin')
    const run = (await d.api('GET', '/api/members/local/runs')).json.runs[0]
    assert.equal(d.service().runsOf('local').get(run.runId).channel, 'admin')
    assert.equal(run.chatId, 'admin:local')
    assert.equal(d.out.cards.length + d.out.texts.length + d.out.patches.length, 0)
    assert.deepEqual(feishuCalls, [])

    const events = d.daemon.ctx.events.ring
    assert.ok(events.some((event) => event.type === 'admin.message' && event.data.memberId === 'local' && event.data.text === 'echo: 你好'))
    assert.equal(events.find((event) => event.type === 'run.started').data.channel, 'admin')
  } finally { await d.close() }
})

test('admin 权限卡片允许与拒绝复用 Bridge，卡片更新保留原 id', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d, { permissions: { edit: 'ask' } })
    await d.api('POST', '/api/members/local/start')
    const events = d.daemon.ctx.events.ring
    for (const [decision, expected] of [['once', '已授权:allow-once'], ['reject', '被拒绝:reject-once']]) {
      const sent = await d.api('POST', '/api/members/local/admin/messages', { text: `perm ${decision}` })
      assert.equal(sent.status, 202, sent.text)
      const card = await waitFor(async () => {
        const response = await d.api('GET', '/api/members/local/admin/messages')
        return response.json.cards?.find((item) => firstButton(item.card)?.value?.d === decision || item.card?.header?.title?.content === '🔐 需要授权')
      }, { what: 'admin 权限卡片' })
      const button = firstButton(card.card)
      assert.ok(button)
      const action = decision === 'reject' ? { ...button.value, d: 'reject' } : button.value
      const answered = decision === 'once'
        ? await d.api('POST', `/api/inbox/approvals/${button.value.r}`, { decision: 'allow' })
        : await d.api('POST', `/api/members/local/admin/cards/${card.id}/actions`, { action, value: button.value })
      assert.equal(answered.status, 200, answered.text)
      const history = await waitFor(async () => {
        const response = await d.api('GET', '/api/members/local/admin/messages')
        const messagesReady = response.json.messages?.some((message) => message.text.includes(expected))
        const cardsReady = decision === 'once' || response.json.cards?.some((item) => item.card.header.title.content === '🔐 授权已处理')
        return messagesReady && cardsReady ? response.json : null
      }, { what: '权限答复完成' })
      const updated = history.cards.find((item) => item.id === card.id)
      if (decision === 'once') {
        assert.equal(updated.card.header.title.content, '🔐 已在管理页处理')
        assert.ok(events.some((event) => event.type === 'admin.card' && event.data.id === card.id && event.data.card.header.title.content === '🔐 已在管理页处理'))
      } else {
        assert.equal(updated.card.header.title.content, '🔐 需要授权')
        assert.ok(history.cards.some((item) => item.id !== card.id && item.card.header.title.content === '🔐 授权已处理'))
      }
      assert.equal(d.out.cards.length + d.out.texts.length + d.out.patches.length, 0)
    }
    const approvals = await d.api('GET', '/api/inbox')
    assert.equal(approvals.json.counts.approval, 0)
  } finally { await d.close() }
})

test('Bot 停止时 admin 端点返回 409，重启后历史保留且临时卡片清空', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d)
    await d.api('POST', '/api/members/local/admin/messages', { text: '未启动' }).then((response) => assert.equal(response.status, 409))
    await d.api('POST', '/api/members/local/start')
    await d.api('POST', '/api/members/local/admin/messages', { text: '持久消息' })
    await waitFor(async () => (await d.api('GET', '/api/members/local/admin/messages')).json.messages?.some((message) => message.text.includes('echo: 持久消息')))
    const live = d.service().liveOf('local')
    await live.admin.sendCard('admin:local', { header: { title: { content: '临时卡片' } } })
    assert.equal((await d.api('GET', '/api/members/local/admin/messages')).json.cards.length, 1)
    await d.api('POST', '/api/members/local/stop')
    for (const [method, path, body] of [
      ['POST', '/api/members/local/admin/messages', { text: '停止' }],
      ['GET', '/api/members/local/admin/messages'],
      ['POST', '/api/members/local/admin/cards/card/actions', { action: { a: 'noop' }, value: {} }],
    ]) {
      const response = await d.api(method, path, body)
      assert.equal(response.status, 409, response.text)
      assert.equal(response.json.error, 'member_not_running')
    }
    await d.api('POST', '/api/members/local/start')
    const history = (await d.api('GET', '/api/members/local/admin/messages')).json
    assert.ok(history.messages.some((message) => message.text.includes('echo: 持久消息')))
    assert.deepEqual(history.cards, [])
  } finally { await d.close() }
})

test('admin 与飞书共用同一个 Bridge，消息按会话路由', async () => {
  const d = await startAgentDaemon()
  try {
    const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec-123456' })
    await createMember(d, { feishu: { appId: 'cli_test', appSecretRef: stage.json.ref } })
    await d.api('POST', '/api/members/local/start')
    assert.equal(d.connections.size, 1)
    const live = d.service().liveOf('local')
    assert.equal(live.transport.feishu, d.transport)
    assert.equal(live.bridge.t, live.transport)
    await d.api('POST', '/api/members/local/admin/messages', { text: '本地消息' })
    await waitFor(async () => (await d.api('GET', '/api/members/local/admin/messages')).json.messages?.some((message) => message.text.includes('echo: 本地消息')))
    await d.connections.get('local').onMessage({
      memberId: 'local', workspace: 'feishu', channel: 'feishu', chatId: 'oc_chat', key: 'oc_chat', isGroup: false,
      sender: { id: 'ou_user', name: '用户', isBot: false }, messageId: 'om_1', text: '飞书消息', rootId: null, replyTo: null,
    })
    await waitFor(async () => d.out.texts.some((message) => message.text.includes('echo: 飞书消息')))
    const runs = d.service().runsOf('local').list().runs
    assert.deepEqual(runs.map((run) => run.channel).sort(), ['admin', 'feishu'])
    const adminHistory = (await d.api('GET', '/api/members/local/admin/messages')).json.messages
    assert.ok(adminHistory.every((message) => !message.text.includes('飞书消息')))
    assert.equal(d.out.texts.filter((message) => message.chatId === 'admin:local').length, 0)
  } finally { await d.close() }
})
