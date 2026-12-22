import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAcpDriver, npxCacheDirOf } from '../../src/agent/driver.js'
import { runLogin, shellLine } from '../../src/agent/login.js'
import { tempHome } from './helpers.mjs'

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-acp-agent.mjs')

/** 造一个驱动，环境变量控制假智能体的行为 */
function setup(t, fakeEnv = {}, driverOpts = {}) {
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
  const calls = () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { driver, env, launch, events, member, calls, types: (key) => events.filter((e) => !key || e.sessionId === key).map((e) => e.type) }
}

function waitForEvent(driver, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      driver.events.off('event', listener)
      reject(new Error('等待驱动事件超时'))
    }, timeoutMs)
    const listener = (event) => {
      if (!predicate(event)) return
      clearTimeout(timer)
      driver.events.off('event', listener)
      resolve(event)
    }
    driver.events.on('event', listener)
  })
}

function withTimeout(promise, timeoutMs = 2000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('等待逻辑运行结束超时')), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

test('probe：已登录的智能体返回 ready、版本、登录方式与模型清单', async () => {
  const t = tempHome()
  try {
    const { driver } = setup(t)
    const r = await driver.probe()
    assert.equal(r.state, 'ready')
    assert.equal(r.loggedIn, true)
    assert.equal(r.version, '9.9.9')
    assert.deepEqual(r.authMethods, [{ id: 'fake-login', name: '假登录', type: 'agent' }])
  } finally { t.cleanup() }
})

test('probe：未登录返回 needs_login；未安装返回 not_installed', async () => {
  const t = tempHome()
  try {
    const a = setup(t, { FAKE_REQUIRE_AUTH: '1' })
    const r = await a.driver.probe()
    assert.equal(r.state, 'needs_login')
    assert.equal(r.loggedIn, false)
    const none = createAcpDriver({ registryId: 'x', resolveLaunch: () => null, probeCwd: join(t.dir, 'p') })
    assert.equal((await none.probe()).state, 'not_installed')
  } finally { t.cleanup() }
})

test('probe：启动失败得到 error 状态而不是抛出', async () => {
  const t = tempHome()
  try {
    const driver = createAcpDriver({ registryId: 'x', resolveLaunch: () => ({ command: join(t.dir, 'nope'), args: [], env: {}, via: 'direct' }), probeCwd: join(t.dir, 'p') })
    const r = await driver.probe()
    assert.equal(r.state, 'error')
    assert.match(r.error, /无法启动/)
  } finally { t.cleanup() }
})

test('prompt：新会话、流式文本、用量与终态；协议外的横幅行被忽略', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_BANNER: '1' })
  try {
    await s.driver.start(s.member, { env: s.env })
    assert.deepEqual(s.calls().find((c) => c.m === 'initialize').params.clientCapabilities.subagents, {}, '应声明官方子代理能力')
    const r = await s.driver.prompt({ sessionKey: 'k1', text: '你好', cwd: t.dir })
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(r.resumed, false)
    assert.ok(r.acpSessionId.startsWith('fake-'))
    const text = s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, 'echo: 你好')
    assert.equal(s.events.filter((e) => e.type === 'done').length, 1)
    assert.equal(s.events.at(-1).data.finalText, 'echo: 你好')
    const usage = s.events.find((e) => e.type === 'usage')
    assert.deepEqual([usage.data.tokens.input, usage.data.tokens.output], [10, 5])
    assert.equal(s.calls().find((c) => c.m === 'newSession').cwd, t.dir)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt：end_turn 无文字后接住智能体自动续接的工具更新与最终文字', async () => {
  const t = tempHome()
  const s = setup(t, {}, { emptyAnswerIdleMs: 50 })
  try {
    await s.driver.start(s.member, { env: s.env })
    let settled = false
    const pending = s.driver.prompt({ sessionKey: 'empty-followup', text: 'empty-followup', cwd: t.dir }).then((r) => {
      settled = true
      return r
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(settled, false, '空回答后必须等待智能体自动续接，不能立即结束')
    const r = await pending
    assert.equal(r.stopReason, 'end_turn')
    const text = s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, 'empty-followup final')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, 'empty-followup final')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt：execute 工具标题含 background/subagent 字样时不能误判成后台任务', async () => {
  const t = tempHome()
  const s = setup(t, {}, { backgroundWaitMs: 1000, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'tool-title-fp', text: 'tool-title-false-positive', cwd: t.dir }), 500)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, 'tool-title-false-positive final')
  } finally { await s.driver.stop(); t.cleanup() }
})

for (const scenario of [
  { task: 'lifecycle-progress', intermediate: '正在检查后台结果。' },
  { task: 'lifecycle-pass', intermediate: '[PASS]' },
]) {
  test(`逻辑运行：${scenario.task} 的中间文字不改变后台状态，只交付最终汇总`, async () => {
    const t = tempHome()
    const s = setup(t, {}, { emptyAnswerIdleMs: 10, backgroundWaitMs: 1000, finalizeDebounceMs: 10 })
    try {
      await s.driver.start(s.member, { env: s.env })
      const waiting = waitForEvent(s.driver, (e) => e.type === 'turn_state' && e.data.state === 'waiting_background')
      let settled = false
      const pending = s.driver.prompt({ sessionKey: scenario.task, text: scenario.task, cwd: t.dir, runId: 'run-lifecycle' }).then((r) => {
        settled = true
        return r
      })
      await waiting
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(settled, false, `${scenario.intermediate} 不能证明后台任务结束`)
      const r = await withTimeout(pending)
      assert.equal(r.stopReason, 'end_turn')
      assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), `${scenario.intermediate}${scenario.task} final`)
      assert.ok(s.events.findIndex((e) => e.type === 'text' && e.data.delta === `${scenario.task} final`) < s.events.findIndex((e) => e.type === 'done'))
      assert.equal(s.events.at(-1).type, 'done')
      assert.equal(s.events.at(-1).data.finalText, `${scenario.task} final`)
      assert.equal(s.events.some((e) => e.type === 'followup_text'), false)
    } finally { await s.driver.stop(); t.cleanup() }
  })
}

