import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegationStore } from '../../src/delegation/store.js'
import { DelegationManager } from '../../src/delegation/manager.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function fixture(t, { returnWindowMs = 20, retryMs = 5 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chorus-delegation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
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
  })
  await manager.start()
  t.after(() => manager.stop())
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
