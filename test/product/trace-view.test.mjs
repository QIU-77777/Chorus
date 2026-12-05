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
    runId: 'r_1', index: 1, sessionKey: 'chat:1', startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:06.000Z', status: 'completed',
    userMessage: { text: '检查支付回调', senderName: '小林', at: '2026-12-05T10:00:00.000Z' },
    events: [
      { id: 'u1', type: 'user', startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', title: '小林', content: '检查支付回调' },
      { id: 'c1', type: 'context', startAt: '2026-12-05T10:00:00.100Z', endAt: '2026-12-05T10:00:01.100Z', title: '完整提示词', summary: '身份与群规则', content: '你是支付助手。\n完整提示词：检查回调签名。' },
      { id: 't1', type: 'thought', startAt: '2026-12-05T10:00:01.100Z', endAt: '2026-12-05T10:00:03.100Z', title: '定位回调', content: '先读取日志，再检查验签代码。' },
      { id: 'p1', type: 'plan', startAt: '2026-12-05T10:00:02.000Z', endAt: '2026-12-05T10:00:02.500Z', title: '检查步骤', content: '1. 读取日志\n2. 检查验签' },
      { id: 'tool1', type: 'tool_call', startAt: '2026-12-05T10:00:02.000Z', endAt: '2026-12-05T10:00:05.000Z', title: '读取日志', tool: { name: 'read_file', kind: 'read', status: 'completed', input: { path: '/var/log/pay.log' }, output: 'signature mismatch' } },
      { id: 'm1', type: 'message', startAt: '2026-12-05T10:00:05.000Z', endAt: '2026-12-05T10:00:06.000Z', title: '答复', content: '回调签名校验失败，需要检查时间戳。' },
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
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><style>body{padding:20px;margin:0}#root{max-width:960px;margin:auto}</style></head><body><div id="root"></div><script type="module">
    import { h, render } from '/vendor/preact.module.mjs'
    import { html } from '/ui/html.js'
    import { TraceView } from '/components/trace-view.js'
    const turns = ${JSON.stringify(mockTurns)}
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

test('三泳道按时间比例绘制，重叠模型事件位于不同子行', async () => {
  assert.equal(await page.locator('.trace-lane').count(), 3)
  assert.equal(await page.locator('[data-lane="input"] .trace-bar').count(), 3)
  assert.equal(await page.locator('[data-lane="model"] .trace-bar').count(), 4)
  assert.equal(await page.locator('[data-lane="tool"] .trace-bar').count(), 1)
  assert.equal(await page.locator('.trace-user-message').count(), 2)
  assert.equal(await page.locator('.trace-event-user').count(), 0, '用户消息只作为轮次分隔线展示')
  const width = async (id) => page.locator(`[data-event-id$="-${encodeURIComponent(id)}"]`).evaluate((el) => parseFloat(el.style.width))
  const thoughtWidth = await width('t1')
  const toolWidth = await width('tool1')
  assert.ok(Math.abs(toolWidth / thoughtWidth - 3 / 2) < 0.01, `工具宽度应为思考的 1.5 倍：${toolWidth} / ${thoughtWidth}`)
  const tops = await page.locator('[data-lane="model"] .trace-bar').evaluateAll((els) => els.map((el) => el.style.top))
  assert.equal(new Set(tops).size, 2, '重叠事件应分成子行')
  const instantWidth = await page.locator('[data-event-id$="-u1"]').evaluate((el) => getComputedStyle(el).minWidth)
  assert.equal(instantWidth, '6px')
  assert.deepEqual(problems, [])
})

test('悬停显示摘要，点击色块定位并聚焦对应详情', async () => {
  const bar = page.locator('[data-event-id$="-tool1"]')
  await bar.hover()
  const tooltip = page.getByRole('tooltip')
  await tooltip.waitFor({ state: 'visible' })
  assert.match(await tooltip.innerText(), /读取日志/)
  assert.match(await tooltip.innerText(), /工具调用 · 3 秒/)
  assert.match(await tooltip.innerText(), /signature mismatch/)
  await page.keyboard.press('Escape')
  await tooltip.waitFor({ state: 'hidden' })
  await bar.focus()
  await tooltip.waitFor({ state: 'visible' })
  await bar.click()
  const event = page.locator('[data-trace-event$="-tool1"]')
  await event.waitFor()
  assert.match(await event.getAttribute('class'), /is-active/)
  assert.equal(await event.evaluate((el) => document.activeElement === el), true)
  await page.locator('[data-event-id$="-u1"]').click()
  assert.equal(await page.locator('.trace-user-message').first().evaluate((el) => document.activeElement === el), true)
})

test('上下文与思考默认折叠，工具参数和结果可以独立展开', async () => {
  const context = page.locator('[data-trace-event$="-c1"]')
  const thought = page.locator('[data-trace-event$="-t1"]')
  assert.equal(await context.locator('details').getAttribute('open'), null)
  assert.equal(await thought.locator('details').getAttribute('open'), null)
  await context.getByText('展开完整提示词').click()
  assert.equal(await context.locator('details').getAttribute('open'), '')
  assert.match(await context.innerText(), /完整提示词：检查回调签名/)
  await thought.getByText('展开思考内容').click()
  assert.match(await thought.innerText(), /先读取日志/)
  const tool = page.locator('[data-trace-event$="-tool1"]')
  const fields = tool.locator('details')
  assert.equal(await fields.count(), 2)
  await tool.getByText('展开工具参数').click()
  assert.match(await tool.innerText(), /var\/log\/pay.log/)
  assert.equal(await fields.nth(1).getAttribute('open'), null)
  await tool.getByText('展开工具结果').click()
  assert.match(await tool.innerText(), /signature mismatch/)
})

test('搜索过滤详情，时序图保留整体轮廓；点击隐藏事件会清除搜索并定位', async () => {
  const before = await page.locator('.trace-bar').count()
  await page.getByTestId('trace-search').fill('signature mismatch')
  assert.equal(await page.locator('.trace-bar').count(), before)
  assert.equal(await page.locator('[data-testid="trace-turn"]').count(), 1)
  assert.equal(await page.locator('[data-trace-event$="-tool1"]').count(), 1)
  assert.equal(await page.locator('[data-trace-event$="-m1"]').count(), 0)
  await page.getByTestId('trace-search').fill('修复验签')
  assert.equal(await page.locator('[data-testid="trace-turn"]').count(), 1)
  assert.equal(await page.locator('[data-run-id="r_2"]').count(), 1)
  await page.locator('[data-event-id$="-m1"]').click()
  await page.locator('[data-trace-event$="-m1"]').waitFor()
  assert.equal(await page.getByTestId('trace-search').inputValue(), '')
  await page.getByTestId('trace-search').fill('不存在的轨迹内容')
  await page.getByText('没有匹配的轨迹内容').waitFor()
  assert.equal(await page.locator('.trace-bar').count(), before)
})

test('窄屏只在时序图内部横向滚动，页面没有横向溢出', async () => {
  await page.setViewportSize({ width: 390, height: 844 })
  const dimensions = await page.evaluate(() => {
    const scroller = document.querySelector('.trace-chart-scroll')
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      scrollWidth: scroller.scrollWidth,
      clientWidth: scroller.clientWidth,
    }
  })
  assert.ok(dimensions.pageWidth <= dimensions.viewport + 1, JSON.stringify(dimensions))
  assert.ok(dimensions.scrollWidth > dimensions.clientWidth, JSON.stringify(dimensions))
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