test('逻辑运行：两个子代理乱序完成，全部结束后才收敛', async () => {
  const t = tempHome()
  const s = setup(t, {}, { backgroundWaitMs: 1000, finalizeDebounceMs: 10 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'multi', text: 'lifecycle-multi', cwd: t.dir }), 1000)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), '中间整理lifecycle-multi final')
    assert.equal(s.events.at(-1).data.finalText, 'lifecycle-multi final')
    const states = s.events.filter((e) => e.type === 'turn_state').map((e) => e.data.state)
    assert.equal(states.filter((x) => x === 'waiting_background').length >= 1, true)
    assert.equal(states.at(-1), 'finishing')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('迟到输出：同一会话产生 followup_text continuation，携带会话归属运行身份', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LIFECYCLE_LATE_DELAY_MS: '80' }, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 100, lateFollowupMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'late', text: 'lifecycle-late', cwd: t.dir, runId: 'origin-run', turnId: 'origin-turn' })
    assert.equal(r.stopReason, 'end_turn')
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text')
    assert.equal(followup.sessionId, 'late')
    assert.equal(followup.data.sessionID, 'late')
    assert.equal(followup.data.text, 'lifecycle-late final')
    assert.ok(followup.data.messageId)
    assert.equal(followup.data.runId, 'origin-run')
    assert.equal(typeof followup.data.at, 'number')
    assert.equal(s.calls().filter((c) => c.m === 'prompt').length, 1, 'continuation 不重新调用模型')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(s.events.filter((e) => e.type === 'followup_text').length, 1, '同一迟到消息的多个块只产生一个事件')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('异步续接：清除会话续接状态后不再交付已结束回合的晚到文字', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LIFECYCLE_LATE_DELAY_MS: '120' }, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 40 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'late-clear', text: 'lifecycle-late', cwd: t.dir, runId: 'run-late-clear' })
    assert.equal(r.stopReason, 'end_turn')
    s.driver.clearSessionContinuation('late-clear')
    await new Promise((resolve) => setTimeout(resolve, 220))
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('异步续接按会话归属：上一回合的后台文字落入该会话最近结束的运行', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LIFECYCLE_LATE_DELAY_MS: '400' }, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 60 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const first = await s.driver.prompt({ sessionKey: 'session-scope', text: 'lifecycle-late', cwd: t.dir, runId: 'run-one' })
    assert.equal(first.stopReason, 'end_turn')
    const second = await s.driver.prompt({ sessionKey: 'session-scope', text: '第二回合', cwd: t.dir, runId: 'run-two' })
    assert.equal(second.stopReason, 'end_turn')
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text' && e.data.text === 'lifecycle-late final')
    assert.equal(followup.data.runId, 'run-two', '无请求的 ACP 更新无法携带历史 prompt 身份，按会话归属最近运行')
    assert.equal(followup.sessionId, 'session-scope')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('迟到输出：无 messageId 的多个块按防抖合并为一个 continuation', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LIFECYCLE_LATE_DELAY_MS: '60', FAKE_LIFECYCLE_LATE_OMIT_MESSAGE_IDS: '1' }, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 100, lateFollowupMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'late-no-id', text: 'lifecycle-late', cwd: t.dir, runId: 'origin-no-id' })
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text')
    assert.equal(followup.data.text, 'lifecycle-late final')
    assert.equal(followup.data.messageId, null)
    assert.equal(followup.data.runId, 'origin-no-id')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(s.events.filter((e) => e.type === 'followup_text').length, 1)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('异步续接：运行结束后到达的长回答按会话归属交付，同一 messageId 只交付一次', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LATE_ANSWER_START_MS: '120', FAKE_LATE_ANSWER_GAP_MS: '10' }, { emptyAnswerIdleMs: 50, finalizeDebounceMs: 30, lateFollowupMs: 2000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await s.driver.prompt({ sessionKey: 'late-answer', text: 'late-answer', cwd: t.dir, runId: 'run-late' })
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.at(-1).data.finalText, '', '回合本身没有文字，先按空回答收尾')
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text')
    assert.equal(followup.sessionId, 'late-answer')
    // 两条通道（SDK 回调与 stdout 旁路）都会看到这段文字，但只能累加一次
    assert.equal(followup.data.text, '迟到的长回答')
    assert.equal(followup.data.messageId, 'late-answer')
    assert.equal(followup.data.runId, 'run-late')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(s.events.filter((e) => e.type === 'followup_text').length, 1, '同一 messageId 的多个块合并成一个事件')
    assert.equal(s.calls().filter((c) => c.m === 'prompt').length, 1, '迟到文字不重新调用模型')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('空回答等待：end_turn 之后仍有活动时按最后一次活动重新计时，不判成空回答', async () => {
  const t = tempHome()
  // 收尾窗口 180ms；活动在 120ms 到达，最终文字在 260ms 到达。
  // 固定窗口会在 180ms 收尾并丢掉最终文字，按活动滑动则能接住。
  const s = setup(t, { FAKE_LATE_ACTIVITY_MS: '120', FAKE_LATE_ANSWER_MS: '260' }, { emptyAnswerIdleMs: 180, finalizeDebounceMs: 20 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const started = Date.now()
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'late-activity', text: 'late-activity', cwd: t.dir }), 3000)
    assert.equal(r.stopReason, 'end_turn')
    assert.ok(Date.now() - started > 180, '活动到达后必须重新计时，不能按原窗口收尾')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), 'late-activity final')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, 'late-activity final')
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false, '最终文字属于本回合，不能变成迟到答复')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('空回答等待：普通工具完成后按空回答窗口等待最终文字', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_TOOL_FINAL_DELAY_MS: '120', FAKE_TOOL_PROMPT_RETURN_MS: '100' }, { emptyAnswerIdleMs: 180, finalizeDebounceMs: 20 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'tool-late-final', text: 'tool-late-final', cwd: t.dir }), 3000)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, 'tool-late-final answer')
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('空回答等待：ACP v2 状态结束后也按空回答窗口等待最终文字', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_LIFECYCLE_LATE_DELAY_MS: '120' }, { emptyAnswerIdleMs: 180, finalizeDebounceMs: 100 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const started = Date.now()
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'v2-empty-wait', text: 'lifecycle-late', cwd: t.dir }), 3000)
    assert.equal(r.stopReason, 'end_turn')
    assert.ok(Date.now() - started >= 120, `ACP v2 空回答必须等到窗口内的最终文字，实际 ${Date.now() - started}ms`)
    assert.equal(s.events.at(-1).data.finalText, 'lifecycle-late final')
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('空回答等待：确实没有后续输出时到期正常收尾', async () => {
  const t = tempHome()
  const infos = []
  const warnings = []
  const s = setup(t, {}, { emptyAnswerIdleMs: 80, finalizeDebounceMs: 20, logger: { info: (message) => infos.push(message), warn: (message) => warnings.push(message) } })
  try {
    await s.driver.start(s.member, { env: s.env })
    const started = Date.now()
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'no-answer', text: 'no-answer', cwd: t.dir }), 2000)
    assert.equal(r.stopReason, 'end_turn')
    assert.ok(Date.now() - started >= 70, '必须等满空回答窗口才收尾')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, '')
    assert.equal(s.events.filter((e) => e.type === 'text').length, 0)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false, '没有后续输出就不该有迟到答复')
    assert.equal(warnings.length, 0, '正常空回答不应记录告警')
    assert.ok(infos.some((message) => message.includes('回合无输出收尾')), '正常空回答保留诊断信息')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('ACP v1：无状态更新时后台工具保持到明确终态，普通进度与 [PASS] 均不结束', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_V1_BACKGROUND: '1', FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '250' }, { emptyAnswerIdleMs: 5, backgroundWaitMs: 1000, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    let settled = false
    const pending = s.driver.prompt({ sessionKey: 'v1', text: 'lifecycle-pass', cwd: t.dir }).then((r) => { settled = true; return r })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(settled, false, '明确后台终态到达前不能结束')
    const r = await withTimeout(pending)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), '[PASS]lifecycle-pass final')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('ACP v1：续接回合以 usage_update 结束时收敛，不等待后台超时', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_V1_BACKGROUND: '1', FAKE_V1_USAGE_END: '1', FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '60' }, { backgroundWaitMs: 1000, finalizeDebounceMs: 20 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'v1-usage-end', text: 'lifecycle-progress', cwd: t.dir }), 500)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), '正在检查后台结果。lifecycle-progress final')
  } finally { await s.driver.stop(); t.cleanup() }
})

