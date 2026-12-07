/** 待处理、批准作答、中止与成员活动摘要（规格 §8、§10.5、§10.6、§11、§15） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentDaemon, waitFor, titleOf, cardText } from './agent-helpers.mjs'

async function setup(memberOver = {}) {
  const d = await startAgentDaemon()
  const cwd = d.mkdir('work')
  const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec-xyz' })
  const r = await d.api('POST', '/api/members', {
    name: 'Fake Bot',
    id: 'fakebot',
    environment: { name: 'Fake 环境', dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'fake-acp', model: null, thoughtLevel: null, role: '', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
    feishu: { appId: 'cli_x', appSecretRef: stage.json.ref, ownerOpenId: 'ou_1' },
    ...memberOver,
  })
  assert.equal(r.status, 201, r.text)
  await waitFor(() => d.connections.has('fakebot'), { what: '成员连接飞书' })
  const h = d.connections.get('fakebot')
  let n = 0
  const say = (text, o = {}) =>
    h.onMessage({ chatId: 'oc_p2p', isGroup: false, sender: { id: 'ou_1', name: '张三', isBot: false }, text, messageId: `m${++n}`, ...o })
  const replies = () => d.out.texts.filter((x) => x.final)
  const nextReply = (after = null) => waitFor(() => { const c = replies().at(-1); return c && c.id !== after?.id ? c : null }, { what: '最终文字答复' })
  const inbox = (predicate = () => true) => waitFor(async () => {
    const res = await d.api('GET', '/api/inbox')
    return res.status === 200 && predicate(res.json) ? res.json : null
  }, { what: '待办快照' })
  const runs = async () => (await d.api('GET', '/api/members/fakebot/runs')).json
  return { d, h, say, cwd, replies, nextReply, inbox, runs, live: () => d.service().liveOf('fakebot') }
}

test('运行记录：一次运行写成一条，结果、触发者、token 与事件时间线都查得到', async () => {
  const s = await setup()
  try {
    await s.say('你好')
    await s.nextReply()

    const list = await s.d.api('GET', '/api/members/fakebot/runs')
    assert.equal(list.status, 200)
    assert.equal(list.json.runs.length, 1)
    assert.equal(list.json.nextCursor, null)
    const run = list.json.runs[0]
    assert.match(run.runId, /^r_[0-9a-f]{6}$/)
    assert.equal(run.memberId, 'fakebot')
    assert.equal(run.sessionKey, 'oc_p2p')
    assert.equal(run.chatId, 'oc_p2p')
    assert.deepEqual(run.trigger, { type: 'user', name: '张三', openId: 'ou_1' })
    assert.equal(run.outcome, 'delivered')
    assert.equal(run.outcomeDetail, null)
    assert.deepEqual(run.tokens, { input: 10, output: 5, cacheRead: 0 })
    assert.equal(run.steps, 1)
    assert.deepEqual(run.delivery.uncertain, false)
    assert.equal(run.delivery.segments, 1)
    assert.ok(run.delivery.confirmedAt)
    assert.ok(run.endedAt >= run.startedAt)

    const detail = await s.d.api('GET', `/api/members/fakebot/runs/${run.runId}`)
    assert.equal(detail.status, 200)
    assert.deepEqual(detail.json.run, run)
    const events = detail.json.events
    assert.ok(events.length >= 2, JSON.stringify(events))
    assert.ok(events.every((e) => typeof e.at === 'string' && typeof e.type === 'string'))
    assert.match(JSON.stringify(events), /echo: 你好/)
    assert.equal(events.at(-1).type, 'text')

    assert.equal((await s.d.api('GET', '/api/members/fakebot/runs/r_nope')).status, 404)
    assert.equal((await s.d.api('GET', '/api/members/nobody/runs')).status, 404)

    // 会话详情按时间线展示；这个假智能体没有把事件写进历史消息，正文至少要在
    const msgs = await s.d.api('GET', '/api/members/fakebot/sessions/oc_p2p/messages')
    assert.deepEqual(msgs.json.messages.map((m) => m.role), ['user', 'assistant'])

    // 用量：按天汇总，今天的数字与运行记录一致
    const usage = await s.d.api('GET', '/api/members/fakebot/usage?days=3')
    assert.equal(usage.status, 200)
    assert.equal(usage.json.days.length, 3)
    const today = usage.json.days.at(-1)
    assert.equal(today.runs, 1)
    assert.deepEqual(today.tokens, { input: 10, output: 5, cacheRead: 0 })
    assert.deepEqual(today.outcomes, { delivered: 1 })
    assert.equal(usage.json.days[0].runs, 0)
  } finally {
    await s.d.close()
  }
})

test('中止：管理页中止正在跑的任务，活动摘要与运行结果跟着变', async () => {
  const s = await setup()
  try {
    await s.say('slow 任务')
    const running = await waitFor(async () => (await s.runs()).runs.find((r) => !r.outcome), { what: '运行中的记录' })

    // 活动摘要：正在跑 1 次，还没结束的运行不算 lastRun
    let member = await s.d.api('GET', '/api/members/fakebot')
    assert.equal(member.json.activeRuns, 1)
    assert.equal(member.json.queuedRuns, 0)
    assert.equal(member.json.pendingApprovals, 0)
    assert.equal(member.json.lastRun, null)

    // 再加一条：进队列，不另起一次运行
    await s.say('第二条')
    await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('已加入队列')), { what: '排队卡片' })
    member = await s.d.api('GET', '/api/members/fakebot')
    assert.equal(member.json.queuedRuns, 1)

    const cancel = await s.d.api('POST', `/api/members/fakebot/runs/${running.runId}/cancel`, {})
    assert.equal(cancel.status, 200)
    assert.deepEqual(cancel.json, { ok: true, cancelled: true })
    await waitFor(() => s.replies().some((x) => x.text.startsWith('执行已中止。')), { what: '中止答复' })

    const finished = await waitFor(async () => (await s.runs()).runs.find((r) => r.runId === running.runId && r.outcome), { what: '运行终态' })
    assert.equal(finished.outcome, 'cancelled')

    // 已经结束的运行再中止一次：409
    const again = await s.d.api('POST', `/api/members/fakebot/runs/${running.runId}/cancel`, {})
    assert.equal(again.status, 409)
    assert.equal(again.json.error, 'run_not_active')
    assert.equal((await s.d.api('POST', '/api/members/fakebot/runs/r_nope/cancel', {})).status, 404)

    member = await s.d.api('GET', '/api/members/fakebot')
    assert.equal(member.json.activeRuns, 0)
    assert.deepEqual(member.json.lastRun.outcome, 'cancelled')
  } finally {
    await s.d.close()
  }
})

test('批准：管理页作答一次，卡片改成「已在管理页处理」，第二个请求 409', async () => {
  const s = await setup()
  try {
    const profile = (await s.d.api('GET', '/api/members/fakebot/profile')).json
    const saved = await s.d.api('PUT', '/api/members/fakebot/profile', { profile: { ...profile.profile, permissions: { kinds: { edit: 'ask' } } } })
    assert.equal(saved.status, 200, saved.text)
    await s.say('perm 请求')
    const card = await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')), { what: '权限卡片' })

    const pending = await s.inbox((j) => j.counts.approval === 1)
    const item = pending.items.find((i) => i.type === 'approval')
    assert.equal(item.memberId, 'fakebot')
    assert.equal(item.memberName, 'Fake Bot')
    assert.equal(item.chatId, 'oc_p2p')
    assert.equal(item.title, '写入 /tmp/x')
    assert.equal(item.toolKind, 'edit')
    assert.equal(typeof item.requestId, 'string')
    assert.equal(item.id, `approval:${item.requestId}`)

    // 成员视图里也看得到有一条在等批准
    const member = await s.d.api('GET', '/api/members/fakebot')
    assert.equal(member.json.pendingApprovals, 1)

    const allow = await s.d.api('POST', `/api/inbox/approvals/${encodeURIComponent(item.requestId)}`, { decision: 'allow' })
    assert.equal(allow.status, 200)
    assert.deepEqual(allow.json, { handled: true })
    const firstReply = await s.nextReply()
    assert.match(firstReply.text, /已授权:allow-once/)

    // 飞书卡片被改成「已在管理页处理」，原来那条没有被重发
    const patched = await waitFor(() => s.d.out.patches.find((p) => p.id === card.id && titleOf(p.card).includes('已在管理页处理')))
    assert.match(cardText(patched.card), /允许一次/)

    // 同一个 requestId 的第二个请求必得 409，且不会再回传智能体
    const again = await s.d.api('POST', `/api/inbox/approvals/${encodeURIComponent(item.requestId)}`, { decision: 'allow' })
    assert.equal(again.status, 409)
    assert.equal(again.json.error, 'approval_gone')
    assert.equal(s.replies().filter((x) => /已授权/.test(x.text)).length, 1)

    // 会话结束后待办清空
    await s.inbox((j) => j.counts.approval === 0)

    // 拒绝同理：卡片上点「拒绝」以外的第二个答案同样不会执行
    await s.say('perm 再来一次')
    const second = await s.inbox((j) => j.counts.approval === 1)
    const secondItem = second.items.find((i) => i.type === 'approval')
    const deny = await s.d.api('POST', `/api/inbox/approvals/${encodeURIComponent(secondItem.requestId)}`, { decision: 'deny' })
    assert.deepEqual(deny.json, { handled: true })
    assert.match((await s.nextReply(firstReply)).text, /被拒绝:reject-once/)

    assert.equal((await s.d.api('POST', '/api/inbox/approvals/perm-nope', { decision: 'allow' })).status, 409)
    assert.equal((await s.d.api('POST', `/api/inbox/approvals/${encodeURIComponent(secondItem.requestId)}`, { decision: 'maybe' })).status, 400)
  } finally {
    await s.d.close()
  }
})

test('待办：送达不明与接力上限两类「已读」后清空', async () => {
  const s = await setup()
  try {
    const live = s.live()
    // 送达不明：真实流程里由交付超时或接口拒绝产生，这里直接把这种记录放进运行态
    live.store.saveDelivery({
      taskId: 'task-unknown',
      ownerId: null,
      memberId: 'fakebot',
      messageId: null,
      chatId: 'oc_p2p',
      replyTo: null,
      key: 'oc_p2p',
      phase: 'pending',
      startedAt: Date.now(),
      pieces: [{ text: '第二段答复', uuid: 'u1', attemptedAt: Date.now() - 2 * 60 * 60_000, unknown: true, error: '请求超时' }],
    })
    // 被接力上限拦下：由接力判定写一行记录，没有生命周期
    const runId = live.bridge.runLog.append({
      outcome: 'chain_stopped',
      chatId: 'oc_p2p',
      outcomeDetail: '连续 5 次由 Bot 触发',
      trigger: { type: 'bot', name: '小L', appId: 'cli_b' },
    })

    const inbox = await s.inbox((j) => j.counts.uncertain === 1 && j.counts.chain === 1)
    const uncertainItem = inbox.items.find((i) => i.type === 'uncertain')
    assert.equal(uncertainItem.title, '答复第 1 段的发送结果不明')
    assert.equal(uncertainItem.taskId, 'task-unknown')
    assert.equal(uncertainItem.id, 'uncertain:fakebot:task-unknown')
    const chainItem = inbox.items.find((i) => i.type === 'chain')
    assert.equal(chainItem.runId, runId)
    assert.equal(chainItem.id, `chain:fakebot:${runId}`)

    const ackFirst = await s.d.api('POST', '/api/inbox/ack', { itemId: uncertainItem.id })
    assert.equal(ackFirst.status, 200)
    assert.deepEqual(ackFirst.json, { ok: true })
    assert.ok(live.store.data.deliveries['task-unknown'].acknowledgedAt)
    // 再点一次不报错，也不重复写
    const stamp = live.store.data.deliveries['task-unknown'].acknowledgedAt
    assert.equal((await s.d.api('POST', '/api/inbox/ack', { itemId: uncertainItem.id })).status, 200)
    assert.equal(live.store.data.deliveries['task-unknown'].acknowledgedAt, stamp)

    assert.equal((await s.d.api('POST', '/api/inbox/ack', { itemId: chainItem.id })).status, 200)
    assert.ok(live.bridge.runLog.get(runId).acknowledgedAt)

    const after = await s.inbox((j) => j.counts.uncertain === 0 && j.counts.chain === 0)
    assert.deepEqual(after.counts, { approval: 0, attention: 0, uncertain: 0, chain: 0 })

    assert.equal((await s.d.api('POST', '/api/inbox/ack', { itemId: 'uncertain:nobody:task' })).status, 404)
    assert.equal((await s.d.api('POST', '/api/inbox/ack', {})).status, 400)
  } finally {
    await s.d.close()
  }
})

test('需要处理：成员状态落在需配置时进待办，并给出修复去处', async () => {
  const s = await setup()
  try {
    // 还没选本地智能体的成员：停下来就是「需配置」，不需要真的启动它
    const idle = await s.d.api('POST', '/api/members', {
      name: '闲置 Bot',
      id: 'idlebot',
      environment: { name: '闲置环境', dirs: [{ path: s.cwd, primary: true }] },
      profile: { agent: { registryId: 'unmapped', model: null, thoughtLevel: null, role: '', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
      feishu: { appId: 'cli_y', appSecretRef: 'secret://idlebot/feishu.appSecret', ownerOpenId: 'ou_1' },
      start: false,
    })
    assert.equal(idle.status, 201, idle.text)

    const inbox = await s.inbox((j) => j.counts.attention === 1)
    const item = inbox.items.find((i) => i.type === 'attention')
    assert.equal(item.id, 'attention:idlebot')
    assert.equal(item.memberId, 'idlebot')
    assert.equal(item.memberName, '闲置 Bot')
    assert.equal(item.title, '需要配置')
    assert.equal(item.fix, 'profile')
  } finally {
    await s.d.close()
  }
})

test('批准与需要处理都可以「已读」，已读不会代替批准或拒绝', async () => {
  const s = await setup()
  try {
    const idle = await s.d.api('POST', '/api/members', {
      name: '闲置 Bot', id: 'idlebot',
      environment: { name: '闲置环境', dirs: [{ path: s.cwd, primary: true }] },
      profile: { agent: { registryId: 'unmapped', model: null, thoughtLevel: null, role: '', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
      feishu: { appId: 'cli_y', appSecretRef: 'secret://idlebot/feishu.appSecret', ownerOpenId: 'ou_1' }, start: false,
    })
    assert.equal(idle.status, 201, idle.text)
    const profile = (await s.d.api('GET', '/api/members/fakebot/profile')).json
    const saved = await s.d.api('PUT', '/api/members/fakebot/profile', { profile: { ...profile.profile, permissions: { kinds: { edit: 'ask' } } } })
    assert.equal(saved.status, 200, saved.text)
    await s.say('perm 请求')
    await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')))
    const inbox = await s.inbox((j) => j.counts.approval === 1 && j.counts.attention === 1)
    const approval = inbox.items.find((i) => i.type === 'approval')
    const attention = inbox.items.find((i) => i.type === 'attention')
    const approvalAck = await s.d.api('POST', '/api/inbox/ack', { itemId: approval.id })
    assert.equal(approvalAck.status, 200, approvalAck.text)
    const attentionAck = await s.d.api('POST', '/api/inbox/ack', { itemId: attention.id })
    assert.equal(attentionAck.status, 200, attentionAck.text)
    const after = await s.inbox((j) => j.counts.approval === 0 && j.counts.attention === 0)
    assert.deepEqual(after.counts, { approval: 0, attention: 0, uncertain: 0, chain: 0 })
    assert.ok(!s.replies().some((r) => /已授权|被拒绝/.test(r.text)), '已读不能代替权限决定')
  } finally { await s.d.close() }
})

test('例行任务已删除时，跳过记录仍可已读，但不提供无效的去处理入口', async () => {
  const s = await setup()
  try {
    const service = s.d.service()
    await service.routines.save('fakebot', { id: 'audit', name: '上线验证', enabled: false, schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai' }, instruction: '检查', delivery: { kind: 'dm' } })
    service.runsOf('fakebot').append({ routineId: 'audit', routineName: '上线验证', outcome: 'skipped', skippedReason: '错过时间点', trigger: { type: 'schedule', name: '例行任务' }, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() })
    await service.routines.remove('fakebot', 'audit')
    const inbox = await s.inbox((j) => j.counts.attention === 1)
    const item = inbox.items.find((i) => i.type === 'attention')
    assert.equal(item.fix, null)
    assert.match(item.detail, /例行任务已删除/)
    assert.equal((await s.d.api('POST', '/api/inbox/ack', { itemId: item.id })).status, 200)
    const after = await s.inbox((j) => j.counts.attention === 0)
    assert.equal(after.counts.attention, 0)
  } finally { await s.d.close() }
})

test('待办页：批准排在需要处理、送达不明、接力上限之前', async () => {
  const s = await setup()
  try {
    const live = s.live()
    live.store.saveDelivery({
      taskId: 'task-unknown',
      ownerId: null,
      memberId: 'fakebot',
      messageId: null,
      chatId: 'oc_p2p',
      replyTo: null,
      key: 'oc_p2p',
      phase: 'pending',
      startedAt: Date.now(),
      pieces: [{ text: '答复', uuid: 'u1', attemptedAt: Date.now() - 2 * 60 * 60_000, unknown: true }],
    })
    live.bridge.runLog.append({ outcome: 'chain_stopped', chatId: 'oc_p2p' })
    await s.d.api('POST', '/api/members', {
      name: '闲置 Bot', id: 'idlebot',
      environment: { name: '闲置环境', dirs: [{ path: s.cwd, primary: true }] },
      profile: { agent: { registryId: 'unmapped', model: null, thoughtLevel: null, role: '', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
      feishu: { appId: 'cli_y', appSecretRef: 'secret://idlebot/feishu.appSecret', ownerOpenId: 'ou_1' }, start: false,
    })
    const profile = (await s.d.api('GET', '/api/members/fakebot/profile')).json
    const saved = await s.d.api('PUT', '/api/members/fakebot/profile', { profile: { ...profile.profile, permissions: { kinds: { edit: 'ask' } } } })
    assert.equal(saved.status, 200, saved.text)
    await s.say('perm 请求')
    await waitFor(() => s.d.out.cards.find((c) => titleOf(c.card).includes('需要授权')))

    const inbox = await s.inbox((j) => j.counts.approval === 1)
    assert.deepEqual(inbox.items.map((i) => i.type), ['approval', 'attention', 'uncertain', 'chain'])
    assert.deepEqual(inbox.counts, { approval: 1, attention: 1, uncertain: 1, chain: 1 })
  } finally {
    await s.d.close()
  }
})
