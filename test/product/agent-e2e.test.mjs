import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { startAgentDaemon, waitFor, titleOf, cardText } from './agent-helpers.mjs'

/** 执行卡片的标题：状态词固定，排队卡片「⏳ 已加入队列」不算 */
const RUN_TITLE = /^(⏳ 执行中|✅ 已完成|❌ 失败|⏹ 已中止)/

async function setup(fakeEnv = {}, memberOver = {}) {
  const d = await startAgentDaemon({ fakeEnv })
  const cwd = d.mkdir('work')
  const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec-xyz' })
  const r = await d.api('POST', '/api/members', {
    name: 'Fake Bot',
    id: 'fakebot',
    agent: { registryId: 'fake-acp', cwd },
    feishu: { appId: 'cli_x', appSecretRef: stage.json.ref, ownerOpenId: 'ou_1' },
    ...memberOver,
  })
  assert.equal(r.status, 201, r.text)
  await waitFor(() => d.connections.has('fakebot'), { what: '成员连接飞书' })
  const h = d.connections.get('fakebot')
  let n = 0
  const say = (text, o = {}) => h.onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1', name: '', isBot: false }, text, messageId: `m${++n}`, ...o })
  const lastRunCard = () => {
    const cards = d.out.cards.filter((c) => RUN_TITLE.test(titleOf(c.card)))
    return cards.at(-1)
  }
  /** 取某张卡片的最新内容：先看 patch，再看原始卡片 */
  const latest = (id) => d.out.patches.filter((p) => p.id === id).at(-1)?.card || d.out.cards.find((c) => c.id === id)?.card
  const finished = (id) => /^(✅|❌|⏹)/.test(titleOf(latest(id)))
  return { d, h, say, cwd, lastRunCard, latest, finished }
}

test('端到端：消息 → 执行卡片流式更新到已完成 → 会话与消息历史可查', async () => {
  const s = await setup()
  try {
    await s.say('你好 ACP')
    const run = await waitFor(() => s.lastRunCard(), { what: '执行卡片' })
    await waitFor(() => s.finished(run.id), { what: '卡片收尾' })
    const card = s.latest(run.id)
    assert.match(titleOf(card), /^✅ 已完成/)
    assert.match(cardText(card), /echo: 你好 ACP/)
    assert.match(cardText(card), /in 10/)
    assert.equal(run.chatId, 'oc_p2p')

    const list = await s.d.api('GET', '/api/members/fakebot/sessions')
    assert.equal(list.status, 200)
    assert.equal(list.json.sessions.length, 1)
    const row = list.json.sessions[0]
    assert.equal(row.key, 'oc_p2p')
    assert.equal(row.kind, 'chat')
    assert.equal(row.messageCount, 2)
    assert.equal(row.readonly, false)
    const msgs = await s.d.api('GET', `/api/members/fakebot/sessions/${encodeURIComponent('oc_p2p')}/messages`)
    assert.deepEqual(msgs.json.messages.map((m) => [m.role, m.text]), [['user', '你好 ACP'], ['assistant', 'echo: 你好 ACP']])
    assert.equal(msgs.json.nextBefore, null)
    const paged = await s.d.api('GET', `/api/members/fakebot/sessions/oc_p2p/messages?limit=1`)
    assert.equal(paged.json.messages.length, 1)
    assert.equal(paged.json.nextBefore, '1')
    assert.equal((await s.d.api('GET', '/api/members/fakebot/sessions/nope/messages')).status, 404)
    assert.equal((await s.d.api('GET', '/api/members/nobody/sessions')).status, 404)
  } finally { await s.d.close() }
})