for (const launchCompleted of [false, true]) {
  test(`ACP v1：无后台终态时超时${launchCompleted ? '，启动完成也不能清除等待' : ''}`, async () => {
    const t = tempHome()
    const s = setup(t, {
      FAKE_V1_BACKGROUND: '1',
      FAKE_V1_LAUNCH_COMPLETED: launchCompleted ? '1' : '',
      FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '1000',
    }, { backgroundWaitMs: 60, finalizeDebounceMs: 5 })
    try {
      await s.driver.start(s.member, { env: s.env })
      const r = await withTimeout(s.driver.prompt({ sessionKey: 'v1-timeout', text: 'lifecycle-progress', cwd: t.dir }))
      assert.equal(r.stopReason, 'background_timeout')
      assert.equal(s.events.some((e) => e.type === 'tool_update' && e.data.status === 'completed'), launchCompleted)
      assert.deepEqual(s.events.at(-1).data, { stopReason: 'background_timeout', finalText: '' })
      assert.equal(s.events.some((e) => e.type === 'followup_text'), false)
    } finally { await s.driver.stop(); t.cleanup() }
  })
}

test('后台结束后没有新消息：进度文字不能作为最终答案，按空回答结束', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_V1_BACKGROUND: '1', FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '60', FAKE_V1_SUPPRESS_FINAL: '1' }, { emptyAnswerIdleMs: 5, backgroundWaitMs: 1000, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'empty-after-bg', text: 'lifecycle-progress', cwd: t.dir }))
    assert.equal(r.stopReason, 'empty_answer')
    assert.equal(s.events.some((e) => e.type === 'text' && e.data.delta === '正在检查后台结果。'), true)
    assert.equal(s.events.at(-1).data.stopReason, 'empty_answer')
    assert.equal(s.events.at(-1).data.finalText, '')
  } finally { await s.driver.stop(); t.cleanup() }
})

for (const task of ['plain-pass', '[PASS]']) {
  test(`普通任务：${task} 分块最终文字恰好为 [PASS] 时正常结束`, async () => {
    const t = tempHome()
    const s = setup(t, {}, { finalizeDebounceMs: 5 })
    try {
      await s.driver.start(s.member, { env: s.env })
      const r = await s.driver.prompt({ sessionKey: 'pass', text: task, cwd: t.dir })
      assert.equal(r.stopReason, 'end_turn')
      assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), '[PASS]')
      assert.equal(s.events.at(-1).data.finalText, '[PASS]')
    } finally { await s.driver.stop(); t.cleanup() }
  })
}

test('旧 ACP 后台场景：明确后台终态后交付原最终文字', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '60' }, { backgroundWaitMs: 1000, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    for (const task of ['background-followup', 'background-pending', 'background-update', 'background-pass-followup']) {
      const r = await withTimeout(s.driver.prompt({ sessionKey: task, text: task, cwd: t.dir }))
      assert.equal(r.stopReason, 'end_turn', task)
      const said = s.events.filter((e) => e.type === 'text' && e.sessionId === task).map((e) => e.data.delta).join('')
      assert.equal(said, task === 'background-pass-followup' ? `[PASS]${task} final` : `${task} final`)
    }
  } finally { await s.driver.stop(); t.cleanup() }
})

