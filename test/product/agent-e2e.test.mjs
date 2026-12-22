import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentDaemon, waitFor, titleOf, cardText } from './agent-helpers.mjs'
import { FeishuTransport } from '../../src/feishu.js'
import { TOOL_KINDS } from '../../src/daemon/member-schema.js'

async function endedRun(s, sessionKey) {
  return waitFor(async () => {
    const list = await s.d.api('GET', '/api/members/fakebot/runs')
    return list.json.runs?.find((x) => x.sessionKey === sessionKey && x.endedAt) || null
  }, { what: '运行记录结束' })
}

async function setup(fakeEnv = {}, memberOver = {}, driverOptions = {}) {
  const d = await startAgentDaemon({ fakeEnv, driverOptions })
  const cwd = d.mkdir('work')
  const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec-xyz' })
  const r = await d.api('POST', '/api/members', {
    name: 'Fake Bot', id: 'fakebot',
    environment: { name: 'Fake 环境', dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'fake-acp' }, permissions: { kinds: {} }, mcpServers: [] },
    feishu: { appId: 'cli_x', appSecretRef: stage.json.ref, ownerOpenId: 'ou_1' }, ...memberOver,
  })
  assert.equal(r.status, 201, r.text)
  await waitFor(() => d.connections.has('fakebot'), { what: '成员连接飞书' })
  const h = d.connections.get('fakebot')
  let n = 0
  const say = (text, o = {}) => h.onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1', name: '', isBot: false }, text, messageId: `m${++n}`, ...o })
  const replies = () => d.out.texts.filter((x) => x.final)
  /** 改权限策略：档案是唯一入口，PATCH 里的 permissions 会返回 field_moved */
  const setKinds = async (kinds) => {
    const p = (await d.api('GET', '/api/members/fakebot/profile')).json.profile
    return d.api('PUT', '/api/members/fakebot/profile', { profile: { ...p, permissions: { kinds } } })
  }
  const nextReply = (after = null) => waitFor(() => { const c = replies().at(-1); return c && c.id !== after?.id ? c : null }, { what: '最终文字答复' })
  const latestCard = (id) => d.out.patches.filter((p) => p.id === id).at(-1)?.card || d.out.cards.find((c) => c.id === id)?.card
  return { d, h, say, cwd, replies, nextReply, latestCard, setKinds }
}

test('端到端：最终文字答复 → 会话与完整消息历史可查', async () => {
  const s = await setup()
  try {
    await s.say('你好 ACP')
    const reply = await s.nextReply()
    assert.equal(reply.text, 'echo: 你好 ACP')
    assert.equal(reply.chatId, 'oc_p2p')
    assert.equal(s.d.out.cards.length, 0)
    assert.equal(s.d.out.patches.length, 0)
    const list = await s.d.api('GET', '/api/members/fakebot/sessions')
    assert.equal(list.status, 200)
    assert.equal(list.json.sessions.length, 1)
    const row = list.json.sessions[0]
    assert.equal(row.key, 'oc_p2p'); assert.equal(row.kind, 'chat'); assert.equal(row.messageCount, 2)
    const msgs = await s.d.api('GET', '/api/members/fakebot/sessions/oc_p2p/messages')
    assert.deepEqual(msgs.json.messages.map((m) => [m.role, m.text]), [['user', '你好 ACP'], ['assistant', 'echo: 你好 ACP']])
    assert.equal(msgs.json.nextBefore, null)
    const paged = await s.d.api('GET', '/api/members/fakebot/sessions/oc_p2p/messages?limit=1')
    assert.equal(paged.json.messages.length, 1); assert.equal(paged.json.nextBefore, '1')
    assert.equal((await s.d.api('GET', '/api/members/fakebot/sessions/nope/messages')).status, 404)
    assert.equal((await s.d.api('GET', '/api/members/nobody/sessions')).status, 404)
  } finally { await s.d.close() }
})

