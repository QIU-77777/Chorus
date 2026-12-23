import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './browser.mjs'

const ROOT = join(fileURLToPath(new URL('../..', import.meta.url)))
const PUBLIC = join(ROOT, 'admin', 'public')
const ORIGIN = 'http://trace.test'
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }

const mockTurns = [
  {
    runId: 'r_1', index: 1, sessionKey: 'chat:1', startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:06.000Z', status: 'completed', tokens: { input: 100, output: 20 },
    userMessage: { text: '检查支付回调。\n核对最近一笔订单。', senderName: '小林', at: '2026-12-05T10:00:00.000Z' },
    events: [
      { id: 'u1', type: 'user', startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', title: '小林', content: '检查支付回调。\n核对最近一笔订单。' },
      { id: 'c1', type: 'context', startAt: '2026-12-05T10:00:00.100Z', endAt: '2026-12-05T10:00:01.100Z', title: '完整提示词', summary: '身份与群规则', content: '你是支付助手。\n完整提示词：检查回调签名。' },
      { id: 't1', type: 'thought', startAt: '2026-12-05T10:00:01.100Z', endAt: '2026-12-05T10:00:03.100Z', title: '定位回调', content: '先读取日志，再检查验签代码。', metadata: {} },
      { id: 'p1', type: 'plan', startAt: '2026-12-05T10:00:02.000Z', endAt: '2026-12-05T10:00:02.500Z', title: '检查步骤', content: '1. 读取日志\n2. 检查验签' },
      { id: 'tool1', type: 'tool_call', startAt: '2026-12-05T10:00:02.000Z', endAt: '2026-12-05T10:00:05.000Z', title: '读取日志', tool: { name: 'read_file', kind: 'read', status: 'completed', input: { path: '/var/log/pay.log' }, output: 'signature mismatch' }, metadata: { source: 'acp' } },
      { id: 'permission1', type: 'permission', startAt: '2026-12-05T10:00:05.000Z', endAt: '2026-12-05T10:00:05.000Z', title: '读取日志权限', content: '允许读取支付日志', metadata: { decision: 'allow' } },
      { id: 'm1', type: 'message', startAt: '2026-12-05T10:00:05.000Z', endAt: '2026-12-05T10:00:06.000Z', title: '答复', summary: '重复摘要不应显示', content: '回调签名校验失败，需要检查时间戳。' },
      { id: 'usage1', type: 'usage', startAt: '2026-12-05T10:00:06.000Z', endAt: '2026-12-05T10:00:06.000Z', tokens: { input: 100, output: 20 } },
    ],
  },
  {
    runId: 'r_2', index: 2, sessionKey: 'chat:1', startedAt: '2026-12-05T10:00:10.000Z', endedAt: '2026-12-05T10:00:12.000Z', status: 'failed',
    userMessage: { text: '修复验签', senderName: '小林', at: '2026-12-05T10:00:10.000Z' },
    events: [
      { id: 'u2', type: 'user', startAt: '2026-12-05T10:00:10.000Z', endAt: '2026-12-05T10:00:10.000Z', title: '小林', content: '修复验签' },
      { id: 'e2', type: 'error', startAt: '2026-12-05T10:00:11.000Z', endAt: '2026-12-05T10:00:12.000Z', title: '执行错误', content: '无法写入受保护的文件' },
    ],
  },
  {
    runId: 'r_3', index: 3, sessionKey: 'chat:1', startedAt: '2026-12-05T10:00:20.000Z', endedAt: '2026-12-05T10:00:24.000Z', status: 'completed', tokens: { input: 30, output: 10 },
    userMessage: { text: '比较两种方案', senderName: '小林', at: '2026-12-05T10:00:20.000Z' },
    events: [
      { id: 'u3', type: 'user', startAt: '2026-12-05T10:00:20.000Z', endAt: '2026-12-05T10:00:20.000Z', title: '小林', content: '比较两种方案' },
      { id: 't3', type: 'thought', startAt: '2026-12-05T10:00:20.100Z', endAt: '2026-12-05T10:00:21.500Z', title: '模型思考', content: '先比较两种方案的成本和可靠性。' },
      { id: 'm3', type: 'message', startAt: '2026-12-05T10:00:21.500Z', endAt: '2026-12-05T10:00:24.000Z', title: '助手文本', content: '推荐使用共享任务板，并保留单写者调度。' },
    ],
  },
]

function fixtureHtml(runPage = false) {
  const root = runPage
    ? '<div class="shell"><aside class="side">Chorus</aside><main class="main"><div class="page run-page"><p>返回 Bot</p><div class="run-head" style="block-size:180px"><h1>运行详情</h1></div><section class="card"><div class="section trace-page-section"><div id="root" data-testid="run-trace"></div></div></section></div></main></div>'
    : '<div id="root"></div>'
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css">${runPage ? '' : '<style>body{padding:20px;margin:0}#root{max-width:1100px;margin:auto}</style>'}</head><body>${root}<script type="module">
    import { h, render } from '/vendor/preact.module.mjs'
    import { html } from '/ui/html.js'
    import { TraceView } from '/components/trace-view.js'
    const turns = ${JSON.stringify(mockTurns)}
    window.__traceTurns = turns
    window.__renderTrace = (props = {}) => render(h(TraceView, { turns, ${runPage ? "className: 'trace-view-page'," : ''} ...props }), document.getElementById('root'))
    window.__renderTrace()
  </script></body></html>`
}

let browser = null
let context
let page
const problems = []
// skip 条件在用例注册时确定；浏览器不可用时所有 UI 用例标记跳过而不是在 before 里报错
let browserErr = null
try {
  browser = await launchBrowser()
} catch (err) {
  browserErr = err
}
const skip = browserErr ? { skip: `没有可用的浏览器：${browserErr.message}` } : {}
const withBrowser = (name, fn) => test(name, skip, fn)

test.before(async () => {
  if (!browser) return
  context = await browser.newContext({ viewport: { width: 1200, height: 900 }, timezoneId: 'Asia/Shanghai' })
  page = await context.newPage()
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'warning' && message.text().includes('[copy]')) problems.push(message.text())
  })
  await page.route(`${ORIGIN}/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname
    if (pathname === '/' || pathname === '/run') return route.fulfill({ contentType: 'text/html', body: fixtureHtml(pathname === '/run') })
    const file = join(PUBLIC, pathname)
    try {
      const body = await readFile(file)
      return route.fulfill({ contentType: TYPES[extname(file)] || 'application/octet-stream', body })
    } catch {
      return route.fulfill({ status: 404, body: 'not found' })
    }
  })
  await page.goto(ORIGIN)
  await page.getByTestId('trace-view').waitFor()
})

