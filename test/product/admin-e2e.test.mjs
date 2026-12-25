/**
 * 管理页端到端冒烟（Playwright + 真实守护进程静态托管）。
 *
 * 真实后端部分：令牌登录、空状态欢迎页，以及创建 Bot（档案 + 新环境）后的左栏、Bot 页与待处理。
 * 模拟层部分（?mock=1 / ?mock=busy / ?mock=chat / ?mock=empty）：左栏与列表、活动、本地对话、运行详情、当前档案、
 * 环境、协作、账号、待处理、向导五步、设置、深链接与深色模式。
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

const BANNED = /实例|后端|OAR|运行时|智体|backend|runtime/i

let browser
let h
// 在注册用例前探测浏览器：skip 条件必须在用例注册时确定，before 钩子里再改已经来不及
let browserErr = null
try {
  browser = await launchBrowser()
} catch (err) {
  browserErr = err
}
const skip = browserErr ? { skip: `没有可用的浏览器：${browserErr.message}` } : {}
test.before(async () => {
  if (!browser) return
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
/** README 里用的图不该带「模拟数据」角标：截图前把它藏掉，截完恢复 */
const shotForDocs = async (page, name) => {
  await page.addStyleTag({ content: '.side-brand .tag { display: none !important; }' })
  await shot(page, name)
}
// delay 是 mock 自动推进向导/登录等流程的毫秒数。500ms 在慢运行器上也不会走完中间态。
const mockUrl = (q = '1', extra = '') => `${h.daemon.origin}/?mock=${q}&delay=500&latency=0${extra}`

/** 自绘下拉：点触发器选一项，同时校验默认向下展开、箭头离右边界留出间距 */
async function chooseOption(page, testId, value) {
  const trigger = page.getByTestId(testId)
  const triggerBox = await trigger.boundingBox()
  await trigger.click()
  const pop = page.locator('.select').filter({ has: trigger }).locator('.select-pop')
  await pop.waitFor({ state: 'visible' })
  const popBox = await pop.boundingBox()
  assert.ok(popBox.y >= triggerBox.y + triggerBox.height, '下拉应默认向下展开')
  const chevronBox = await trigger.locator('.select-chevron').boundingBox()
  assert.ok(triggerBox.x + triggerBox.width - (chevronBox.x + chevronBox.width) >= 8, '箭头离右边界应留出间距')
  await pop.locator(`[data-value="${value}"]`).click()
}

/** 局部容器滚动：页面本身不动，固定的页头坐标不变 */
async function assertLocalScroll(page, scrollSelector, fixedSelector) {
  const scroller = page.locator(scrollSelector).first()
  const y = (await page.locator(fixedSelector).first().boundingBox()).y
  const overflow = await scroller.evaluate((el) => el.scrollHeight > el.clientHeight + 1)
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
  if (overflow) assert.ok(await scroller.evaluate((el) => el.scrollTop > 0), `${scrollSelector} 应可在自身容器内滚动`)
  assert.equal(await page.evaluate(() => window.scrollY), 0, '页面本身不应滚动')
  assert.equal((await page.locator(fixedSelector).first().boundingBox()).y, y, '页头应固定')
  await scroller.evaluate((el) => { el.scrollTop = 0 })
}

/** 混合滚动：页头随页面滚走，轨迹卡片触顶后固定并内部滚动 */
async function assertStickyTraceScroll(page, pageSelector, headSelector) {
  await page.locator(pageSelector).first().waitFor()
  const card = page.locator('.run-page > section.card')
  await card.locator('.trace-view').waitFor()
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const head = page.locator(headSelector).first()
  const sticky = await card.evaluate((el) => ({ position: getComputedStyle(el).position, top: getComputedStyle(el).top, height: el.getBoundingClientRect().height, viewport: innerHeight }))
  assert.equal(sticky.position, 'sticky', JSON.stringify(sticky))
  assert.equal(sticky.top, '0px', JSON.stringify(sticky))
  assert.ok(Math.abs(sticky.height - sticky.viewport) <= 1, JSON.stringify(sticky))

  const beforeY = (await head.boundingBox()).y
  await page.evaluate(() => window.scrollTo(0, document.querySelector('.run-head').getBoundingClientRect().bottom + 40))
  await page.waitForFunction(() => document.querySelector('.run-page > section.card').getBoundingClientRect().top <= 1)
  await page.waitForFunction(() => {
    const card = document.querySelector('.run-page > section.card')
    return card.querySelector('.trace-view').getBoundingClientRect().height >= card.clientHeight - 1
  })
  const cardBox = await card.boundingBox()
  assert.ok(Math.abs(cardBox.y) <= 1, `轨迹卡片应触顶固定：${JSON.stringify(cardBox)}`)
  assert.ok((await head.boundingBox()).y < beforeY, '页头应随页面滚走')

  const workspace = card.locator('.trace-workspace')
  assert.equal(await workspace.evaluate((el) => getComputedStyle(el).overflowY), 'auto', '轨迹列表应启用内部滚动')
  const overflow = await workspace.evaluate((el) => el.scrollHeight > el.clientHeight + 1)
  if (overflow) {
    const windowY = await page.evaluate(() => window.scrollY)
    await workspace.evaluate((el) => { el.scrollTop = el.scrollHeight })
    assert.ok(await workspace.evaluate((el) => el.scrollTop > 0), '轨迹列表应可内部滚动')
    assert.equal(await page.evaluate(() => window.scrollY), windowY, '内部滚动不应移动页面')
    await workspace.evaluate((el) => { el.scrollTop = 0 })
  }
  await page.evaluate(() => window.scrollTo(0, 0))
}

/** 页面可见文字里不得出现旧术语，也不得出现缺失文案的占位符、标签源码或对象 */
async function assertClean(page) {
  const text = await page.locator('body').innerText()
  assert.doesNotMatch(text, BANNED, `页面出现旧术语：${text.match(BANNED)?.[0]}`)
  assert.ok(!text.includes('⟦'), '页面出现缺失的文案键')
  assert.doesNotMatch(text, /<\/?(div|span|button|textarea|input)\b/, '页面出现标签源码文本')
  assert.ok(!text.includes('[object Object]'), '页面出现 [object Object]：有地方把对象当文本渲染了')
  assert.deepEqual(page.problems, [])
}