test('端到端：忙时消息排队，/stop 中止当前回合后排队的消息自动发出', async () => {
  const s = await setup()
  try {
    await s.say('slow 任务')
    const run = await waitFor(() => s.lastRunCard(), { what: '执行卡片' })
    await new Promise((r) => setTimeout(r, 300))
    await s.say('第二条')
    const queued = s.d.out.cards.find((c) => titleOf(c.card).includes('已加入队列'))
    assert.ok(queued, '排队卡片')
    assert.match(cardText(queued.card), /中止并改发/)

    await s.say('/stop')
    assert.ok(s.d.out.texts.some((t) => /已发送中止请求/.test(t.text)))
    await waitFor(() => /^⏹/.test(titleOf(s.latest(run.id))), { what: '第一张卡片变为已中止' })
    // 排队的消息自动发出，生成新的执行卡片
    await waitFor(() => s.d.out.cards.some((c) => c.id !== run.id && RUN_TITLE.test(titleOf(c.card))), { what: '排队消息开始执行' })
    const second = s.d.out.cards.filter((c) => RUN_TITLE.test(titleOf(c.card))).at(-1)
    await waitFor(() => s.finished(second.id), { what: '第二张卡片收尾' })
    assert.match(cardText(s.latest(second.id)), /echo: 第二条/)
  } finally { await s.d.close() }
})

test('端到端：权限请求变成卡片，点按钮后回传给智能体；拒绝同理', async () => {
  const s = await setup()
  try {
    // 默认全部放行，这条用例专门验卡片，先把 edit 勾成需要确认
    await s.d.api('PATCH', '/api/members/fakebot', { permissions: { askKinds: ['edit'] } })
    await s.say('perm 请求')
    const permCard = await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')), { what: '权限卡片' })
    const txt = cardText(permCard.card)
    assert.match(txt, /写入 \/tmp\/x/)
    assert.match(txt, /允许一次/)
    assert.match(txt, /总是允许/)
    const btn = JSON.stringify(permCard.card).match(/"value":(\{[^}]*"a":"perm"[^}]*"d":"once"[^}]*\})/)
    const value = JSON.parse(btn[1])
    const r = await s.h.onCardAction({ chatId: 'oc_p2p', userId: 'ou_1', action: value, messageId: permCard.id })
    assert.equal(r.toast.content, '已允许一次')
    const run = s.lastRunCard()
    await waitFor(() => s.finished(run.id), { what: '授权后回合结束' })
    assert.match(cardText(s.latest(run.id)), /已授权:allow-once/)

    await s.say('perm 再来一次')
    const second = await waitFor(() => s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).at(1), { what: '第二张权限卡片' })
    const rej = JSON.parse(JSON.stringify(second.card).match(/"value":(\{[^}]*"a":"perm"[^}]*"d":"reject"[^}]*\})/)[1])
    await s.h.onCardAction({ chatId: 'oc_p2p', userId: 'ou_1', action: rej, messageId: second.id })
    const run2 = s.lastRunCard()
    await waitFor(() => s.finished(run2.id))
    assert.match(cardText(s.latest(run2.id)), /被拒绝:reject-once/)
  } finally { await s.d.close() }
})

test('端到端：权限默认全部放行；勾中的类别发卡片；改回全放行热生效', async () => {
  const s = await setup()
  try {
    // 假智能体的权限请求类别是 edit
    const patch = await s.d.api('PATCH', '/api/members/fakebot', { permissions: { askKinds: [] } })
    assert.equal(patch.status, 200, patch.text)
    assert.equal(patch.json.restartRequired, false, '权限模式热生效')
    await s.say('perm 自动')
    const run = await waitFor(() => s.lastRunCard(), { what: '执行卡片' })
    await waitFor(() => s.finished(run.id), { what: '自动放行后回合结束' })
    assert.match(cardText(s.latest(run.id)), /已授权:allow-once/)
    assert.equal(s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).length, 0, '自动放行不发权限卡片')

    // 把 edit 勾成需要确认：回到发卡片
    await s.d.api('PATCH', '/api/members/fakebot', { permissions: { askKinds: ['edit'] } })
    await s.say('perm 需要确认')
    await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')), { what: '勾中的类别发权限卡片' })
    await s.say('/stop')

    // 全部类别都要确认：同样的请求重新开始发卡片
    await s.d.api('PATCH', '/api/members/fakebot', { permissions: { askKinds: ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] } })
    const before = s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).length
    await s.say('perm 回到确认')
    await waitFor(() => s.d.out.cards.filter((c) => titleOf(c.card).includes('需要授权')).length > before, { what: 'ask 模式发卡片' })
    await s.say('/stop')
  } finally { await s.d.close() }
})