test.after(async () => {
  await context?.close()
  await browser?.close()
})

test.beforeEach(async () => {
  if (!page) return
  await page.setViewportSize({ width: 1200, height: 900 })
  if (new URL(page.url()).pathname !== '/') await page.goto(ORIGIN)
  await page.getByTestId('trace-view').waitFor()
  await page.evaluate(async () => {
    const { render } = await import('/vendor/preact.module.mjs')
    render(null, document.getElementById('root'))
    window.__renderTrace()
  })
})

async function openLongRunDetail() {
  await page.goto(`${ORIGIN}/run`)
  await page.getByTestId('trace-view').waitFor()
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    const tool = turns[0].events.find((event) => event.id === 'tool1')
    tool.title = '维护合并后的 AOCI: python3 - ' + 'import subprocess,json; '.repeat(60)
    tool.tool.input = { command: 'python3 - ' + 'import subprocess,json; '.repeat(60) }
    tool.tool.output = Array.from({ length: 180 }, (_, i) => `日志 ${i + 1}: signature mismatch`).join('\n')
    turns[0].events.push(...Array.from({ length: 80 }, (_, i) => ({ ...tool, id: `long-tool-${i}` })))
    window.__longTraceTurns = turns
    window.__renderTrace({ turns })
  })
  await page.locator('[data-trace-event$="-tool1"]').click()
  await page.getByTestId('trace-inspector').waitFor({ state: 'visible' })
}

withBrowser('默认不渲染拥挤的三泳道时间线', async () => {
  assert.equal(await page.getByTestId('trace-timeline').count(), 0)
  assert.equal(await page.locator('.trace-lane, .trace-bar, .trace-chart').count(), 0)
  assert.equal(await page.locator('[data-trace-event$="-usage1"]').count(), 0, 'usage 不生成独立事件行')
})

withBrowser('轨迹事件固定单行高度，长文本不换行', async () => {
  const rows = page.locator('.trace-event-row')
  const layout = await rows.evaluateAll((els) => els.map((el) => {
    const body = el.querySelector('.trace-event-body')
    const style = getComputedStyle(body)
    return { height: el.getBoundingClientRect().height, whiteSpace: style.whiteSpace, display: style.display, overflow: style.overflow, textOverflow: style.textOverflow }
  }))
  assert.ok(layout.length > 0)
  assert.ok(layout.every((item) => Math.abs(item.height - layout[0].height) <= 1), JSON.stringify(layout))
  assert.ok(layout.every((item) => item.whiteSpace === 'nowrap' && item.display === 'block' && item.overflow === 'hidden' && item.textOverflow === 'ellipsis'), JSON.stringify(layout))
})

withBrowser('轮次用户文本单行显示，字号与事件一致并加粗', async () => {
  const query = page.locator('[data-run-id="r_1"] .trace-turn-query')
  const style = await query.evaluate((el) => {
    const computed = getComputedStyle(el)
    return { whiteSpace: computed.whiteSpace, overflow: computed.overflow, textOverflow: computed.textOverflow, fontSize: computed.fontSize, fontWeight: computed.fontWeight }
  })
  const eventFontSize = await page.locator('[data-run-id="r_1"] .trace-event-body').first().evaluate((el) => getComputedStyle(el).fontSize)
  assert.equal(style.whiteSpace, 'nowrap')
  assert.equal(style.overflow, 'hidden')
  assert.equal(style.textOverflow, 'ellipsis')
  assert.equal(style.fontSize, eventFontSize)
  assert.ok(Number(style.fontWeight) >= 600, JSON.stringify(style))
})

withBrowser('轮次标题带用户发言胶囊并完整展示 query，不重复正文', async () => {
  const turn = page.locator('[data-run-id="r_1"]')
  const heading = turn.getByRole('heading', { level: 3 })
  assert.match(await heading.innerText(), /USER/)
  assert.match(await heading.innerText(), /检查支付回调/)
  assert.match(await heading.innerText(), /核对最近一笔订单/)
  assert.match(await turn.locator('.trace-turn-head').innerText(), /已完成/)
  assert.match(await turn.locator('.trace-turn-head').innerText(), /6 秒/)
  assert.match(await turn.locator('.trace-turn-head').innerText(), /120 token/)
  assert.equal(await turn.locator('.trace-user-text').count(), 0)
  assert.equal(await page.locator('[data-trace-event$="-u1"]').count(), 0)
})