test('本机登录：点击按钮直接获取新链接并进入页面', skip, async () => {
  const page = await newPage()
  await page.goto(`${h.daemon.origin}/`)
  await page.getByRole('button', { name: '获取登录链接' }).click()
  await page.waitForURL(/#\/welcome/)
  await assertClean(page)
})

test('本机登录：服务版本过旧时给出明确重启提示', skip, async () => {
  const page = await newPage()
  await page.route('**/auth/request', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' }))
  await page.goto(`${h.daemon.origin}/`)
  await page.getByRole('button', { name: '获取登录链接' }).click()
  await page.getByText('管理服务版本较旧，请重启 Chorus 后刷新页面').waitFor()
})

test('令牌登录：未登录显示引导，换取令牌后进入页面；空状态进入欢迎页', skip, async () => {
  const page = await newPage()
  await page.goto(`${h.daemon.origin}/`)
  await page.getByText('打开管理页面').waitFor()
  assert.ok(!(await page.locator('body').innerText()).includes('chorus open'), '未登录页不能依赖可能未安装的 CLI')
  await shot(page, '01-login')
  await assertClean(page)
  assert.equal(await page.locator('#login-token').isVisible(), false, '高级粘贴入口默认折叠')

  // 展开高级入口后粘贴无效内容：给出错误
  await page.getByText('或者：粘贴登录链接 / 令牌').click()
  await page.fill('#login-token', 'x')
  await page.click('button[type=submit]')
  await page.getByText('链接或令牌无法识别').waitFor()

  // 粘贴完整登录链接
  await page.fill('#login-token', h.daemon.loginUrl())
  await page.click('button[type=submit]')
  await page.waitForURL(/#\/welcome/)
  // 真实后端已接入本地智能体目录：显示「可添加」分组；本机没有可用智能体时给出空状态并折叠「更多」安装方法
  await page.locator('.group-title', { hasText: '可添加' }).waitFor()
  await page.getByText(/本机还没有可添加的本地智能体|添加/).first().waitFor()
  await shot(page, '50-real-empty-welcome')
  await assertClean(page)
  await page.ctx.close()
})

test('真实后端：创建 Bot 后左栏与 Bot 页按新形态显示，启动失败显示需配置或出错', skip, async () => {
  const page = await newPage()
  await page.goto(h.daemon.loginUrl())
  await page.waitForURL(/#\/welcome/)

  const created = await h.api('POST', '/api/members', {
    name: 'Echo',
    avatar: { preset: 'cat-blue', background: '#DCEBFF' },
    feishu: null,
    environment: { name: 'E2E 环境', dirs: [{ path: h.mkdir('work'), primary: true }] },
    profile: { agent: { registryId: 'claude-acp', model: null, thoughtLevel: null, role: '冒烟', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
    start: false,
  })
  assert.equal(created.status, 201, created.text)
  const id = created.json.id

  await page.goto(`${h.daemon.origin}/#/`)
  await page.reload()
  const side = page.locator(`.side-bot[data-id="${id}"]`)
  await side.waitFor()
  assert.equal(await side.getAttribute('data-status'), 'stopped')
  await side.click()
  await page.locator('.bot-head h1', { hasText: 'Echo' }).waitFor()
  // 本机没有安装 claude-acp：启动返回 agent_not_installed，头部显示「需配置」或「出错」
  await page.getByTestId('member-toggle').click()
  await page.waitForFunction(() => /需配置|出错|需登录/.test(document.querySelector('.bot-head .pill')?.textContent || ''))
  await shot(page, '03-real-bot')
  // 各标签页在真实后端上都能加载
  for (const tab of ['profile', 'environment', 'collaborate', 'account', 'workspace']) {
    await page.locator(`nav.tabs a[data-tab="${tab}"]`).click()
    await page.waitForFunction(() => !document.querySelector('#view .state-loading'))
  }
  const fallback = await h.api('POST', '/api/members', {
    name: '默认头像 Bot',
    avatar: null,
    feishu: null,
    environment: { name: '默认头像环境', dirs: [{ path: h.mkdir('work'), primary: true }] },
    profile: { agent: { registryId: 'unmapped', model: null, thoughtLevel: null, role: '', instructions: '' }, permissions: { kinds: {} }, mcpServers: [] },
    start: false,
  })
  assert.equal(fallback.status, 201, fallback.text)
  await page.goto(`${h.daemon.origin}/#/`)
  await page.reload()
  const fallbackSide = page.locator(`.side-bot[data-id="${fallback.json.id}"]`)
  await fallbackSide.waitFor()
  await fallbackSide.click()
  await page.locator('.bot-head .avatar-default').waitFor()
  await page.goto(`${h.daemon.origin}/#/inbox`)
  await page.getByTestId('inbox-count').waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('左上角 Chorus 标题加粗，其他侧栏导航保持常规字重', skip, async () => {
  const page = await newPage()
  try {
    await page.goto(mockUrl('1'))
    await page.locator('.side-brand').waitFor()
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      for (const width of [1200, 390]) {
        await page.setViewportSize({ width, height: 800 })
        const style = await page.locator('.side-brand').evaluate((el) => {
          const brand = getComputedStyle(el)
          const nav = getComputedStyle(document.querySelector('.side-nav a'))
          return {
            brandWeight: Number(brand.fontWeight),
            navWeight: Number(nav.fontWeight),
            brandFamily: brand.fontFamily,
            navFamily: nav.fontFamily,
            fontSize: brand.fontSize,
            fits: el.scrollWidth <= el.clientWidth + 1,
          }
        })
        assert.ok(style.brandWeight >= 600 && style.brandWeight > style.navWeight, JSON.stringify(style))
        assert.equal(style.navWeight, 400)
        assert.equal(style.brandFamily, style.navFamily)
        assert.equal(style.fontSize, '16px')
        assert.equal(style.fits, true)
      }
    }
    await assertClean(page)
  } finally {
    await page.ctx.close()
  }
})

test('模拟层：左栏与 Bot 列表——状态字形、一行活动摘要、待处理角标', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy'))
  await page.locator('[data-testid="bot-list"] .side-bot').first().waitFor()

  // 创建顺序，状态字形与一行摘要
  const ids = await page.locator('[data-testid="bot-list"] .side-bot').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')))
  assert.deepEqual(ids, ['atlas', 'nova', 'pixel', 'pico', 'anti', 'orbit'])
  assert.equal(await page.locator('.side-bot[data-id="atlas"]').getAttribute('data-status'), 'working')
  assert.equal(await page.locator('.side-bot[data-id="nova"]').getAttribute('data-status'), 'pending')
  assert.equal(await page.locator('.side-bot[data-id="pixel"]').getAttribute('data-status'), 'idle')
  assert.equal(await page.locator('.side-bot[data-id="pico"]').getAttribute('data-status'), 'stopped')
  assert.equal(await page.locator('.side-bot[data-id="anti"]').getAttribute('data-status'), 'idle')
  assert.equal(await page.locator('.side-bot[data-id="orbit"]').getAttribute('data-status'), 'needsConfig')
  assert.match(await page.locator('.side-bot[data-id="atlas"] .side-bot-sub').innerText(), /支付回调报错/)

  // 待处理角标 = 四类之和
  assert.equal(await page.getByTestId('inbox-badge').innerText(), '4')

  // 状态变化：字形与摘要跟着变，但列表顺序不变
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'error', { code: 'secret_missing', message: '找不到飞书密钥' }))
  await page.locator('.side-bot[data-id="pixel"][data-status="needsConfig"]').waitFor()
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'stopped'))
  await page.locator('.side-bot[data-id="pixel"][data-status="stopped"]').waitFor()
  const after = await page.locator('[data-testid="bot-list"] .side-bot').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')))
  assert.deepEqual(after, ids, '状态变化不允许重排左栏')
  await shotForDocs(page, '10-bot-list')

  // 列表页（#/）每行与左栏同一个状态
  const row = page.locator('[data-testid="bot-rows"] .bot-row[data-id="atlas"]')
  await row.waitFor()
  await page.waitForFunction(() => document.querySelector('.bot-row[data-id="atlas"] .bot-row-activity')?.textContent.trim())
  assert.doesNotMatch(await row.locator('.bot-row-activity').innerText(), /完成|已送达/)
  const rowBox = await row.boundingBox()
  const buttonBox = await row.locator('button').boundingBox()
  assert.ok(rowBox && buttonBox)
  assert.ok(buttonBox.x + buttonBox.width <= rowBox.x + rowBox.width + 1, '启停按钮不能超出 Bot 行容器')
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
  // 安装指引只给官方链接：不再有 Chorus 自造的安装命令
  await page.getByRole('link', { name: '打开官方安装说明' }).first().waitFor()
  await shotForDocs(page, '04-welcome')

  await page.locator('.agent-card', { hasText: 'Codex' }).getByRole('button', { name: '去登录' }).click()
  await page.getByText('WXYZ-4821').waitFor()
  await shot(page, '05-agent-login')
  await page.locator('dialog .banner-ok', { hasText: '登录成功' }).waitFor()
  await page.waitForFunction(() => !document.querySelector('dialog'))
  await page.locator('.agent-card', { hasText: 'Codex' }).getByRole('button', { name: '添加' }).waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：新建向导五步——Bot 身份、大脑、环境、连接、确认', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('empty'))
  await page.waitForURL(/#\/welcome/)
  await page.locator('.agent-card', { hasText: 'Claude Code' }).getByRole('button', { name: '添加' }).click()
  await page.waitForURL(/#\/new\?agent=claude-acp/)

  // 第一步：名称与预设头像
  await page.getByTestId('wizard-name').fill('Echo')
  await page.getByTestId('avatar-default').click()
  await shotForDocs(page, '10-wizard-identity')
  await page.getByTestId('wizard-next').click()

  // 第二步：本地智能体、模型、思考强度、角色与要求
  await page.locator('#as-model').waitFor()
  // 卡片只显示扫描到的版本，不再把 registry 的长简介撑出卡片
  const picked = page.locator('.agent-card[aria-pressed="true"]')
  assert.match(await picked.innerText(), /版本 1\.4\.2/)
  assert.doesNotMatch(await picked.innerText(), /Anthropic 的编程智能体/)
  await picked.locator('.hint-btn').hover()
  await page.locator('.hint-pop:popover-open').getByText('Anthropic 的编程智能体').waitFor()
  await page.mouse.move(0, 0)
  await page.locator('.hint-pop:popover-open').waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, '向导不应出现横向滚动')
  assert.equal(await page.locator('.stepper li[data-step="brain"]').count(), 1)
  await page.getByTestId('wizard-role').fill('前端审查员')
  await page.getByTestId('wizard-instructions').fill('只评审前端改动，指出问题但不动手改代码。')
  await page.getByTestId('wizard-thought').waitFor()
  await chooseOption(page, 'wizard-thought', 'high')
  await shotForDocs(page, '14-wizard-brain')
  // 标题与步骤条固定，右侧表单在卡片内滚动
  const titleY = (await page.locator('.page-head h1').boundingBox()).y
  await page.locator('.wizard-body').evaluate((el) => { el.scrollTop = el.scrollHeight })
  assert.ok(await page.locator('.wizard-body').evaluate((el) => el.scrollTop > 0), '右侧内容应可在卡片内滚动')
  assert.equal(await page.evaluate(() => window.scrollY), 0, '页面本身不应滚动')
  assert.equal((await page.locator('.page-head h1').boundingBox()).y, titleY, '标题应固定')
  await page.locator('.wizard-body').evaluate((el) => { el.scrollTop = 0 })
  await page.getByTestId('wizard-next').click()

  // 第三步：新建环境（目录 + 共享变量）
  await page.getByRole('button', { name: '新建环境' }).click()
  await page.getByTestId('wizard-env-name').waitFor()
  await page.getByTestId('wizard-env-name').fill('工程组')
  await page.getByTestId('dir-add').click()
  await page.getByTestId('dir-path').waitFor()
  const dirs = page.locator('.dirs-list')
  await dirs.getByRole('button', { name: /projects/ }).click()
  await dirs.getByRole('button', { name: /web-app/ }).click()
  await shot(page, '15-wizard-dir-picker')
  await page.getByTestId('dir-choose').click()
  await page.getByTestId('dir-row').filter({ hasText: '/Users/demo/projects/web-app' }).waitFor()
  await page.getByTestId('env-add').click()
  await page.fill('#ev-key', 'bad name')
  await page.fill('#ev-val', 'tok')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('变量名只能使用大写字母、数字和下划线').waitFor()
  await page.fill('#ev-key', 'NPM_TOKEN')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByTestId('env-row').waitFor()
  await shotForDocs(page, '16-wizard-environment')
  await page.getByTestId('wizard-next').click()

  // 第四步：飞书与 GitHub 都可以配置，也都可以跳过
  await page.getByTestId('feishu-start').click()
  try {
    await page.locator('.qr svg').waitFor({ timeout: 30_000 })
  } catch (err) {
    const dump = await page.evaluate(() => ({ qr: document.querySelector('.qr')?.outerHTML || null, pane: document.querySelector('[data-pane="connections"]')?.innerText?.slice(0, 800) || null }))
    throw new Error(`二维码没有出现：${JSON.stringify(dump)}；原始错误 ${err.message}`)
  }
  await shotForDocs(page, '11-wizard-feishu-scan')
  await page.getByTestId('feishu-permissions').waitFor()
  await shot(page, '12-wizard-feishu-permissions')
  await page.getByRole('button', { name: '重新检测' }).click()
  await page.getByTestId('feishu-ready').waitFor()
  await shot(page, '13-wizard-feishu-ready')

  await page.getByRole('button', { name: /一键创建 GitHub App/ }).click()
  await page.locator('#gh-name').fill('echo-bot')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByTestId('github-manifest').waitFor()
  await page.getByTestId('github-install').waitFor()
  await shot(page, '17-wizard-github')
  await page.getByTestId('github-ready').waitFor()
  await page.getByTestId('wizard-next').click()

  // 第五步：摘要与创建
  assert.match(await page.getByTestId('wizard-create').innerText(), /创建并启动/)
  await shot(page, '18-wizard-confirm')
  await page.getByTestId('wizard-create').click()
  await page.waitForURL(/#\/m\/echo\/?$/)
  await page.locator('.bot-head h1', { hasText: 'Echo' }).waitFor()
  // 默认落在第一个标签页（档案）；工作台在例行任务之前
  await page.getByTestId('profile-save-state').waitFor()
  await page.locator('nav.tabs a[data-tab="workspace"]').click()
  await page.getByTestId('activity-status').waitFor()
  const made = await page.evaluate(() => window.__chorusMock.members.get('echo'))
  assert.deepEqual(made.avatar, { preset: 'default', background: '#EEF1F5' })
  assert.equal(made.feishu.appId, 'cli_new123')
  assert.equal(made.channels.feishu, true)
  assert.equal(await page.evaluate(() => window.__chorusMock.profiles.get('echo').profile.agent.role), '前端审查员')
  await shotForDocs(page, '19-after-create')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：跳过飞书与 GitHub 创建 Bot，本地对话可用', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/new?agent=claude-acp'))
  await page.getByTestId('wizard-name').fill('Local')
  assert.equal(await page.getByTestId('avatar-default').getAttribute('aria-pressed'), 'true')
  await page.getByTestId('avatar-default').locator('svg').waitFor()
  await page.getByTestId('wizard-next').click()
  await page.locator('#as-model').waitFor()
  await page.getByTestId('wizard-next').click()
  await chooseOption(page, 'wizard-env', 'pay')
  await page.getByTestId('wizard-next').click()
  await page.getByTestId('skip-feishu').click()
  await page.getByTestId('skip-github').click()
  await page.getByTestId('wizard-next').click()
  await page.getByTestId('wizard-create').click()
  await page.waitForURL(/#\/m\/local\/?$/)
  await page.locator('.bot-head h1', { hasText: 'Local' }).waitFor()
  const made = await page.evaluate(() => window.__chorusMock.members.get('local'))
  assert.equal(made.feishu, null)
  assert.deepEqual(made.avatar, { preset: 'default', background: '#EEF1F5' })
  assert.deepEqual(made.channels, { admin: true, feishu: false })
  assert.equal(made.enabled, true)
  assert.equal(await page.locator('nav.tabs a[data-tab="chat"]').count(), 0)
  assert.equal(await page.locator('nav.tabs a[data-tab="activity"]').count(), 0)
  assert.equal(await page.locator('nav.tabs a[data-tab="logs"]').count(), 0)
  // 例行任务排在最后
  assert.equal(await page.locator('nav.tabs a').last().getAttribute('data-tab'), 'routines')
  await page.locator('nav.tabs a[data-tab="workspace"]').click()
  await page.getByTestId('workspace-panel').waitFor()
  await page.getByTestId('chat-input').waitFor()
  await page.getByTestId('chat-input').fill('你好')
  await page.getByTestId('chat-send').click()
  await page.getByTestId('chat-messages').getByText('你好', { exact: true }).waitFor()
  await page.getByTestId('chat-messages').getByText('收到：你好', { exact: true }).waitFor()
  await page.locator('nav.tabs a[data-tab="collaborate"]').click()
  await page.getByTestId('collaborate-connection').getByText('这个 Bot 还没有连接飞书').waitFor()
  await page.locator('nav.tabs a[data-tab="account"]').click()
  await page.getByTestId('feishu-connection-off').waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：向导的已有应用入口与验证失败', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/new?agent=claude-acp'))
  await page.getByTestId('wizard-name').fill('Existing')
  await page.getByTestId('wizard-next').click()
  await page.locator('#as-model').waitFor()
  await page.getByTestId('wizard-next').click()
  await chooseOption(page, 'wizard-env', 'pay')
  await page.getByTestId('wizard-next').click()
  await page.getByTestId('feishu-start').click()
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

test('模拟层：工作台同时展示本地对话与活动摘要', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/m/atlas/workspace'))
  await page.getByTestId('workspace-panel').waitFor()
  await page.getByTestId('chat-panel').waitFor()
  await page.getByTestId('activity-status').waitFor()
  await page.getByTestId('running-row').first().waitFor()
  await page.getByTestId('session-list').getByText('修复登录页的样式回归').waitFor()
  assert.equal(await page.locator('nav.tabs a[data-tab="chat"]').count(), 0)
  assert.equal(await page.locator('nav.tabs a[data-tab="activity"]').count(), 0)
  await page.getByTestId('chat-input').fill('尚未发送的草稿')
  await page.getByTestId('workspace-expand').click()
  await page.getByTestId('workspace-back').locator('svg').waitFor()
  assert.equal(await page.getByTestId('chat-panel').isVisible(), false)
  await page.getByTestId('workspace-back').click()
  await page.getByTestId('chat-panel').waitFor()
  assert.equal(await page.getByTestId('chat-input').inputValue(), '尚未发送的草稿')
  await page.waitForFunction(() => document.querySelector('.workspace-activity')?.scrollTop === 0)
  await page.getByTestId('chat-input').fill('')
  await page.getByTestId('running-row').first().waitFor()
  const chatBox = await page.locator('.workspace-chat .chat-composer').boundingBox()
  const activityBox = await page.locator('.workspace-activity').boundingBox()
  assert.ok(chatBox && activityBox)
  assert.ok(Math.abs(chatBox.y + chatBox.height - (activityBox.y + activityBox.height)) <= 1, '对话输入框底部应与右侧活动列底部齐平')
  await shotForDocs(page, '20-bot-workspace')
  await page.locator('.chat-body').evaluate((body) => {
    for (let i = 0; i < 100; i++) {
      const item = document.createElement('article')
      item.className = 'msg user'
      item.textContent = `长历史消息 ${i + 1}`
      body.append(item)
    }
  })
  const longChatBox = await page.locator('.workspace-chat .chat-composer').boundingBox()
  const chatBodyBox = await page.locator('.chat-body').boundingBox()
  assert.ok(longChatBox && chatBodyBox)
  assert.ok(longChatBox.y + longChatBox.height <= 800, '长历史下输入框仍应留在首屏')
  assert.ok(await page.locator('.chat-body').evaluate((body) => body.scrollHeight > body.clientHeight), '长历史应在对话区域内滚动')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：工作台右栏三块、运行详情事实头与轨迹、实时追加', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/m/atlas/workspace'))
  await page.getByTestId('activity-status').waitFor()

  // 状态条：一个 Bot 一行事实
  const bar = await page.getByTestId('activity-status').innerText()
  assert.match(bar, /工作中/)
  assert.match(bar, /会话有活/)
  assert.match(bar, /token/)

  // 正在运行：一行一个任务，带来源、耗时、打开与中止
  const running = page.getByTestId('running-row')
  await running.first().waitFor()
  assert.match(await running.first().innerText(), /工程群/)
  await running.first().getByRole('button', { name: '中止' }).waitFor()

  // 只有会话列表，不再有「最近运行」表
  await page.getByTestId('session-list').getByText('修复登录页的样式回归').waitFor()
  assert.equal(await page.locator('[data-testid="run-list"]').count(), 0)
  await shot(page, '20-bot-activity')

  // 运行详情：事实头 + 轨迹；trace.updated 到达后刷新轨迹
  await running.first().getByRole('link', { name: '打开' }).click()
  await page.waitForURL(/#\/runs\/r_live/)
  await page.getByTestId('run-back').locator('svg').waitFor()
  await page.getByTestId('run-facts').waitFor()
  await assertStickyTraceScroll(page, '.run-page', '.run-head')
  const facts = await page.getByTestId('run-facts').innerText()
  assert.match(facts, /触发/)
  assert.match(facts, /档案/)
  assert.match(facts, /时间/)
  assert.match(facts, /交付/)
  const trace = page.getByTestId('run-trace')
  await trace.waitFor()
  const before = await trace.locator('.trace-event-row').count()
  await page.evaluate(() => window.__chorusMock.advanceRun('r_live', 2))
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="run-trace"] .trace-event-row').length > n, before)
  assert.match(await trace.innerText(), /run_tests|修改|支付/)
  await trace.locator('.trace-event-row').filter({ hasText: 'ASSISTANT' }).first().click()
  await trace.locator('.trace-inspector').waitFor()
  assert.match(await trace.getByTestId('trace-inspector').innerText(), /ASSISTANT/)
  await shotForDocs(page, '21-run-detail')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：运行轨迹显示紧凑三泳道，可查看上下文详情、搜索，并按防抖刷新', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/runs/r_done_1?m=atlas'))
  const trace = page.getByTestId('run-trace')
  await trace.waitFor()
  assert.equal(await trace.locator('.trace-timeline').count(), 0, '轨迹默认不显示三泳道时间线')
  await trace.getByText(/登录页在深色模式下按钮看不清/).first().waitFor()

  const user = trace.getByRole('button', { name: /USER.*登录页在深色模式下/s })
  await user.click()
  const inspector = trace.getByTestId('trace-inspector')
  assert.match(await inspector.locator('.trace-prose').innerText(), /登录页在深色模式下按钮看不清，能看看吗？/)
  assert.match(await inspector.locator('.trace-inspector-facts').innerText(), /发送者\s*陈琳/)
  await inspector.getByRole('button', { name: '关闭详情' }).click()
  await inspector.waitFor({ state: 'hidden' })

  const context = trace.locator('.trace-event-context')
  await context.click()
  await inspector.getByText(/你是小C/).waitFor()
  await inspector.getByRole('button', { name: '关闭详情' }).click()

  const search = trace.getByTestId('trace-search')
  const eventsBefore = await trace.locator('.trace-event-row').count()
  await search.fill('login.css')
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="run-trace"] .trace-event-row').length < n, eventsBefore)
  assert.equal(await trace.locator('.trace-timeline').count(), 0, '搜索只过滤事件流')
  await search.fill('')

  await page.waitForFunction(() => window.__chorusMock.stats.traceRequests >= 1)
  const before = await page.evaluate(() => window.__chorusMock.stats.traceRequests)
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.__chorusMock.emit('trace.updated', { memberId: 'atlas', runId: 'r_done_1', at: new Date().toISOString() })
  })
  await page.waitForTimeout(900)
  assert.equal(await page.evaluate(() => window.__chorusMock.stats.traceRequests), before + 1, '连续的 trace.updated 应合并为一次刷新')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：会话详情使用多轮轨迹，用户消息分隔轮次，可回工作台', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/atlas/workspace'))
  await page.getByTestId('session-list').getByText('修复登录页的样式回归').click()
  await page.waitForURL(/#\/m\/atlas\/sessions\//)
  await page.getByTestId('session-back').locator('svg').waitFor()
  await assertStickyTraceScroll(page, '.run-page', '.run-head')
  const facts = await page.getByTestId('session-facts').innerText()
  assert.match(facts, /来源/)
  assert.match(facts, /时间/)
  assert.match(facts, /消息/)
  const trace = page.getByTestId('session-trace')
  await trace.waitFor()
  assert.equal(await trace.getByTestId('trace-turn').count(), 2, '会话应显示两个用户轮次')
  await trace.getByText(/登录页在深色模式下按钮看不清/).first().waitFor()
  await trace.getByText(/好的，改完跑一下测试/).first().waitFor()
  await trace.getByText(/按钮的文字颜色写死了/).first().waitFor()
  const user = trace.getByRole('button', { name: /USER.*好的，改完跑一下测试/s })
  await user.click()
  const inspector = trace.getByTestId('trace-inspector')
  assert.equal(await inspector.locator('.trace-prose').innerText(), '好的，改完跑一下测试。')
  await inspector.getByRole('button', { name: '关闭详情' }).click()
  await inspector.waitFor({ state: 'hidden' })
  await trace.locator('.trace-event-row').filter({ hasText: 'Read · src/login.css' }).first().click()
  await inspector.getByText(/src\/login\.css/).waitFor()
  const link = page.getByTestId('session-open-chat')
  assert.match(await link.getAttribute('href'), /applink\.feishu\.cn\/client\/chat\/open\?openChatId=oc_1/)
  await shotForDocs(page, '22-session-detail')
  await page.getByTestId('session-back').click()
  await page.waitForURL(/#\/m\/atlas\/workspace$/)
  await assertClean(page)
  await page.ctx.close()
})

