import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegationStore } from '../../src/delegation/store.js'
import { DelegationManager } from '../../src/delegation/manager.js'
import { createDaemon } from '../../src/daemon/index.js'
import { createPlatform } from '../../src/platform/index.js'
import { tempHome, memorySecrets } from './helpers.mjs'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(5)
  }
  throw new Error('等待条件超时')
}

async function fixture(t, { returnWindowMs = 20, retryMs = 5, ...managerOptions } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chorus-delegation-'))
  const store = new DelegationStore({ file: join(dir, 'delegations.json') })
  await store.start()
  const lives = new Map()
  const manager = new DelegationManager({
    store,
    getLive: (id) => lives.get(id) || null,
    now: () => Date.now(),
    returnWindowMs,
    retryMs,
    logger: silent,
    ...managerOptions,
  })
  await manager.start()
  t.after(async () => {
    await manager.stop()
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, store, manager, lives }
}

function sourceMsg(over = {}) {
  return {
    messageId: 'om_delegate_1',
    text: '请实现一个功能',
    isGroup: true,
    isBot: true,
    mentionedMe: true,
    chatId: 'oc_group',
    chatName: '测试群',
    rootId: 'om_root',
    threadId: 'omt_thread',
    key: 'root:om_root',
    sender: { id: 'ou_parent', name: 'Lil_K', isBot: true },
    senderMemberId: 'lil-k',
    ...over,
  }
}

const ctxOf = (msg) => ({ key: msg.key, chatId: msg.chatId, replyTo: msg.rootId })

function fakeBridge(manager, memberId, calls, { onRun } = {}) {
  return {
    memberId,
    async runPrompt(msg, ctx) {
      calls.push({ memberId, msg, ctx })
      if (msg.delegationTaskId) await manager.onTaskStarted({ taskId: msg.delegationTaskId, memberId })
      if (msg.delegationReturnId) await manager.acknowledgeReturn({ taskId: msg.delegationReturnId, memberId, via: 'internal' })
      await onRun?.(msg, ctx)
      return 'accepted'
    },
    hasDelegationTask() { return false },
  }
}

test('同一委托消息只创建一个任务，并派发给被 @ 的成员', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const calls = []
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', calls) })
  const msg = sourceMsg()
  const first = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  const second = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  assert.equal(first.kind, 'delegation')
  assert.equal(second.kind, 'delegation')
  assert.equal(first.task.id, second.task.id)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].msg.delegationTaskId, first.task.id)
  assert.equal(calls[0].msg.messageId, null)
  const saved = await store.getTask(first.task.id)
  assert.equal(saved.fromMemberId, 'lil-k')
  assert.equal(saved.toMemberId, 'lil-o')
  assert.equal(saved.returnTo, 'lil-k')
})

test('子任务完成后没有群 mention，桥接在窗口超时后内部唤醒主代理', async (t) => {
  const { manager, lives } = await fixture(t)
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', fakeBridge(manager, 'lil-o', childCalls))
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '功能已完成', runId: 'run_1', messageIds: ['om_result_1'] })
  await sleep(40)
  assert.equal(parentCalls.length, 1)
  assert.match(parentCalls[0].msg.text, /功能已完成/)
  assert.match(parentCalls[0].msg.text, /桥接层自动回传/)
  assert.equal(parentCalls[0].msg.delegationReturnId, task.id)
  assert.equal((await manager.getTask(task.id)).returnState, 'acknowledged')
})

test('mention 先于完成报告到达时，群回传认领后不再内部唤醒', async (t) => {
  const { manager, lives } = await fixture(t)
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', fakeBridge(manager, 'lil-o', childCalls))
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onMentionEvent({ messageId: 'om_result_early', fromMemberId: 'lil-o', toMemberId: 'lil-k', chatId: 'oc_group', threadId: 'omt_thread' })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_early'] })
  await sleep(40)
  assert.equal(parentCalls.length, 0)
  assert.equal((await manager.getTask(task.id)).returnState, 'group_pending')
})

