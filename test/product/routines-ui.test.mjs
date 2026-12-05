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