test('运行和会话详情共用容器内的两栏，全局滚动与关闭详情保持容器边界', skip, async () => {
  const page = await newPage({ viewport: { width: 1600, height: 900 } })
  try {
    for (const mode of ['run', 'session']) {
      if (mode === 'run') await page.goto(mockUrl('1', '#/runs/r_done_1?m=atlas'))
      else {
        await page.goto(mockUrl('1', '#/m/atlas/workspace'))
        await page.getByTestId('session-list').getByText('修复登录页的样式回归').click()
      }
      const trace = page.getByTestId(mode === 'run' ? 'run-trace' : 'session-trace')
      await trace.waitFor()
      const workspace = trace.locator('.trace-workspace')
      const fullWidth = (await workspace.boundingBox()).width
      await trace.locator('.trace-event-tool_call').first().click()
      const inspector = trace.getByTestId('trace-inspector')
      await inspector.waitFor({ state: 'visible' })
      assert.equal(await inspector.evaluate((el) => getComputedStyle(el).position), 'static', mode)
      const check = async () => {
        const layout = await trace.evaluate((el) => {
          const box = (selector) => el.querySelector(selector).getBoundingClientRect().toJSON()
          return { view: box('.trace-view'), workspace: box('.trace-workspace'), panel: box('.trace-inspector'), search: box('.trace-search'), card: el.closest('.card').getBoundingClientRect().toJSON() }
        })
        assert.ok(layout.workspace.right <= layout.panel.left + 1, JSON.stringify({ mode, layout }))
        assert.ok(layout.search.right <= layout.panel.left + 1, JSON.stringify({ mode, layout }))
        assert.ok(Math.abs(layout.view.top - layout.panel.top) <= 1, JSON.stringify({ mode, layout }))
        assert.ok(Math.abs(layout.view.bottom - layout.panel.bottom) <= 1, JSON.stringify({ mode, layout }))
        assert.ok(layout.panel.bottom <= layout.card.bottom + 1, JSON.stringify({ mode, layout }))
        assert.ok(layout.panel.right <= layout.card.right + 1, JSON.stringify({ mode, layout }))
      }
      await check()
      await page.evaluate(() => window.scrollTo(0, 100))
      await page.waitForFunction(() => scrollY === 100)
      await check()
      await page.evaluate(() => window.scrollTo(0, document.querySelector('.run-page > .card').getBoundingClientRect().top + scrollY))
      await page.waitForFunction(() => document.querySelector('.run-page > .card').getBoundingClientRect().top <= 1)
      await check()
      await inspector.getByRole('button', { name: '关闭详情' }).click()
      await inspector.waitFor({ state: 'hidden' })
      assert.ok((await workspace.boundingBox()).width >= fullWidth - 1, mode)
    }
    await assertClean(page)
  } finally {
    await page.ctx.close()
  }
})

