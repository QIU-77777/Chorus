import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestDaemon } from './helpers.mjs'
import { launchBrowser } from './browser.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
let browser, h
// skip 条件在用例注册时确定，不能等 before 钩子执行后再改
let browserErr = null
try { browser = await launchBrowser() } catch (err) { browserErr = err }
const skip = browserErr ? { skip: `没有可用的浏览器：${browserErr.message}` } : {}
test.before(async () => {
  if (!browser) return
  h = await startTestDaemon({ publicDir: join(ROOT, 'admin/public') })
})
test.after(async () => { await browser?.close(); await h?.close() })

test('新建例行任务标注必填字段并对齐补跑勾选框', skip, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  await page.goto(`${h.daemon.origin}/?mock=routines&latency=0#/m/atlas/routines`)
  await page.getByTestId('routines-panel').waitFor()
  const headerMetrics = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="routines-panel"]')
    const add = document.querySelector('[data-testid="routine-add"]')
    const restart = document.querySelector('[data-testid="member-restart"]')
    const panelRect = panel.getBoundingClientRect()
    const addRect = add.getBoundingClientRect()
    const restartRect = restart.getBoundingClientRect()
    const headerRect = panel.querySelector('.routine-panel-heading').getBoundingClientRect()
    const listRect = panel.querySelector('.routine-list').getBoundingClientRect()
    return {
      rightDelta: panelRect.right - parseFloat(getComputedStyle(panel).paddingRight) - addRect.right,
      addHeight: addRect.height,
      restartHeight: restartRect.height,
      headerGap: listRect.top - headerRect.bottom,
    }
  })
  assert.ok(Math.abs(headerMetrics.rightDelta) < 2, `新建按钮未靠右: ${headerMetrics.rightDelta}px`)
  assert.equal(headerMetrics.addHeight, headerMetrics.restartHeight, '新建按钮与重启按钮高度不一致')
  assert.ok(headerMetrics.headerGap >= 16, `标题栏与任务列表间距过小: ${headerMetrics.headerGap}px`)
  await page.addStyleTag({ content: '.side-brand .tag { display: none !important; }' })
  await page.screenshot({ path: join(ROOT, 'docs/product/screenshots/37-bot-routines.png'), fullPage: true })
  await page.getByTestId('routine-add').click()
  const dialog = page.locator('dialog')
  await dialog.waitFor()

  for (const name of ['名称', 'ID', '指令', '时区', '时刻', '目标群']) {
    const label = dialog.locator('label').filter({ hasText: new RegExp(`^${name}`) }).first()
    assert.equal(await label.locator('.required-mark').count(), 1, `${name} 缺少必填标记`)
    const fieldId = await label.getAttribute('for')
    const field = fieldId ? dialog.locator(`#${fieldId}`) : label.locator('input, textarea, select')
    assert.equal(await field.evaluate((element) => element.required), true, `${name} 缺少 required 属性`)
  }
  for (const name of ['批准策略', '单次运行 token 上限', '代办人']) {
    const label = dialog.locator('label').filter({ hasText: new RegExp(`^${name}`) }).first()
    assert.equal(await label.locator('.required-mark').count(), 0, `${name} 不应标为必填`)
  }

  for (const [name, hint] of [['名称', '显示在例行任务列表中'], ['ID', '任务的唯一标识'], ['指令', '每次运行交给 Bot'], ['错过后只补跑最近一次', '电脑睡眠、关机或 Chorus 重启期间错过的运行']]) {
    const row = dialog.locator('.field-label-row').filter({ hasText: new RegExp(`^${name}`) }).first()
    await row.getByRole('button', { name: '查看说明' }).click()
    const tooltip = page.getByRole('tooltip').filter({ hasText: hint })
    await tooltip.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
  }

  const checkbox = page.getByRole('checkbox', { name: '错过后只补跑最近一次' })
  assert.equal(await dialog.getByText('电脑睡眠、关机或 Chorus 重启期间错过的运行').isVisible(), false, '补跑说明不应常驻显示')
  const alignment = await checkbox.evaluate((field) => {
    const label = field.closest('label')
    const style = getComputedStyle(label)
    const inputRect = field.getBoundingClientRect()
    const labelRect = label.getBoundingClientRect()
    return {
      display: style.display,
      alignItems: style.alignItems,
      centerDelta: Math.abs((inputRect.top + inputRect.height / 2) - (labelRect.top + labelRect.height / 2)),
    }
  })
  assert.equal(alignment.display, 'flex')
  assert.equal(alignment.alignItems, 'center')
  assert.ok(alignment.centerDelta < 2, `勾选框与文字未水平对齐: ${alignment.centerDelta}px`)
  await ctx.close()
})