test('mention 报告延迟时先按普通消息处理，不创建反向委托', async (t) => {
  const { manager, lives } = await fixture(t, { returnWindowMs: 10 })
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', childCalls) })
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  const result = await manager.onBotMessage({ memberId: 'lil-k', msg: sourceMsg({ messageId: 'om_result_delayed', text: '@Lil_K 完成', senderMemberId: 'lil-o' }), ctx: ctxOf(sourceMsg()) })
  assert.equal(result.kind, 'none')
  assert.equal((await manager.store.listTasks()).length, 1)
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_delayed'] })
  assert.equal((await manager.getTask(task.id)).returnState, 'group_pending')
})

test('完成报告和 mention 重复到达时，主代理最多被唤醒一次', async (t) => {
  const { manager, lives } = await fixture(t)
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', fakeBridge(manager, 'lil-o', childCalls))
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_1'] })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_1'] })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_1'] })
  await sleep(40)
  assert.equal(parentCalls.length, 1)
})

test('内部回传先认领后，迟到 mention 不会再次唤醒主代理', async (t) => {
  const { manager, lives } = await fixture(t)
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', childCalls) })
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_late'] })
  await sleep(40)
  const result = await manager.onBotMessage({ memberId: 'lil-k', msg: sourceMsg({ messageId: 'om_result_late', text: '@Lil_K 完成', senderMemberId: 'lil-o' }), ctx: ctxOf(sourceMsg()) })
  assert.equal(result.kind, 'return_duplicate')
  assert.equal(parentCalls.length, 1)
})

test('任务板重启后保留委托终态和回传状态', async (t) => {
  const { manager, lives, dir } = await fixture(t)
  const childCalls = []
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', childCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', runId: 'run_1', messageIds: ['om_result_1'] })
  await manager.stop()
  const reopened = new DelegationStore({ file: join(dir, 'delegations.json') })
  await reopened.start()
  const saved = await reopened.getTask(task.id)
  assert.equal(saved.executionState, 'completed')
  assert.equal(saved.returnState, 'pending')
  assert.deepEqual(saved.returnMessageIds, ['om_result_1'])
})

test('同一线程委托超过预算时拒绝新任务', async (t) => {
  const { manager, lives } = await fixture(t, { maxDelegationsPerWindow: 2, delegationWindowMs: 600000 })
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []) })
  for (const messageId of ['om_budget_1', 'om_budget_2']) {
    const msg = sourceMsg({ messageId })
    assert.equal((await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })).kind, 'delegation')
  }
  const msg = sourceMsg({ messageId: 'om_budget_3' })
  const result = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  assert.equal(result.kind, 'blocked')
  assert.equal(result.reason, 'delegation_budget')
  assert.equal((await manager.store.listTasks()).length, 2)
})

test('同一任务后续分片按普通消息处理，不被重复回传吞掉', async (t) => {
  const { manager, lives } = await fixture(t)
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '第一段\n第二段', runId: 'run_1', messageIds: ['om_piece_1', 'om_piece_2'] })
  const first = await manager.onBotMessage({ memberId: 'lil-k', msg: sourceMsg({ messageId: 'om_piece_1', senderMemberId: 'lil-o' }), ctx: ctxOf(sourceMsg()) })
  const second = await manager.onBotMessage({ memberId: 'lil-k', msg: sourceMsg({ messageId: 'om_piece_2', senderMemberId: 'lil-o' }), ctx: ctxOf(sourceMsg()) })
  assert.equal(first.kind, 'return')
  assert.equal(second.kind, 'none')
})