test('ACP v1：后台结束后的无 messageId 汇总创建新消息并正常结束', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_V1_BACKGROUND: '1', FAKE_V1_OMIT_MESSAGE_IDS: '1', FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '60' }, { backgroundWaitMs: 1000, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'v1-no-id', text: 'lifecycle-progress', cwd: t.dir }))
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), '正在检查后台结果。lifecycle-progress final')
    assert.equal(s.events.at(-1).data.finalText, 'lifecycle-progress final')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('ACP v2：错峰启动的后台子代理按无活动时间刷新等待超时', async () => {
  const t = tempHome()
  const s = setup(t, {}, { backgroundWaitMs: 80, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const started = Date.now()
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'stagger', text: 'lifecycle-stagger', cwd: t.dir }))
    assert.equal(r.stopReason, 'end_turn')
    assert.ok(Date.now() - started > 80, '第二个子代理启动后应刷新后台无活动超时')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), 'lifecycle-stagger final')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('ACP v2：unknown 前台状态没有后台任务时按 unknown_timeout 有界结束', async () => {
  const t = tempHome()
  const s = setup(t, {}, { backgroundWaitMs: 60, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const started = Date.now()
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'unknown', text: 'lifecycle-unknown', cwd: t.dir }))
    assert.equal(r.stopReason, 'unknown_timeout')
    assert.ok(Date.now() - started >= 50)
    assert.equal(s.events.at(-1).data.stopReason, 'unknown_timeout')
    assert.equal(s.events.at(-1).data.finalText, '')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('ACP v2：requires_action 没有权限请求时保持，直到新的 running 状态', async () => {
  const t = tempHome()
  const s = setup(t, {}, { backgroundWaitMs: 1000, finalizeDebounceMs: 5 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const blocked = waitForEvent(s.driver, (e) => e.type === 'turn_state' && e.data.state === 'requires_action')
    let settled = false
    const pending = s.driver.prompt({ sessionKey: 'action', text: 'lifecycle-requires-action', cwd: t.dir }).then((r) => { settled = true; return r })
    await blocked
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(settled, false, 'requires_action 未恢复前不能结束')
    const r = await withTimeout(pending)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), 'lifecycle-requires-action final')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('逻辑运行：普通长工具在空闲超时前继续等待', async () => {
  const t = tempHome()
  const s = setup(t, {}, { promptOnlyIdleMs: 100, pendingToolIdleMs: 500, finalizeDebounceMs: 50 })
  try {
    await s.driver.start(s.member, { env: s.env })
    let settled = false
    const pending = s.driver.prompt({ sessionKey: 'long-tool', text: 'prompt-only', cwd: t.dir }).then((r) => {
      settled = true
      return r
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(settled, false, '普通工具尚未完成时不能收尾')
    const r = await withTimeout(pending)
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), 'prompt-only final')
    assert.equal(s.events.filter((e) => e.type === 'turn_state' && e.data.state === 'running').length > 0, true)
    assert.equal(s.events.filter((e) => e.type === 'turn_state').at(-1).data.state, 'finishing')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('逻辑运行：普通工具长时间无更新会被清理并记录警告', async () => {
  const t = tempHome()
  const warnings = []
  const s = setup(t, {}, { promptOnlyIdleMs: 20, pendingToolIdleMs: 30, finalizeDebounceMs: 50, emptyAnswerIdleMs: 60, logger: { warn: (message) => warnings.push(message) } })
  try {
    await s.driver.start(s.member, { env: s.env })
    const started = Date.now()
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'stale-tool', text: 'stale-tool', cwd: t.dir }), 500)
    assert.equal(r.stopReason, 'end_turn')
    assert.ok(Date.now() - started < 500, '过期工具不能永久阻塞逻辑运行')
    assert.ok(warnings.some((message) => /po1/.test(message)))
    assert.equal(s.events.some((e) => e.type === 'text'), false)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('空回答等待：过期工具被清理后仍按空回答窗口等待最终文字', async () => {
  const t = tempHome()
  const warnings = []
  const s = setup(t, { FAKE_TOOL_FINAL_DELAY_MS: '150' }, { pendingToolIdleMs: 60, emptyAnswerIdleMs: 400, finalizeDebounceMs: 20, logger: { warn: (message) => warnings.push(message) } })
  try {
    await s.driver.start(s.member, { env: s.env })
    const r = await withTimeout(s.driver.prompt({ sessionKey: 'tool-stale-final', text: 'tool-stale-final', cwd: t.dir }), 3000)
    assert.equal(r.stopReason, 'end_turn')
    assert.ok(warnings.some((message) => /tool-stale/.test(message)), '过期工具应被清理')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, 'tool-stale-final answer')
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false, '最终文字属于本回合，不能变成迟到答复')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('逻辑运行：后台等待期间可以取消', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_BACKGROUND_FOLLOWUP_DELAY_MS: '1000' }, { promptOnlyIdleMs: 20, backgroundWaitMs: 2000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const waiting = waitForEvent(s.driver, (e) => e.type === 'turn_state' && e.data.state === 'waiting_background')
    const pending = s.driver.prompt({ sessionKey: 'bg-cancel', text: 'background-pending', cwd: t.dir })
    await waiting
    assert.equal(await s.driver.cancel('bg-cancel'), true)
    const r = await withTimeout(pending)
    assert.equal(r.stopReason, 'cancelled')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.stopReason, 'cancelled')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt_only：消息并入当前回合，等待工具与最终文字后再结束', async () => {
  const t = tempHome()
  const s = setup(t, {}, { promptOnlyIdleMs: 30, finalizeDebounceMs: 50 })
  try {
    await s.driver.start(s.member, { env: s.env })
    let settled = false
    const pending = s.driver.prompt({ sessionKey: 'po', text: 'prompt-only', cwd: t.dir }).then((r) => {
      settled = true
      return r
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(settled, false, 'prompt_only 不能立即结束回合')
    const r = await pending
    assert.equal(r.stopReason, 'end_turn')
    const text = s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, 'prompt-only final')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.finalText, 'prompt-only final')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt_only：等待权限期间不结束，授权后继续接收最终文字', async () => {
  const t = tempHome()
  const s = setup(t, {}, { promptOnlyIdleMs: 200 })
  try {
    await s.driver.start(s.member, { env: s.env })
    s.driver.events.on('event', (e) => {
      if (e.type === 'permission_request') setTimeout(() => s.driver.answerPermission(e.data.id, 'allow-once'), 60)
    })
    let settled = false
    const blocked = waitForEvent(s.driver, (e) => e.type === 'turn_state' && e.sessionId === 'po-p' && e.data.state === 'requires_action')
    const pending = s.driver.prompt({ sessionKey: 'po-p', text: 'prompt-only-perm', cwd: t.dir }).then((r) => {
      settled = true
      return r
    })
    // 等权限请求真正挂到回合上再断言；固定 sleep 会在机器繁忙时先撞上 promptOnlyIdleMs
    await blocked
    assert.equal(settled, false, '权限未决定前不能结束回合')
    const r = await pending
    assert.equal(r.stopReason, 'end_turn')
    const text = s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, '已授权:allow-once')
    assert.equal(s.events.some((e) => e.type === 'turn_state' && e.data.state === 'requires_action'), true)
    assert.equal(s.events.filter((e) => e.type === 'turn_state').at(-1).data.state, 'finishing')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt_only：等待期间的新消息排队，不提前开始下一回合', async () => {
  const t = tempHome()
  const s = setup(t, {}, { promptOnlyIdleMs: 30 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const first = s.driver.prompt({ sessionKey: 'po-q', text: 'prompt-only', cwd: t.dir })
    await new Promise((r) => setTimeout(r, 10))
    const second = s.driver.prompt({ sessionKey: 'po-q', text: '第二条', cwd: t.dir })
    await Promise.all([first, second])
    const finalIndex = s.events.findIndex((e) => e.type === 'text' && e.data.delta === 'prompt-only final')
    const starts = s.events.map((e, i) => ({ e, i })).filter(({ e }) => e.type === 'turn_started' && e.sessionId === 'po-q')
    assert.equal(starts.length, 2)
    assert.ok(finalIndex >= 0, '第一次最终文字必须被桥接接收')
    assert.ok(finalIndex < starts[1].i, '第二条消息必须等第一次最终文字出现后再开始')
    assert.deepEqual(s.calls().filter((c) => c.m === 'prompt').map((c) => c.text), ['prompt-only', '第二条'])
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt：会话启动信息不进入答复（pi-acp 的环境清单）', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_STARTUP_INFO: '1' })
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'k1', text: '你好', cwd: t.dir })
    const text = s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, 'echo: 你好', '启动信息被逐块丢弃，只剩模型的话')
    assert.ok(!text.includes('Extensions'), '扩展清单位于 _meta 的启动信息里，不该出现在答复里')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt：不是启动信息的开场白照常保留', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_STARTUP_INFO: '1' })
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'k1', text: '你好', cwd: t.dir })
    await s.driver.prompt({ sessionKey: 'k1', text: '再说一次', cwd: t.dir })
    const text = s.events.filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, 'echo: 你好echo: 再说一次', '第二回合不受影响')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt：回合身份随所有驱动事件传递', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'k', turnId: 'turn-a', text: '你好', cwd: t.dir })
    assert.ok(s.events.length > 0)
    assert.ok(s.events.every((e) => e.turnId === 'turn-a'))
  } finally { await s.driver.stop(); t.cleanup() }
})

test('prompt：工具调用与工具更新事件', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'k', text: 'tool 请', cwd: t.dir })
    const call = s.events.find((e) => e.type === 'tool_call')
    assert.equal(call.data.id, 't1')
    assert.equal(call.data.kind, 'execute')
    assert.deepEqual(call.data.input, { command: 'ls -la' })
    const upd = s.events.find((e) => e.type === 'tool_update')
    assert.equal(upd.data.status, 'completed')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('权限请求：同意与拒绝都回传给智能体', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    s.driver.events.on('event', (e) => {
      if (e.type === 'permission_request') {
        assert.deepEqual(e.data.options.map((o) => o.kind), ['allow_once', 'allow_always', 'reject_once'])
        s.driver.answerPermission(e.data.id, e.sessionId === 'allow' ? 'allow-once' : 'reject-once')
      }
    })
    await s.driver.prompt({ sessionKey: 'allow', text: 'perm', cwd: t.dir })
    await s.driver.prompt({ sessionKey: 'deny', text: 'perm', cwd: t.dir })
    const said = (key) => s.events.filter((e) => e.type === 'text' && e.sessionId === key).map((e) => e.data.delta).join('')
    assert.equal(said('allow'), '已授权:allow-once')
    assert.equal(said('deny'), '被拒绝:reject-once')
    assert.equal(s.driver.answerPermission('perm-999', 'x'), false, '不存在的请求返回 false')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('取消：回合以 cancelled 收尾；等待权限的回合同样结束', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    const p = s.driver.prompt({ sessionKey: 'c', text: 'slow', cwd: t.dir })
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(await s.driver.cancel('c'), true)
    const r = await p
    assert.equal(r.stopReason, 'cancelled')
    assert.ok(s.events.filter((e) => e.type === 'text').length < 20, '没有输出完 20 块')
    assert.equal(s.events.at(-1).type, 'done')
    assert.equal(s.events.at(-1).data.stopReason, 'cancelled')
    assert.equal(await s.driver.cancel('c'), false, '没有进行中的回合')

    // 权限请求悬而未决时取消
    const p2 = s.driver.prompt({ sessionKey: 'c2', text: 'perm', cwd: t.dir })
    await new Promise((r) => setTimeout(r, 200))
    await s.driver.cancel('c2')
    assert.equal((await p2).stopReason, 'cancelled')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('取消：残余输出被静默丢弃，不产生迟到文字或超期告警', async () => {
  const t = tempHome()
  const warnings = []
  const s = setup(t, { FAKE_CANCEL_RESIDUAL_MS: '80' }, { logger: { warn: (message) => warnings.push(message) } })
  try {
    await s.driver.start(s.member, { env: s.env })
    const running = waitForEvent(s.driver, (e) => e.type === 'turn_state' && e.sessionId === 'cancel-residual' && e.data.state === 'running')
    const pending = s.driver.prompt({ sessionKey: 'cancel-residual', text: 'cancel-residual', cwd: t.dir })
    await running
    assert.equal(await s.driver.cancel('cancel-residual'), true)
    assert.equal((await pending).stopReason, 'cancelled')
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(s.events.some((e) => e.type === 'followup_text'), false)
    assert.equal(warnings.some((message) => message.includes('超出保留期')), false, JSON.stringify(warnings))
  } finally { await s.driver.stop(); t.cleanup() }
})

test('忙时排队：同一会话的第二条等第一条结束；onBusy=cancel 取消当前回合再发', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    const slow = s.driver.prompt({ sessionKey: 'q', text: 'slow', cwd: t.dir })
    await new Promise((r) => setTimeout(r, 100))
    const second = s.driver.prompt({ sessionKey: 'q', text: '第二条', cwd: t.dir })
    assert.equal((await slow).stopReason, 'end_turn', '第一条完整结束')
    assert.equal((await second).stopReason, 'end_turn')
    const order = s.calls().filter((c) => c.m === 'prompt').map((c) => c.text)
    assert.deepEqual(order, ['slow', '第二条'])

    const slow2 = s.driver.prompt({ sessionKey: 'q', text: 'slow', cwd: t.dir })
    await new Promise((r) => setTimeout(r, 100))
    const redo = s.driver.prompt({ sessionKey: 'q', text: '改发这条', cwd: t.dir, onBusy: 'cancel' })
    assert.equal((await slow2).stopReason, 'cancelled')
    assert.equal((await redo).stopReason, 'end_turn')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('忙时取消：新回合结束后的迟到文字按会话归属运行交付', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_CANCEL_RESIDUAL_MS: '500', FAKE_LIFECYCLE_LATE_DELAY_MS: '120' }, { emptyAnswerIdleMs: 20, finalizeDebounceMs: 100, lateFollowupMs: 1000 })
  try {
    await s.driver.start(s.member, { env: s.env })
    const running = waitForEvent(s.driver, (e) => e.type === 'turn_state' && e.sessionId === 'busy-cancel-late' && e.data.state === 'running')
    const first = s.driver.prompt({ sessionKey: 'busy-cancel-late', text: 'cancel-residual', cwd: t.dir, runId: 'old-run' })
    await running
    const second = s.driver.prompt({ sessionKey: 'busy-cancel-late', text: 'lifecycle-late', cwd: t.dir, runId: 'new-run', onBusy: 'cancel' })
    assert.equal((await first).stopReason, 'cancelled')
    assert.equal((await second).stopReason, 'end_turn')
    const followup = await waitForEvent(s.driver, (e) => e.type === 'followup_text' && e.data.text === 'lifecycle-late final')
    assert.equal(followup.data.runId, 'new-run')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('未登录：prompt 失败并给出 auth_required；login 走 authenticate 后可正常对话', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_REQUIRE_AUTH: '1' })
  try {
    await s.driver.start(s.member, { env: s.env })
    let authEvent = null
    s.driver.events.on('auth_required', (e) => (authEvent = e))
    await assert.rejects(() => s.driver.prompt({ sessionKey: 'a', text: 'hi', cwd: t.dir }), /Authentication required|auth/i)
    const err = s.events.find((e) => e.type === 'error')
    assert.equal(err.data.code, 'auth_required')
    assert.match(err.data.message, /登录/)
    assert.equal(authEvent.methods[0].id, 'fake-login')

    const interactions = []
    const res = await s.driver.login({ onInteraction: (i) => interactions.push(i) })
    assert.deepEqual(res, { loggedIn: true, already: false })
    assert.ok(interactions.length >= 1)
    assert.deepEqual(s.calls().filter((c) => c.m === 'authenticate'), [{ m: 'authenticate', methodId: 'fake-login' }])
    const r = await s.driver.prompt({ sessionKey: 'a', text: 'hi', cwd: t.dir })
    assert.equal(r.stopReason, 'end_turn')
  } finally { await s.driver.stop(); t.cleanup() }
})

