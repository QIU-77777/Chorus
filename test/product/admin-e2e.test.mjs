/**
 * 管理页端到端冒烟（Playwright + 真实守护进程静态托管）。
 * 真实后端部分：令牌登录、空状态、成员墙与创建/启动错误（智能体模块尚未接入时返回 501）。
 * 模拟层部分（?mock=1）：向导全流程、状态实时更新、详情各区块、设置与导入。
 * 截图写入 docs/product/screenshots/。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestDaemon } from './helpers.mjs'
import { launchBrowser } from './browser.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PUBLIC = join(ROOT, 'admin', 'public')
const SHOTS = join(ROOT, 'docs', 'product', 'screenshots')
mkdirSync(SHOTS, { recursive: true })

const BANNED = /实例|后端|OAR|运行时|backend|runtime/i

let browser
let h
const skip = { skip: false }
test.before(async () => {
  try {
    browser = await launchBrowser()
  } catch (err) {
    skip.skip = `没有可用的浏览器：${err.message}`
    return
  }
  h = await startTestDaemon({ publicDir: PUBLIC })
})
test.after(async () => {
  await browser?.close()
  await h?.close()
})

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...opts })
  const page = await ctx.newPage()
  const problems = []
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    const txt = m.text()
    if (m.type() === 'warning' && txt.includes('[copy]')) problems.push(txt)
  })
  page.problems = problems
  page.ctx = ctx
  return page
}
const shot = (page, name) => page.screenshot({ path: join(SHOTS, `${name}.png`) })
const mockUrl = (q = '1', extra = '') => `${h.daemon.origin}/?mock=${q}&delay=60&latency=0${extra}`

/** 页面可见文字里不得出现旧术语，也不得出现缺失文案的占位符 */
async function assertClean(page) {
  const text = await page.locator('body').innerText()
  assert.doesNotMatch(text, BANNED, `页面出现旧术语：${text.match(BANNED)?.[0]}`)
  assert.ok(!text.includes('⟦'), '页面出现缺失的文案键')
  assert.deepEqual(page.problems, [])
}

