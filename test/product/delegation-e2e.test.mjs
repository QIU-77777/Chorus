import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentDaemon, waitFor } from './agent-helpers.mjs'

async function createMember(d, id, appId, name, options = {}) {
  const { bots, ...rest } = options
  const cwd = d.mkdir(`work-${id}`)
  const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: `secret-${id}` })
  const res = await d.api('POST', '/api/members', {
    name,
    id,
    environment: { name: `${name} 环境`, dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'fake-acp' }, permissions: { kinds: {} }, mcpServers: [] },
    ...rest,
    feishu: { appId, appSecretRef: stage.json.ref, ownerOpenId: 'ou_owner', ...(bots ? { bots } : {}) },
  })
  assert.equal(res.status, 201, res.text)
  await waitFor(() => d.connections.has(id), { what: `${name} 连接飞书` })
}

function botMessage(over = {}) {
  return {
    messageId: 'om_delegation_1',
    text: '@Lil_O 请实现一个 Markdown 标题提取 CLI',
    isGroup: true,
    isBot: true,
    mentionedMe: true,
    chatId: 'oc_group',
    chatName: '测试群',
    rootId: 'om_root',
    threadId: 'omt_thread',
    key: 'root:om_root',
    sender: { id: 'ou_k', name: 'Lil_K', isBot: true },
    senderMemberId: 'lil-k',
    facts: { isGroup: true, who: 'Lil_K', where: '测试群', scope: '话题内', appKind: 'bot' },
    ...over,
  }
}

test('真实 Bridge：子 Bot 主动 @ 主 Bot 时走群回传，不重复内部唤醒', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d, 'lil-k', 'cli_test_k', 'Lil_K')
    await createMember(d, 'lil-o', 'cli_test_o', 'Lil_O')
    await d.connections.get('lil-o').onMessage(botMessage())
    const service = d.daemon.ctx.modules.delegation.service
    const task = await waitFor(async () => (await service.store.listTasks())[0], { what: '创建委托任务' })
    const childReply = await waitFor(() => d.out.texts.find((item) => item.final && item.text.includes('【委托任务】')), { what: '子任务群内回复' })
    await d.connections.get('lil-k').onMessage(botMessage({
      messageId: childReply.id,
      text: `${childReply.text}\n@Lil_K 请查收`,
      sender: { id: 'ou_o', name: 'Lil_O', isBot: true },
      senderMemberId: 'lil-o',
    }))
    await waitFor(async () => (await service.getTask(task.id))?.returnState === 'acknowledged', { what: '群回传确认' })
    await sleepFor(100)
    const finished = await service.getTask(task.id)
    assert.equal(finished.acknowledgedVia, 'group')
    assert.equal(d.out.texts.some((item) => item.final && item.text.includes('【委托任务结果】')), false)
  } finally {
    await d.close()
  }
})

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('接力上限达到后不再创建委托', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d, 'lil-k', 'cli_test_k', 'Lil_K')
    await createMember(d, 'lil-o', 'cli_test_o', 'Lil_O', { bots: { maxChain: 1 } })
    await d.connections.get('lil-o').onMessage(botMessage({ chainCount: 1 }))
    await waitFor(() => d.out.texts.some((item) => item.text.includes('连续协作上限')), { what: '接力上限说明' })
    assert.equal((await d.daemon.ctx.modules.delegation.service.store.listTasks()).length, 0)
  } finally {
    await d.close()
  }
})

test('内部委托排队时不刷表情、不发队列卡', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d, 'lil-k', 'cli_test_k', 'Lil_K')
    await createMember(d, 'lil-o', 'cli_test_o', 'Lil_O')
    const child = d.connections.get('lil-o')
    await child.onMessage(botMessage({ messageId: 'om_slow', text: 'slow', isBot: false, senderMemberId: null, sender: { id: 'ou_user', name: '用户', isBot: false } }))
    const bridge = d.daemon.ctx.modules.agent.service.liveOf('lil-o').bridge
    await waitFor(() => bridge.runs.size > 0, { what: '子 Bot 开始执行' })
    await child.onMessage(botMessage())
    await sleepFor(100)
    assert.equal(d.out.cards.some((item) => JSON.stringify(item.card).includes('已加入队列')), false)
    assert.equal(d.out.reactions.some((item) => item.messageId === 'om_delegation_1'), false)
  } finally {
    await d.close()
  }
})

test('真实 Bridge：Bot @ 创建委托，子任务完成后自动唤醒主 Bot', async () => {
  const d = await startAgentDaemon()
  try {
    await createMember(d, 'lil-k', 'cli_test_k', 'Lil_K')
    await createMember(d, 'lil-o', 'cli_test_o', 'Lil_O')
    const child = d.connections.get('lil-o')
    await child.onMessage(botMessage())

    const service = d.daemon.ctx.modules.delegation.service
    const task = await waitFor(async () => (await service.store.listTasks())[0], { what: '创建委托任务' })
    await waitFor(async () => (await service.getTask(task.id))?.executionState === 'completed', { what: '子任务完成' })
    const childBridge = d.daemon.ctx.modules.agent.service.liveOf('lil-o').bridge
    await waitFor(() => !childBridge.delegationClaims.has(task.id), { what: '委托运行收尾后释放活跃声明' })
    await waitFor(() => d.out.texts.some((item) => item.final && item.text.includes('【委托任务】')), { what: '子任务群内回复' })
    await waitFor(() => d.out.texts.some((item) => item.final && item.text.includes('【委托任务结果】')), { what: '主 Bot 被内部唤醒' })
    const finished = await service.getTask(task.id)
    assert.equal(finished.returnState, 'acknowledged')
    assert.equal(finished.acknowledgedVia, 'internal')
    assert.equal(finished.fromMemberId, 'lil-k')
    assert.equal(finished.toMemberId, 'lil-o')
    assert.equal(finished.returnTo, 'lil-k')
  } finally {
    await d.close()
  }
})