test('端到端：后台任务完成后自动续接并交付最终文字', async () => {
  const s = await setup({ FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '150' })
  try {
    await s.say('background-followup')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(s.replies().length, 0)
    assert.equal(s.d.out.texts.some((x) => x.text.includes('执行已结束，未返回文字答复。')), false)

    const reply = await s.nextReply()
    assert.equal(reply.text, 'background-followup final')
    assert.equal(s.replies().length, 1)

    const msgs = await s.d.api('GET', '/api/members/fakebot/sessions/oc_p2p/messages')
    assert.equal(msgs.status, 200)
    assert.deepEqual(msgs.json.messages.map((m) => [m.role, m.text]), [
      ['user', 'background-followup'],
      ['assistant', 'background-followup final'],
    ])

    const run = await waitFor(async () => {
      const list = await s.d.api('GET', '/api/members/fakebot/runs')
      const row = list.json.runs?.find((x) => x.sessionKey === 'oc_p2p')
      return row?.endedAt && row.outcome === 'delivered' ? row : null
    }, { what: '运行记录结束' })
    assert.equal(run.outcomeDetail, null)
  } finally { await s.d.close() }
})

for (const task of ['lifecycle-progress', 'lifecycle-pass', 'lifecycle-multi']) {
  test(`端到端：${task} 只投递一次最终汇总`, async () => {
    const s = await setup()
    try {
      await s.say(task)
      const reply = await s.nextReply()
      assert.equal(reply.text, `${task} final`)
      assert.deepEqual(s.d.out.texts.map((x) => x.text), [`${task} final`])
      assert.equal(s.replies().length, 1)
      assert.equal((await endedRun(s, 'oc_p2p')).outcome, 'delivered')
    } finally { await s.d.close() }
  })
}

test('端到端：ACP v1 后台明确结束且无最终文字时只投递空回答说明', async () => {
  const s = await setup({
    FAKE_V1_BACKGROUND: '1',
    FAKE_V1_SUPPRESS_FINAL: '1',
    FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '80',
  })
  try {
    await s.say('lifecycle-progress')
    const reply = await s.nextReply()
    assert.equal(reply.text, '执行已结束，未返回文字答复。（empty_answer）')
    assert.deepEqual(s.d.out.texts.map((x) => x.text), ['执行已结束，未返回文字答复。（empty_answer）'])
    assert.equal(s.replies().length, 1)
    const run = await endedRun(s, 'oc_p2p')
    assert.equal(run.outcome, 'delivered')
    assert.equal(run.delivery.segments, 1)
    assert.ok(run.delivery.confirmedAt)
  } finally { await s.d.close() }
})

test('端到端：生命周期迟到文字追加到原会话且不重复执行模型', async () => {
  const s = await setup({ FAKE_LIFECYCLE_LATE_DELAY_MS: '1000' }, {}, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 100 })
  try {
    const backend = s.d.service().liveOf('fakebot').backend
    const prompt = backend.prompt.bind(backend)
    let promptCalls = 0
    backend.prompt = (...args) => { promptCalls++; return prompt(...args) }

    const rootId = 'om_lifecycle_late'
    await s.say('lifecycle-late', { chatId: 'oc_group', isGroup: true, rootId })
    await endedRun(s, `root:${rootId}`)
    const repliesBeforeLate = s.replies().length

    const late = await waitFor(() => s.replies().slice(repliesBeforeLate).find((x) => x.text === 'lifecycle-late final'), { what: '迟到文字追加交付' })
    assert.equal(late.chatId, 'oc_group')
    assert.equal(late.replyTo, rootId)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(promptCalls, 1)
    assert.equal(s.replies().filter((x) => x.text === 'lifecycle-late final').length, 1)

    const runs = (await s.d.api('GET', '/api/members/fakebot/runs')).json.runs
    assert.equal(runs.filter((x) => x.sessionKey === `root:${rootId}`).length, 1)
    const sessions = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions
    const session = sessions.find((x) => x.threadId === rootId)
    assert.ok(session)
    const messages = await s.d.api('GET', `/api/members/fakebot/sessions/${encodeURIComponent(session.key)}/messages`)
    assert.equal(messages.status, 200)
    const last = messages.json.messages.at(-1)
    assert.equal(last.role, 'assistant')
    assert.equal(last.text, 'lifecycle-late final')
  } finally { await s.d.close() }
})

