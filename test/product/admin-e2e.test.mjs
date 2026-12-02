/**
 * 管理页端到端冒烟（Playwright + 真实守护进程静态托管）。
 * 真实后端部分：令牌登录、空状态、成员墙与创建/启动错误（智能体未安装时返回 agent_not_installed）。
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
  assert.doesNotMatch(text, /<\/?(div|span|button|textarea|input)\b/, '页面出现标签源码文本')
  assert.ok(!text.includes('[object Object]'), '页面出现 [object Object]：有地方把对象当文本渲染了')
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
  // 真实后端已接入本地智能体目录：显示「可添加」分组；本机没有可用智能体时给出空状态并折叠「更多」安装方法
  await page.locator('.group-title', { hasText: '可添加' }).waitFor()
  await page.getByText(/本机还没有可添加的本地 agent|添加/).first().waitFor()
  assert.equal(await page.getByText('功能准备中').count(), 0)
  await shot(page, '02-welcome')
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
  // 本机没有安装 claude-acp：启动返回 agent_not_installed，成员墙显示「需配置」并给出提示
  await page.locator('.member-card[data-status="error"], .member-card[data-status="needsConfig"], .member-card[data-status="needsLogin"]').waitFor()
  await shot(page, '03-wall-real-error')
  // 成员详情的各个标签页在真实后端上能加载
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
  // 向导的扫码→权限→就绪是 mock 按 delay 毫秒自动推进的；60ms 在慢机器上会在断言之前就
  // 走完扫码这一步（CI 上 pane 已经是「飞书应用已就绪」而 .qr 早已消失），所以这个用例放慢到 500ms
  await page.goto(mockUrl('empty').replace('delay=60', 'delay=500'))
  await page.waitForURL(/#\/welcome/)
  await page.locator('.agent-card', { hasText: 'Claude Code' }).getByRole('button', { name: '添加' }).click()
  await page.waitForURL(/#\/new\?agent=claude-acp/)

  // 第一步：扫码创建飞书机器人 → 权限补配 → 就绪
  await page.getByTestId('feishu-scan').waitFor()
  // 二维码由本地 qrcode 库生成 SVG 后注入；CI 上曾经只有这一步失败，所以失败时把现场打出来
  try {
    await page.locator('.qr svg').waitFor({ timeout: 30_000 })
  } catch (err) {
    const dump = await page.evaluate(() => ({
      qr: document.querySelector('.qr')?.outerHTML || null,
      fallback: document.querySelector('.qr-fallback')?.textContent || null,
      pane: document.querySelector('[data-pane="feishu"]')?.innerText?.slice(0, 800) || null,
    }))
    throw new Error(`二维码没有出现：${JSON.stringify(dump)}；原始错误 ${err.message}`)
  }
  await shot(page, '06-wizard-feishu-scan')
  await page.getByTestId('feishu-permissions').waitFor()
  await shot(page, '07-wizard-feishu-permissions')
  await page.getByRole('button', { name: '重新检测' }).click()
  await page.getByTestId('feishu-ready').waitFor()
  await shot(page, '08-wizard-feishu-ready')
  await page.getByTestId('wizard-next').click()

  // 第二步：本地智能体 + 工作目录（目录选择器）
  await page.getByRole('heading', { name: '本地 agent' }).waitFor()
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

  // 第四步：环境变量
  await page.getByTestId('env-add').click()
  await page.fill('#ev-key', 'bad name')
  await page.fill('#ev-val', 'tok')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('变量名只能使用大写字母、数字和下划线').waitFor()
  await page.fill('#ev-key', 'NPM_TOKEN')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByTestId('env-row').waitFor()
  await shot(page, '13-wizard-env')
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
  await page.getByTestId('env-row').waitFor()
  await shot(page, '20-member-identity')
  await page.getByTestId('env-add').click()
  await page.fill('#ev-key', 'PYPI_TOKEN')
  await page.fill('#ev-val', 'tok')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('重启智体后生效').first().waitFor()

  // 工作目录
  await page.getByRole('link', { name: '工作目录' }).click()
  await page.getByTestId('dir-value').waitFor()
  assert.match(await page.getByTestId('dir-value').innerText(), /web-app/)
  await page.getByTestId('dir-pick').click()
  await page.getByRole('button', { name: /上一级/ }).click()
  await page.locator('.dirs-list').getByRole('button', { name: /api-server/ }).click()
  await page.getByTestId('dir-choose').click()
  await page.getByTestId('dir-save').click()
  await page.getByText('改动需要重启智体后生效').waitFor()
  await shot(page, '21-member-directory')

  // 派活范围（用户）：自定义名单 + 人员选择器
  await page.getByRole('link', { name: '权限' }).click()
  await page.getByTestId('access-mode-custom').waitFor()
  assert.equal(await page.getByTestId('access-mode-custom').isChecked(), true, '示例智体用的是自定义名单')
  await page.getByTestId('people').getByText('陈琳').waitFor()
  await page.getByTestId('people-add').click()
  await page.getByTestId('pp-chat').waitFor()
  await page.getByText('王越').click()
  await shot(page, '22-member-people-picker')
  await page.getByTestId('pp-ok').click()
  await page.getByTestId('people').getByText('王越').waitFor()
  assert.deepEqual(await page.evaluate(() => window.__ocbMock.members.get('atlas').feishu.access.allowFrom), ['ou_me', 'ou_lin', 'ou_wang'])

  // 仅创建者：显示创建者是谁；为空时给出警告并可以指定
  await page.getByTestId('access-mode-owner').click()
  await page.getByTestId('owner-name').waitFor()
  assert.equal(await page.getByTestId('owner-name').textContent(), '林夕')
  await page.evaluate(() => { window.__ocbMock.members.get('atlas').feishu.ownerOpenId = null })
  await page.getByTestId('access-mode-custom').click()
  await page.getByTestId('access-mode-owner').click()
  await page.getByTestId('owner-empty').waitFor()
  await shot(page, '28-member-owner-empty')
  await page.getByTestId('owner-bind').click()
  await page.getByTestId('pp-chat').waitFor()
  await page.getByText('王越').click()
  await page.getByText('周宁').click()
  assert.equal(await page.locator('.check-list input:checked').count(), 1, '单选：只保留最后一次勾选')
  await page.getByTestId('pp-ok').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="owner-name"]')?.textContent === '周宁')
  assert.equal(await page.evaluate(() => window.__ocbMock.members.get('atlas').feishu.ownerOpenId), 'ou_zhou')
  await page.getByTestId('access-mode-custom').click()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.access.mode === 'custom')

  // 智体之间：默认互通，关掉即全部不响应；不响应的智体从已识别列表里勾
  await page.getByTestId('bots-enabled').uncheck()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.bots.enabled === false)
  await page.getByTestId('bots-enabled').check()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.bots.enabled === true)
  await page.getByTestId('ext-bots').getByText('值班助手').waitFor()
  await page.getByTestId('ext-bots').getByText('值班助手').click()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.bots.blockedAppIds.includes('cli_ext_ops'))
  // 切到「群内所有人」后名单不再展示，也不再保留
  await page.getByTestId('access-mode-chat').click()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.access.mode === 'chat')
  await page.getByTestId('access-mode-custom').click()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').feishu.access.mode === 'custom')
  // 提示气泡：默认不显示，点击问号后出现说明
  assert.equal(await page.locator('[data-hint] [popover]:popover-open').count(), 0)
  await page.locator('[data-hint] button').first().click()
  await page.locator('[data-hint] [popover]:popover-open').waitFor()
  // 气泡必须贴着问号出现（曾经因为丢了 .hint-pop 的样式，气泡飘到视口右下角）
  const gap = await measureGap(page)
  assert.ok(gap.dx <= 24, `气泡水平方向与问号相距 ${gap.dx}px，超过 24px：${JSON.stringify(gap.rects)}`)
  assert.ok(gap.dy <= 24, `气泡垂直方向与问号相距 ${gap.dy}px，超过 24px：${JSON.stringify(gap.rects)}`)
  await shot(page, '27-hint-popover')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-hint] [popover]:popover-open'))
  await shot(page, '23-member-access')

  // 提示不堆叠：连点几次以上最多留 3 条，相同内容只重置计时
  assert.ok((await page.locator('#toasts .toast').count()) <= 3, '顶部提示超过 3 条')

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
  await page.getByRole('button', { name: '启动智体' }).first().waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：删除成员后回到成员墙；成员不存在显示空状态', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/pixel'))
  await page.getByTestId('member-delete').click()
  await page.locator('dialog').getByRole('button', { name: '删除智体' }).click()
  await page.waitForURL(/#\/$/)
  await page.waitForFunction(() => !document.querySelector('.member-card[data-id="pixel"]'))
  await page.goto(mockUrl('1', '#/m/ghost'))
  await page.getByText('没有找到这个智体').waitFor()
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

test('模拟层：权限请求——默认全部放行，勾中的 ACP 类别才发卡片', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/atlas/access'))
  await page.getByTestId('permission-section').waitFor()
  // 默认全放行
  assert.deepEqual(await page.evaluate(() => window.__ocbMock.members.get('atlas').permissions.askKinds), [])
  await page.getByTestId('perm-kind-execute').check()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').permissions.askKinds.includes('execute'))
  await page.getByTestId('perm-kind-edit').check()
  await page.waitForFunction(() => window.__ocbMock.members.get('atlas').permissions.askKinds.includes('edit'))
  await page.getByTestId('perm-kind-execute').uncheck()
  await page.waitForFunction(() => !window.__ocbMock.members.get('atlas').permissions.askKinds.includes('execute'))
  // 类别名直接用 ACP 的 ToolKind
  assert.equal(await page.getByTestId('perm-kind-switch_mode').getAttribute('value'), 'switch_mode')
  assert.equal(await page.locator('[data-testid="perm-kind-switch_mode"]').locator('xpath=..').innerText(), 'switch_mode')
  // 热生效：不出现「需要重启」
  assert.equal(await page.getByText('改动需要重启智体后生效').isVisible(), false)
  await shot(page, '28-member-permissions')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：迁移导入后未选择智能体的成员——成员墙显示需配置并引导选择，选择后可启动', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '&legacy=1'))
  const card = page.locator('.member-card', { hasText: 'Legacy' })
  await card.waitFor()
  assert.equal(await card.getAttribute('data-status'), 'needsConfig')
  await shot(page, '16-wall-unmapped')
  await card.getByTestId('pick-agent').click()
  await page.getByTestId('agent-select').waitFor()
  assert.equal(await page.getByTestId('dir-save').isDisabled(), true, '没选智能体时不能保存')
  await page.getByText('选择本地 agent').first().waitFor()
  await page.getByTestId('agent-select').selectOption('pi-acp')
  await page.getByTestId('dir-save').click()
  await page.waitForFunction(() => window.__ocbMock.members.get('legacy').agent.registryId === 'pi-acp')
  // 选择后状态回到「已停止」，成员墙上的按钮变回「启动」
  await page.goto(mockUrl('1', '&legacy=1#/'))
  const again = page.locator('.member-card', { hasText: 'Legacy' })
  await again.waitFor()
  assert.equal(await again.getAttribute('data-status'), 'stopped')
  await again.getByRole('button', { name: /启动/ }).waitFor()
  await page.ctx.close()
})

test('模拟层：状态对照——密钥缺失引导到身份，未登录引导去登录，表外错误码显示出错', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/pixel'))
  await page.getByTestId('member-toggle').waitFor()
  await page.evaluate(() => window.__ocbMock.setStatus('pixel', 'error', { code: 'secret_missing', message: '找不到飞书密钥' }))
  await page.getByTestId('member-fix').waitFor()
  assert.match(await page.getByTestId('member-fix').getAttribute('href'), /#\/m\/pixel\/identity$/)
  await page.evaluate(() => window.__ocbMock.setStatus('pixel', 'error', { code: 'auth_required', message: '请先登录' }))
  await page.getByRole('button', { name: '去登录' }).first().waitFor()
  await page.evaluate(() => window.__ocbMock.setStatus('pixel', 'error', { code: 'future_code', message: '新错误' }))
  await page.waitForFunction(() => document.querySelector('.member-head .pill')?.textContent.includes('出错'))
  assert.equal(await page.getByTestId('member-fix').count(), 0)
  await page.ctx.close()
})

test('模拟层：常用目录保存在设置里，并把浏览器里旧的常用目录一次性迁移过去', skip, async () => {
  const page = await newPage()
  await page.addInitScript(() => localStorage.setItem('ocb.favDirs', JSON.stringify(['/Users/demo/old-fav'])))
  await page.goto(mockUrl('1', '#/m/atlas/directory'))
  await page.getByTestId('dir-value').waitFor()
  await page.waitForFunction(() => window.__ocbMock.settings.favoriteDirs.length === 1)
  assert.deepEqual(await page.evaluate(() => window.__ocbMock.settings.favoriteDirs), ['/Users/demo/old-fav'])
  assert.equal(await page.evaluate(() => localStorage.getItem('ocb.favDirs')), null, '迁移后删除本地副本')
  await page.locator('.dir-chip', { hasText: 'old-fav' }).waitFor()
  // 收藏当前目录 → 写入设置
  await page.getByRole('button', { name: /收藏当前目录/ }).click()
  await page.waitForFunction(() => window.__ocbMock.settings.favoriteDirs.length === 2)
  assert.match((await page.evaluate(() => window.__ocbMock.settings.favoriteDirs))[0], /web-app/)
  await page.ctx.close()
})

test('模拟层：导入结果按 startSkipped 给出下一步提示，卸载后可恢复旧服务', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/settings'))
  await page.getByTestId('migrate-list').waitFor()
  await page.getByRole('checkbox', { name: 'opencode-feishu-bridge', exact: true }).check()
  await page.getByRole('checkbox', { name: 'opencode-feishu-bridge-lil-k' }).check()
  await page.getByTestId('migrate-import').click()
  await page.getByTestId('migrate-done').waitFor()
  assert.match(await page.getByTestId('migrate-hint-main').innerText(), /卸载旧服务/)
  assert.match(await page.getByTestId('migrate-hint-lil-k').innerText(), /补全配置/)
  await shot(page, '32-migrate-hints')
  // 卸载 → 出现「恢复旧服务」→ 恢复
  await page.getByRole('button', { name: '卸载旧服务' }).first().click()
  await page.locator('dialog').getByRole('button', { name: '卸载旧服务' }).click()
  await page.getByTestId('migrate-restore').waitFor()
  await page.getByTestId('migrate-restore').click()
  await page.locator('dialog').getByRole('button', { name: '恢复旧服务' }).click()
  await page.waitForFunction(() => window.__ocbMock.backedUp.size === 0)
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

/** 量气泡与问号的距离：等位置稳定后再量，避免抓到定位前的瞬间 */
async function measureGap(page) {
  let last = null
  for (let i = 0; i < 40; i++) {
    const now = await page.evaluate(() => {
      const host = document.querySelector('[data-hint]:has([popover]:popover-open)')
      if (!host) return null
      const btn = host.querySelector('button').getBoundingClientRect()
      const pop = host.querySelector('[popover]').getBoundingClientRect()
      return {
        btn: [btn.left, btn.top, btn.right, btn.bottom],
        pop: [pop.left, pop.top, pop.right, pop.bottom],
      }
    })
    if (now && last && now.pop.join() === last.pop.join()) return gapOf(now)
    last = now
    await page.waitForTimeout(50)
  }
  throw new Error('气泡位置一直在变')
}

function gapOf({ btn, pop }) {
  const dx = Math.round(Math.max(0, Math.max(btn[0] - pop[2], pop[0] - btn[2])))
  const dy = Math.round(Math.max(0, Math.max(btn[1] - pop[3], pop[1] - btn[3])))
  return { dx, dy, rects: { btn, pop } }
}