test('必填项留空时显示红色描边和抖动并且不弹出原生校验提示', skip, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  await page.goto(`${h.daemon.origin}/?mock=routines&latency=0#/m/atlas/routines`)
  await page.getByTestId('routines-panel').waitFor()
  await page.getByTestId('routine-add').click()
  const dialog = page.locator('dialog')
  await dialog.waitFor()
  assert.equal(await dialog.getByText('带 * 的字段为必填项').count(), 0)
  assert.equal(await dialog.locator('form').evaluate((form) => form.hasAttribute('novalidate')), true)

  await dialog.getByLabel('名称').fill('测试任务')
  await dialog.getByLabel('ID').fill('test-task')
  await dialog.getByRole('button', { name: '保存' }).click()
  const instruction = dialog.getByLabel('指令')
  assert.equal(await instruction.getAttribute('aria-invalid'), 'true')
  assert.equal(await instruction.evaluate((field) => field.classList.contains('field-invalid')), true)
  await page.waitForTimeout(200)
  const colors = await instruction.evaluate((field) => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--danger)'
    document.body.append(probe)
    const expected = getComputedStyle(probe).color
    probe.remove()
    return { actual: getComputedStyle(field).borderTopColor, expected }
  })
  assert.equal(colors.actual, colors.expected, '必填项未显示红色描边')
  assert.equal(await instruction.evaluate((field) => getComputedStyle(field).animationName), 'routine-field-shake')
  assert.equal(await dialog.isVisible(), true)

  await instruction.fill('执行测试任务')
  assert.equal(await instruction.evaluate((field) => field.classList.contains('field-invalid')), false)
  assert.equal(await instruction.getAttribute('aria-invalid'), null)
  await ctx.close()
})

test('例行任务列表、编辑、令牌一次性显示与历史', skip, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.stack))
  await page.goto(`${h.daemon.origin}/?mock=routines&latency=0#/m/atlas/routines`)
  await page.getByTestId('routines-panel').waitFor()
  assert.match(await page.getByTestId('routine-nightly-audit').innerText(), /每天 21:00/)
  await page.getByTestId('routine-nightly-audit').getByRole('button', { name: '编辑例行任务' }).click()
  await page.locator('dialog').waitFor()
  await page.locator('summary').filter({ hasText: '手动触发' }).click()
  await page.getByRole('button', { name: '生成令牌' }).click()
  await page.locator('dialog code').filter({ hasText: 'routine-demo-token' }).first().waitFor()
  await page.locator('dialog').getByRole('button', { name: '取消' }).click()
  await page.getByTestId('routine-nightly-audit').getByRole('button', { name: '编辑例行任务' }).click()
  await page.locator('summary').filter({ hasText: '手动触发' }).click()
  await page.locator('dialog').getByText(/已生成/).waitFor()
  assert.match(await page.locator('dialog').innerText(), /已生成/)
  assert.equal(await page.locator('dialog code').filter({ hasText: 'routine-demo-token' }).count(), 0)
  await page.locator('dialog').getByRole('button', { name: '取消' }).click()
  await page.getByTestId('routine-nightly-audit').getByRole('link', { name: '运行历史' }).click()
  await page.locator('dialog .routine-run').first().waitFor()
  assert.match(await page.locator('dialog').innerText(), /跳过[\s\S]*上一次仍在运行/)
  assert.deepEqual(errors, [])
  await ctx.close()
})