test('任务板清理过期终态、无引用 mention 并限制条数', async (t) => {
  const { store } = await fixture(t)
  const now = Date.now()
  await store.mutate((draft) => {
    draft.tasks.old = { id: 'old', executionState: 'completed', returnState: 'acknowledged', completedAt: now - 8 * 86400000, returnMessageIds: ['om_old'] }
    draft.tasks.active = { id: 'active', executionState: 'running', returnState: 'pending', createdAt: now, returnMessageIds: ['om_active'] }
    draft.mentions.om_old = { messageId: 'om_old', at: now - 8 * 86400000 }
    draft.mentions.om_active = { messageId: 'om_active', at: now }
    return { type: 'test.seed' }
  })
  await store.cleanup({ now, retentionMs: 7 * 86400000, maxTasks: 100, maxMentions: 100 })
  assert.equal(await store.getTask('old'), null)
  assert.ok(await store.getTask('active'))
  assert.equal(store.data.mentions.om_old, undefined)
  assert.ok(store.data.mentions.om_active)
})

test('任务板按条数上限清理终态任务和 mention', async (t) => {
  const { store } = await fixture(t)
  const now = Date.now()
  await store.mutate((draft) => {
    draft.tasks.active = { id: 'active', executionState: 'running', returnState: 'pending', createdAt: now, returnMessageIds: [] }
    draft.tasks.old = { id: 'old', executionState: 'completed', returnState: 'acknowledged', createdAt: now - 1000, returnMessageIds: [] }
    draft.tasks.new = { id: 'new', executionState: 'failed', returnState: 'acknowledged', createdAt: now, returnMessageIds: [] }
    draft.mentions.a = { messageId: 'a', at: now - 1000 }
    draft.mentions.b = { messageId: 'b', at: now }
    return { type: 'test.seed' }
  })
  await store.cleanup({ now, retentionMs: 7 * 86400000, maxTasks: 1, maxMentions: 1 })
  assert.deepEqual(Object.keys(store.data.tasks), ['active'])
  assert.deepEqual(Object.keys(store.data.mentions), ['b'])
})

test('任务板 JSON 损坏时改名并空板启动', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chorus-delegation-corrupt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'delegations.json')
  await writeFile(file, '{bad json')
  const warnings = []
  const store = new DelegationStore({ file, logger: { warn: (message) => warnings.push(message) } })
  await store.start()
  assert.deepEqual(store.data.tasks, {})
  const files = await readdir(dir)
  assert.equal(files.some((name) => name.startsWith('delegations.json.corrupt-')), true)
  assert.equal(warnings.length, 1)
})

test('回传被拒后按指数退避，不按 retryMs 每轮都重试', async (t) => {
  const { manager, store } = await fixture(t, { retryMs: 100, maxReturnRetryMs: 800 })
  const id = 'del_backoff'
  await store.mutate((draft) => {
    draft.tasks[id] = {
      id, businessKey: 'b', parentTaskId: null, depth: 0,
      fromMemberId: 'lil-k', toMemberId: 'pi', returnTo: 'lil-k',
      source: { chatId: 'oc_group', threadId: 'omt_thread', rootId: 'om_root', messageId: 'om_1', sessionKey: 'root:om_root' },
      text: 'x', executionState: 'failed', returnState: 'pending', resultText: '', error: null,
      runId: null, returnMessageIds: [], createdAt: Date.now(), updatedAt: Date.now(),
      dispatchedAt: null, completedAt: Date.now(), fallbackAt: null,
    }
    return { type: 'test.seed', taskId: id }
  })
  const delays = []
  for (let i = 0; i < 5; i++) {
    const before = Date.now()
    await manager.onReturnRejected({ taskId: id, memberId: 'lil-k' })
    delays.push((await store.getTask(id)).fallbackAt - before)
  }
  // 100 → 200 → 400 → 800 → 800（封顶）
  assert.deepEqual(delays.map((d) => Math.round(d / 100) * 100), [100, 200, 400, 800, 800])
  // 交付成功后计数归零，下次被拒重新从 retryMs 起步
  await manager.acknowledgeReturn({ taskId: id, memberId: 'lil-k', via: 'internal' })
  assert.equal((await store.getTask(id)).returnRetries, 0)
})