test('令牌登录：未登录显示引导，换取令牌后进入页面；空状态进入欢迎页', skip, async () => {
  const page = await newPage()
  await page.goto(`${h.daemon.origin}/`)
  await page.getByText('请从终端打开管理页').waitFor()
  await shot(page, '01-login')
  await assertClean(page)

  // 粘贴无效内容：给出错误
  await page.fill('#login-token', 'x')
  await page.click('button[type=submit]')
  await page.getByText('链接或令牌无法识别').waitFor()

  // 粘贴完整登录链接
  await page.fill('#login-token', h.daemon.loginUrl())
  await page.click('button[type=submit]')
  await page.waitForURL(/#\/welcome/)
  // 智能体模块尚未接入：显示「功能准备中」，而不是空白
  await page.getByText('功能准备中').waitFor()
  await shot(page, '02-welcome-not-ready')
  await assertClean(page)
  await page.ctx.close()
})

test('真实后端：成员墙显示创建的成员，启动失败显示出错状态', skip, async () => {
  const page = await newPage()
  await page.goto(h.daemon.loginUrl())
  await page.waitForURL(/#\/welcome/)
  const cwd = h.mkdir('work')
  const created = await h.api('POST', '/api/members', {
    name: 'Echo',
    agent: { registryId: 'claude-acp', cwd },
    feishu: { appId: 'cli_e2e', appSecretRef: 'secret://_flow-s0/feishu.appSecret' },
    start: false,
  })
  // 暂存引用不存在时创建被拒绝：先暂存再创建
  if (created.status !== 201) {
    const staged = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 's3cret' })
    assert.equal(staged.status, 200)
    const r = await h.api('POST', '/api/members', { name: 'Echo', agent: { registryId: 'claude-acp', cwd }, feishu: { appId: 'cli_e2e', appSecretRef: staged.json.ref }, start: false })
    assert.equal(r.status, 201, r.text)
  }
  await page.goto(`${h.daemon.origin}/#/`)
  await page.reload()
  const card = page.locator('.member-card', { hasText: 'Echo' })
  await card.waitFor()
  assert.equal(await card.getAttribute('data-status'), 'stopped')
  await card.getByRole('button', { name: /启动/ }).click()
  // 守护进程里的智能体模块没有接入时，启动返回错误，成员墙显示「出错」并给出提示
  await page.locator('.member-card[data-status="error"], .member-card[data-status="needsConfig"], .member-card[data-status="needsLogin"]').waitFor()
  await shot(page, '03-wall-real-error')
  // 成员详情的各个标签页在真实后端上能加载（会话等 501 显示为准备中而不是崩溃）
  await card.locator('a.name').click()
  await page.getByRole('link', { name: '会话' }).click()
  await page.locator('.state').first().waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：成员墙状态与实时更新、快捷启停', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl())
  await page.locator('.member-card').first().waitFor()
  const status = (name) => page.locator('.member-card', { hasText: name }).getAttribute('data-status')
  assert.equal(await status('Atlas'), 'running')
  assert.equal(await status('Nova'), 'needsLogin')
  assert.equal(await status('Pixel'), 'stopped')
  await shot(page, '10-wall')

  // SSE：服务端推送状态变化，卡片无需刷新
  await page.evaluate(() => window.__ocbMock.setStatus('pixel', 'error', { code: 'start_failed', message: '启动失败' }))
  await page.locator('.member-card[data-id="pixel"][data-status="error"]').waitFor()
  await page.evaluate(() => window.__ocbMock.setStatus('pixel', 'error', { code: 'secret_missing', message: '缺少密钥' }))
  await page.locator('.member-card[data-id="pixel"][data-status="needsConfig"]').waitFor()

  // 快捷启停
  await page.locator('.member-card[data-id="atlas"]').getByRole('button', { name: /停止/ }).click()
  await page.locator('.member-card[data-id="atlas"][data-status="stopped"]').waitFor()
  await page.locator('.member-card[data-id="atlas"]').getByRole('button', { name: /启动/ }).click()
  await page.locator('.member-card[data-id="atlas"][data-status="running"]').waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：欢迎页三态分组、登录、未安装的安装指引', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('empty'))
  await page.waitForURL(/#\/welcome/)
  await page.locator('.agent-card').first().waitFor()
  assert.equal(await page.locator('.group-title', { hasText: '可添加' }).count(), 1)
  assert.equal(await page.locator('.group-title', { hasText: '去登录' }).count(), 1)
  await page.locator('details.fold summary', { hasText: '更多' }).click()
  await page.getByText('npm i -g @google/gemini-cli').waitFor()
  await shot(page, '04-welcome')

  await page.locator('.agent-card', { hasText: 'Codex' }).getByRole('button', { name: '去登录' }).click()
  await page.getByText('WXYZ-4821').waitFor()
  await shot(page, '05-agent-login')
  await page.locator('dialog .banner-ok', { hasText: '登录成功' }).waitFor()
  await page.waitForFunction(() => !document.querySelector('dialog'))
  await page.locator('.agent-card', { hasText: 'Codex' }).getByRole('button', { name: '添加' }).waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：成员创建向导全流程', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('empty'))
  await page.waitForURL(/#\/welcome/)
  await page.locator('.agent-card', { hasText: 'Claude Code' }).getByRole('button', { name: '添加' }).click()
  await page.waitForURL(/#\/new\?agent=claude-acp/)

  // 第一步：扫码创建飞书机器人 → 权限补配 → 就绪
  await page.getByTestId('feishu-scan').waitFor()
  await page.locator('.qr svg').waitFor()
  await shot(page, '06-wizard-feishu-scan')
  await page.getByTestId('feishu-permissions').waitFor()
  await shot(page, '07-wizard-feishu-permissions')
  await page.getByRole('button', { name: '重新检测' }).click()
  await page.getByTestId('feishu-ready').waitFor()
  await shot(page, '08-wizard-feishu-ready')
  await page.getByTestId('wizard-next').click()

  // 第二步：本地智能体 + 工作目录（目录选择器）
  await page.getByRole('heading', { name: '本地智能体' }).waitFor()
  await page.getByTestId('dir-pick').click()
  await page.getByTestId('dir-path').waitFor()
  const dirs = page.locator('.dirs-list')
  await dirs.getByRole('button', { name: /projects/ }).click()
  await dirs.getByRole('button', { name: /web-app/ }).click()
  await shot(page, '09-dir-picker')
  await page.getByTestId('dir-choose').click()
  await page.getByTestId('dir-value').filter({ hasText: '/Users/demo/projects/web-app' }).waitFor()
  // 收藏当前目录
  await page.getByRole('button', { name: /收藏当前目录/ }).click()
  await page.getByRole('button', { name: /取消收藏/ }).first().waitFor()
  await shot(page, '11-wizard-agent')
  await page.getByTestId('wizard-next').click()

  // 第三步：GitHub App 一键创建
  await page.getByRole('heading', { name: 'GitHub 身份' }).waitFor()
  await page.getByRole('button', { name: /一键创建 GitHub App/ }).click()
  await page.locator('#gh-name').fill('echo-bot')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByTestId('github-manifest').waitFor()
  await page.getByTestId('github-install').waitFor()
  await shot(page, '12-wizard-github-install')
  await page.getByTestId('github-ready').waitFor()
  await page.getByTestId('wizard-next').click()

  // 第四步：工具账号
  await page.getByTestId('tool-add').click()
  await page.fill('#ta-name', 'npm')
  await page.fill('#ta-env', 'bad name')
  await page.fill('#ta-val', 'tok')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('变量名只能使用大写字母、数字和下划线').waitFor()
  await page.fill('#ta-env', 'NPM_TOKEN')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByTestId('tool-row').waitFor()
  await shot(page, '13-wizard-tools')
  await page.getByTestId('wizard-next').click()

  // 第五步：确认并启动
  assert.equal(await page.inputValue('#wz-name'), '新机器人')
  await shot(page, '14-wizard-confirm')
  await page.fill('#wz-name', 'Echo')
  await page.getByTestId('wizard-create').click()
  await page.waitForURL(/#\/m\/echo\/chats/)
  await page.getByRole('heading', { name: 'Echo' }).waitFor()
  await page.locator('[data-testid="chat-list"]').waitFor()
  await shot(page, '15-after-create-chats')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：向导的已有应用入口与验证失败', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('empty', '#/new?agent=claude-acp'))
  await page.getByTestId('feishu-scan').waitFor()
  await page.locator('#feishu-existing summary').click()
  await page.fill('#fx-appid', 'cli_bad')
  await page.fill('#fx-secret', 'x')
  await page.getByRole('button', { name: '验证并使用' }).click()
  await page.getByText('App ID 或 App Secret 不正确').waitFor()
  await page.fill('#fx-appid', 'cli_good')
  await page.fill('#fx-secret', 'y')
  await page.getByRole('button', { name: '验证并使用' }).click()
  await page.getByTestId('feishu-permissions').waitFor()
  await page.getByRole('button', { name: '重新检测' }).click()
  await page.getByTestId('feishu-ready').waitFor()
  await page.ctx.close()
})

test('模拟层：成员详情各区块', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/atlas'))
  await page.getByRole('heading', { name: /Atlas/ }).waitFor()

  // 身份
  await page.getByText('atlas-bot[bot]').first().waitFor()
  await page.getByTestId('tool-row').waitFor()
  await shot(page, '20-member-identity')
  await page.getByTestId('tool-add').click()
  await page.fill('#ta-name', 'pypi')
  await page.fill('#ta-env', 'PYPI_TOKEN')
  await page.fill('#ta-val', 'tok')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('重启成员后生效').first().waitFor()

  // 工作目录
  await page.getByRole('link', { name: '工作目录' }).click()
  await page.getByTestId('dir-value').waitFor()
  assert.match(await page.getByTestId('dir-value').innerText(), /web-app/)
  await page.getByTestId('dir-pick').click()
  await page.getByRole('button', { name: /上一级/ }).click()
  await page.locator('.dirs-list').getByRole('button', { name: /api-server/ }).click()
  await page.getByTestId('dir-choose').click()
  await page.getByTestId('dir-save').click()
  await page.getByText('改动需要重启成员后生效').waitFor()
  await shot(page, '21-member-directory')

  // 权限：人员选择器 + 互相可见开关
  await page.getByRole('link', { name: '权限' }).click()
  await page.getByTestId('people').getByText('陈琳').waitFor()
  await page.getByTestId('people-add').click()
  await page.getByTestId('pp-chat').waitFor()
  await page.getByText('王越').click()
  await shot(page, '22-member-people-picker')
  await page.getByTestId('pp-ok').click()
  await page.getByTestId('people').getByText('王越').waitFor()
  const sw = page.getByTestId('visible-switch')
  assert.equal(await sw.isChecked(), true)
  await sw.uncheck()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.visibleToMembers === false)
  assert.deepEqual(await page.evaluate(() => window.__ocbMock.members.get('atlas').feishu.allowFrom), ['ou_me', 'ou_lin', 'ou_wang'])
  // 提示气泡：默认不显示，点击问号后出现说明
  assert.equal(await page.locator('ocb-hint [popover]:popover-open').count(), 0)
  await page.locator('ocb-hint button').first().click()
  await page.locator('ocb-hint [popover]:popover-open').waitFor()
  await shot(page, '27-hint-popover')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('ocb-hint [popover]:popover-open'))
  await shot(page, '23-member-access')

  // 加入群聊
  await page.getByRole('link', { name: '加入群聊' }).click()
  await page.getByTestId('chat-list').getByText('前端小组').waitFor()
  await page.getByText('点击右上角「设置」，选择「群机器人」').waitFor()
  await page.locator('.qr svg').waitFor()
  await shot(page, '24-member-chats')

  // 会话：只读历史与消息
  await page.getByRole('link', { name: '会话' }).click()
  await page.getByTestId('session-list').getByText('修复登录页的样式回归').waitFor()
  await page.getByTestId('session-list').getByText('只读').waitFor()
  await page.getByTestId('session-list').getByRole('button', { name: /发布协调/ }).click()
  await page.getByTestId('messages').getByText(/深色模式下按钮看不清/).waitFor()
  await page.getByText('这是从旧版本导入的历史').waitFor()
  await shot(page, '25-member-sessions')

  // 日志
  await page.getByRole('link', { name: '日志' }).click()
  await page.getByTestId('log-box').waitFor()
  await shot(page, '26-member-logs')

  // 已停止的成员：群聊页引导先启动
  await page.goto(mockUrl('1', '#/m/pixel/chats'))
  await page.getByRole('button', { name: '启动成员' }).first().waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：删除成员后回到成员墙；成员不存在显示空状态', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/pixel'))
  await page.getByTestId('member-delete').click()
  await page.locator('dialog').getByRole('button', { name: '删除成员' }).click()
  await page.waitForURL(/#\/$/)
  await page.waitForFunction(() => !document.querySelector('.member-card[data-id="pixel"]'))
  await page.goto(mockUrl('1', '#/m/ghost'))
  await page.getByText('没有找到这个成员').waitFor()
  await page.ctx.close()
})

