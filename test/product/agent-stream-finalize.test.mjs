import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpDriver } from '../../src/agent/driver.js'
import { tempHome } from './helpers.mjs'

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-acp-agent.mjs')

function setup(t, driverOpts = {}) {
  const dir = join(t.dir, 'fake-state')
  const env = { ...process.env, FAKE_STATE_DIR: dir, FAKE_LOG: join(t.dir, 'fake.log') }
  const launch = { command: FAKE, args: [], env: {}, via: 'direct' }
  const driver = createAcpDriver({
    registryId: 'fake-acp',
    resolveLaunch: () => launch,
    probeCwd: join(t.dir, 'probe'),
    baseEnv: () => env,
    ...driverOpts,
  })
  const events = []
  driver.events.on('event', (e) => events.push(e))
  const member = { id: 'm1', agent: { registryId: 'fake-acp', cwd: t.dir, model: null, extraArgs: [] } }
  return { driver, env, member, events }
}

test('工具完成后模型长时间思考：prompt 返回前不按空回答窗口提前收尾', async () => {
  const t = tempHome()
  const s = setup(t, { finalizeDebounceMs: 10, emptyAnswerIdleMs: 30 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const pending = s.driver.prompt({ sessionKey: 'tool-long-pause', text: 'tool-long-pause', cwd: t.dir, runId: 'run-tool-long' })
    const result = await Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待工具后思考超时')), 2000)),
    ])
    assert.equal(result.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, 'tool-long-pause final', '完整回复应在最终交付中')
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false, '不能在工具完成后提前把回合收成空回答')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('流式输出停顿超过防抖窗口时不会提前收尾，整段文字合并为最终答复', async () => {
  const t = tempHome()
  const s = setup(t, { finalizeDebounceMs: 10 })
  try {
    await s.driver.start(s.member, { env: s.env })
    // fake 的 slow 场景：20 个块、每块间隔 60ms，prompt 在全部发完才返回 end_turn
    const r = await s.driver.prompt({ sessionKey: 'slow-stream', text: 'slow', cwd: t.dir, runId: 'run-slow' })
    const expected = Array.from({ length: 20 }, (_, i) => `块${i} `).join('')
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, expected, '最终答复应包含完整流式输出')
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false, '中途停顿不能把后续文字降级为迟到答复')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})
