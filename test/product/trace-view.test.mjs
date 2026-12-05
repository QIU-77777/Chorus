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
]

function fixtureHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><style>body{padding:20px;margin:0}#root{max-width:1100px;margin:auto}</style></head><body><div id="root"></div><script type="module">
    import { h, render } from '/vendor/preact.module.mjs'
    import { html } from '/ui/html.js'
    import { TraceView } from '/components/trace-view.js'
    const turns = ${JSON.stringify(mockTurns)}
    window.__traceTurns = turns
    window.__renderTrace = (props = {}) => render(h(TraceView, { turns, ...props }), document.getElementById('root'))
    window.__renderTrace()
  </script></body></html>`
}

let browser
let context
let page
const problems = []

test.before(async () => {
  browser = await launchBrowser()
  context = await browser.newContext({ viewport: { width: 1200, height: 900 } })
  page = await context.newPage()
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'warning' && message.text().includes('[copy]')) problems.push(message.text())
  })
  await page.route(`${ORIGIN}/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: fixtureHtml() })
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
  await page.setViewportSize({ width: 1200, height: 900 })
  await page.evaluate(async () => {
    const { h, render } = await import('/vendor/preact.module.mjs')
    render(null, document.getElementById('root'))
    window.__renderTrace()
  })
})

test('默认不渲染拥挤的三泳道时间线', async () => {
  assert.equal(await page.getByTestId('trace-timeline').count(), 0)
  assert.equal(await page.locator('.trace-lane, .trace-bar, .trace-chart').count(), 0)
  assert.equal(await page.locator('[data-trace-event$="-usage1"]').count(), 0, 'usage 不生成独立事件行')
})

test('轮次标题带用户发言胶囊并完整展示 query，不重复正文', async () => {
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

test('零基轮次索引显示为第一轮', async () => {
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    turns[0].index = 0
    window.__renderTrace({ turns })
  })
  assert.match(await page.locator('[data-run-id="r_1"] .trace-turn-head').innerText(), /第 1 轮/)
  assert.doesNotMatch(await page.locator('[data-run-id="r_1"] .trace-turn-head').innerText(), /第 0 轮/)
})

test('事件为无卡片线性列表，正文保持文本', async () => {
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

test('事件归入四种 DSH 语义胶囊，不使用无意义符号', async () => {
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

test('搜索框默认使用轻量底边，不显示浏览器粗描边', async () => {
  const style = await page.getByTestId('trace-search').evaluate((el) => {
    const computed = getComputedStyle(el)
    return { borderTop: computed.borderTopWidth, borderBottom: computed.borderBottomWidth, borderColor: computed.borderBottomColor, appearance: computed.appearance }
  })
  assert.equal(style.borderTop, '0px')
  assert.equal(style.borderBottom, '1px')
  assert.notEqual(style.borderColor, 'rgb(0, 0, 0)')
  assert.equal(style.appearance, 'none')
})

test('上下文、思考和工具默认一行，点击打开完整详情检查器', async () => {
  const contextRow = page.locator('[data-trace-event$="-c1"]')
  const thought = page.locator('[data-trace-event$="-t1"]')
  assert.equal(await contextRow.getByText('查看提示词').count(), 1)
  assert.equal(await contextRow.locator('pre').count(), 0)
  assert.equal(await thought.locator('pre').count(), 0)
  const tool = page.locator('[data-trace-event$="-tool1"]')
  assert.match(await tool.innerText(), /read_file/)
  assert.match(await tool.innerText(), /\/var\/log\/pay.log/)
  assert.match(await tool.innerText(), /3 秒/)
  await contextRow.click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.match(await inspector.innerText(), /完整提示词：检查回调签名/)
  assert.match(await inspector.innerText(), /2026-12-05T10:00:00.100Z|10:00:00/)
  const panelBox = await inspector.boundingBox()
  assert.ok(Math.abs(panelBox.x + panelBox.width - 1200) <= 1, '宽屏检查器应固定在视口右侧')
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

test('详情切换事件后关闭，焦点返回首次打开的触发行', async () => {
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

test('实时轨迹刷新后检查器使用最新事件，事件消失时关闭详情', async () => {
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
  assert.match(await inspector.innerText(), /3 秒/)
  await page.evaluate(() => {
    const turns = structuredClone(window.__traceTurns)
    turns[0].events = turns[0].events.filter((item) => item.id !== 't1')
    window.__renderTrace({ turns })
  })
  await inspector.waitFor({ state: 'hidden' })
})

test('搜索只过滤事件流，并可清除查询', async () => {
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

test('窄屏详情使用模态底部覆盖层，页面没有横向溢出', async () => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-trace-event$="-tool1"]').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.equal(await inspector.evaluate((el) => el.matches(':modal')), true)
  const dimensions = await page.evaluate(() => ({
    pageWidth: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
    panel: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().toJSON(),
  }))
  assert.ok(dimensions.pageWidth <= dimensions.viewport + 1, JSON.stringify(dimensions))
  assert.ok(dimensions.panel.width <= dimensions.viewport + 1)
})

test('轨迹容器较窄时使用底部模态，不预留 400px，并随容器宽度切换', async () => {
  const sidebarStyle = await page.addStyleTag({ content: '#root{max-width:none;inline-size:calc(100% - 264px);margin:0}' })
  await page.locator('[data-trace-event$="-tool1"]').click()
  const inspector = page.getByTestId('trace-inspector')
  await inspector.waitFor({ state: 'visible' })
  assert.equal(await inspector.evaluate((el) => el.matches(':modal')), false, '1200px 视口减去侧栏后容器仍较宽')
  await page.setViewportSize({ width: 900, height: 844 })
  await page.waitForFunction(() => {
    const inspector = document.querySelector('[data-testid="trace-inspector"]')
    return inspector.matches(':modal') && getComputedStyle(document.querySelector('.trace-workspace')).paddingInlineEnd === '0px'
  })
  const dimensions = await page.evaluate(() => ({
    container: document.querySelector('[data-testid="trace-view"]').getBoundingClientRect().width,
    padding: getComputedStyle(document.querySelector('.trace-workspace')).paddingInlineEnd,
    panel: document.querySelector('[data-testid="trace-inspector"]').getBoundingClientRect().toJSON(),
    viewport: window.innerWidth,
  }))
  assert.ok(dimensions.container < 640, JSON.stringify(dimensions))
  assert.equal(dimensions.padding, '0px')
  assert.ok(dimensions.panel.width <= dimensions.viewport + 1)
  await page.setViewportSize({ width: 861, height: 844 })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.trace-workspace')).paddingInlineEnd === '0px')
  assert.equal(await page.locator('.trace-workspace').evaluate((el) => getComputedStyle(el).paddingInlineEnd), '0px')
  await sidebarStyle.evaluate((el) => el.remove())
})

test('旧运行可以传入降级内容，API 封装使用契约地址与游标', async () => {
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