test('mutate 返回 xxx_ignored 时不追加事件、不落盘', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chorus-delegation-noop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'delegations.json')
  const store = new DelegationStore({ file })
  await store.start()
  await store.mutate((draft) => { draft.tasks.t1 = { id: 't1' }; return { type: 'task.created', taskId: 't1' } })
  const before = await readFile(file, 'utf8')
  const eventsBefore = store.data.events.length
  const value = await store.mutate(() => ({ type: 'return.reject_ignored', taskId: 't1', value: 'v' }))
  assert.equal(value, 'v')
  assert.equal(await readFile(file, 'utf8'), before, '无变化的调用不应重写任务板')
  assert.equal(store.data.events.length, eventsBefore)
})

test('额度释放时只重试被拒过的回传，不抢跑群内回传窗口', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const parentCalls = []
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const now = Date.now()
  const seed = (id, extra = {}) => store.mutate((draft) => {
    draft.tasks[id] = {
      id, businessKey: id, parentTaskId: null, depth: 0,
      fromMemberId: 'lil-o', toMemberId: 'pi', returnTo: 'lil-k',
      source: { chatId: 'oc_group', threadId: 'omt_thread', rootId: 'om_root', messageId: `om_${id}`, sessionKey: 'root:om_root' },
      text: 'x', executionState: 'completed', returnState: 'pending', resultText: '完成', error: null,
      runId: 'run_1', returnMessageIds: [], createdAt: now, updatedAt: now,
      dispatchedAt: now, completedAt: now, fallbackAt: now + 60_000, ...extra,
    }
    return { type: 'test.seed', taskId: id }
  })
  // 一个刚完成、还在 returnWindowMs 群内回传等待期；一个已经被上限拒过两次
  await seed('del_fresh')
  await seed('del_rejected', { returnRetries: 2 })
  await manager.retryForMember('lil-k', { onlyRejected: true })
  await sleep(10)
  assert.equal(parentCalls.length, 1, '只应立即重试被拒过的任务')
  assert.equal(parentCalls[0].msg.delegationReturnId, 'del_rejected')
  // 刚完成的那条必须留着等群 mention 竞争窗口
  assert.equal((await store.getTask('del_fresh')).returnState, 'pending')
})

test('守护进程在任务板损坏时仍能启动', async (t) => {
  const home = tempHome('chorus-delegation-daemon-')
  const chorusHome = join(home.dir, 'chorus-home')
  await mkdir(chorusHome, { recursive: true })
  await writeFile(join(chorusHome, 'delegations.json'), '{bad json')
  const base = createPlatform({ homeDir: home.dir, env: { CHORUS_HOME: chorusHome }, exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
  const daemon = await createDaemon({ home: chorusHome, port: 0, platform: { ...base, secrets: memorySecrets() }, publicDir: null })
  try {
    await daemon.start()
    assert.deepEqual(daemon.ctx.modules.delegation.store.data.tasks, {})
  } finally {
    await daemon.stop()
    home.cleanup()
  }
})

test('排队委托出队启动后按 startedAt 计时，不被最初派发时间误判为进程中断', async (t) => {
  let clock = 1_000_000
  const { manager, lives, store } = await fixture(t, {
    recoveryMs: 30_000,
    returnWindowMs: 1_000_000,
    retryMs: 1_000_000,
    now: () => clock,
  })
  const calls = []
  const live = {
    bridge: {
      memberId: 'lil-o',
      async runPrompt(msg) { calls.push(msg) },
      hasDelegationTask() { return false },
    },
  }
  lives.set('lil-o', live)
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  assert.equal(task.executionState, 'queued')
  assert.equal(task.dispatchedAt, clock)

  // 排队很久以后才出队开始执行；此时运行对象还没在异步启动流程中建立。
  clock += 40_000
  await manager.onTaskStarted({ taskId: task.id, memberId: 'lil-o' })
  const started = await store.getTask(task.id)
  assert.equal(started.executionState, 'running')
  assert.equal(started.startedAt, clock)
  await manager.tick()
  assert.equal((await store.getTask(task.id)).executionState, 'running', '启动宽限期内不能按旧的 dispatchedAt 判中断')

  // 真正开始执行后仍无活跃运行，超过 recoveryMs 才判为执行进程中断。
  clock += 30_001
  await manager.tick()
  const failed = await store.getTask(task.id)
  assert.equal(failed.executionState, 'failed')
  assert.equal(failed.error, '执行进程中断，未收到终态')
  assert.equal(calls.length, 1)
})

test('主代理停止时保留回传，成员启动后可以补送', async (t) => {
  const { manager, lives } = await fixture(t)
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', fakeBridge(manager, 'lil-o', childCalls))
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'failed', finalText: '', error: '执行失败', runId: 'run_1', messageIds: [] })
  await sleep(40)
  assert.equal(parentCalls.length, 0)
  assert.equal((await manager.getTask(task.id)).returnState, 'pending')
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  await manager.retryForMember('lil-k')
  assert.equal(parentCalls.length, 1)
  assert.match(parentCalls[0].msg.text, /执行失败/)
})