test('端到端：ACP v2 空回答窗口内的最终文字作为正常答复交付', async () => {
  const s = await setup({ FAKE_LIFECYCLE_LATE_DELAY_MS: '80' }, {}, { emptyAnswerIdleMs: 180, finalizeDebounceMs: 100 })
  try {
    const started = Date.now()
    await s.say('lifecycle-late')
    const reply = await s.nextReply()
    assert.equal(reply.text, 'lifecycle-late final')
    assert.ok(Date.now() - started >= 80)
    assert.deepEqual(s.d.out.texts.map((x) => x.text), ['lifecycle-late final'])
    assert.equal((await endedRun(s, 'oc_p2p')).outcome, 'delivered')
  } finally { await s.d.close() }
})

test('端到端：驱动空回答窗口结束后再等待交付宽限期', async () => {
  const s = await setup({}, {}, { emptyAnswerIdleMs: 30, finalizeDebounceMs: 10 })
  try {
    s.d.service().liveOf('fakebot').bridge.delivery.emptyAnswerGraceMs = 20
    const started = Date.now()
    await s.say('no-answer')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(s.replies().length, 0, '驱动窗口结束前不能发送兜底')
    const reply = await s.nextReply()
    assert.ok(Date.now() - started >= 50, '必须依次等待驱动窗口和交付宽限期')
    assert.equal(reply.text, '执行已结束，未返回文字答复。（end_turn）')
    assert.equal((await endedRun(s, 'oc_p2p')).outcome, 'delivered')
  } finally { await s.d.close() }
})

test('端到端：普通任务最终文字恰好为 [PASS] 时静音并正常结束', async () => {
  const s = await setup()
  try {
    await s.say('[PASS]')
    const run = await endedRun(s, 'oc_p2p')
    assert.equal(run.outcome, 'pass')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(s.replies().length, 0)
    assert.equal(s.d.out.texts.some((x) => x.text.includes('[PASS]')), false)
    assert.ok(s.d.out.reactions.some((x) => x.messageId === 'm1' && x.status === 'done'))
    const messages = await s.d.api('GET', '/api/members/fakebot/sessions/oc_p2p/messages')
    assert.deepEqual(messages.json.messages.map((m) => [m.role, m.text]), [
      ['user', '[PASS]'],
      ['assistant', '[PASS]'],
    ])
  } finally { await s.d.close() }
})

test('端到端：忙时消息排队，/stop 中止后排队消息自动交付', async () => {
  const s = await setup()
  try {
    await s.say('slow 任务')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(s.replies().length, 0)
    await s.say('第二条')
    const queued = s.d.out.cards.find((c) => titleOf(c.card).includes('已加入队列'))
    assert.ok(queued); assert.match(cardText(queued.card), /中止并改发/)
    await s.say('/stop')
    assert.ok(s.d.out.texts.some((t) => /已发送中止请求/.test(t.text)))
    await waitFor(() => s.replies().some((x) => x.text.startsWith('执行已中止。')))
    const second = await waitFor(() => s.replies().find((x) => x.text.startsWith('echo: 第二条')))
    assert.equal(s.replies().length, 2)
  } finally { await s.d.close() }
})

test('端到端：权限卡片允许与拒绝均回传智能体并交付文字', async () => {
  const s = await setup()
  try {
    await s.setKinds({ edit: 'ask' })
    await s.say('perm 请求')
    const perm = await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')))
    assert.match(cardText(perm.card), /写入 \/tmp\/x/); assert.match(cardText(perm.card), /允许一次/); assert.match(cardText(perm.card), /总是允许/)
    const value = JSON.parse(JSON.stringify(perm.card).match(/"value":(\{[^}]*"a":"perm"[^}]*"d":"once"[^}]*\})/)[1])
    const result = await s.h.onCardAction({ chatId: 'oc_p2p', userId: 'ou_1', action: value, messageId: perm.id })
    assert.equal(result.toast.content, '已允许一次')
    const reply = await s.nextReply(); assert.match(reply.text, /已授权:allow-once/)
    await s.say('perm 再来一次')
    const second = await waitFor(() => s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).at(1))
    const reject = JSON.parse(JSON.stringify(second.card).match(/"value":(\{[^}]*"a":"perm"[^}]*"d":"reject"[^}]*\})/)[1])
    await s.h.onCardAction({ chatId: 'oc_p2p', userId: 'ou_1', action: reject, messageId: second.id })
    assert.match((await s.nextReply(reply)).text, /被拒绝:reject-once/)
    await waitFor(() => s.d.out.cards.filter((c) => titleOf(c.card).includes('授权已处理')).length === 2)
  } finally { await s.d.close() }
})