withBrowser('零基轮次索引显示为第一轮', async () => {
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    turns[0].index = 0
    window.__renderTrace({ turns })
  })
  assert.match(await page.locator('[data-run-id="r_1"] .trace-turn-head').innerText(), /第 1 轮/)
  assert.doesNotMatch(await page.locator('[data-run-id="r_1"] .trace-turn-head').innerText(), /第 0 轮/)
})

withBrowser('点击 USER 整行查看完整消息、发送者和消息发送时间', async () => {
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    turns[0].userMessage.text = '检查支付回调。\n核对最近一笔订单。\n保留完整消息 <script>原文</script>'
    turns[0].userMessage.at = '2026-12-05T09:59:58.000Z'
    turns[0].events[0].content = '检查支付回调。'
    window.__renderTrace({ turns })
  })
  const turn = page.locator('[data-run-id="r_1"]')
  const row = turn.getByRole('button', { name: /USER.*检查支付回调/s })
  assert.equal(await row.count(), 1)
  await row.locator('.trace-turn-facts').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.equal(await inspector.locator('.trace-event-label').innerText(), 'USER')
  assert.equal(await inspector.locator('.trace-prose').innerText(), '检查支付回调。\n核对最近一笔订单。\n保留完整消息 <script>原文</script>')
  assert.match(await inspector.locator('.trace-inspector-facts').innerText(), /发送者\s*小林/)
  assert.match(await inspector.locator('.trace-inspector-facts').innerText(), /发送时间\s*2026\/12\/5 17:59:58/)
  assert.equal(await inspector.locator('script').count(), 0)
  assert.equal(await row.getAttribute('aria-expanded'), 'true')
  assert.equal(await turn.locator('.trace-events [data-event-type="user"]').count(), 0, 'USER 消息不重复生成事件行')
})

withBrowser('USER 详情兼容仅有轮次消息和仅有 user 事件的轨迹', async () => {
  for (const source of ['message', 'event']) {
    await page.evaluate((source) => {
      const turns = structuredClone(window.__traceTurns)
      if (source === 'message') turns[0].events = turns[0].events.filter((event) => event.type !== 'user')
      else delete turns[0].userMessage
      window.__renderTrace({ turns })
    }, source)
    const row = page.locator('[data-run-id="r_1"]').getByRole('button', { name: /USER.*检查支付回调/s })
    assert.equal(await row.count(), 1, source)
    await row.click()
    const inspector = page.getByTestId('trace-inspector')
    await inspector.waitFor({ state: 'visible' })
    assert.equal(await inspector.locator('.trace-prose').innerText(), '检查支付回调。\n核对最近一笔订单。', source)
    assert.match(await inspector.locator('.trace-inspector-facts').innerText(), /发送时间\s*2026\/12\/5 18:00:00/)
    await page.getByRole('button', { name: '关闭详情' }).click()
    await inspector.waitFor({ state: 'hidden' })
  }
})

withBrowser('USER 详情可通过 Enter 和 Space 打开，Escape 关闭后返回触发行', async () => {
  const row = page.locator('[data-run-id="r_1"]').getByRole('button', { name: /USER.*检查支付回调/s })
  assert.equal(await row.count(), 1)
  for (const key of ['Enter', 'Space']) {
    await row.focus()
    await page.keyboard.press(key)
    const inspector = page.getByTestId('trace-inspector')
    await inspector.waitFor({ state: 'visible' })
    assert.match(await inspector.innerText(), /核对最近一笔订单/)
    await page.keyboard.press('Escape')
    await inspector.waitFor({ state: 'hidden' })
    assert.equal(await row.evaluate((el) => document.activeElement === el), true)
    assert.equal(await row.getAttribute('aria-expanded'), 'false')
  }
})

withBrowser('USER 详情在实时刷新后显示最新消息，user 事件被截断时保持打开', async () => {
  const row = page.locator('[data-run-id="r_1"]').getByRole('button', { name: /USER.*检查支付回调/s })
  assert.equal(await row.count(), 1)
  await row.click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    turns[0].userMessage.text = '更新后的用户消息。\n仍然保留完整内容。'
    turns[0].userMessage.senderName = '小陈'
    turns[0].events = turns[0].events.filter((event) => event.type !== 'user')
    window.__renderTrace({ turns })
  })
  await inspector.getByText('更新后的用户消息。\n仍然保留完整内容。', { exact: true }).waitFor()
  assert.match(await inspector.locator('.trace-inspector-facts').innerText(), /发送者\s*小陈/)
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    delete turns[0].userMessage
    turns[0].events = turns[0].events.filter((event) => event.type !== 'user')
    window.__renderTrace({ turns })
  })
  await inspector.waitFor({ state: 'hidden' })
})

