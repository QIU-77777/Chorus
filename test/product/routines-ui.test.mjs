import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestDaemon } from './helpers.mjs'
import { launchBrowser } from './browser.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
let browser, h, skip = false
test.before(async () => {
  try { browser = await launchBrowser() } catch { skip = true; return }
  h = await startTestDaemon({ publicDir: join(ROOT, 'admin/public') })
})
test.after(async () => { await browser?.close(); await h?.close() })

test('新建例行任务标注必填字段并对齐补跑勾选框', { skip: skip }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  await page.goto(`${h.daemon.origin}/?mock=routines&latency=0#/m/atlas/routines`)
  await page.getByTestId('routines-panel').waitFor()
  await page.addStyleTag({ content: '.side-brand .tag { display: none !important; }' })
  await page.screenshot({ path: join(ROOT, 'docs/product/screenshots/37-bot-routines.png'), fullPage: true })
  await page.getByTestId('routine-add').click()
  const dialog = page.locator('dialog')
  await dialog.waitFor()

  for (const name of ['名称', 'ID', '指令', '时区', '时刻', '目标群']) {
    const label = dialog.locator('label').filter({ hasText: new RegExp(`^${name}`) }).first()
    assert.equal(await label.locator('.required-mark').count(), 1, `${name} 缺少必填标记`)
    assert.equal(await label.locator('input, textarea, select').evaluate((field) => field.required), true, `${name} 缺少 required 属性`)
  }
  for (const name of ['批准策略', '单次运行 token 上限', '代办人']) {
    const label = dialog.locator('label').filter({ hasText: new RegExp(`^${name}`) }).first()
    assert.equal(await label.locator('.required-mark').count(), 0, `${name} 不应标为必填`)
  }

  const checkbox = page.getByRole('checkbox', { name: '错过时补跑一次' })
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

test('例行任务列表、编辑、令牌一次性显示与历史', { skip: skip }, async () => {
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