test('模拟层：会话轨迹分页加载更早轮次，搜索覆盖已加载轮次并按会话过滤刷新', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/atlas/workspace'))
  await page.getByTestId('session-list').getByText('修复登录页的样式回归').waitFor()
  await page.evaluate(() => {
    const { runs, traces } = window.__chorusMock
    for (let i = 0; i < 21; i++) {
      const runId = `r_page_${i}`
      const startedAt = new Date(Date.now() - (40 + i) * 3600e3).toISOString()
      const endedAt = new Date(Date.parse(startedAt) + 1000).toISOString()
      runs.set(runId, {
        run: {
          runId,
          memberId: 'atlas',
          sessionKey: 'root:om_style',
          chatId: 'oc_1',
          chatName: '工程群',
          trigger: { type: 'user', name: '陈琳', openId: 'ou_lin', appId: null },
          startedAt,
          endedAt,
          outcome: 'delivered',
        },
        events: [],
      })
      traces.set(runId, {
        runId,
        index: i,
        sessionKey: 'root:om_style',
        userMessage: { text: `分页用户消息 ${i}`, senderName: '陈琳', at: startedAt },
        startedAt,
        endedAt,
        status: 'completed',
        events: [{
          id: `${runId}_message`,
          runId,
          type: 'message',
          role: 'assistant',
          startAt: startedAt,
          endAt: endedAt,
          title: '助手回复',
          summary: `分页轨迹 ${i}`,
          content: `分页轨迹 ${i}`,
          tool: null,
          tokens: null,
          metadata: {},
        }],
      })
    }
  })
  await page.goto(mockUrl('1', '#/m/atlas/sessions/root:om_style'))
  const trace = page.getByTestId('session-trace')
  await trace.waitFor()
  assert.equal(await trace.getByTestId('trace-turn').count(), 20, '首次只加载最近 20 轮')
  // 进入会话默认定位到最近一轮：列表按时间正序，顶部是最早加载到的一轮，
  // 不主动滚动的话看到的是几小时前的回合
  const landed = await trace.evaluate((el) => {
    const workspace = el.querySelector('.trace-workspace')
    const turns = el.querySelectorAll('[data-testid="trace-turn"]')
    const last = turns[turns.length - 1]
    const first = turns[0]
    const w = workspace.getBoundingClientRect()
    const l = last.getBoundingClientRect()
    const f = first.getBoundingClientRect()
    return {
      scrollTop: workspace.scrollTop,
      lastVisible: l.top < w.bottom - 1 && l.bottom > w.top + 1,
      firstVisible: f.top < w.bottom - 1 && f.bottom > w.top + 1,
    }
  })
  assert.ok(landed.scrollTop > 0, '进入会话应滚到最近一轮，而不是停在最早一轮')
  assert.ok(landed.lastVisible, '最近一轮应在可视区域内')
  assert.equal(landed.firstVisible, false, '最早一轮不应还占着首屏')
  const loadEarlier = page.getByTestId('trace-load-earlier')
  await loadEarlier.waitFor()
  await loadEarlier.click()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-trace"] [data-testid="trace-turn"]').length === 23)
  assert.equal(await page.getByTestId('trace-load-earlier').count(), 0, '没有更早轮次后隐藏按钮')
  const firstRunId = await trace.getByTestId('trace-turn').first().getAttribute('data-run-id')
  assert.equal(firstRunId, 'r_page_20', '合并后的轮次按时间正序排列')

  const search = trace.getByTestId('trace-search')
  await search.fill('分页轨迹 20')
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-trace"] [data-testid="trace-turn"]').length === 1)
  await trace.getByText('分页轨迹 20', { exact: true }).first().waitFor()
  await search.fill('')

  const before = await page.evaluate(() => window.__chorusMock.stats.traceRequests)
  await page.evaluate(() => window.__chorusMock.emit('trace.updated', { memberId: 'atlas', sessionKey: 'root:om_pay', runId: 'r_done_1', at: new Date().toISOString() }))
  await page.waitForTimeout(900)
  assert.equal(await page.evaluate(() => window.__chorusMock.stats.traceRequests), before, '其他会话的轨迹更新不应刷新当前会话')
  await page.evaluate(() => window.__chorusMock.emit('trace.updated', { memberId: 'atlas', runId: 'r_done_1', at: new Date().toISOString() }))
  await page.waitForFunction((count) => window.__chorusMock.stats.traceRequests === count + 1, before)
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：旧运行与旧会话没有轨迹时保留事件列表降级', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/runs/r_legacy?m=pixel'))
  await page.getByTestId('run-timeline').waitFor()
  assert.equal(await page.getByTestId('run-trace').count(), 0)
  assert.match(await page.getByTestId('run-timeline').innerText(), /read_file|测试/)

  await page.goto(mockUrl('1', '#/m/pixel/sessions/chat:oc_3'))
  await page.getByTestId('session-timeline').waitFor()
  assert.equal(await page.getByTestId('session-trace').count(), 0)
  assert.match(await page.getByTestId('session-timeline').innerText(), /登录页|测试/)
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：档案——只显示当前保存状态与更新时间，保存后内容更新', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/m/atlas/profile'))
  await page.getByTestId('profile-save-state').waitFor()
  assert.equal(await page.getByTestId('profile-state').innerText(), '已保存')
  assert.ok(await page.getByTestId('profile-updated-at').innerText())
  await assertLocalScroll(page, '.member-panel', '.bot-head')
  for (const id of ['profile-version', 'profile-history', 'profile-compare', 'profile-rollback']) {
    assert.equal(await page.getByTestId(id).count(), 0, `${id} 不应存在`)
  }

  const before = await page.evaluate(() => window.__chorusMock.profiles.get('atlas').updatedAt)
  await chooseOption(page, 'profile-model', 'claude-sonnet-5')
  await page.getByTestId('persona-role').fill('审查组长')
  await page.getByTestId('perm-deny-execute').click()
  assert.equal(await page.getByTestId('profile-state').innerText(), '有未保存的改动')
  await page.getByTestId('profile-save').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="profile-state"]')?.textContent === '已保存')
  const saved = await page.evaluate(() => window.__chorusMock.profiles.get('atlas').profile)
  assert.equal(saved.agent.model, 'claude-sonnet-5')
  assert.equal(saved.agent.role, '审查组长')
  assert.equal(saved.permissions.kinds.execute, 'deny')
  assert.notEqual(await page.evaluate(() => window.__chorusMock.profiles.get('atlas').updatedAt), before)
  assert.equal(await page.evaluate(() => 'profileVersion' in window.__chorusMock.members.get('atlas')), false)
  await page.locator('.member-panel').evaluate((element) => { element.scrollTop = 0 })
  await shotForDocs(page, '24-bot-profile')

  assert.equal(await page.getByTestId('mcp-row').count(), 2)
  await page.getByTestId('mcp-row').first().getByRole('button', { name: '移除' }).click()
  await page.getByTestId('mcp-add').waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：本地对话显示历史、接收实时消息并处理权限卡片', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('chat', '#/m/echo/workspace'))
  await page.getByTestId('chat-messages').getByText('请检查这个项目的测试覆盖。').waitFor()
  await page.getByTestId('admin-card').getByText('要执行 npm test -- --coverage').waitFor()
  assert.equal(await page.evaluate(() => window.__chorusMock.members.get('echo').feishu), null)
  await shot(page, '23-bot-chat')
  await page.getByTestId('card-deny').click()
  await page.getByTestId('admin-card').getByText('已提交').waitFor()
  await page.getByTestId('chat-input').fill('继续检查')
  await page.getByTestId('chat-send').click()
  await page.getByTestId('chat-messages').getByText('继续检查', { exact: true }).waitFor()
  await page.getByTestId('chat-messages').getByText('收到：继续检查', { exact: true }).waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：环境——改动目录后提示受影响的 Bot，删除被引用的环境列出 Bot', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/envs'))
  await page.getByTestId('env-list').waitFor()
  await page.getByTestId('env-list').getByText('工程组').click()
  await page.waitForURL(/#\/envs\/pay/)
  // 共享环境等于共享密钥：引用的 Bot 派活范围不同时先提示
  await page.getByTestId('env-audience').waitFor()
  await assertLocalScroll(page, '.form-page > .card', '.page-head')
  await page.getByTestId('env-used-by').getByText('小C').waitFor()
  await shotForDocs(page, '30-env-edit')

  // 改目录 → 保存 → 列出需要重启的 Bot，并可「全部重启」
  await page.getByTestId('dir-add').click()
  await page.getByTestId('dir-path').waitFor()
  const dirs = page.locator('.dirs-list')
  await page.locator('dialog').getByRole('button', { name: '上一级' }).click()
  await dirs.getByRole('button', { name: /docs-site/ }).click()
  await page.getByTestId('dir-choose').click()
  await page.getByTestId('dir-row').filter({ hasText: 'docs-site' }).waitFor()
  await page.getByTestId('env-save').click()
  await page.getByTestId('env-restart').waitFor()
  assert.match(await page.getByTestId('env-restart').innerText(), /小C/)
  await shot(page, '31-env-restart')
  await page.getByTestId('env-restart-all').click()
  await page.waitForFunction(() => !document.querySelector('[data-testid="env-restart"]'))

  // 删除被引用的环境：报错并列出 Bot，不删
  await page.getByTestId('env-delete').click()
  await page.locator('dialog').getByRole('button', { name: '删除环境' }).click()
  await page.locator('dialog').getByText('这些 Bot 还在用它').waitFor()
  await page.locator('dialog').getByText('小C').waitFor()
  await shot(page, '32-env-in-use')
  await page.locator('dialog .dlg-actions').getByRole('button', { name: '关闭' }).click()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：目录读取失败时，路径输入与盘符仍可用（自救路径）', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('dirfail', '#/envs'))
  await page.getByTestId('env-list').waitFor()
  await page.getByTestId('env-list').getByText('工程组').click()
  await page.waitForURL(/#\/envs\//)
  await page.getByTestId('dir-add').click()

  // 读取失败：错误横幅、路径输入框、盘符、取消都在；没有可进目录时选择按钮禁用
  await page.locator('dialog .banner-error').waitFor()
  const path = page.getByTestId('dir-path')
  assert.ok((await path.inputValue()).length > 0, '失败时仍显示尝试过的路径')
  const chips = page.getByTestId('dir-drive')
  assert.equal(await chips.count(), 2, 'Windows 盘符仍然给出来')
  assert.equal(await chips.first().innerText(), 'C:')
  assert.equal(await page.getByTestId('dir-choose').isDisabled(), true, '没有可进的目录时不能选')
  await page.getByTestId('dir-retry').waitFor()

  // 手动输入另一个路径：仍然失败，但界面不塌，路径留在输入框里
  await path.fill('D:\\work')
  await path.press('Enter')
  await page.locator('dialog .banner-error').waitFor()
  assert.equal(await path.inputValue(), 'D:\\work')

  // 点盘符：仍然失败，但输入框与错误提示都在，不会退回整页错误
  await chips.nth(1).click()
  await page.locator('dialog .banner-error').waitFor()
  await page.getByTestId('dir-path').waitFor()
  await page.locator('dialog .dlg-actions').getByRole('button', { name: '取消' }).click()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：目录跳转失败后清除旧列表，避免选错路径', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/envs'))
  await page.getByTestId('env-list').waitFor()
  await page.getByTestId('env-list').getByText('工程组').click()
  await page.waitForURL(/#\/envs\//)
  await page.getByTestId('dir-add').click()

  const path = page.getByTestId('dir-path')
  await page.locator('dialog .dirs-list').waitFor()
  assert.equal(await page.getByTestId('dir-choose').isDisabled(), false)

  await path.fill('D:\\work')
  await path.press('Enter')
  await page.locator('dialog .banner-error').waitFor()

  assert.equal(await path.inputValue(), 'D:\\work')
  assert.equal(await page.locator('dialog .dirs-list').count(), 0, '失败后不能继续展示旧目录')
  assert.equal(await page.getByTestId('dir-choose').isDisabled(), true, '失败后不能选择旧目录')
  await page.getByTestId('dir-retry').waitFor()

  await page.locator('dialog .dlg-actions').getByRole('button', { name: '取消' }).click()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：协作——默认接手只读、接力上限、群规则、提示气泡', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/m/atlas/collaborate'))
  await page.getByTestId('chat-list').getByText('工程群').waitFor()
  // 每个群的行上有该群当前的默认接手人
  assert.match(await page.getByTestId('chat-list').innerText(), /默认接手：小C（本机）/)
  assert.match(await page.getByTestId('chat-list').innerText(), /默认接手：未指定/)

  // 群规则
  await page.getByTestId('chat-rules-oc_1').click()
  await page.getByTestId('rules-text').fill('这个群只讨论发布流程')
  await page.getByTestId('rules-save').click()
  await page.waitForFunction(() => window.__chorusMock.groupRules('atlas').oc_1 === '这个群只讨论发布流程')
  await page.getByTestId('chat-list').getByText(/群规则 ✓/).waitFor()

  // 谁能派活：自定义名单 + 人员选择器
  assert.equal(await page.getByTestId('access-mode-custom').isChecked(), true)
  await page.getByTestId('people').getByText('陈琳').waitFor()
  await page.getByTestId('people-add').click()
  await page.getByTestId('pp-chat').waitFor()
  await page.getByText('王越').click()
  await shot(page, '33-people-picker')
  await page.getByTestId('pp-ok').click()
  await page.getByTestId('people').getByText('王越').waitFor()

  // 与其它 Bot：只保留接力上限 0-20（0 = 不限）
  assert.equal(await page.getByTestId('bots-enabled').count(), 0)
  assert.equal(await page.getByTestId('ext-bots').count(), 0)
  assert.equal(await page.getByText('不响应的 Bot', { exact: true }).count(), 0)
  await page.getByTestId('chain-max').fill('12')
  await page.getByTestId('chain-max').blur()
  await page.waitForFunction(() => window.__chorusMock.members.get('atlas').feishu.bots.maxChain === 12)
  assert.equal(await page.getByTestId('chain-max').getAttribute('min'), '0')
  assert.equal(await page.getByTestId('chain-max').getAttribute('max'), '20')
  // 0 是「不设上限」，要能原样保存，不能被夹回 1
  await page.getByTestId('chain-max').fill('0')
  await page.getByTestId('chain-max').blur()
  await page.waitForFunction(() => window.__chorusMock.members.get('atlas').feishu.bots.maxChain === 0)
  assert.equal(await page.getByTestId('chain-max').inputValue(), '0')

  // 提示气泡：默认不显示，点击问号后出现说明
  assert.equal(await page.locator('[data-hint] [popover]:popover-open').count(), 0)
  await page.locator('[data-hint] button').first().click()
  await page.locator('[data-hint] [popover]:popover-open').waitFor()
  const gap = await measureGap(page)
  assert.ok(gap.dx <= 24, `气泡水平方向与问号相距 ${gap.dx}px，超过 24px：${JSON.stringify(gap.rects)}`)
  assert.ok(gap.dy <= 24, `气泡垂直方向与问号相距 ${gap.dy}px，超过 24px：${JSON.stringify(gap.rects)}`)
  await shot(page, '34-hint-popover')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-hint] [popover]:popover-open'))

  // 提示不堆叠：最多 3 条
  assert.ok((await page.locator('#toasts .toast').count()) <= 3, '顶部提示超过 3 条')
  await shot(page, '35-bot-collaborate')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：账号页只有外部身份，环境变量不在这一页', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/m/atlas/account'))
  await page.getByTestId('feishu-section').getByText('cli_atlas').waitFor()
  await page.getByText('atlas-bot[bot]').first().waitFor()
  assert.equal(await page.getByTestId('env-add').count(), 0, '环境变量应当只在「环境」页')
  await page.getByTestId('replace-feishu').waitFor()
  await page.getByTestId('replace-github').waitFor()
  await shotForDocs(page, '36-bot-account')

  // 日志标签页已经取消：会话与运行都在工作台里
  assert.equal(await page.locator('nav.tabs a[data-tab="logs"]').count(), 0)
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：待处理四类各有一条，都已提供已读按钮', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/inbox'))
  await page.getByTestId('inbox-count').waitFor()
  assert.match(await page.getByTestId('inbox-count').innerText(), /4 项需要你/)
  for (const type of ['approval', 'attention', 'uncertain', 'chain']) {
    assert.equal(await page.locator(`.inbox-group[data-type="${type}"][data-count="1"]`).count(), 1, `${type} 应当有一条`)
  }
  await shotForDocs(page, '40-inbox')

  // 四类都提供已读；批准仍保留独立作答按钮
  assert.equal(await page.getByTestId('approval-allow').count(), 1)
  await page.getByTestId('approval-allow').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="inbox-badge"]')?.textContent === '3')
  assert.equal(await page.evaluate(() => window.__chorusMock.approvals[0].decision), 'allow')

  for (const type of ['attention', 'uncertain', 'chain']) {
    await page.locator(`.inbox-group[data-type="${type}"] [data-testid="inbox-ack"]`).click()
    await page.waitForFunction((kind) => window.__chorusMock.inbox().counts[kind] === 0, type)
  }
  assert.equal(await page.getByTestId('inbox-count').innerText(), '0 项需要你')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：删除 Bot 后回到列表；Bot 不存在显示空状态', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/m/pixel'))
  await page.getByTestId('bot-menu').click()
  await page.getByTestId('member-delete').click()
  await page.locator('dialog').getByRole('button', { name: '删除 Bot' }).click()
  await page.waitForURL(/#\/$/)
  await page.waitForFunction(() => !document.querySelector('.side-bot[data-id="pixel"]'))
  await page.goto(mockUrl('busy', '#/m/ghost'))
  await page.getByText('没有找到这个 Bot').waitFor()
  await page.ctx.close()
})