withBrowser('运行详情页的 USER 消息复用内嵌详情，手机上没有横向溢出', async () => {
  await page.goto(`${ORIGIN}/run`)
  await page.getByTestId('trace-view').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  const row = page.locator('[data-run-id="r_1"]').getByRole('button', { name: /USER.*检查支付回调/s })
  assert.equal(await row.count(), 1)
  await row.click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.equal(await inspector.evaluate((el) => el.matches(':modal')), false)
  assert.match(await inspector.locator('.trace-prose').innerText(), /核对最近一笔订单/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
})

withBrowser('事件为无卡片线性列表，正文保持文本', async () => {
  const row = page.locator('[data-trace-event$="-tool1"]')
  assert.equal(await row.evaluate((el) => el.tagName), 'BUTTON')
  const style = await row.evaluate((el) => {
    const computed = getComputedStyle(el)
    return { border: computed.borderTopWidth, radius: computed.borderTopLeftRadius, shadow: computed.boxShadow, background: computed.backgroundColor }
  })
  assert.deepEqual(style, { border: '0px', radius: '6px', shadow: 'none', background: 'rgba(0, 0, 0, 0)' })
  const message = page.locator('[data-trace-event$="-m1"]')
  assert.match(await message.innerText(), /回调签名校验失败，需要检查时间戳/)
  assert.doesNotMatch(await message.innerText(), /重复摘要不应显示/)
  assert.equal(await page.locator('[data-trace-event$="-usage1"]').count(), 0)
})

withBrowser('事件归入四种 DSH 语义胶囊，不使用无意义符号', async () => {
  const expected = [
    ['c1', 'SYSTEM'], ['t1', 'ASSISTANT'], ['p1', 'ASSISTANT'],
    ['tool1', 'TOOL'], ['permission1', 'TOOL'], ['m1', 'ASSISTANT'], ['e2', 'ASSISTANT'],
  ]
  for (const [id, label] of expected) {
    const row = page.locator(`[data-trace-event$="-${id}"]`)
    assert.equal(await row.locator('.trace-event-label').innerText(), label)
    assert.equal(await row.locator('.trace-event-icon').count(), 0)
  }
  assert.match(await page.locator('[data-trace-event$="-e2"]').innerText(), /执行错误/)
})

withBrowser('连续 ASSISTANT 思考和回答合并为一行，详情分区展示且元数据在顶部', async () => {
  assert.equal(await page.locator('[data-run-id="r_1"] .trace-event-assistant').count(), 2, '工具调用前后的 ASSISTANT 不合并')
  const turn = page.locator('[data-run-id="r_3"]')
  assert.equal(await turn.locator('.trace-event-row').count(), 1)
  const row = turn.locator('[data-trace-event$="-assistant-t3"]')
  assert.match(await row.innerText(), /推荐使用共享任务板/)
  await row.click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.match(await inspector.innerText(), /先比较两种方案的成本和可靠性/)
  assert.match(await inspector.innerText(), /推荐使用共享任务板/)
  assert.equal(await inspector.locator('.trace-reasoning').count(), 1)
  assert.equal(await inspector.locator('.trace-prose').count(), 1)
  const reasoningBackground = await inspector.locator('.trace-reasoning').evaluate((el) => getComputedStyle(el).backgroundColor)
  assert.notEqual(reasoningBackground, 'rgba(0, 0, 0, 0)')
  const order = await inspector.evaluate((el) => {
    const top = (selector) => el.querySelector(selector)?.getBoundingClientRect().top ?? -1
    return { reasoning: top('.trace-reasoning'), answer: top('.trace-prose'), facts: top('.trace-inspector-facts') }
  })
  assert.ok(order.facts < order.reasoning && order.reasoning < order.answer, JSON.stringify(order))
})

withBrowser('搜索框使用与外容器协调的圆角、描边和浅色背景', async () => {
  const style = await page.getByTestId('trace-search').evaluate((el) => {
    const computed = getComputedStyle(el)
    const root = getComputedStyle(document.documentElement)
    return {
      borderTop: computed.borderTopWidth,
      borderRight: computed.borderRightWidth,
      borderStyle: computed.borderTopStyle,
      borderColor: computed.borderTopColor,
      radius: parseFloat(computed.borderTopRightRadius),
      containerRadius: parseFloat(root.getPropertyValue('--radius')),
      background: computed.backgroundColor,
      appearance: computed.appearance,
    }
  })
  assert.equal(style.borderTop, '1px')
  assert.equal(style.borderRight, '1px')
  assert.equal(style.borderStyle, 'solid')
  assert.notEqual(style.borderColor, 'rgb(0, 0, 0)')
  assert.ok(style.radius >= style.containerRadius, JSON.stringify(style))
  assert.notEqual(style.background, 'rgba(0, 0, 0, 0)')
  assert.equal(style.appearance, 'none')
})

withBrowser('上下文、思考和工具默认一行，点击打开完整详情检查器', async () => {
  const contextRow = page.locator('[data-trace-event$="-c1"]')
  const thought = page.locator('[data-trace-event$="-t1"]')
  assert.equal(await contextRow.getByText('查看提示词').count(), 1)
  assert.equal(await contextRow.locator('pre').count(), 0)
  assert.equal(await thought.locator('pre').count(), 0)
  const tool = page.locator('[data-trace-event$="-tool1"]')
  assert.match(await tool.innerText(), /read_file/)
  assert.match(await tool.innerText(), /\/var\/log\/pay.log/)
  assert.match(await tool.innerText(), /18:00:02/)
  await contextRow.click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.match(await inspector.innerText(), /完整提示词：检查回调签名/)
  assert.match(await inspector.innerText(), /2026\/12\/5 18:00:00/)
  assert.match(await inspector.innerText(), /2026\/12\/5 18:00:06/)
  assert.match(await inspector.innerText(), /回合开始时间/)
  assert.match(await inspector.innerText(), /回合结束时间/)
  assert.match(await inspector.innerText(), /回合耗时/)
  assert.match(await inspector.innerText(), /回合总 Token/)
  assert.match(await inspector.innerText(), /6 秒/)
  const panelBox = await inspector.boundingBox()
  const viewBox = await page.getByTestId('trace-view').boundingBox()
  assert.ok(Math.abs(panelBox.x + panelBox.width - (viewBox.x + viewBox.width)) <= 1, '宽屏检查器应与轨迹容器右侧对齐')
  await page.getByRole('button', { name: '关闭详情' }).click()
  await inspector.waitFor({ state: 'hidden' })
  await thought.click()
  await inspector.waitFor({ state: 'visible' })
  assert.match(await inspector.innerText(), /先读取日志，再检查验签代码/)
  assert.doesNotMatch(await inspector.innerText(), /元数据/, '空 metadata 不渲染元数据区块')
  await page.keyboard.press('Escape')
  await inspector.waitFor({ state: 'hidden' })
  await tool.click()
  assert.match(await inspector.innerText(), /"path": "\/var\/log\/pay.log"/)
  assert.match(await inspector.innerText(), /signature mismatch/)
  assert.match(await inspector.innerText(), /120 token/)
  assert.match(await inspector.innerText(), /元数据/)
  assert.match(await inspector.innerText(), /"source": "acp"/)
})

withBrowser('宽屏轨迹与详情占据同一容器的两栏，全局滚动时一起移动', async () => {
  await page.evaluate(() => {
    const root = document.getElementById('root')
    root.classList.add('card')
    root.style.padding = '24px'
    const head = document.createElement('div')
    head.dataset.testid = 'mock-run-head'
    head.style.height = '140px'
    document.body.prepend(head)
    const footer = document.createElement('div')
    footer.dataset.testid = 'mock-footer'
    footer.style.height = '600px'
    document.body.append(footer)
    window.dispatchEvent(new Event('resize'))
  })
  try {
    await page.locator('[data-trace-event$="-tool1"]').click()
    const inspector = page.getByTestId('trace-inspector')
    await inspector.waitFor({ state: 'visible' })
    const layout = await page.evaluate(() => ({
      headBottom: document.querySelector('[data-testid="mock-run-head"]').getBoundingClientRect().bottom,
      cardTop: document.querySelector('.card').getBoundingClientRect().top,
      cardRight: document.querySelector('.card').getBoundingClientRect().right,
      inspectorTop: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().top,
      inspectorRight: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().right,
      inspectorLeft: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().left,
      searchRight: document.querySelector('[data-testid="trace-search"]').getBoundingClientRect().right,
      inspectorBackground: getComputedStyle(document.querySelector('[data-testid="trace-inspector"]')).backgroundColor,
      cardBackground: getComputedStyle(document.querySelector('.card')).backgroundColor,
      inspectorBorderTop: getComputedStyle(document.querySelector('[data-testid="trace-inspector"]')).borderTopWidth,
      inspectorBorderRight: getComputedStyle(document.querySelector('[data-testid="trace-inspector"]')).borderRightWidth,
      inspectorShadow: getComputedStyle(document.querySelector('[data-testid="trace-inspector"]')).boxShadow,
      inspectorTopRadius: getComputedStyle(document.querySelector('[data-testid="trace-inspector"]')).borderTopRightRadius,
      view: document.querySelector('[data-testid="trace-view"]').getBoundingClientRect().toJSON(),
      workspace: document.querySelector('.trace-workspace').getBoundingClientRect().toJSON(),
      inspectorBottom: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().bottom,
    }))
    assert.ok(Math.abs(layout.inspectorTop - layout.view.top) <= 1, JSON.stringify(layout))
    assert.ok(Math.abs(layout.inspectorRight - layout.view.right) <= 1, JSON.stringify(layout))
    assert.ok(layout.inspectorBottom <= layout.view.bottom + 1, JSON.stringify(layout))
    assert.ok(layout.workspace.right <= layout.inspectorLeft + 1, JSON.stringify(layout))
    assert.ok(layout.inspectorTop >= layout.headBottom, JSON.stringify(layout))
    assert.ok(layout.searchRight <= layout.inspectorLeft + 1, JSON.stringify(layout))
    assert.equal(layout.inspectorBackground, layout.cardBackground, JSON.stringify(layout))
    assert.equal(layout.inspectorBorderTop, '0px', JSON.stringify(layout))
    assert.equal(layout.inspectorBorderRight, '0px', JSON.stringify(layout))
    assert.equal(layout.inspectorShadow, 'none', JSON.stringify(layout))
    assert.ok(parseFloat(layout.inspectorTopRadius) > 0, JSON.stringify(layout))
    await page.evaluate(() => window.scrollTo(0, 100))
    await page.waitForFunction(() => scrollY === 100)
    const moved = await inspector.boundingBox()
    const view = await page.getByTestId('trace-view').boundingBox()
    assert.ok(Math.abs(moved.y - view.y) <= 1, JSON.stringify({ moved, view }))
    assert.ok(Math.abs(moved.y - (layout.inspectorTop - 100)) <= 1, JSON.stringify({ moved, layout }))
    assert.ok(moved.y + moved.height <= view.y + view.height + 1, JSON.stringify({ moved, view }))
  } finally {
    await page.evaluate(() => {
      const root = document.getElementById('root')
      root.classList.remove('card')
      root.style.padding = ''
      document.querySelector('[data-testid="mock-run-head"]')?.remove()
      document.querySelector('[data-testid="mock-footer"]')?.remove()
      window.scrollTo(0, 0)
      window.dispatchEvent(new Event('resize'))
    })
  }
})

withBrowser('分栏中的截断提示与搜索结果保持在左栏顶部，不覆盖事件和详情', async () => {
  await page.goto(`${ORIGIN}/run`)
  await page.getByTestId('trace-view').waitFor()
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.evaluate(() => window.__renderTrace({ truncated: true }))
  await page.locator('[data-trace-event$="-tool1"]').click()
  await page.getByTestId('trace-search').fill('signature mismatch')
  const layout = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON()
    return {
      view: box('.trace-view'), panel: box('.trace-inspector'), workspace: box('.trace-workspace'),
      notice: box('.trace-notice'), result: box('.trace-result-count'), search: box('.trace-search'),
    }
  })
  assert.ok(layout.notice.right <= layout.panel.left + 1, JSON.stringify(layout))
  assert.ok(layout.result.right <= layout.panel.left + 1, JSON.stringify(layout))
  assert.ok(layout.result.bottom <= layout.workspace.top + 1, JSON.stringify(layout))
  assert.ok(layout.search.bottom <= layout.workspace.top + 1, JSON.stringify(layout))
  assert.ok(layout.panel.bottom <= layout.view.bottom + 1, JSON.stringify(layout))
})

