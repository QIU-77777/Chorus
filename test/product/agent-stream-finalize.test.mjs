import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpDriver } from '../../src/agent/driver.js'
import { tempHome } from './helpers.mjs'

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-acp-agent.mjs')

function setup(t, fakeOrOpts = {}, maybeOpts = null) {
  const fakeEnv = maybeOpts === null ? {} : fakeOrOpts
  const driverOpts = maybeOpts === null ? fakeOrOpts : maybeOpts
  const dir = join(t.dir, 'fake-state')
  const env = { ...process.env, FAKE_STATE_DIR: dir, FAKE_LOG: join(t.dir, 'fake.log'), ...fakeEnv }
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

function waitForEvent(driver, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { driver.events.off('event', listener); reject(new Error('等待驱动事件超时')) }, timeoutMs)
    const listener = (event) => {
      if (!predicate(event)) return
      clearTimeout(timer)
      driver.events.off('event', listener)
      resolve(event)
    }
    driver.events.on('event', listener)
  })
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

test('同一回合真实答复后尾随 [PASS]：最终交付保留真实答复，不按静默吞掉', async () => {
  const t = tempHome()
  const s = setup(t, {}, { finalizeDebounceMs: 10 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'answer-then-pass', text: 'answer-then-pass', cwd: t.dir, runId: 'run-answer-pass' })
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, '真实答复')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('后台结束后续接只追加 [PASS]：最终交付保留后台前的真实答复', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '60' }, { finalizeDebounceMs: 80, backgroundWaitMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'bg-answer-pass', text: 'background-answer-pass', cwd: t.dir, runId: 'run-bg-answer-pass' })
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, '后台前的真实答复')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('后台先结束、prompt 后返回再跟 [PASS]：不把旧进度文字当最终答复', async () => {
  const t = tempHome()
  const s = setup(t, {}, { finalizeDebounceMs: 20, backgroundWaitMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'bg-progress-pass', text: 'background-progress-pass', cwd: t.dir, runId: 'run-bg-progress-pass' })
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, '[PASS]', '没有后台结束后的实质正文时，不用旧进度文字填充最终答复')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('prompt 返回后才出现的进度文字不能被 [PASS] 回退成最终答复', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '30' }, { finalizeDebounceMs: 80, backgroundWaitMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'bg-answer-post', text: 'background-answer-post-progress', cwd: t.dir, runId: 'run-bg-answer-post' })
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, '真实答复', '应保留 prompt 返回前的真实答复，不能用返回后的进度覆盖')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('prompt_only 后台后的进度文字不能被 [PASS] 回退成最终答复', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '60' }, { finalizeDebounceMs: 80, backgroundWaitMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'bg-prompt-only', text: 'background-prompt-only-pass', cwd: t.dir, runId: 'run-bg-prompt-only' })
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, '[PASS]', 'prompt_only 不是最终答复提交，不能回退旧进度')
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('execute 后台命令：prompt 返回即提交首答复，后续唤醒按会话异步续接交付', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_EXECUTE_BG_WAKE_MS: '120' }, { finalizeDebounceMs: 20, backgroundWaitMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'exec-bg', text: 'execute-background', cwd: t.dir, runId: 'run-exec-bg' })
    assert.equal(r.stopReason, 'end_turn')
    const done = s.events.find((e) => e.type === 'done')
    assert.equal(done?.data.finalText, 'FIRST_REPLY')
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text' && e.data.text === 'SECOND_AFTER_BG')
    assert.equal(followup.data.messageId, 'exec-bg-second')
    assert.equal(followup.data.runId, 'run-exec-bg')
    assert.equal(s.events.some((e) => e.type === 'done' && e.data.stopReason === 'background_timeout'), false)
  } finally {
    await s.driver.stop()
    t.cleanup()
  }
})

test('迟到输出：不按运行结束后的墙钟保留期丢弃，连接活着即可交付', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LIFECYCLE_LATE_DELAY_MS: '80' }, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 40, lateFollowupMs: 1 })
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'long-late', text: 'lifecycle-late', cwd: t.dir, runId: 'run-long-late' })
    await new Promise((r) => setTimeout(r, 30))
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text', 1000)
    assert.equal(followup.data.text, 'lifecycle-late final')
    assert.equal(followup.data.runId, 'run-long-late')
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