// ---------- 登录实调验证与运行期认证失败（issue #116） ----------

test('登录验证：握手自报已登录但实际调用被拒时，登录失败并附原始错误', async () => {
  const t = tempHome()
  try {
    // 软性认证失效：session/new 照常成功（握手判定 loggedIn），prompt 返回 AUTH_REQUIRED
    const env = { ...process.env, FAKE_STATE_DIR: join(t.dir, 'fs'), FAKE_PROMPT_AUTH_ERROR: '1' }
    const launch = { command: FAKE, args: [], env: {}, via: 'direct' }
    await assert.rejects(
      () => runLogin({ launch, env, probeCwd: join(t.dir, 'p') }),
      (e) => e.code === 'login_failed' && /Invalid credential/.test(e.message) && /实际调用被拒绝/.test(e.message),
      '不能秒回成功：凭证失效必须报 login_failed 且带 raw 错误',
    )
  } finally { t.cleanup() }
})

test('登录验证：authenticate 完成后同样要实调验证，验证被拒时报 login_failed', async () => {
  const t = tempHome()
  try {
    const env = { ...process.env, FAKE_STATE_DIR: join(t.dir, 'fs'), FAKE_REQUIRE_AUTH: '1', FAKE_PROMPT_AUTH_ERROR: '1' }
    const launch = { command: FAKE, args: [], env: {}, via: 'direct' }
    await assert.rejects(
      () => runLogin({ launch, env, probeCwd: join(t.dir, 'p') }),
      (e) => e.code === 'login_failed' && /Invalid credential/.test(e.message),
    )
  } finally { t.cleanup() }
})