withBrowser('详情事实字段单列左对齐', async () => {
  await page.locator('[data-trace-event$="-c1"]').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  const layout = await inspector.locator('.trace-inspector-facts').evaluate((el) => {
    const style = getComputedStyle(el)
    const fields = [...el.children].map((child) => child.getBoundingClientRect().x)
    const values = [...el.querySelectorAll('dd')].map((dd) => getComputedStyle(dd).textAlign)
    const rows = [...el.children].map((child) => {
      const rowStyle = getComputedStyle(child)
      const label = child.querySelector('dt').getBoundingClientRect()
      const value = child.querySelector('dd').getBoundingClientRect()
      return { display: rowStyle.display, direction: rowStyle.flexDirection, labelY: label.y, valueY: value.y, labelRight: label.right, valueLeft: value.left }
    })
    return { display: style.display, direction: style.flexDirection, fields, values, rows }
  })
  assert.equal(layout.display, 'flex')
  assert.equal(layout.direction, 'column')
  assert.ok(layout.fields.every((x) => Math.abs(x - layout.fields[0]) <= 1), '四个字段应在同一列')
  assert.ok(layout.values.every((value) => value === 'start'), '字段值应左对齐')
  assert.ok(layout.rows.every((row) => row.display === 'flex' && row.direction === 'row'), '每个字段的键和值应左右排列')
  assert.ok(layout.rows.every((row) => Math.abs(row.labelY - row.valueY) <= 1 && row.valueLeft >= row.labelRight), '键和值应在同一行')
})