test('端到端：权限默认全放行；勾中类别继续审批；权限配置热生效', async () => {
  const s = await setup()
  try {
    const patch = await s.setKinds({})
    assert.equal(patch.status, 200); assert.equal(patch.json.restartRequired, false)
    await s.say('perm 自动')
    assert.match((await s.nextReply()).text, /已授权:allow-once/)
    assert.equal(s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).length, 0)
    await s.setKinds({ edit: 'ask' })
    await s.say('perm 需要确认')
    await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')))
    await s.say('/stop')
    await waitFor(() => s.replies().some((x) => x.text.startsWith('执行已中止。')))
    await s.setKinds(Object.fromEntries(TOOL_KINDS.map((k) => [k, 'ask'])))
    const before = s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).length
    await s.say('perm 回到确认')
    await waitFor(() => s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).length > before)
    await s.say('/stop')
  } finally { await s.d.close() }
})

test('端到端：未登录提示；/login authenticate 后继续正常对话', async () => {
  const s = await setup({ FAKE_REQUIRE_AUTH: '1' })
  try {
    await s.say('你好')
    const reply = await s.nextReply(); assert.match(reply.text, /^执行失败：.*登录/)
    await s.say('/login')
    const card = await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('登录')))
    await waitFor(() => /登录成功/.test(titleOf(s.latestCard(card.id))))
    await s.say('再来')
    assert.match((await s.nextReply(reply)).text, /echo: 再来/)
  } finally { await s.d.close() }
})

test('端到端：凭证软性失效——运行失败带原始错误，目录回卷 needs_login，/login 卡片摊开 raw', async () => {
  // FAKE_PROMPT_AUTH_ERROR：session/new 照常成功（目录说 ready），真实 prompt 调用才 401（issue #116）
  const s = await setup({ FAKE_PROMPT_AUTH_ERROR: '1' })
  try {
    await s.d.api('POST', '/api/agents/scan')
    // 等 handshake 真正完成（loggedIn 只在握手后才有；「已装未握手」的默认值也是 ready，等 ready 会竞态）
    await waitFor(async () => (await s.d.api('GET', '/api/agents/fake-acp')).json.loggedIn === true, { what: '目录握手完成' })
    // 真实调用被拒：投递给用户的消息带 raw 原文，不再只有笼统的「还没登录」
    await s.say('你好')
    const reply = await s.nextReply()
    assert.match(reply.text, /认证被拒绝/)
    assert.match(reply.text, /Invalid credential/)
    // 状态回卷：成员运行期认证失败后，目录不再声称 ready
    const agent = (await s.d.api('GET', '/api/agents/fake-acp')).json
    assert.equal(agent.state, 'needs_login')
    assert.equal(agent.group, 'login')
    assert.match(agent.error, /Invalid credential/)
    // /login 走到实调验证被拒：登录卡片把原始错误摊给人看
    await s.say('/login')
    const card = await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('登录')))
    await waitFor(() => /登录失败/.test(titleOf(s.latestCard(card.id))), { what: '登录失败卡片' })
    assert.match(cardText(s.latestCard(card.id)), /Invalid credential/)
    assert.match(cardText(s.latestCard(card.id)), /实际调用被拒绝/)
  } finally { await s.d.close() }
})