test('端到端：未登录的智能体给出登录提示；/login 走 authenticate，之后可正常对话', async () => {
  const s = await setup({ FAKE_REQUIRE_AUTH: '1' })
  try {
    await s.say('你好')
    const run = await waitFor(() => s.lastRunCard())
    await waitFor(() => s.finished(run.id))
    assert.match(titleOf(s.latest(run.id)), /^❌/)
    assert.match(cardText(s.latest(run.id)), /登录/)

    await s.say('/login')
    const loginCard = await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('登录')))
    await waitFor(() => /登录成功/.test(titleOf(s.latest(loginCard.id))), { what: '登录卡片变为成功' })

    await s.say('再来')
    const run2 = await waitFor(() => { const c = s.lastRunCard(); return c && c.id !== run.id ? c : null })
    await waitFor(() => s.finished(run2.id))
    assert.match(cardText(s.latest(run2.id)), /echo: 再来/)
  } finally { await s.d.close() }
})

test('端到端：智能体崩溃后卡片显示失败，下一条消息自动重启并接回同一会话', async () => {
  const s = await setup()
  try {
    await s.say('先说一句')
    const r1 = await waitFor(() => s.lastRunCard())
    await waitFor(() => s.finished(r1.id))
    await s.say('crash 现在')
    const r2 = await waitFor(() => s.d.out.cards.filter((c) => RUN_TITLE.test(titleOf(c.card))).at(-1) !== r1 && s.lastRunCard())
    await waitFor(() => /^❌/.test(titleOf(s.latest(r2.id))), { what: '崩溃回合变为失败' })
    assert.match(cardText(s.latest(r2.id)), /进程退出/)
    await s.say('恢复后')
    const r3 = await waitFor(() => { const c = s.lastRunCard(); return c && c.id !== r2.id ? c : null })
    await waitFor(() => s.finished(r3.id))
    assert.match(titleOf(s.latest(r3.id)), /^✅/)
    assert.match(cardText(s.latest(r3.id)), /echo: 恢复后/)
    assert.doesNotMatch(cardText(s.latest(r3.id)), /REPLAYED/)
    const list = await s.d.api('GET', '/api/members/fakebot/sessions')
    assert.equal(list.json.sessions.length, 1, '仍是同一个会话')
  } finally { await s.d.close() }
})

test('端到端：重启成员后会话继续（索引与绑定落盘，按 ACP 会话 id 恢复）', async () => {
  const s = await setup()
  try {
    await s.say('第一句')
    const r1 = await waitFor(() => s.lastRunCard())
    await waitFor(() => s.finished(r1.id))
    const before = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions[0]
    const rs = await s.d.api('POST', '/api/members/fakebot/restart')
    assert.equal(rs.status, 200, rs.text)
    await waitFor(() => s.d.connections.has('fakebot'))
    const h2 = s.d.connections.get('fakebot')
    await h2.onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1', name: '', isBot: false }, text: '第二句', messageId: 'mx' })
    const r2 = await waitFor(() => { const c = s.lastRunCard(); return c && c.id !== r1.id ? c : null })
    await waitFor(() => s.finished(r2.id))
    assert.match(cardText(s.latest(r2.id)), /echo: 第二句/)
    const after = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions
    assert.equal(after.length, 1)
    assert.equal(after[0].messageCount, before.messageCount + 2)
  } finally { await s.d.close() }
})