test('模拟层：旧深链接换成新标签页，刷新后落在同一页', skip, async () => {
  const page = await newPage()
  const cases = [
    ['#/m/atlas/identity', /#\/m\/atlas\/account$/],
    ['#/m/atlas/directory', /#\/m\/atlas\/profile$/],
    ['#/m/atlas/access', /#\/m\/atlas\/collaborate$/],
    ['#/m/atlas/chats', /#\/m\/atlas\/collaborate$/],
    ['#/m/atlas/chat', /#\/m\/atlas\/workspace$/],
    ['#/m/atlas/activity', /#\/m\/atlas\/workspace$/],
    ['#/m/atlas/sessions', /#\/m\/atlas\/workspace$/],
    ['#/m/atlas/logs', /#\/m\/atlas\/workspace$/],
  ]
  await page.goto(mockUrl('busy', cases[0][0]))
  await page.waitForFunction(() => location.hash === '#/m/atlas/account')
  for (const [from, to] of cases.slice(1)) {
    await page.evaluate((hash) => {
      location.hash = hash
    }, from)
    await page.waitForFunction((re) => new RegExp(re).test(location.hash), to.source)
  }
  // 刷新深链接仍在同一页
  await page.goto(mockUrl('busy', '#/m/atlas/profile'))
  await page.reload()
  await page.getByTestId('profile-save-state').waitFor()
  await page.goto(mockUrl('busy', '#/envs/pay'))
  await page.reload()
  await page.getByTestId('env-name').waitFor()
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：设置页与开机自启', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('busy', '#/settings'))
  await page.getByTestId('system-info').getByText('0.1.0').waitFor()
  await assertLocalScroll(page, '.form-page > .card', '.page-head')
  await page.getByTestId('autostart-switch').check()
  await page.waitForFunction(() => document.querySelector('[data-testid="autostart-switch"]')?.checked && !document.querySelector('[data-testid="autostart-switch"]').disabled)
  await shotForDocs(page, '41-settings')
  await assertClean(page)
  await page.ctx.close()
})

test('模拟层：状态对照——密钥缺失去账号，未登录去登录，表外错误码显示出错', skip, async () => {
  const page = await newPage()
  await page.goto(mockUrl('1', '#/m/pixel'))
  await page.getByTestId('member-toggle').waitFor()
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'error', { code: 'secret_missing', message: '找不到飞书密钥' }))
  await page.getByTestId('member-fix').waitFor()
  assert.match(await page.getByTestId('member-fix').getAttribute('href'), /#\/m\/pixel\/account$/)
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'error', { code: 'mcp_env_missing', message: 'MCP 里引用的变量不存在' }))
  await page.waitForFunction(() => document.querySelector('[data-testid="member-fix"]')?.getAttribute('href').endsWith('#/m/pixel/profile'))
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'error', { code: 'env_not_found', message: '引用的环境被删了' }))
  await page.waitForFunction(() => document.querySelector('[data-testid="member-fix"]')?.getAttribute('href').endsWith('#/m/pixel/environment'))
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'error', { code: 'auth_required', message: '请先登录' }))
  await page.getByRole('button', { name: '去登录' }).first().waitFor()
  await page.evaluate(() => window.__chorusMock.setStatus('pixel', 'error', { code: 'future_code', message: '新错误' }))
  await page.waitForFunction(() => document.querySelector('.bot-head .pill')?.textContent.includes('出错'))
  assert.equal(await page.getByTestId('member-fix').count(), 0)
  await page.ctx.close()
})

test('深色模式跟随系统', skip, async () => {
  const page = await newPage({ colorScheme: 'dark' })
  await page.goto(mockUrl('busy'))
  await page.locator('[data-testid="bot-list"] .side-bot').first().waitFor()
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  assert.notEqual(bg, 'rgb(246, 247, 249)')
  await shot(page, '50-bot-list-dark')
  await page.goto(mockUrl('empty', '#/new?agent=claude-acp'))
  await page.getByTestId('wizard-name').waitFor()
  const avatarBg = await page.getByTestId('avatar-default').evaluate((node) => getComputedStyle(node).backgroundColor)
  assert.notEqual(avatarBg, 'rgb(238, 241, 245)', '深色主题下默认头像不应使用浅色内联底色')
  await shot(page, '51-wizard-dark')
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