test('登录验证：握手与实调都通过时照常秒回 already（无回归）', async () => {
  const t = tempHome()
  try {
    const env = { ...process.env, FAKE_STATE_DIR: join(t.dir, 'fs') }
    const launch = { command: FAKE, args: [], env: {}, via: 'direct' }
    const seen = []
    const logFile = join(t.dir, 'login-verify.log')
    assert.deepEqual(await runLogin({ launch, env: { ...env, FAKE_LOG: logFile }, probeCwd: join(t.dir, 'p'), logger: { warn: (m) => seen.push(m) } }), { loggedIn: true, already: true })
    // 验证调用真的发生过：握手之外还发了一次极小 prompt
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    assert.ok(calls.some((c) => c.m === 'newSession'))
    assert.ok(calls.some((c) => c.m === 'prompt' && c.text === 'Reply with exactly: OK'))
    assert.equal(seen.length, 0, '正常路径不应记录验证警告')
  } finally { t.cleanup() }
})

test('运行期认证失败：投递消息与事件带原始错误，成员状态回卷为 needs_login', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_PROMPT_AUTH_ERROR: '1' })
  try {
    assert.equal((await s.driver.probe()).state, 'ready', '失效前握手判定照常')
    await s.driver.start(s.member, { env: s.env })
    const authEvents = []
    s.driver.events.on('auth_required', (e) => authEvents.push(e))
    await assert.rejects(() => s.driver.prompt({ sessionKey: 'soft-auth', text: 'hi', cwd: t.dir }), /Invalid credential/)
    // 用户可见的失败消息：带 raw 原文与引导文案，不再只有笼统的「还没登录」
    const err = s.events.find((e) => e.type === 'error')
    assert.equal(err.data.code, 'auth_required')
    assert.match(err.data.message, /认证被拒绝/)
    assert.match(err.data.message, /Invalid credential/)
    assert.match(err.data.message, /去登录/)
    // 事件载荷同样带 raw（daemon 侧转发与日志用）
    assert.equal(authEvents.length, 1)
    assert.match(authEvents[0].error, /Invalid credential/)
    assert.equal(authEvents[0].methods[0].id, 'fake-login')
    // 状态回卷：握手再说 ready 也不能信，probe 停留在 needs_login 并带原始错误
    const rolled = await s.driver.probe()
    assert.equal(rolled.state, 'needs_login')
    assert.equal(rolled.loggedIn, false)
    assert.match(rolled.error, /Invalid credential/)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('状态回卷：凭证修复后成功回合清除标记，probe 回到 ready', async () => {
  const t = tempHome()
  const marker = join(t.dir, 'soft-auth-once')
  writeFileSync(marker, '1')
  const s = setup(t, { FAKE_PROMPT_AUTH_ERROR: '1', FAKE_PROMPT_AUTH_ERROR_ONCE: marker })
  try {
    await s.driver.start(s.member, { env: s.env })
    await assert.rejects(() => s.driver.prompt({ sessionKey: 'recover', text: 'hi', cwd: t.dir }))
    assert.equal((await s.driver.probe()).state, 'needs_login', '失败后先回卷')
    // 用户在智能体侧修好凭证（删标记）：下一次成功回合证明凭证可用，回卷解除
    rmSync(marker)
    const r = await s.driver.prompt({ sessionKey: 'recover', text: 'hi', cwd: t.dir })
    assert.equal(r.stopReason, 'end_turn')
    assert.equal((await s.driver.probe()).state, 'ready')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('状态回卷：重新登录（含实调验证）成功后清除标记', async () => {
  const t = tempHome()
  const marker = join(t.dir, 'soft-auth-once')
  writeFileSync(marker, '1')
  const s = setup(t, { FAKE_PROMPT_AUTH_ERROR: '1', FAKE_PROMPT_AUTH_ERROR_ONCE: marker })
  try {
    await s.driver.start(s.member, { env: s.env })
    await assert.rejects(() => s.driver.prompt({ sessionKey: 'relogin', text: 'hi', cwd: t.dir }))
    assert.equal((await s.driver.probe()).state, 'needs_login')
    rmSync(marker)
    assert.deepEqual(await s.driver.login({}), { loggedIn: true, already: true })
    assert.equal((await s.driver.probe()).state, 'ready', '登录验证通过后不再声称 needs_login')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('终端登录：给出命令，检测到登录完成后结束；超时与取消有明确错误码', async () => {
  const t = tempHome()
  try {
    const stateDir = join(t.dir, 'fs')
    const env = { ...process.env, FAKE_STATE_DIR: stateDir, FAKE_REQUIRE_AUTH: '1', FAKE_AUTH: 'terminal' }
    const launch = { command: FAKE, args: ['--base'], env: {}, via: 'direct' }
    const seen = []
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const done = runLogin({
      launch, env, probeCwd: join(t.dir, 'p'), pollMs: 150,
      onInteraction: (i) => {
        seen.push(i)
        // 模拟用户在终端里完成登录
        mkdirSync(stateDir, { recursive: true })
        setTimeout(() => writeFileSync(join(stateDir, 'authed'), '1'), 300)
      },
    })
    assert.deepEqual(await done, { loggedIn: true, already: false })
    assert.match(seen[0].command, /fake-acp-agent\.mjs --base --login/)

    await assert.rejects(
      () => runLogin({ launch, env: { ...env, FAKE_STATE_DIR: join(t.dir, 'fs-timeout') }, probeCwd: join(t.dir, 'p'), pollMs: 50, timeoutMs: 400 }),
      (e) => e.code === 'login_timeout',
    )
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 200)
    await assert.rejects(
      () => runLogin({ launch, env: { ...env, FAKE_STATE_DIR: join(t.dir, 'fs-cancel') }, probeCwd: join(t.dir, 'p'), pollMs: 50, signal: ac.signal }),
      (e) => e.code === 'login_cancelled',
    )
    const noMethod = runLogin({ launch, env: { ...env, FAKE_AUTH: 'none', FAKE_STATE_DIR: join(t.dir, 'fs-none') }, probeCwd: join(t.dir, 'p') })
    await assert.rejects(() => noMethod, (e) => e.code === 'login_unsupported')
  } finally { t.cleanup() }
})

test('shellLine：命令行转义', () => {
  assert.equal(shellLine('/a b/kimi', ['acp', '--login'], {}, 'darwin'), `'/a b/kimi' acp --login`)
  assert.equal(shellLine('kimi', ['x'], { A: 'b c' }, 'darwin'), `A='b c' kimi x`)
  assert.equal(shellLine('C:\\k i\\a.exe', [], {}, 'win32'), '"C:\\k i\\a.exe"')
})

test('崩溃重启：进程退出时回合以 error 收尾，下一次 prompt 自动重启并恢复会话（load 重放被屏蔽）', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    const first = await s.driver.prompt({ sessionKey: 'r', text: '先说一句', cwd: t.dir })
    const exits = []
    s.driver.events.on('exit', (e) => exits.push(e))
    await assert.rejects(() => s.driver.prompt({ sessionKey: 'r', text: 'crash', cwd: t.dir }), /进程退出/)
    assert.equal(exits.length, 1)
    assert.equal(exits[0].code, 7)
    const err = s.events.filter((e) => e.type === 'error').at(-1)
    assert.match(err.data.message, /进程退出/)

    const before = s.events.length
    const r = await s.driver.prompt({ sessionKey: 'r', text: '恢复后', cwd: t.dir, resume: true, acpSessionId: first.acpSessionId })
    assert.equal(r.resumed, true)
    assert.equal(r.acpSessionId, first.acpSessionId)
    assert.ok(s.calls().some((c) => c.m === 'loadSession' && c.sessionId === first.acpSessionId))
    const text = s.events.slice(before).filter((e) => e.type === 'text').map((e) => e.data.delta).join('')
    assert.equal(text, 'echo: 恢复后', '历史重放内容不会进入事件流')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('恢复：智能体声明 resume 时用 session/resume；会话找不到时开新会话并报告 resumed=false', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_RESUME: '1' })
  try {
    await s.driver.start(s.member, { env: s.env })
    const first = await s.driver.prompt({ sessionKey: 'x', text: 'a', cwd: t.dir })
    await s.driver.stop()
    await s.driver.start(s.member, { env: s.env })
    const again = await s.driver.prompt({ sessionKey: 'x', text: 'b', cwd: t.dir, resume: true, acpSessionId: first.acpSessionId })
    assert.equal(again.resumed, true)
    assert.ok(s.calls().some((c) => c.m === 'resumeSession'))
    assert.ok(!s.calls().some((c) => c.m === 'loadSession'))

    const lost = await s.driver.prompt({ sessionKey: 'y', text: 'c', cwd: t.dir, resume: true, acpSessionId: 'fake-gone' })
    assert.equal(lost.resumed, false)
    assert.notEqual(lost.acpSessionId, 'fake-gone')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('模型与思考强度：每次 prompt 前与档案对齐，不同才 set_config_option；不在清单里则沿用当前值', async () => {
  const t = tempHome()
  let profile = { agent: { model: null, thoughtLevel: null }, mcpServers: [] }
  const s = setup(t, {}, { getProfile: () => profile })
  try {
    await s.driver.start(s.member, { env: s.env })
    await s.driver.prompt({ sessionKey: 'm1', text: 'model', cwd: t.dir })
    profile = { agent: { model: 'fake-large', thoughtLevel: 'high' }, mcpServers: [] }
    await s.driver.prompt({ sessionKey: 'm1', text: 'model', cwd: t.dir })
    await s.driver.prompt({ sessionKey: 'm1', text: 'thought', cwd: t.dir })
    const said = (k) => s.events.filter((e) => e.type === 'text' && e.sessionId === k).map((e) => e.data.delta).join('')
    assert.equal(said('m1'), 'model=fake-smallmodel=fake-largethought=high', '同一会话里下一条消息就用上新档案')
    const sets = s.calls().filter((c) => c.m === 'setConfigOption').map((c) => [c.configId, c.value])
    assert.deepEqual(sets, [['model', 'fake-large'], ['thought_level', 'high']])
    // 值没变就不再设置
    await s.driver.prompt({ sessionKey: 'm1', text: 'model', cwd: t.dir })
    assert.equal(s.calls().filter((c) => c.m === 'setConfigOption').length, 2)
    // 清单里没有的值：只记日志，沿用当前值
    profile = { agent: { model: 'no-such', thoughtLevel: 'ultra' }, mcpServers: [] }
    await s.driver.prompt({ sessionKey: 'm2', text: 'model', cwd: t.dir })
    assert.equal(s.events.filter((e) => e.type === 'text' && e.sessionId === 'm2').map((e) => e.data.delta).join(''), 'model=fake-small')
    assert.deepEqual(s.events.filter((e) => e.type === 'model' && e.sessionId === 'm1').at(-1).data, { model: 'fake-large', thoughtLevel: 'high' }, '事件里是实际生效的值')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('MCP：档案里的列表传给 session/new 与 session/resume，{{env.KEY}} 只换成成员与环境的变量；缺变量启动失败', async () => {
  const t = tempHome()
  const servers = [
    { name: 'sentry', type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer {{env.SENTRY_TOKEN}}' } },
    { name: 'gh', type: 'stdio', command: 'gh-mcp', args: ['--token', '{{env.SENTRY_TOKEN}}'], env: { GH_TOKEN: '{{env.SENTRY_TOKEN}}' } },
  ]
  const s = setup(t, { FAKE_RESUME: '1', SENTRY_TOKEN: 'from-daemon-env' }, { getProfile: () => ({ agent: {}, mcpServers: servers }) })
  const vars = { SENTRY_TOKEN: 'tok-1' }
  try {
    await s.driver.start(s.member, { env: s.env, vars })
    const first = await s.driver.prompt({ sessionKey: 'h', text: 'mcp', cwd: t.dir })
    const created = s.calls().find((c) => c.m === 'newSession')
    // 档案里的对象写法换成 ACP 的 [{name, value}]；stdio 条目在 ACP 里不带 type
    assert.deepEqual(created.mcpServers[0], { type: 'http', name: 'sentry', url: 'https://mcp.example/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok-1' }] })
    assert.deepEqual(created.mcpServers[1], { name: 'gh', command: 'gh-mcp', args: ['--token', 'tok-1'], env: [{ name: 'GH_TOKEN', value: 'tok-1' }] })
    assert.ok(!JSON.stringify(created.mcpServers).includes('{{env.'), '交给智能体的是替换后的值')

    // 重启后恢复会话也带上同一份列表
    await s.driver.stop()
    await s.driver.start(s.member, { env: s.env, vars })
    await s.driver.prompt({ sessionKey: 'h', text: 'mcp', cwd: t.dir, resume: true, acpSessionId: first.acpSessionId })
    assert.deepEqual(s.calls().find((c) => c.m === 'resumeSession').mcpServers, created.mcpServers)
  } finally { await s.driver.stop(); t.cleanup() }

  const t2 = tempHome()
  const missing = setup(t2, {}, { getProfile: () => ({ agent: {}, mcpServers: [{ name: 'x', type: 'stdio', command: 'c', env: { TOKEN: '{{env.NOPE_TOKEN}}' } }] }) })
  try {
    await assert.rejects(missing.driver.start(missing.member, { env: missing.env, vars: {} }), (e) => e.code === 'mcp_env_missing' && /NOPE_TOKEN/.test(e.message))
    // 身份层变量（子进程环境里有）不对档案开放
    const leak = setup(t2, { FEISHU_APP_SECRET: 'x' }, { getProfile: () => ({ agent: {}, mcpServers: [{ name: 'x', type: 'stdio', command: 'c', args: ['{{env.FEISHU_APP_SECRET}}'] }] }) })
    await assert.rejects(leak.driver.start(leak.member, { env: leak.env, vars: {} }), (e) => e.code === 'mcp_env_missing')
  } finally { await missing.driver.stop(); t2.cleanup() }
})

for (const fakeEnv of [{}, { FAKE_HTTP_MCP: '1', FAKE_RESUME: '1' }]) {
  test(`ACP 会话创建与恢复：标准 mcpServers 为空数组（${fakeEnv.FAKE_RESUME ? 'resume' : 'load'}）`, async () => {
    const t = tempHome()
    const s = setup(t, fakeEnv)
    try {
      await s.driver.start(s.member, { env: s.env })
      const first = await s.driver.prompt({ sessionKey: 'h', text: 'mcp', cwd: t.dir })
      assert.deepEqual(s.calls().find((c) => c.m === 'newSession').mcpServers, [])
      await s.driver.stop()
      await s.driver.start(s.member, { env: s.env })
      const before = s.events.length
      const again = await s.driver.prompt({ sessionKey: 'h', text: 'mcp', cwd: t.dir, resume: true, acpSessionId: first.acpSessionId })
      assert.equal(again.resumed, true)
      assert.equal(again.acpSessionId, first.acpSessionId)
      const restored = s.calls().find((c) => c.m === (fakeEnv.FAKE_RESUME ? 'resumeSession' : 'loadSession'))
      assert.deepEqual(restored.mcpServers, [])
      assert.equal(s.events.slice(before).filter((e) => e.type === 'text').map((e) => e.data.delta).join(''), '[]')
    } finally { await s.driver.stop(); t.cleanup() }
  })
}

test('停止：stop 之后进程已结束，进行中的回合以错误收尾', async () => {
  const t = tempHome()
  const s = setup(t)
  try {
    await s.driver.start(s.member, { env: s.env })
    const p = s.driver.prompt({ sessionKey: 's', text: 'slow', cwd: t.dir })
    await new Promise((r) => setTimeout(r, 150))
    await s.driver.stop()
    const r = await p.catch((e) => e)
    assert.ok(r instanceof Error || r.stopReason === 'cancelled')
    assert.equal(s.driver.status().running, false)
  } finally { t.cleanup() }
})

// ---------- npx/uvx 型成员启动：超时对齐与残缺缓存恢复（issue #101） ----------

/** 成员沙盒的环境覆盖：让驱动把 npx 缓存解析到测试目录里。
 *  同时显式设置沙盒内的 npm_config_cache——`npm run test:product` 会把宿主的 npm_config_cache
 *  继承进测试进程，不覆盖的话清理逻辑不应（也不会）把宿主缓存当成成员缓存来读。 */
function sandboxEnvFor(sandbox) {
  return process.platform === 'win32'
    ? { LOCALAPPDATA: sandbox, npm_config_cache: join(sandbox, 'npm-cache') }
    : { HOME: sandbox, npm_config_cache: join(sandbox, '.npm') }
}

function npxCacheDirOfSandbox(sandbox) {
  return process.platform === 'win32' ? join(sandbox, 'npm-cache', '_npx') : join(sandbox, '.npm', '_npx')
}

test('npx 缓存解析：只接受沙盒内的 npm_config_cache，宿主注入的缓存路径不会成为清理目标', () => {
  const win = process.platform === 'win32'
  const sandbox = win ? 'C:\\chorus\\members\\alice\\home\\AppData\\Local' : '/chorus/members/alice/home'
  const expected = win ? join(sandbox, 'npm-cache', '_npx') : join(sandbox, '.npm', '_npx')
  const hostCache = win ? 'C:\\Users\\host\\AppData\\Local\\npm-cache' : '/Users/host/.npm'
  assert.equal(npxCacheDirOf(win ? { LOCALAPPDATA: sandbox, npm_config_cache: hostCache } : { HOME: sandbox, npm_config_cache: hostCache }), expected)
  assert.equal(npxCacheDirOf({ [win ? 'LOCALAPPDATA' : 'HOME']: sandbox }), expected)
  // 沙盒内显式缓存路径按原样解析
  const nested = win ? join(sandbox, 'custom-cache') : join(sandbox, 'custom-cache')
  assert.equal(npxCacheDirOf({ [win ? 'LOCALAPPDATA' : 'HOME']: sandbox, npm_config_cache: nested }), join(nested, '_npx'))
})

test('npx 启动：初始化慢时按运行器超时等待，不受直启默认超时影响', async () => {
  const t = tempHome()
  // 直启默认 60ms 必杀 250ms 的慢初始化；运行器超时 1500ms 应等到它完成
  const s = setup(t, { FAKE_INIT_DELAY_MS: '250' }, { startTimeoutMs: 60, runnerStartTimeoutMs: 1500 })
  s.launch.via = 'npx'
  try {
    await s.driver.start(s.member, { env: s.env })
    assert.equal(s.driver.status().running, true)
    const r = await s.driver.prompt({ sessionKey: 'slow-init', text: '你好', cwd: t.dir })
    assert.equal(r.stopReason, 'end_turn')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('直启不放宽：初始化慢仍按默认超时失败', async () => {
  const t = tempHome()
  const s = setup(t, { FAKE_INIT_DELAY_MS: '250' }, { startTimeoutMs: 60, runnerStartTimeoutMs: 1500 })
  try {
    await assert.rejects(() => s.driver.start(s.member, { env: s.env }), (e) => e.code === 'agent_start_failed' && /超时/.test(e.message))
    assert.equal(s.driver.status().running, false)
  } finally { await s.driver.stop(); t.cleanup() }
})

test('npx 残缺缓存：初始化早退会清理成员沙盒的 _npx，下一次启动自动恢复', async () => {
  const t = tempHome()
  const sandbox = join(t.dir, 'sandbox')
  const npxDir = npxCacheDirOfSandbox(sandbox)
  mkdirSync(join(npxDir, 'abc123', 'node_modules'), { recursive: true })
  writeFileSync(join(npxDir, 'abc123', 'node_modules', 'leftover'), 'broken')
  const s = setup(t, { FAKE_INIT_EXIT: '1', ...sandboxEnvFor(sandbox) })
  s.launch.via = 'npx'
  try {
    // 残缺缓存让适配器 import 失败：两次尝试都早退，启动报错，但缓存已被清掉
    await assert.rejects(() => s.driver.start(s.member, { env: s.env }), (e) => e.code === 'agent_start_failed')
    assert.equal(existsSync(npxDir), false, '残缺 _npx 目录应被清理')
    // 直接重试：不再复用半成品目录，正常启动
    delete s.env.FAKE_INIT_EXIT
    await s.driver.start(s.member, { env: s.env })
    assert.equal(s.driver.status().running, true)
    const r = await s.driver.prompt({ sessionKey: 'k', text: '你好', cwd: t.dir })
    assert.equal(r.stopReason, 'end_turn')
  } finally { await s.driver.stop(); t.cleanup() }
})

test('npx 残缺缓存：同一次启动里清理后自动重试一次即可恢复', async () => {
  const t = tempHome()
  const sandbox = join(t.dir, 'sandbox')
  const npxDir = npxCacheDirOfSandbox(sandbox)
  mkdirSync(join(npxDir, 'abc123'), { recursive: true })
  writeFileSync(join(npxDir, 'abc123', 'leftover'), 'broken')
  // 标记文件在时早退一次（模拟残缺缓存只在第一次触发）；清缓存重试后标记已耗掉
  const once = join(t.dir, 'exit-once')
  writeFileSync(once, '1')
  const s = setup(t, { FAKE_INIT_EXIT_ONCE: once, ...sandboxEnvFor(sandbox) })
  s.launch.via = 'npx'
  try {
    await s.driver.start(s.member, { env: s.env })
    assert.equal(s.driver.status().running, true)
    assert.equal(existsSync(npxDir), false, '残缺 _npx 目录应被清理')
    assert.equal(existsSync(once), false, '早退只发生一次')
    const r = await s.driver.prompt({ sessionKey: 'k', text: '你好', cwd: t.dir })
    assert.equal(r.stopReason, 'end_turn')
  } finally { await s.driver.stop(); t.cleanup() }
})