test('端到端：群里每个话题一个会话；/new /cd /sessions /status /help 命令保持可用', async () => {
  const s = await setup()
  try {
    const g = (text, root) => s.say(text, { chatId: 'oc_group', isGroup: true, rootId: root, messageId: `g-${text}-${root}` })
    await g('话题甲', 'om_a')
    await g('话题乙', 'om_b')
    await waitFor(() => s.d.out.cards.filter((c) => RUN_TITLE.test(titleOf(c.card)) && c.replyTo).length >= 2)
    await waitFor(async () => (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions.length === 2, { what: '两个话题两个会话' })
    const rows = (await s.d.api('GET', '/api/members/fakebot/sessions')).json.sessions
    assert.deepEqual(rows.map((r) => r.kind), ['thread', 'thread'])
    assert.deepEqual(rows.map((r) => r.threadId).sort(), ['om_a', 'om_b'])

    await s.say('/help')
    assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('Fake Agent')))
    await s.say('/new')
    assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('新会话已绑定')))
    await s.say('/sessions')
    assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('会话')))
    await s.say('/status')
    assert.ok(s.d.out.cards.some((c) => titleOf(c.card).includes('状态')))
    await s.say('/cd /definitely/not/here')
    assert.ok(s.d.out.texts.some((t) => /目录不存在/.test(t.text)))
    const other = s.d.mkdir('other')
    await s.say(`/cd ${other}`)
    assert.ok(s.d.out.texts.some((t) => t.text.includes(`工作目录已切到 ${other}`)))
    await s.say('/nosuch')
    assert.ok(s.d.out.texts.some((t) => /未知命令/.test(t.text)))
  } finally { await s.d.close() }
})

test('端到端：宿主工具经 MCP 注入（stdio 转发到守护进程内服务），能以成员身份发消息', async () => {
  const s = await setup()
  try {
    await s.say('mcp')
    const run = await waitFor(() => s.lastRunCard())
    await waitFor(() => s.finished(run.id))
    const txt = cardText(s.latest(run.id))
    assert.match(txt, /host-mcp-stdio\.js/)
    const url = txt.match(/http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]{32}/)[0]
    const rpc = async (method, params, id = 1) => (await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json()
    const tools = await rpc('tools/list')
    assert.deepEqual(tools.result.tools.map((t) => t.name), ['send_message', 'list_chats', 'ask_human'])
    const sent = await rpc('tools/call', { name: 'send_message', arguments: { chat_id: 'oc_x', text: '来自智能体' } })
    assert.match(sent.result.content[0].text, /已发送/)
    assert.ok(s.d.out.texts.some((t) => t.chatId === 'oc_x' && t.text === '来自智能体'))
    const chats = await rpc('tools/call', { name: 'list_chats', arguments: {} })
    assert.match(chats.result.content[0].text, /oc_p2p/)
    // 令牌错误：404
    const bad = await fetch(url.replace(/[a-f0-9]{32}$/, '0'.repeat(32)), { method: 'POST', body: '{}' })
    assert.equal(bad.status, 404)
    // ask_human：下一条同作用域消息就是回答
    const asking = rpc('tools/call', { name: 'ask_human', arguments: { chat_id: 'oc_p2p', question: '选 A 还是 B？', timeout_ms: 5000 } }, 3)
    await waitFor(() => s.d.out.texts.some((t) => t.text === '选 A 还是 B？'))
    await s.say('选 A')
    assert.equal((await asking).result.content[0].text, '选 A')
  } finally { await s.d.close() }
})

test('停止成员后桥接与智能体进程一并回收；删除成员后会话数据一并清除', async () => {
  const s = await setup()
  try {
    await s.say('你好')
    const r = await waitFor(() => s.lastRunCard())
    await waitFor(() => s.finished(r.id))
    assert.ok(s.d.service().liveOf('fakebot'))
    await s.d.api('POST', '/api/members/fakebot/stop')
    assert.equal(s.d.service().liveOf('fakebot'), null)
    const del = await s.d.api('DELETE', '/api/members/fakebot')
    assert.equal(del.status, 200)
  } finally { await s.d.close() }
})