withBrowser('详情切换事件后关闭，焦点返回首次打开的触发行', async () => {
  const contextRow = page.locator('[data-trace-event$="-c1"]')
  const thought = page.locator('[data-trace-event$="-t1"]')
  const inspector = page.getByTestId('trace-inspector')
  await contextRow.click()
  await inspector.waitFor({ state: 'visible' })
  await thought.click()
  assert.match(await inspector.innerText(), /先读取日志/)
  await page.getByRole('button', { name: '关闭详情' }).click()
  await inspector.waitFor({ state: 'hidden' })
  assert.equal(await contextRow.evaluate((el) => document.activeElement === el), true)
})

withBrowser('实时轨迹刷新后检查器使用最新事件，事件消失时关闭详情', async () => {
  const thought = page.locator('[data-trace-event$="-t1"]')
  const inspector = page.getByTestId('trace-inspector')
  await thought.click()
  await inspector.waitFor({ state: 'visible' })
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    const event = turns[0].events.find((item) => item.id === 't1')
    event.title = '更新后的思考'
    event.content = '实时刷新后的完整思考内容。'
    event.endAt = '2026-12-05T10:00:04.100Z'
    window.__renderTrace({ turns })
  })
  await inspector.getByRole('heading', { name: '更新后的思考' }).waitFor()
  assert.match(await inspector.innerText(), /实时刷新后的完整思考内容/)
  assert.match(await inspector.innerText(), /6 秒/)
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    turns[0].events = turns[0].events.filter((item) => item.id !== 't1')
    window.__renderTrace({ turns })
  })
  await inspector.waitFor({ state: 'hidden' })
})

withBrowser('搜索只过滤事件流，并可清除查询', async () => {
  await page.getByTestId('trace-search').fill('signature mismatch')
  assert.equal(await page.getByTestId('trace-turn').count(), 1)
  assert.equal(await page.locator('[data-trace-event$="-tool1"]').count(), 1)
  assert.equal(await page.locator('[data-trace-event$="-m1"]').count(), 0)
  await page.getByRole('button', { name: '清除搜索' }).click()
  assert.equal(await page.getByTestId('trace-search').inputValue(), '')
  assert.equal(await page.locator('[data-trace-event$="-m1"]').count(), 1)
  await page.getByTestId('trace-search').fill('不存在的轨迹内容')
  await page.getByText('没有匹配的轨迹内容').waitFor()
})

withBrowser('窄屏轨迹与详情在容器内上下排列，页面没有横向溢出', async () => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-trace-event$="-tool1"]').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.equal(await inspector.evaluate((el) => el.matches(':modal')), false)
  const dimensions = await page.evaluate(() => ({
    pageWidth: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
    panel: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().toJSON(),
    workspace: document.querySelector('.trace-workspace').getBoundingClientRect().toJSON(),
    view: document.querySelector('.trace-view').getBoundingClientRect().toJSON(),
  }))
  assert.ok(dimensions.pageWidth <= dimensions.viewport + 1, JSON.stringify(dimensions))
  assert.ok(dimensions.panel.width <= dimensions.viewport + 1)
  assert.ok(dimensions.panel.top >= dimensions.workspace.bottom - 1, JSON.stringify(dimensions))
  assert.ok(dimensions.panel.bottom <= dimensions.view.bottom + 1, JSON.stringify(dimensions))
})