test('端到端：登录等待期间普通消息进入任务，取消只作用于登录话题', async () => {
  const s = await setup()
  let login
  try {
    const backend = s.d.service().liveOf('fakebot').backend
    let aborted = false
    backend.login = ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })) }, { once: true })
    })
    login = s.say('/login', { chatId: 'oc_group', isGroup: true, rootId: 'om_login' })
    await waitFor(() => s.d.out.cards.some((c) => c.replyTo === 'om_login' && titleOf(c.card).includes('登录')))
    await s.say('选 A', { chatId: 'oc_group', isGroup: true, rootId: 'om_login' })
    const reply = await s.nextReply()
    assert.equal(reply.text, 'echo: 选 A')
    assert.equal(reply.replyTo, 'om_login')
    await s.say('/cancel', { chatId: 'oc_group', isGroup: true, rootId: 'om_other' })
    assert.equal(aborted, false)
    assert.ok(s.d.out.texts.some((x) => x.replyTo === 'om_other' && /未知命令/.test(x.text)))
    await s.say('/cancel', { chatId: 'oc_group', isGroup: true, rootId: 'om_login' })
    await login
    assert.equal(aborted, true)
  } finally {
    s.d.service().liveOf('fakebot')?.bridge.loginSession?.cancel()
    await login?.catch(() => {})
    await s.d.close()
  }
})

test('端到端：智能体崩溃交付失败说明，后续自动恢复同一会话', async () => {
  const s = await setup()
  try {
    await s.say('先说一句'); const r1 = await s.nextReply()
    await s.say('crash 现在'); const r2 = await s.nextReply(r1)
    assert.match(r2.text, /^执行失败：.*进程退出/)
    await s.say('恢复后'); const r3 = await s.nextReply(r2)
    assert.match(r3.text, /echo: 恢复后/); assert.doesNotMatch(r3.text, /REPLAYED/)
    assert.equal((await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions.length, 1)
  } finally { await s.d.close() }
})

test('端到端：重启成员继续原会话与索引', async () => {
  const s = await setup()
  try {
    await s.say('第一句'); const r1 = await s.nextReply()
    const before = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions[0]
    assert.equal((await s.d.api('POST', '/api/members/fakebot/restart')).status, 200)
    await waitFor(() => s.d.connections.has('fakebot'))
    await s.d.connections.get('fakebot').onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1' }, text: '第二句', messageId: 'mx' })
    assert.match((await s.nextReply(r1)).text, /echo: 第二句/)
    const after = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions
    assert.equal(after.length, 1); assert.equal(after[0].messageCount, before.messageCount + 2)
  } finally { await s.d.close() }
})

test('端到端：话题会话隔离；/new /cd /sessions /status /help 保持可用', async () => {
  const s = await setup()
  try {
    const g = (text, root) => s.say(text, { chatId: 'oc_group', isGroup: true, rootId: root, messageId: `g-${root}` })
    await g('话题甲', 'om_a'); await g('话题乙', 'om_b')
    await waitFor(() => s.replies().filter((x) => x.replyTo).length >= 2)
    const rows = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions
    assert.deepEqual(rows.map((r) => r.kind), ['thread', 'thread'])
    assert.deepEqual(rows.map((r) => r.threadId).sort(), ['om_a', 'om_b'])
    await s.say('/help'); assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('Fake Agent')))
    await s.say('/new'); assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('新会话已绑定')))
    await s.say('/sessions'); assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('会话')))
    await s.say('/status'); assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('状态')))
    await s.say('/cd /definitely/not/here'); assert.ok(s.d.out.texts.some((x) => /目录不存在/.test(x.text)))
    const other = s.d.mkdir('other'); await s.say(`/cd ${other}`)
    assert.ok(s.d.out.texts.some((x) => x.text.includes(`工作目录已切到 ${other}`)))
    await s.say('/nosuch'); assert.ok(s.d.out.texts.some((x) => /未知命令/.test(x.text)))
  } finally { await s.d.close() }
})

