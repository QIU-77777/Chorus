import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../../src/handler.js'

function bridgeWith({ runs = [], deliveries = {}, queue = {} } = {}) {
  return {
    runs: new Map(runs.map((run) => [run.state.sessionId || 's', run])),
    store: { data: { deliveries, queue } },
  }
}

test('hasDelegationTask：回合已终态但尚未完成交付回传时仍算活跃', () => {
  const bridge = bridgeWith({
    runs: [{ delegationTaskId: 'del_finishing', state: { status: 'done', sessionId: 's1' }, flushed: false }],
  })
  assert.equal(Bridge.prototype.hasDelegationTask.call(bridge, 'del_finishing'), true, 'done 但还没 finalize，恢复检查不能误判中断')
  bridge.runs.get('s1').flushed = true
  assert.equal(Bridge.prototype.hasDelegationTask.call(bridge, 'del_finishing'), false)
})

test('hasDelegationTask：空回答等待期间仍算活跃', () => {
  const bridge = bridgeWith({
    runs: [{ delegationTaskId: 'del_empty', state: { status: 'done', sessionId: 's2' }, flushed: true }],
    deliveries: {
      t1: { taskId: 't1', delegationTaskId: 'del_empty', awaitingEmptyAnswer: true },
    },
  })
  assert.equal(Bridge.prototype.hasDelegationTask.call(bridge, 'del_empty'), true, '等待空回答兜底/续写时不能按执行进程中断处理')
})

test('hasDelegationTask：队列中待执行与已结束的委托能区分', () => {
  const queued = bridgeWith({ queue: { root: [{ delegationTaskId: 'del_q' }] } })
  assert.equal(Bridge.prototype.hasDelegationTask.call(queued, 'del_q'), true)
  const done = bridgeWith({
    runs: [{ delegationTaskId: 'del_done', state: { status: 'done', sessionId: 's3' }, flushed: true }],
  })
  assert.equal(Bridge.prototype.hasDelegationTask.call(done, 'del_done'), false)
})