withBrowser('轨迹按容器宽度切换左右与上下排列，两栏始终占据实际布局空间', async () => {
  const sidebarStyle = await page.addStyleTag({ content: '#root{max-width:none;inline-size:calc(100% - 264px);margin:0}' })
  await page.locator('[data-trace-event$="-tool1"]').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.equal(await inspector.evaluate((el) => el.matches(':modal')), false, '1200px 视口减去侧栏后容器仍较宽')
  await page.setViewportSize({ width: 900, height: 844 })
  await page.waitForFunction(() => {
    const inspector = document.querySelector('[data-testid="trace-inspector"]')
    const workspace = document.querySelector('.trace-workspace')
    return inspector.getBoundingClientRect().top >= workspace.getBoundingClientRect().bottom - 1
  })
  const dimensions = await page.evaluate(() => ({
    container: document.querySelector('[data-testid="trace-view"]').getBoundingClientRect().width,
    workspace: document.querySelector('.trace-workspace').getBoundingClientRect().toJSON(),
    panel: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().toJSON(),
    viewport: window.innerWidth,
  }))
  assert.ok(dimensions.container < 640, JSON.stringify(dimensions))
  assert.ok(Math.abs(dimensions.workspace.width - dimensions.panel.width) <= 1, JSON.stringify(dimensions))
  assert.equal(await inspector.evaluate((el) => el.matches(':modal')), false)
  assert.ok(dimensions.panel.width <= dimensions.viewport + 1)
  await page.setViewportSize({ width: 861, height: 844 })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.trace-view')).gridTemplateColumns.split(' ').length === 1)
  await sidebarStyle.evaluate((el) => el.remove())
})

withBrowser('页面滚动模式：轨迹容器触顶后使用内部滚动', async () => {
  await page.evaluate(() => window.__renderTrace({ className: 'trace-view-page' }))
  await page.locator('[data-trace-event$="-tool1"]').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  const style = await inspector.evaluate((el) => {
    const computed = getComputedStyle(el)
    const workspace = getComputedStyle(document.querySelector('.trace-workspace'))
    return { position: computed.position, bodyOverflowY: getComputedStyle(el.querySelector('.trace-inspector-body')).overflowY, workspaceOverflowY: workspace.overflowY, modal: el.matches(':modal') }
  })
  assert.equal(style.position, 'static', JSON.stringify(style))
  assert.equal(style.bodyOverflowY, 'auto', JSON.stringify(style))
  assert.equal(style.workspaceOverflowY, 'auto', JSON.stringify(style))
  assert.equal(style.modal, false, JSON.stringify(style))

  await page.setViewportSize({ width: 390, height: 844 })
  const narrow = await inspector.evaluate((el) => ({
    position: getComputedStyle(el).position,
    modal: el.matches(':modal'),
    width: el.getBoundingClientRect().width,
    viewport: window.innerWidth,
  }))
  assert.equal(narrow.position, 'static', JSON.stringify(narrow))
  assert.equal(narrow.modal, false, JSON.stringify(narrow))
  assert.ok(narrow.width <= narrow.viewport + 1, JSON.stringify(narrow))
})

withBrowser('运行详情在页头可见时即可滚动到底，长命令不会占满详情标题', async () => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await openLongRunDetail()
  const inspector = page.getByTestId('trace-inspector')
  const layout = await inspector.evaluate((el) => {
    const body = el.querySelector('.trace-inspector-body')
    const title = el.querySelector('h2')
    return {
      top: el.getBoundingClientRect().top,
      bottom: el.getBoundingClientRect().bottom,
      viewport: innerHeight,
      titleHeight: title.getBoundingClientRect().height,
      titleLineHeight: parseFloat(getComputedStyle(title).lineHeight),
      bodyHeight: body.clientHeight,
      bodyScrollHeight: body.scrollHeight,
    }
  })
  assert.ok(layout.top > 150, JSON.stringify(layout))
  assert.ok(layout.bottom <= layout.viewport + 1, '详情滚动区域的底部应位于视口内：' + JSON.stringify(layout))
  assert.ok(layout.titleHeight <= layout.titleLineHeight * 2 + 1, JSON.stringify(layout))
  assert.ok(layout.bodyHeight >= 200 && layout.bodyScrollHeight > layout.bodyHeight, JSON.stringify(layout))
  const windowY = await page.evaluate(() => scrollY)
  await inspector.locator('.trace-inspector-body').evaluate((el) => { el.scrollTop = el.scrollHeight })
  const lastSection = inspector.locator('.trace-inspector-section').last()
  const lastBox = await lastSection.boundingBox()
  assert.ok(lastBox.y >= layout.top && lastBox.y + lastBox.height <= layout.viewport + 1, JSON.stringify(lastBox))
  assert.equal(await page.evaluate(() => scrollY), windowY)
  await page.evaluate(() => window.scrollTo(0, document.querySelector('.card').getBoundingClientRect().top + scrollY))
  await page.waitForFunction(() => {
    const box = document.querySelector('.trace-inspector').getBoundingClientRect()
    return box.top <= 2 && box.bottom >= innerHeight - 2
  })
  const expanded = await inspector.boundingBox()
  assert.ok(expanded.height > layout.bottom - layout.top + 150, JSON.stringify(expanded))
  assert.ok(expanded.y + expanded.height <= layout.viewport + 1, JSON.stringify(expanded))
})