function fakeReactionTransport() {
  const reactions = []
  const cleared = []
  return {
    reactions,
    cleared,
    async setTaskStatus(messageId, status) {
      reactions.push([messageId, status])
      return `rx_${status}`
    },
    async clearTaskStatus(messageId, reactionId) {
      cleared.push([messageId, reactionId])
    },
  }
}

test('委托开始加 Get、完成换成 DONE，都落在源消息上', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const transport = fakeReactionTransport()
  const calls = []
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', calls), transport })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'accepted']])
  // 重复的 started 事件不应重复加表情
  await manager.onTaskStarted({ taskId: task.id, memberId: 'lil-o' })
  assert.equal(transport.reactions.length, 1)
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', messageIds: [] })
  await waitFor(async () => (await store.getTask(task.id)).reactionState === 'done')
  assert.deepEqual(transport.cleared, [['om_delegate_1', 'rx_accepted']])
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'accepted'], ['om_delegate_1', 'done']])
  assert.equal((await store.getTask(task.id)).reactionState, 'done')
})

test('委托失败时源消息打 CrossMark', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const transport = fakeReactionTransport()
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []), transport })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onTaskRejected({ taskId: task.id, memberId: 'lil-o', error: '执行进程中断' })
  await waitFor(async () => (await store.getTask(task.id)).reactionState === 'failed')
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'accepted'], ['om_delegate_1', 'failed']])
})

test('委托中止时只清 Get，不追加 CrossMark', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const transport = fakeReactionTransport()
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []), transport })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'aborted', finalText: '' })
  await waitFor(async () => (await store.getTask(task.id)).reactionState === 'aborted')
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'accepted']])
  assert.deepEqual(transport.cleared, [['om_delegate_1', 'rx_accepted']])
  assert.equal((await manager.getTask(task.id)).reactionState, 'aborted')
})

test('没有 transport 或没有源消息时不因表情报错', async (t) => {
  const { manager, lives } = await fixture(t)
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []) })
  const msg = sourceMsg({ messageId: null })
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', messageIds: [] })
  assert.equal((await manager.getTask(task.id)).executionState, 'completed')
})

test('内部回传唤醒会带上结果消息 id，供收活表情（碰拳）使用', async (t) => {
  const { manager, lives } = await fixture(t)
  const childCalls = []
  const parentCalls = []
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', childCalls) })
  lives.set('lil-k', { bridge: fakeBridge(manager, 'lil-k', parentCalls) })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '最终结果', messageIds: ['om_result_1'] })
  await sleep(40)
  assert.equal(parentCalls.length, 1)
  assert.equal(parentCalls[0].msg.internal, true)
  assert.equal(parentCalls[0].msg.reactionMessageId, 'om_result_1')
})

