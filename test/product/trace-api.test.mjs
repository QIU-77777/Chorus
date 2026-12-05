import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { startTestDaemon } from './helpers.mjs'

async function member(h, cwd) {
  const secret = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'test-secret' })
  const r = await h.api('POST', '/api/members', {
    name: 'Trace Bot',
    environment: { name: 'Trace', dirs: [{ path: cwd }] },
    profile: { agent: { registryId: 'claude-acp' } },
    feishu: { appId: 'cli_trace', appSecretRef: secret.json.ref },
    start: false,
  })
  assert.equal(r.status, 201, r.text)
  return r.json
}

test('轨迹 API：运行与会话返回统一结构，支持 limit/before，旧运行返回空结构', async () => {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('trace-work')
    const m = await member(h, cwd)
    const traces = h.daemon.ctx.modules.agent.service.traces
    for (let i = 1; i <= 3; i++) {
      const startedAt = new Date(Date.parse('2026-12-05T10:00:00.000Z') + i * 1000).toISOString()
      const recorder = traces.start({
        memberId: m.id, runId: `r_${i}`, sessionKey: 'chat:one', startedAt,
        userMessage: { text: `消息 ${i}`, senderName: 'Alice', at: startedAt }, prompt: '<task>完整提示词</task>',
      })
      recorder.recordDriverEvent({ type: 'text', data: { delta: `答复 ${i}` } })
      recorder.finish({ status: 'succeeded', endedAt: startedAt })
    }
    const run = await h.api('GET', `/api/members/${m.id}/runs/r_2/trace`)
    assert.equal(run.status, 200, run.text)
    assert.equal(run.json.turn.runId, 'r_2')
    assert.equal(run.json.truncated, false)
    assert.equal(run.json.turn.events.find((e) => e.type === 'message').content, '答复 2')
    assert.equal(existsSync(join(h.daemon.ctx.layout.memberDir(m.id), 'traces', 'r_2.json')), true)

    const first = await h.api('GET', `/api/members/${m.id}/sessions/chat%3Aone/trace?limit=2`)
    assert.equal(first.status, 200, first.text)
    assert.deepEqual(first.json.turns.map((t) => t.runId), ['r_2', 'r_3'])
    assert.equal(first.json.nextCursor, 'r_2')
    const second = await h.api('GET', `/api/members/${m.id}/sessions/chat%3Aone/trace?limit=2&before=r_2`)
    assert.deepEqual(second.json.turns.map((t) => t.runId), ['r_1'])
    assert.equal(second.json.nextCursor, null)

    const old = await h.api('GET', `/api/members/${m.id}/runs/old/trace`)
    assert.equal(old.status, 200)
    assert.deepEqual(old.json, { turn: null, truncated: false })
    assert.deepEqual((await h.api('GET', `/api/members/${m.id}/sessions/old/trace`)).json, { turns: [], nextCursor: null })
  } finally { await h.close() }
})

test('轨迹 API：运行中可读取，删除 Bot 同时删除轨迹目录', async () => {
  const h = await startTestDaemon()
  try {
    const m = await member(h, h.mkdir('trace-delete'))
    const traces = h.daemon.ctx.modules.agent.service.traces
    const recorder = traces.start({ memberId: m.id, runId: 'r_live', sessionKey: 'chat:one', userMessage: { text: '执行' } })
    recorder.recordDriverEvent({ type: 'tool_call', data: { id: 't1', title: 'read', status: 'pending' } })
    const live = await h.api('GET', `/api/members/${m.id}/runs/r_live/trace`)
    assert.equal(live.status, 200, live.text)
    assert.equal(live.json.turn.status, 'running')
    assert.equal(live.json.turn.events.at(-1).tool.status, 'pending')
    const dir = h.daemon.ctx.layout.memberDir(m.id)
    assert.equal(existsSync(join(dir, 'traces', 'r_live.json')), true)
    recorder.finish({ status: 'aborted' })
    const deleted = await h.api('DELETE', `/api/members/${m.id}`)
    assert.equal(deleted.status, 200, deleted.text)
    assert.equal(existsSync(join(dir, 'traces')), false)
  } finally { await h.close() }
})
