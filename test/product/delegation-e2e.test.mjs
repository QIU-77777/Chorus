import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentDaemon, waitFor } from './agent-helpers.mjs'

async function createMember(d, id, appId, name) {
  const cwd = d.mkdir(`work-${id}`)
  const stage = await d.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: `secret-${id}` })
  const res = await d.api('POST', '/api/members', {
    name,
    id,
    environment: { name: `${name} 环境`, dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'fake-acp' }, permissions: { kinds: {} }, mcpServers: [] },
    feishu: { appId, appSecretRef: stage.json.ref, ownerOpenId: 'ou_owner' },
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