withBrowser('详情长代码只使用正文滚动条，滚轮和键盘不会带动页面或事件列表', async () => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await openLongRunDetail()
  await page.evaluate(() => window.scrollTo(0, document.querySelector('.card').getBoundingClientRect().top + scrollY))
  const inspector = page.getByTestId('trace-inspector')
  const body = inspector.locator('.trace-inspector-body')
  const nestedScrollers = await body.evaluate((el) => [...el.querySelectorAll('*')].filter((child) => {
    const style = getComputedStyle(child)
    return /auto|scroll/.test(style.overflowY) && child.scrollHeight > child.clientHeight + 1
  }).map((el) => el.className))
  assert.deepEqual(nestedScrollers, [], '正文不应出现第二层垂直滚动区域')
  const titleY = (await inspector.locator('.trace-inspector-head').boundingBox()).y
  const windowY = await page.evaluate(() => scrollY)
  const code = inspector.locator('.trace-pre').first()
  await code.hover()
  await page.mouse.wheel(0, 500)
  await page.waitForFunction(() => document.querySelector('.trace-inspector-body').scrollTop > 0)
  assert.equal(await page.evaluate(() => scrollY), windowY)
  assert.equal(await page.locator('.trace-workspace').evaluate((el) => el.scrollTop), 0)
  assert.equal((await inspector.locator('.trace-inspector-head').boundingBox()).y, titleY)
  await body.evaluate((el) => { el.scrollTop = 0 })
  await body.focus()
  await page.keyboard.press('PageDown')
  await page.waitForFunction(() => document.querySelector('.trace-inspector-body').scrollTop > 0)
  assert.equal(await page.evaluate(() => scrollY), windowY)
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight })
  await body.hover()
  await page.mouse.wheel(0, 700)
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(() => scrollY), windowY)
})

withBrowser('详情切换事件回到正文顶部，同一事件实时刷新保留阅读位置', async () => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await openLongRunDetail()
  const body = page.locator('.trace-inspector-body')
  await body.evaluate((el) => { el.scrollTop = 240 })
  assert.equal(await body.evaluate((el) => el.scrollTop), 240)
  await page.evaluate(() => {
    const turns = structuredClone(window.__longTraceTurns)
    turns[0].events.find((event) => event.id === 'tool1').tool.output += '\n最新日志'
    window.__renderTrace({ turns })
  })
  await page.getByTestId('trace-inspector').getByText(/最新日志/).waitFor({ state: 'attached' })
  assert.equal(await body.evaluate((el) => el.scrollTop), 240)
  await page.locator('[data-trace-event$="-long-tool-0"]').click()
  await page.waitForFunction(() => document.querySelector('.trace-inspector-body').scrollTop === 0)
  assert.equal(await body.evaluate((el) => el.scrollTop), 0)
})

withBrowser('运行详情根据实际内容宽度排列，窄容器和手机均可滚动正文', async () => {
  await page.setViewportSize({ width: 1100, height: 900 })
  await openLongRunDetail()
  const inspector = page.getByTestId('trace-inspector')
  const layout = await page.evaluate(() => ({
    panel: document.querySelector('.trace-inspector').getBoundingClientRect().toJSON(),
    workspace: document.querySelector('.trace-workspace').getBoundingClientRect().toJSON(),
    width: document.documentElement.scrollWidth,
    viewport: innerWidth,
  }))
  assert.ok(layout.panel.y >= layout.workspace.y + layout.workspace.height - 1, JSON.stringify(layout))
  assert.ok(layout.width <= layout.viewport + 1, JSON.stringify(layout))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => window.scrollTo(0, document.querySelector('.card').getBoundingClientRect().top + scrollY))
  await page.waitForFunction(() => {
    const box = document.querySelector('.trace-view').getBoundingClientRect()
    return box.top <= 2 && box.height >= innerHeight - 3
  })
  const narrow = await inspector.evaluate((el) => ({
    modal: el.matches(':modal'),
    panel: el.getBoundingClientRect().toJSON(),
    body: el.querySelector('.trace-inspector-body').clientHeight,
    pageWidth: document.documentElement.scrollWidth,
    viewportWidth: innerWidth,
    viewportHeight: innerHeight,
  }))
  assert.equal(narrow.modal, false)
  assert.ok(narrow.body > 100, JSON.stringify(narrow))
  assert.ok(narrow.panel.y + narrow.panel.height <= narrow.viewportHeight + 1, JSON.stringify(narrow))
  assert.ok(narrow.pageWidth <= narrow.viewportWidth + 1, JSON.stringify(narrow))
})

withBrowser('旧运行可以传入降级内容，API 封装使用契约地址与游标', async () => {
  await page.evaluate(async () => {
    const { html } = await import('/ui/html.js')
    window.__renderTrace({ turns: [], emptyFallback: html`<div data-testid="legacy-events">旧事件列表</div>` })
  })
  await page.getByTestId('legacy-events').waitFor()
  const calls = await page.evaluate(async () => {
    const requests = []
    window.fetch = async (path) => {
      requests.push(path)
      return new Response(JSON.stringify({ turn: { runId: 'r_1', events: [] }, turns: [], nextCursor: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const { getRunTrace, getSessionTrace } = await import('/core/trace.js')
    await getRunTrace('bot/a', 'run 1')
    await getSessionTrace('bot/a', 'chat:1/2', { limit: 20, before: 'cursor 2' })
    return requests
  })
  assert.deepEqual(calls, [
    '/api/members/bot%2Fa/runs/run%201/trace',
    '/api/members/bot%2Fa/sessions/chat%3A1%2F2/trace?limit=20&before=cursor+2',
  ])
  assert.deepEqual(problems, [])
})