test('模拟层：设置页、开机自启、旧版配置导入', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/settings'))
  await page.getByTestId('system-info').getByText('0.1.0').waitFor()
  await page.getByTestId('autostart-switch').check()
  await page.waitForFunction(() => document.querySelector('[data-testid="autostart-switch"]')?.checked && !document.querySelector('[data-testid="autostart-switch"]').disabled)
  await page.getByTestId('migrate-list').waitFor()
  await page.getByRole('checkbox', { name: 'opencode-feishu-bridge-lil-k' }).check()
  await page.getByRole('button', { name: '预览' }).click()
  await page.getByText('旧会话无法继续，导入后只读').waitFor()
  await shot(page, '30-migrate-preview')
  await page.keyboard.press('Escape')
  await page.getByTestId('migrate-import').click()
  await page.getByTestId('migrate-done').waitFor()
  await shot(page, '31-settings')
  await assertClean(page)
  await page.ctx.close()
})

test('深色模式跟随系统', skip, async () => {
  const page = await newPage({ colorScheme: 'dark' })
  await page.goto(mockUrl())
  await page.locator('.member-card').first().waitFor()
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  assert.notEqual(bg, 'rgb(246, 247, 249)')
  await shot(page, '40-wall-dark')
  await page.goto(mockUrl('empty', '#/new?agent=claude-acp'))
  await page.getByTestId('feishu-scan').waitFor()
  await shot(page, '41-wizard-dark')
  await page.ctx.close()
})