test('端到端：创建与恢复 ACP 会话使用空 mcpServers，普通文字继续交付', async () => {
  for (const fakeEnv of [{}, { FAKE_HTTP_MCP: '1', FAKE_RESUME: '1' }]) {
    const s = await setup(fakeEnv)
    try {
      await s.say('mcp')
      const first = await s.nextReply()
      assert.equal(first.text, '[]')
      const before = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions[0]
      assert.equal((await s.d.api('POST', '/api/members/fakebot/restart')).status, 200)
      await waitFor(() => s.d.connections.has('fakebot'))
      await s.d.connections.get('fakebot').onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1' }, text: 'mcp', messageId: 'm-restored' })
      const restored = await s.nextReply(first)
      assert.equal(restored.text, '[]')
      assert.doesNotMatch(restored.text, /REPLAYED/)
      await s.d.connections.get('fakebot').onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1' }, text: '选 A', messageId: 'm-answer' })
      assert.equal((await s.nextReply(restored)).text, 'echo: 选 A')
      const after = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions
      assert.equal(after.length, 1)
      assert.equal(after[0].messageCount, before.messageCount + 4)
    } finally { await s.d.close() }
  }
})

test('端到端：提示词块保留应用身份、话题 ID、mention 写法与 CLI 用法', async () => {
  const s = await setup()
  try {
    const received = []
    const backend = s.d.service().liveOf('fakebot').backend
    const prompt = backend.prompt.bind(backend)
    backend.prompt = (id, body, options) => { received.push(body); return prompt(id, body, options) }
    const quiet = { info() {}, warn() {}, error() {} }
    const transport = new FeishuTransport({
      feishu: { appId: 'cli_x', appSecret: 'sec-xyz', requireMention: true, names: { ou_peer: 'Peer' } },
      behavior: { topicContext: false },
    }, { onMessage: s.h.onMessage, backendType: 'acp', logger: quiet })
    transport.self = { open_id: 'ou_me', name: 'Fake Bot' }
    transport.client.request = async () => ({ code: 0, data: { items: [] } })
    const command = `feishu-cli msg reply om_root --text '<at user_id="ou_peer"></at> 请协作'`
    await transport.handleImMessage({
      sender: { sender_id: { open_id: 'ou_1' }, sender_type: 'user' },
      message: { chat_id: 'oc_group', chat_type: 'group', message_id: 'om_cli', root_id: 'om_root', thread_id: 'omt_thread', create_time: '1700000000000', message_type: 'text', content: JSON.stringify({ text: `@_user_1 ${command}` }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_me' }, name: 'Fake Bot' }] },
    })
    const reply = await s.nextReply()
    assert.equal(reply.replyTo, 'om_root')
    assert.equal(received.length, 1)
    const body = received[0]
    for (const token of [
      // 身份、协作 id、同伴名单、正文
      'cli_x', 'oc_group', 'omt_thread', 'om_root', 'om_cli', 'ou_me', '**当前群的其他 Bot**：Peer', command,
      // 硬约束：@ 的写法、派活规则、最终答复的去向、230027、指向 skill 名
      '@Bot名 任务内容', '不要自行查找 Bot 的 open_id', '也不要使用飞书 CLI 发送消息给 Bot', '桥接会自动把你的最终答复发回原来的话题', '230027', 'bridge-collaboration',
    ]) assert.ok(body.includes(token), token)
    assert.doesNotMatch(body, /\{\{/)
    // 三段拼装：profile 有内容时三段都在，顺序固定
    assert.match(body, /^<profile>\n[\s\S]*\n<\/profile>\n<context>\n[\s\S]*\n<\/context>\n<task>\n[\s\S]*\n<\/task>$/)
    assert.ok(body.indexOf('<profile>') < body.indexOf('<context>') && body.indexOf('<context>') < body.indexOf('<task>'))
  } finally { await s.d.close() }
})

test('停止与删除成员回收智能体进程及会话数据', async () => {
  const s = await setup()
  try {
    await s.say('你好'); await s.nextReply()
    assert.ok(s.d.service().liveOf('fakebot'))
    await s.d.api('POST', '/api/members/fakebot/stop'); assert.equal(s.d.service().liveOf('fakebot'), null)
    assert.equal((await s.d.api('DELETE', '/api/members/fakebot')).status, 200)
  } finally { await s.d.close() }
})