test('清除 Get 失败时保留原表情，不叠加 DONE', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const transport = fakeReactionTransport()
  transport.clearTaskStatus = async (messageId, reactionId) => {
    transport.cleared.push([messageId, reactionId])
    throw new Error('delete denied')
  }
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []), transport })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', messageIds: [] })
  await waitFor(() => transport.cleared.length === 1)
  await sleep(0)
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'accepted']], '清除失败时不能添加终态表情')
  const current = await store.getTask(task.id)
  assert.equal(current.reactionId, 'rx_accepted')
  assert.equal(current.reactionState, 'accepted')
})

test('旧 Get 已不存在时清除失败仍可添加终态表情', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const transport = fakeReactionTransport()
  transport.clearTaskStatus = async () => { throw new Error('already removed') }
  transport.findTaskStatus = async () => null
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []), transport })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  await manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', messageIds: [] })
  await waitFor(async () => (await store.getTask(task.id)).reactionState === 'done')
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'accepted'], ['om_delegate_1', 'done']])
})

test('表情更新不阻塞委托回传', async (t) => {
  const { manager, lives, store } = await fixture(t)
  const transport = fakeReactionTransport()
  const setStatus = transport.setTaskStatus.bind(transport)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  transport.setTaskStatus = async (messageId, status) => {
    if (status === 'done') await gate
    return setStatus(messageId, status)
  }
  lives.set('lil-o', { bridge: fakeBridge(manager, 'lil-o', []), transport })
  const msg = sourceMsg()
  const { task } = await manager.onBotMessage({ memberId: 'lil-o', msg, ctx: ctxOf(msg) })
  let delivery
  try {
    delivery = manager.onChildDelivery({ taskId: task.id, memberId: 'lil-o', status: 'done', finalText: '完成', messageIds: [] })
    let timer
    const returned = await Promise.race([
      delivery.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), 500) }),
    ])
    clearTimeout(timer)
    assert.equal(returned, true, '委托回传不应等待表情接口')
  } finally {
    release()
    await delivery
  }
  await waitFor(async () => (await store.getTask(task.id)).reactionState === 'done')
})

test('重启后恢复未完成的委托表情变更', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chorus-delegation-reaction-recovery-'))
  const file = join(dir, 'delegations.json')
  const first = new DelegationStore({ file })
  await first.start()
  await first.mutate((draft) => {
    draft.tasks.del_recover = {
      id: 'del_recover', businessKey: 'b', parentTaskId: null, depth: 0,
      fromMemberId: 'lil-o', toMemberId: 'pi', returnTo: 'lil-k',
      source: { chatId: 'oc_group', threadId: 'omt_thread', rootId: 'om_root', messageId: 'om_delegate_1', sessionKey: 'root:om_root' },
      text: 'x', executionState: 'completed', returnState: 'acknowledged', resultText: '完成', error: null,
      runId: null, returnMessageIds: [], createdAt: Date.now(), updatedAt: Date.now(),
      dispatchedAt: null, completedAt: Date.now(), fallbackAt: null,
      reactionId: 'rx_accepted', reactionState: 'accepted',
    }
    return { type: 'test.seed', taskId: 'del_recover' }
  })
  await first.stop()

  const store = new DelegationStore({ file })
  await store.start()
  const transport = fakeReactionTransport()
  const lives = new Map([['pi', { transport }]])
  const manager = new DelegationManager({ store, getLive: (id) => lives.get(id), logger: silent })
  t.after(async () => {
    await manager.stop()
    await store.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await manager.start()
  await waitFor(async () => (await store.getTask('del_recover'))?.reactionState === 'done')
  assert.deepEqual(transport.cleared, [['om_delegate_1', 'rx_accepted']])
  assert.deepEqual(transport.reactions, [['om_delegate_1', 'done']])
})
