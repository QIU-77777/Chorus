/**
 * 卡片 2.0 + markdown 渲染测试
 *   node scripts/test-cards.mjs          # 只跑本地断言
 *   node scripts/test-cards.mjs --live   # 额外真实发送 + patch 验证
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { Store } from '../src/store.js'
import * as Lark from '@larksuiteoapi/node-sdk'
import { loadConfig } from '../src/config.js'
import { mdToElements, mdToText } from '../src/md.js'
import { runCard, textCard, sessionsCard, permissionCard, statusCard, helpCard } from '../src/cards.js'
import { RunState } from '../src/render.js'
import * as _cards from '../src/cards.js'
/** 协作空间发送端的公共部分：handler 通过 transport.cards 取卡片 */
const T = { workspace: 'feishu', label: '飞书', cards: _cards, nameOf: () => '' }
const sourceStores = []
function sourceStore(bound) {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-cards-source-'))
  const store = new Store(join(dir, 'state.json'))
  if (bound) store.set('oc_g', { sessionId: 'ses_x', directory: '/tmp', chatId: 'oc_g', replyTo: 'om_1' })
  sourceStores.push({ store, dir })
  return store
}

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) {
    pass++
    console.log(`✅ ${name}`)
  } else {
    fail++
    console.log(`❌ ${name} ${extra}`)
  }
}

// ---------- 1. markdown 分段解析 ----------
const MD = `你好，这是结论：

| 项目 | 状态 | 备注 |
| --- | --- | --- |
| 桥接 | 完成 | 2.0 卡片 |
| 表格 | 修复 | 原生组件 |

## 下一步

- 重启服务
- 发消息验证

\`\`\`js
const a = 1
const b = 2
\`\`\`

收尾文字。`

const els = mdToElements(MD)
const table = els.find((e) => e.tag === 'table')
const code = els.find((e) => e.tag === 'markdown' && e.content?.startsWith('```js'))
const divs = els.filter((e) => e.tag === 'div')

ok(!!table, 'markdown 表格转成 table 组件')
ok(table && table.columns.length === 3, 'table 列数 = 3', JSON.stringify(table?.columns?.length))
ok(table && table.rows.length === 2, 'table 行数 = 2', JSON.stringify(table?.rows?.length))
ok(table && table.columns[0].display_name === '项目', 'table 表头文字正确', table?.columns?.[0]?.display_name)
ok(table && table.rows[0].c1 === '完成', 'table 单元格内容正确', JSON.stringify(table?.rows?.[0]))
ok(!!code, '围栏代码块转成 markdown 组件')
ok(code && code.content.includes('const a = 1') && code.content.includes('const b = 2'), 'code 内容完整')

const joined = divs.map((d) => d.text.content).join('\n')
ok(!/\|\s*---/.test(joined), '正文里不再残留表格分隔行')
ok(!joined.includes('```'), '正文里不再残留代码围栏')
ok(joined.includes('**下一步**'), '标题降级为加粗', joined.match(/下一步[^\n]*/)?.[0])
ok(joined.includes('• 重启服务'), '无序列表降级为圆点', joined.match(/重启服务[^\n]*/)?.[0])

// 无表格时不应误判
const plain = mdToElements('就是普通一句话，带个 | 竖线而已。')
ok(plain.length === 1 && plain[0].tag === 'div', '普通文本不被误判为表格')

// 收尾 markdown 空表格
const empty = mdToElements('| a | b |\n| --- | --- |')
ok(empty.length === 1 && empty[0].tag === 'div', '只有表头没数据时降级为文本')

ok(typeof mdToText(MD) === 'string' && mdToText(MD).length > 0, 'mdToText 有输出')

// ---------- 2. 卡片结构合法性 ----------
function walk(node, cb) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) return node.forEach((n) => walk(n, cb))
  cb(node)
  for (const v of Object.values(node)) walk(v, cb)
}

const st = new RunState('ses_test')
st.text = MD
st.status = 'done'
st.tokens = { input: 1200, output: 340 }
st.tools.push({ id: 't1', name: 'bash', input: { command: 'ls' }, status: 'ok', output: '' })

const rc = runCard(st, { directory: '/Users/x/proj', model: 'stepfun/step-5', maxBodyChars: 6000 })
ok(rc.schema === '2.0', 'runCard 是 schema 2.0')
ok(Array.isArray(rc.body?.elements), 'runCard 元素在 body.elements')
ok(!('elements' in rc), 'runCard 根级没有 elements（1.0 写法）')

const bad = []
walk(rc, (n) => {
  if (n.tag === 'action') bad.push('action 容器')
  if (n.tag === 'note') bad.push('note 组件')
})
ok(bad.length === 0, '不含 2.0 不支持的 action/note', bad.join(','))

ok(!JSON.stringify(rc).includes('工具调用'), '默认不显示工具调用链路')
const rcTools = runCard(st, { showTools: true })
ok(JSON.stringify(rcTools).includes('工具调用'), 'showTools=true 时才显示工具调用')

const size = JSON.stringify(rc).length
ok(size < 30_000, `runCard 序列化 < 30KB（${size} 字节）`)

// 卡片末尾要告诉用户「怎么找帮助」，且群里要写清楚得先 @
{
  const group = JSON.stringify(runCard(st, { directory: '/tmp', isGroup: true }))
  const dm = JSON.stringify(runCard(st, { directory: '/tmp', isGroup: false }))
  ok(group.includes('/help'), '群里：卡片带 /help 提示')
  ok(group.includes('@我'), '群里：提示里写明要先 @，否则用户会直接打字')
  ok(dm.includes('/help') && !dm.includes('@我'), '私聊：只写发送 /help，不提 @')
  ok(group.indexOf('/help') > group.indexOf('会话列表'), '帮助提示排在按钮之后')
}

// 分割线只在「前缀 │ 正文」之间，正文和按钮之间不加
{
  const els = runCard(st, { directory: '/Users/x/proj' }).body.elements
  const hrs = els.filter((e) => e.tag === 'hr').length
  const prefixAt = els.findIndex((e) => JSON.stringify(e).includes('**目录**'))
  const firstHr = els.findIndex((e) => e.tag === 'hr')
  const btnAt = els.findIndex((e) => e.tag === 'column_set' || e.tag === 'button')
  ok(hrs === 1, `只有一条分割线（实际 ${hrs} 条）`)
  ok(prefixAt === 0 && firstHr === 1, '分割线紧跟在前缀之后')
  ok(els.slice(2, btnAt).every((e) => e.tag !== 'hr'), '正文与按钮之间没有分割线')

  // 后缀顺序：按钮在上，文字在下
  const noteAt = els.findIndex((e) => e.tag === 'markdown' && e.text_size === 'notation')
  ok(noteAt > btnAt, '用量/帮助那行在按钮之下')
  ok(noteAt === els.length - 1, '小字行是最后一个元素')

  // 没有前缀时不硬塞分割线
  const noDir = runCard(st, {}).body.elements
  ok(noDir[0].tag !== 'hr', '没有前缀时不以分割线开头')
  ok(noDir.filter((e) => e.tag === 'hr').length === 0, '没有前缀时整张卡一条分割线都没有')
}

// 后缀一行：用量 ｜ 帮助
{
  const last = (card) =>
    JSON.stringify(card.body.elements.find((e) => e.tag === 'markdown' && e.text_size === 'notation'))
  const line = last(runCard(st, { directory: '/tmp', isGroup: true }))
  ok(line.includes('in 1200') && line.includes('out 340'), '后缀带 in/out')
  ok(line.includes('｜') && line.includes('/help'), '用量和帮助在同一行，用 ｜ 隔开')
  ok(line.includes('in 1200 · out 340｜@我'), '｜ 前后不留空格')
  ok(
    line.indexOf('out 340') < line.indexOf('｜'),
    '顺序是 in · out ｜ 帮助',
  )
}

// 没有 token 消耗时不显示空的用量行
{
  const bare = new RunState('ses_bare')
  bare.status = 'done'
  bare.text = 'ok'
  const noteOf = (card) =>
    JSON.stringify(card.body.elements.find((e) => e.tag === 'markdown' && e.text_size === 'notation'))
  const bareLine = noteOf(runCard(bare, { directory: '/tmp' }))
  ok(!bareLine.includes('in ') && !bareLine.includes('out '), '没有用量时不显示 in/out')
}

// 失败卡片：已知错误要带一句「接下来干什么」
{
  const mk = (message) => {
    const s = new RunState('ses_err')
    s.status = 'failed'
    s.startedAt = Date.now() - 500
    s.updatedAt = Date.now()
    s.error = { message }
    return JSON.stringify(runCard(s, { directory: '/Users/x/proj' }))
  }
  const decode = mk(
    'Failed to decode message msg_1a680b70f001mTb0jsEsQXBe2v in session ses_ede75d736ffeZ57F53gCQtXRx4',
  )
  ok(decode.includes('recent'), '解码失败给出「缺 recent 字段」的定位')
  ok(decode.includes('db') || decode.includes('opencode.db'), '解码失败提示可以修数据库')
  ok(mk('RegionError: This model is not available in your country').includes('harness'), 'RegionError 提示去 harness 配置换模型')
  ok(mk('Session.BusyError: session is busy').includes('/stop'), 'BusyError 提示 /stop')
  ok(!mk('some totally unknown failure').includes('💡'), '未知错误不加臆测提示')
}

for (const [name, card] of Object.entries({
  textCard: textCard('标题', '正文 **加粗**'),
  sessionsCard: sessionsCard({
    sessions: [
      { id: 'ses_aaaaaaaaaaaaaaaaaaaa', title: '测试会话', time: { updated: Date.now() }, model: { id: 'gpt' }, cost: 0.1 },
    ],
    currentId: 'ses_aaaaaaaaaaaaaaaaaaaa',
    directory: '/tmp',
  }),
  permissionCard: permissionCard({ request: { id: 'r1', sessionID: 's1', action: 'bash', resources: ['ls'] } }),
  statusCard: statusCard({ binding: { sessionId: 's1', directory: '/tmp' }, directory: '/tmp' }),
  helpCard: helpCard(),
})) {
  const tags = []
  walk(card, (n) => n.tag === 'action' && tags.push('action'))
  ok(card.schema === '2.0' && Array.isArray(card.body?.elements) && tags.length === 0, `${name} 是合法 2.0 结构`)
}

// ---------- 3. 看门狗（idleTimeout） ----------
{
  const { Bridge } = await import('../src/handler.js')
  const { DEFAULTS } = await import('../src/config.js')
  const b = new Bridge({
    oc: {},
    store: {},
    config: { behavior: { idleTimeoutMs: 900000 } },
    transport: { ...T },
    logger: { info() {}, warn() {}, error() {} },
  })
  const flushed = []
  b.flushRun = (sid) => flushed.push(sid)

  const stale = new RunState('ses_idle')
  stale.status = 'running'
  stale.updatedAt = Date.now() - 20 * 60 * 1000
  b.runs.set('ses_idle', { state: stale, cardId: 'c1', chatId: 'x', meta: {} })

  const fresh = new RunState('ses_fresh')
  fresh.status = 'running'
  b.runs.set('ses_fresh', { state: fresh, cardId: 'c2', chatId: 'x', meta: {} })

  b.checkIdle(15 * 60 * 1000)

  ok(stale.status === 'failed', '看门狗把空闲超时的 run 标为失败', stale.status)
  ok(flushed.includes('ses_idle'), '看门狗触发收尾（Patch 卡片）')
  ok(fresh.status === 'running', '看门狗不动还在活动的 run', fresh.status)
  ok(/15 分钟/.test(stale.error?.message || ''), '错误信息里写明超时时长')
  ok(!flushed.includes('ses_fresh'), '活跃 run 没被误收尾')

  // 阈值取 behavior.idleTimeoutMs；设 0 表示不按事件静默判定
  const mkB = (idleTimeoutMs, capabilities = { type: 'acp' }) =>
    new Bridge({
      oc: {}, store: {}, config: { behavior: { idleTimeoutMs } },
      transport: { ...T }, capabilities,
      logger: { info() {}, warn() {}, error() {} },
    })
  ok(mkB(300000).watchdogIdleMs() === 300000, '事件静默阈值取配置值')
  ok(mkB(0).watchdogIdleMs() === 0, '阈值为 0 时不按事件静默判定')

  // idleMs = 0 时静默判定整段跳过，但「终态卡片 patch 卡死」的安全网照跑——
  // 那层保护与后端无关，不能因为关了静默判定一起丢掉
  {
    const b2 = mkB(0, { type: 'pi' })
    const s2 = new RunState('ses_pi')
    s2.status = 'running'
    s2.updatedAt = Date.now() - 30 * 60 * 1000
    b2.runs.set('ses_pi', { state: s2, cardId: 'c', chatId: 'x', meta: {} })
    b2.flushRun = () => {}
    b2.checkIdle(0)
    ok(s2.status === 'running', 'pi 的 run 不因事件静默被判失败', s2.status)
  }
  {
    const b3 = mkB(0, { type: 'pi' })
    const s3 = new RunState('ses_wedge')
    s3.status = 'failed'
    s3.updatedAt = Date.now() - 5 * 60 * 1000
    s3.terminalAt = Date.now() - 5 * 60 * 1000
    b3.runs.set('ses_wedge', { state: s3, cardId: 'c', chatId: 'x', meta: {}, flushed: false })
    const store = { clearInflight: (sid) => cleared.push(sid) }
    b3.store = store
    const cleared = []
    b3.checkIdle(0)
    ok(cleared.includes('ses_wedge'), '安全网对 pi 仍然生效（终态卡片卡死照样收殓）')
  }

  // 默认 5 分钟：2 分钟会误杀合法长任务——opencode 实测一条 sleep 170 的
  // bash，tool.progress 之后 120 秒零事件；pi 后端长 bash 期间 stdout
  // 静默，没有行就没有事件。人类要求过「有些任务就是会让她运行很长时间，
  // 她又不是卡住了」
  ok(DEFAULTS.behavior.idleTimeoutMs === 5 * 60 * 1000, '默认空闲阈值 5 分钟')
  ok(/5 分钟/.test((() => {
    const b2 = new Bridge({ oc: {}, store: {}, config: { behavior: { idleTimeoutMs: 300000 } }, transport: { ...T }, logger: { info() {}, warn() {}, error() {} } })
    const s = new RunState('ses_x')
    s.status = 'running'
    s.updatedAt = Date.now() - 6 * 60 * 1000
    b2.runs.set('ses_x', { state: s, cardId: 'c', chatId: 'x', meta: {} })
    b2.flushRun = () => {}
    b2.checkIdle(300000)
    return s.error?.message || ''
  })()), '5 分钟阈值的错误信息写 5 分钟')
}

// ---------- 4. 真实发送 + patch ----------
if (process.argv.includes('--live')) {
  const cfg = loadConfig()
  const chatId = process.env.PROBE_CHAT || 'oc_6603cd2922863fd16081b7fc1d9d08f0'
  const client = new Lark.Client({
    appId: cfg.feishu.appId,
    appSecret: cfg.feishu.appSecret,
    domain: cfg.feishu.domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu,
    loggerLevel: Lark.LoggerLevel.warn,
  })

  const create = async (card) =>
    client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
    })

  const patch = async (mid, card) =>
    client.im.v1.message.patch({ path: { message_id: mid }, data: { content: JSON.stringify(card) } })

  let res = await create(rc)
  ok(res?.code === 0, '真实发送 2.0 卡片', `code=${res?.code} msg=${res?.msg}`)
  const mid = res?.data?.message_id

  if (mid) {
    await new Promise((r) => setTimeout(r, 1200))
    // 模拟流式：正文追加，表格行变多
    const st2 = new RunState('ses_test')
    st2.text = MD + '\n\n新增一行：\n\n| A | B |\n| --- | --- |\n| 3 | 4 |'
    st2.status = 'running'
    st2.tokens = { input: 1500, output: 600 }
    let r2 = await patch(mid, runCard(st2, { directory: '/Users/x/proj', model: 'stepfun/step-5' }))
    ok(r2?.code === 0, 'patch 更新 2.0 卡片（流式关键）', `code=${r2?.code} msg=${r2?.msg}`)

    await new Promise((r) => setTimeout(r, 1200))
    const st3 = new RunState('ses_test')
    st3.text = '结束了，只有一个短结论。'
    st3.status = 'done'
    let r3 = await patch(mid, runCard(st3, { directory: '/Users/x/proj' }))
    ok(r3?.code === 0, 'patch 收缩内容（表格被移除）', `code=${r3?.code} msg=${r3?.msg}`)
  }
}

// ---------- 5. 群里一条话题一个会话 ----------
{
  const { Bridge } = await import('../src/handler.js')
  const b = new Bridge({
    oc: {},
    store: {},
    config: { behavior: { maxParallel: 2, idleTimeoutMs: 0 } },
    transport: { ...T },
    logger: { info() {}, warn() {}, error() {} },
  })

  const p2p = b.ctxOf({ chatId: 'oc_dm', isGroup: false, messageId: 'om_1' })
  ok(p2p.key === 'oc_dm' && p2p.replyTo === null, '私聊：键仍是 chat_id，不发到话题')

  const fresh = b.ctxOf({ chatId: 'oc_g', isGroup: true, messageId: 'om_1' })
  ok(fresh.key === 'root:om_1' && fresh.replyTo === 'om_1', '群里新 @ 的消息：它自己就是新话题的根')

  const inThread = b.ctxOf({ chatId: 'oc_g', isGroup: true, messageId: 'om_2', rootId: 'om_1', threadId: 'omt_1' })
  ok(inThread.key === fresh.key, '同一话题里的后续消息落到同一个键（开话题后不用改绑）')

  const other = b.ctxOf({ chatId: 'oc_g', isGroup: true, messageId: 'om_3' })
  ok(other.key !== fresh.key, '群里另起一条 @ 是另一个键 → 另一个会话，可以并行')
}

// ---------- 6. 全局并行上限 ----------
{
  const { Bridge } = await import('../src/handler.js')
  const sent = []
  const b = new Bridge({
    oc: { getSession: async () => ({ id: 'ses_me', location: { directory: '/tmp' } }) },
    store: { get: () => ({ sessionId: 'ses_me', directory: '/tmp', chatId: 'oc_g', replyTo: 'om_9' }) },
    config: { behavior: { maxParallel: 1 }, agent: { defaultDirectory: '/tmp' } },
    transport: {
      ...T,
      sendText: async (chatId, text, opt) => sent.push({ chatId, text, opt }),
      sendCard: async () => 'card_x',
    },
    logger: { info() {}, warn() {}, error() {} },
  })

  const busy = new RunState('ses_busy')
  busy.status = 'running'
  b.runs.set('ses_busy', { state: busy, cardId: 'c0', meta: {} })

  const msg = { chatId: 'oc_g', isGroup: true, messageId: 'om_9', text: '干活' }
  await b.runPrompt(msg, b.ctxOf(msg))

  ok(sent.length === 1 && /上限/.test(sent[0].text), '超过 maxParallel 时拒绝并说明上限', JSON.stringify(sent))
  ok(sent[0]?.opt?.replyTo === 'om_9', '拒绝提示也发进同一条话题，不落到主群')
  ok(b.runs.get('ses_busy').state.status === 'running', '被拒绝的请求没有顶掉正在跑的任务')
}

// ---------- 6.1 被上限拒掉时，不能让 opencode 里多出一个空会话 ----------
{
  const { Bridge } = await import('../src/handler.js')
  const sent = []
  let created = 0
  const b = new Bridge({
    oc: {
      getSession: async () => ({ id: 'ses_old', location: { directory: '/tmp' } }),
      createSession: async () => {
        created++
        return { id: 'ses_new', location: { directory: '/tmp' } }
      },
    },
    // 话题还没建会话（等价于刚 /cd 清空绑定的状态）
    store: { get: () => ({ directory: '/tmp', chatId: 'oc_g', replyTo: 'om_9' }), set() {} },
    config: { behavior: { maxParallel: 1 }, agent: { defaultDirectory: '/tmp' } },
    transport: {
      ...T,
      sendText: async (chatId, text, opt) => sent.push({ chatId, text, opt }),
      sendCard: async () => 'card_x',
    },
    logger: { info() {}, warn() {}, error() {} },
  })

  const busy = new RunState('ses_busy')
  busy.status = 'running'
  b.runs.set('ses_busy', { state: busy, cardId: 'c0', meta: {} })

  const msg = { chatId: 'oc_g', isGroup: true, messageId: 'om_9', text: '干活' }
  await b.runPrompt(msg, b.ctxOf(msg))

  ok(/上限/.test(sent[0]?.text || ''), '上限满时仍然拒绝')
  ok(created === 0, '被拒的那条没有去 opencode 建空会话', `createSession 调用 ${created} 次`)
}

// ---------- 6.2 只响应 @ 我本人（多机器人同群的前提） ----------
{
  const { FeishuTransport } = await import('../src/feishu.js')
  const got = []
  const t = new FeishuTransport(
    { feishu: { appId: 'cli_x', appSecret: 'sec_x', requireMention: true } },
    {
      onMessage: async (m) => got.push(m),
      onCardAction: async () => {},
      logger: { info() {}, warn() {}, error() {} },
    },
  )
  t.resolveSelf = async () => ({ open_id: 'ou_me', name: 'Lil_O' })

  let seq = 0
  const ev = (text, mentions, extra = {}) => ({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_' + ++seq,
      content: JSON.stringify({ text }),
      mentions,
      ...extra,
    },
    sender: { sender_id: { open_id: 'ou_u1' } },
  })
  const me = [{ key: '@_user_1', id: { open_id: 'ou_me' }, name: 'Lil_O' }]

  await t.handleImMessage(
    ev('@_user_1 你看下', [{ key: '@_user_1', id: { open_id: 'ou_other_bot' }, name: '小助' }]),
  )
  ok(got.length === 0, '@ 别的机器人 → 不处理（否则多机器人同群会抢答）')

  await t.handleImMessage(ev('大家早', []))
  ok(got.length === 0, '完全没有 @ → 不处理')

  await t.handleImMessage(ev('接着聊', [], { root_id: 'om_root', thread_id: 'omt_1' }))
  ok(got.length === 0, '话题里也必须 @，不再免 @')

  await t.handleImMessage(ev('@_user_1 你好', me))
  ok(got.length === 1 && got[0].text === '@Lil_O 你好', '@ 我本人 → 处理，且自己的占位符还原成 @Lil_O')
  ok(got[0].cmdText === '你好', '命令判定用的 cmdText 剥掉了开头的 @')

  await t.handleImMessage(
    ev('@_user_1 你看下 @_user_2', [
      ...me,
      { key: '@_user_2', id: { open_id: 'ou_u2' }, name: '张三' },
    ]),
  )
  ok(got.length === 2 && got[1].text === '@Lil_O 你看下 @张三', '@ 了我和别人 → 全部还原成 @名字，模型知道在跟谁说话')
  ok(got[1].cmdText === '你看下 @张三', '多个 @ 开头时 cmdText 只剥开头那一串')

  // @ 还原不能让命令分流失效：群里「@我 /help」的 text 不再以 / 开头，
  // handler 靠 feishu.js 给的 cmdText 认命令。这条路径坏过的现象是
  // help 卡片、/new、/stop 全部失效，且不报错——命令被当普通消息发了出去
  await t.handleImMessage(ev('@_user_1 /help', me))
  ok(got.length === 3 && got[2].text === '@Lil_O /help', '「@我 /help」的正文保留 @，语义完整')
  ok(got[2].cmdText === '/help', '「@我 /help」的 cmdText 是 /help，命令分流认得出来')

  await t.handleImMessage(
    ev('hi', [], { chat_type: 'p2p', chat_id: 'oc_dm' }),
  )
  ok(got.length === 4, '私聊不受影响，不需要 @')
}

// ---------- 6.3 拿不到自身 open_id 时退化为「@ 谁都算」（并在启动时告警） ----------
{
  const { FeishuTransport } = await import('../src/feishu.js')
  const got = []
  const warns = []
  const t = new FeishuTransport(
    { feishu: { appId: 'cli_x', appSecret: 'sec_x', requireMention: true } },
    {
      onMessage: async (m) => got.push(m),
      onCardAction: async () => {},
      logger: { info() {}, warn: (m) => warns.push(m), error() {} },
    },
  )
  t.client = { request: async () => { throw new Error('no permission') } }
  const self = await t.resolveSelf()

  ok(self.open_id === null, '取不到 open_id 时降级为 null，不抛异常挡住启动')
  ok(warns.some((w) => /无法取得机器人身份/.test(w)), '降级时明确提示机器人身份不可用')

  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_deg',
      content: JSON.stringify({ text: '@_user_1 hi' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_x' }, name: 'X' }],
    },
    sender: { sender_id: { open_id: 'ou_u1' } },
  })
  ok(got.length === 1, '降级后 @ 任何人都会响应（已知风险）')
}

// ---------- 6.4 给模型的事实（buildFacts） ----------
{
  const { FeishuTransport } = await import('../src/feishu.js')
  const { loadConfig } = await import('../src/config.js')
  const got = []
  const names = new Map([['ou_lild', '小d']])
  const cfg = loadConfig()
  // 只覆盖要用的字段，appId/appSecret 必须非空（Lark.Client 构造时校验）
  cfg.feishu = { appId: 'cli_x', appSecret: 'sec_x', domain: 'feishu', requireMention: true, allowlist: [], names: { ou_peer: '同伴甲' } }
  const t = new FeishuTransport(cfg, {
      onMessage: async (m) => got.push(m),
      onCardAction: async () => {},
      nameOf: (id) => names.get(id) || '',
      backendType: 'acp',
      logger: { info() {}, warn() {}, error() {} },
    },
  )
  t.resolveSelf = async () => ({ open_id: 'ou_me', name: 'LiLO' })
  t.client = {
    request: async ({ url }) => {
      if (/\/chats\/oc_g$/.test(url)) return { data: { name: '桥接话题探针' } }
      throw new Error('no permission')
    },
  }
  const me = [{ key: '@_user_1', id: { open_id: 'ou_me' }, name: 'LiLO' }]

  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_o1',
      create_time: '1793879885000',
      content: JSON.stringify({ text: '@_user_1 你好' }),
      mentions: me,
    },
    sender: { sender_id: { open_id: 'ou_lild' }, sender_type: 'app' },
  })
  const f1 = got[0]?.facts || {}
  ok(f1.where === '群「桥接话题探针」', '事实里带群名', f1.where)
  ok(f1.scope === '主聊天流', '事实区分主聊天流 / 话题内', f1.scope)
  ok(f1.sender === '小d · ou_lild', '发送者给「名字 · open_id」，id 保持完整以便 @ 回去', f1.sender)
  ok(f1.senderType === '机器人', '发送者类型：机器人')
  ok(f1.chat === 'oc_g' && f1.msg === 'om_o1' && f1.self === 'ou_me', '协作 id：chat / msg / self', JSON.stringify(f1))
  ok(f1.app === '（飞书应用 cli_x）', '身份句的应用部分来自配置', f1.app)
  ok(f1.peers === '同伴甲', '可 @ 的同伴只给名字，由桥接解析', f1.peers)
  ok(f1.peerOnly === '1', '发送者是同伴时带答复去向的开关')
  // 句子与排版全在 prompts.json 的块里：事实里只有值，没有来源标注这类拼好的前缀
  ok(got[0]?.origin === undefined && got[0]?.oncePrefix === undefined && got[0]?.topicContext === undefined && got[0]?.layout === undefined,
    '消息里不再有 origin / oncePrefix / topicContext / layout 字段')

  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_o2',
      content: JSON.stringify({ text: '@_user_1 继续' }),
      mentions: me,
      root_id: 'om_o1',
      thread_id: 'omt_1',
    },
    sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
  })
  const f2 = got[1]?.facts || {}
  ok(f2.scope === '话题内' && f2.inThread === true, '话题里的消息事实是「话题内」')
  ok(f2.root === 'om_o1' && f2.thread === 'omt_1' && f2.msg === 'om_o2', '话题里的三个 id 都在', JSON.stringify(f2))
  ok(f2.senderType === '用户' && f2.peerOnly === '', '人类发送者标为「用户」，不带答复去向')

  // 主聊天流里的引用回复：root_id 有值、thread_id 缺失。飞书对任何回复都返回
  // root_id，只有真话题消息才带 thread_id——拿 root_id 判「在话题里」会把它
  // 误标成话题内
  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_o2q',
      content: JSON.stringify({ text: '@_user_1 引用回复' }),
      mentions: me,
      root_id: 'om_o1',
    },
    sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
  })
  const f3 = got[2]?.facts || {}
  ok(f3.scope === '主聊天流' && f3.inThread === false, '引用回复仍是主聊天流，不标成话题内')
  ok(f3.msg === 'om_o2q', '引用回复带本条消息 id')

  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'p2p',
      chat_id: 'oc_dm',
      message_id: 'om_o3',
      content: JSON.stringify({ text: '私聊一句' }),
    },
    sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
  })
  const f4 = got[3]?.facts || {}
  ok(f4.where === '私聊' && f4.scope === '', '私聊标注为「私聊」')
  ok(f4.peers === '', '私聊没有群可 @，同伴名单为空')

  const cached = await t.resolveChatName('oc_g')
  ok(cached === '桥接话题探针' && t.chatNames.size === 1, '群名只取一次，后续走缓存')

  // WS 事件里 bot 发送者的 sender_type 是 "bot"（消息读取 API 才报 "app"）。
  // 2026-11-13 灰度实测：只认 "app" 时 isBot 恒为假，bot 之间的 @ 被当成
  // 人类消息排队，steer 自动注入整条路成了死代码——两种值都必须认
  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_o1b',
      create_time: '1793879885000',
      content: JSON.stringify({ text: '@_user_1 灰度验证' }),
      mentions: me,
    },
    sender: { sender_id: { open_id: 'ou_lild' }, sender_type: 'bot' },
  })
  ok(got[4]?.facts?.senderType === '机器人', '事件里 sender_type=bot 也判为机器人发送者')
  ok(got[4]?.isBot === true, 'sender_type=bot 的消息带 isBot=true（忙等 steer 分支的判据）')
}

// ---------- 6.5 事实确实拼进了 prompt ----------
{
  const { Bridge } = await import('../src/handler.js')
  let sentText = ''
  const b = new Bridge({
    oc: {
      getSession: async () => ({ id: 'ses_x', location: { directory: '/tmp' } }),
      prompt: async (_id, text) => {
        sentText = text
      },
    },
    store: sourceStore(true),
    config: { behavior: {}, agent: { defaultDirectory: '/tmp' } },
    transport: { ...T, sendCard: async () => 'card_1', sendText: async () => {} },
    logger: { info() {}, warn() {}, error() {} },
  })
  const msg = {
    chatId: 'oc_g',
    chatType: 'group',
    messageId: 'om_1',
    text: '帮我看下',
    facts: {
      where: '群「探针」', scope: '主聊天流', sender: 'ou_x · ou_x', senderType: '用户',
      when: '2026/11/5 20:18:05', chat: 'oc_g', thread: '', root: '', msg: 'om_1', self: 'ou_me',
      who: 'LiLO', app: '（飞书应用 cli_x）', appKind: 'acp', peers: '', isGroup: true, inThread: false,
      topicLines: '', topicCount: 0, peerOnly: '',
    },
  }
  await b.runPrompt(msg, b.ctxOf(msg))
  ok(sentText.includes('**消息来源**：飞书·群「探针」·主聊天流'), '来源块进 prompt', sentText.slice(0, 80))
  ok(sentText.includes('**消息内容**：帮我看下'), '正文没丢')
  ok(sentText.indexOf('**消息来源**') < sentText.indexOf('**消息内容**：帮我看下'), '来源在正文之前')
  ok(sentText.includes('<profile>') && sentText.includes('**指令优先级**'), '新会话首条带团队规则')

  // 手工构造、没有事实的消息：直接给正文（没有来源与发送者可拼）
  let bare = ''
  const b2 = new Bridge({
    oc: { getSession: async () => ({ id: 'ses_y', location: { directory: '/tmp' } }), prompt: async (_id, text) => { bare = text } },
    store: sourceStore(true),
    config: { behavior: {}, agent: { defaultDirectory: '/tmp' } },
    transport: { ...T, sendCard: async () => 'card_1', sendText: async () => {} },
    logger: { info() {}, warn() {}, error() {} },
  })
  await b2.runPrompt({ chatId: 'oc_g', text: '只有正文', messageId: 'om_bare' }, b2.ctxOf({ chatId: 'oc_g', text: '只有正文' }))
  ok(bare === '只有正文', '没有事实的消息直接给正文，不拼空壳', bare)
}

// ---------- 6.6 块哈希：没变不重发，变了只发那一块 ----------
{
  const { Bridge } = await import('../src/handler.js')
  const sent = []
  let persona = { role: '', instructions: '' }
  const mk = (bound) => {
    const b = new Bridge({
      oc: {
        getSession: async () => ({ id: 'ses_x', location: { directory: '/tmp' } }),
        createSession: async () => ({ id: 'ses_new', location: { directory: '/tmp' } }),
        prompt: async (_id, text) => sent.push(text),
      },
      store: sourceStore(bound),
      config: { behavior: {}, agent: { defaultDirectory: '/tmp' }, getPersona: () => persona },
      transport: { ...T, sendCard: async () => 'card_1', sendText: async () => {} },
      logger: { info() {}, warn() {}, error() {} },
    })
    return b
  }
  const facts = {
    where: '群「探针」', scope: '主聊天流', sender: 'ou_x · ou_x', senderType: '用户',
    when: '2026/11/5 20:18:05', chat: 'oc_g', thread: '', root: '', msg: 'om_1', self: 'ou_me',
    who: 'LiLO', app: '（飞书应用 cli_x）', appKind: 'acp', peers: '', isGroup: true, inThread: false,
    topicLines: '', topicCount: 0, peerOnly: '',
  }
  const msg = { chatId: 'oc_g', chatType: 'group', messageId: 'om_1', text: '帮我看下', facts }

  // 新会话：哈希表是空的，所有不变的块全发一次
  const b = mk(true)
  await b.runPrompt(msg, b.ctxOf(msg))
  ok(sent[0].includes('**指令优先级**') && sent[0].includes('**执行期间保持安静**'), '新会话把所有 change 块发一次', sent[0].slice(0, 120))
  ok(sent[0].includes('**发送者**：ou_x · ou_x（用户）'), '任务块每条都发')

  // 同会话再来一条、内容没变：profile 整段不出现
  sent.length = 0
  b.runs.get('ses_x').state.status = 'done'
  await b.flushRun('ses_x')
  await b.runPrompt({ ...msg, messageId: 'om_2', facts: { ...facts, msg: 'om_2' } }, b.ctxOf(msg))
  ok(!sent[0].includes('<profile>'), '内容没变时不重复发块', sent[0].slice(0, 120))
  ok(sent[0].includes('**消息内容**：帮我看下'), '正文照发')

  // 改一条规则：只补发那一块，段首给一行约定
  sent.length = 0
  b.runs.get('ses_x').state.status = 'done'
  await b.flushRun('ses_x')
  persona = { role: '前端审查员', instructions: '' }
  await b.runPrompt({ ...msg, messageId: 'om_3', facts: { ...facts, msg: 'om_3' } }, b.ctxOf(msg))
  ok(sent[0].includes('**你的角色**：前端审查员'), '变了的块补发')
  ok(!sent[0].includes('**执行期间保持安静**'), '没变的块不跟着重发', sent[0].slice(0, 160))
  ok(sent[0].includes('**约定**：这是本回合变化的部分'), '只含变化块时给一行约定')

  // 换会话（/new）：哈希记录清空，下一条全部重发
  const b2 = mk(false)
  await b2.runPrompt({ ...msg, messageId: 'om_4', facts: { ...facts, msg: 'om_4' } }, b2.ctxOf(msg))
  ok(sent.at(-1).includes('**指令优先级**'), '没有哈希记录就等于新会话，全部重发')
}

// ---------- 6.6 名字只有一个来源：配置里的 feishu.names ----------
{
  const { Store } = await import('../src/store.js')
  const { Bridge } = await import('../src/handler.js')
  const { unlinkSync } = await import('node:fs')
  const path = join(tmpdir(), 'chorus-names-test-' + Date.now() + '.json')

  // 旧版在 state.json 里缓存名字（平铺 names / contacts 通讯录），已下线：
  // 攒出来的 open_id 用不上，放行名单本来就要人手工维护。启动时清存量
  const st = new Store(path)
  st.data.names = { ou_old: '老名字' }
  st.data.contacts = { ou_old: { name: '老名字', kind: 'user' } }
  st.dirty = true
  st.flush()

  const st2 = new Store(path)
  ok(!st2.data.names, '启动时清掉旧版平铺 names')
  ok(!st2.data.contacts, '启动时清掉已下线的 contacts 通讯录')

  const b = new Bridge({
    oc: {},
    store: st2,
    config: { behavior: {} },
    transport: { ...T, nameOf: (id) => (id === 'ou_x' ? '通讯录名' : '') },
    logger: { info() {}, warn() {}, error() {} },
  })
  ok(b.senderLabel({ id: 'ou_x', name: '', isBot: false }) === '通讯录名', '发言人没带名字时问协作空间通讯录')
  ok(b.senderLabel({ id: 'ou_x', name: '自带名', isBot: false }) === '自带名', '发言人自带的名字优先')
  ok(b.senderLabel({ id: 'ou_nobody', name: '', isBot: false }) === 'ou_nobody', '都没有名字就退回稳定标识')

  unlinkSync(path)
}

// ---------- 6.7 开了 im:chat.members:read 之后自动补名字 ----------
{
  const { FeishuTransport } = await import('../src/feishu.js')
  const got = []
  const known = new Map()
  const t = new FeishuTransport(
    { feishu: { appId: 'cli_x', appSecret: 'sec_x', requireMention: true } },
    {
      onMessage: async (m) => got.push(m),
      onCardAction: async () => {},
      nameOf: (id) => known.get(id) || '',
      logger: { info() {}, warn() {}, error() {} },
    },
  )
  t.resolveSelf = async () => ({ open_id: 'ou_me', name: 'LiLO' })
  let memberCalls = 0
  t.client = {
    request: async ({ url }) => {
      if (/\/members\?/.test(url)) {
        memberCalls++
        return {
          data: {
            items: [
              { member_id: 'ou_lild', name: '小d' },
              { member_id: 'ou_human', name: '邱璟光' },
            ],
            has_more: false,
          },
        }
      }
      if (/\/chats\/oc_g$/.test(url)) return { data: { name: '桥接话题探针' } }
      throw new Error('no permission')
    },
  }

  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_m1',
      content: JSON.stringify({ text: '@_user_1 你好' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_me' }, name: 'LiLO' }],
    },
    sender: { sender_id: { open_id: 'ou_lild' }, sender_type: 'app' },
  })
  ok(/小d · ou_lild/.test(got[0]?.facts?.sender || ''), '成员列表可用时，发送者名字自动补上', got[0]?.facts?.sender)
  ok(memberCalls === 1, '同一个群只拉一次成员列表', `调用了 ${memberCalls} 次`)

  await t.handleImMessage({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: 'om_m2',
      content: JSON.stringify({ text: '@_user_1 再来' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_me' }, name: 'LiLO' }],
    },
    sender: { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
  })
  ok(/邱璟光 · ou_human/.test(got[1]?.facts?.sender || ''), '第二个人也直接命中缓存', got[1]?.facts?.sender)
  ok(memberCalls === 1, '没有重复打接口')
}

// ---------- 6.8 没有成员权限时，只警告一次并退回只显示 open_id ----------
{
  const { FeishuTransport } = await import('../src/feishu.js')
  const warns = []
  let calls = 0
  const t = new FeishuTransport(
    { feishu: { appId: 'cli_x', appSecret: 'sec_x', requireMention: true } },
    {
      onMessage: async () => {},
      onCardAction: async () => {},
      nameOf: () => '',
      logger: { info() {}, warn: (m) => warns.push(m), error() {} },
    },
  )
  t.resolveSelf = async () => ({ open_id: 'ou_me', name: 'LiLO' })
  t.client = {
    request: async ({ url }) => {
      if (/\/members\?/.test(url)) {
        calls++
        throw new Error('99991672 Access denied')
      }
      return { data: { name: '群' } }
    },
  }
  const ev = (id) => ({
    message: {
      message_type: 'text',
      chat_type: 'group',
      chat_id: 'oc_g',
      message_id: id,
      content: JSON.stringify({ text: '@_user_1 hi' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_me' }, name: 'LiLO' }],
    },
    sender: { sender_id: { open_id: 'ou_x' }, sender_type: 'user' },
  })
  await t.handleImMessage(ev('om_n1'))
  await t.handleImMessage(ev('om_n2'))
  ok(calls === 1, '被拒一次后不再重试，避免每条消息都撞 403', `调用了 ${calls} 次`)
  ok(warns.filter((w) => /members:read/.test(w)).length === 1, '只警告一次，并说明缺哪个权限')
}

// ---------- 6.9 进程重启后，遗留的执行卡片要收尾 ----------
{
  const { Store } = await import('../src/store.js')
  const { Bridge } = await import('../src/handler.js')
  const { unlinkSync } = await import('node:fs')
  const path = join(tmpdir(), 'chorus-inflight-test-' + Date.now() + '.json')

  const st = new Store(path)
  st.setInflight('ses_z', { cardId: 'om_card', chatId: 'oc_g', replyTo: 'om_1', key: 'root:om_1', directory: '/tmp' })
  st.flush()
  const st2 = new Store(path)
  ok(st2.inflightList().length === 1, 'inflight 记录落盘，重启后还在')
  ok(st2.inflightList()[0].cardId === 'om_card', '记录里带着卡片 id')

  const calls = []
  const b = new Bridge({
    oc: {},
    store: st2,
    config: { behavior: {} },
    transport: { ...T, patchCard: async (id, card) => calls.push({ id, card }) },
    logger: { info() {}, warn() {}, error() {} },
  })
  await b.reconcileInflight()

  ok(calls.length === 1 && calls[0].id === 'om_card', '启动时把遗留卡片 patch 成已中止')
  const body = JSON.stringify(calls[0]?.card || {})
  ok(/中断/.test(body), '卡片上写清楚是被中断，不是还在跑', '')
  ok(/已中止/.test(body), '状态标签是「已中止」')
  ok(st2.inflightList().length === 0, '收尾后清掉 inflight 记录，下次不再重复处理')

  const b2 = new Bridge({
    oc: {},
    store: sourceStore(false),
    config: { behavior: {} },
    transport: { ...T, patchCard: async () => { throw new Error('不该被调用') } },
    logger: { info() {}, warn() {}, error() {} },
  })
  await b2.reconcileInflight()
  ok(true, '没有遗留时什么都不做')

  st.close()
  st2.close()
  unlinkSync(path)
}

// ---------- 6.10 中止按钮必须给卡片一个交代 ----------
{
  const { Bridge } = await import('../src/handler.js')
  const { RunState } = await import('../src/render.js')
  const patches = []

  const mk = (withRun) => {
    const b = new Bridge({
      oc: { interrupt: async () => true },
      store: { get: () => ({ directory: '/tmp', chatId: 'oc_g', replyTo: 'om_1' }), set() {}, clearInflight() {} },
      config: { behavior: { streamIntervalMs: 0 }, feishu: { allowlist: [] } },
      transport: { ...T, patchCard: async (id, card) => patches.push({ id, card }), sendCard: async () => 'x' },
      logger: { info() {}, warn() {}, error() {} },
    })
    if (withRun) {
      const st = new RunState('ses_a')
      st.status = 'running'
      st.startedAt = Date.now() - 8000
      st.updatedAt = Date.now()
      b.runs.set('ses_a', {
        state: st,
        cardId: 'card_a',
        chatId: 'oc_g',
        replyTo: 'om_1',
        timer: null,
        lastFlush: 0,
        meta: { directory: '/tmp', title: '飞书', key: 'root:om_1', rootId: 'om_1', isGroup: true },
      })
    }
    return b
  }

  const live = mk(true)
  const r1 = await live.onCardAction({
    chatId: 'oc_g',
    userId: 'ou_u',
    messageId: 'card_a',
    action: { a: 'abort', s: 'ses_a', k: 'root:om_1', rt: 'om_1' },
  })
  await new Promise((r) => setTimeout(r, 30))
  ok(r1?.toast?.content === '已中止', '有正在跑的 run 时，toast 说已中止')
  ok(patches.length === 1 && patches[0].id === 'card_a', '立刻把卡片刷成终态，不等 opencode 事件')
  ok(/已中止/.test(JSON.stringify(patches[0].card)), '卡片状态确实是已中止')

  // 僵尸卡片：内存里没有 run，但按钮还挂着
  patches.length = 0
  const zombie = mk(false)
  const r2 = await zombie.onCardAction({
    chatId: 'oc_g',
    userId: 'ou_u',
    messageId: 'card_zombie',
    action: { a: 'abort', s: 'ses_gone', k: 'root:om_1', rt: 'om_1' },
  })
  await new Promise((r) => setTimeout(r, 30))
  ok(patches.length === 1 && patches[0].id === 'card_zombie', '僵尸卡片点中止也会原地改写，不再纹丝不动')
  ok(/中断/.test(JSON.stringify(patches[0]?.card || {})), '僵尸卡片上写明已经中断、没有正在跑的任务')
  ok(/早就不在跑|已中止/.test(r2?.toast?.content || ''), 'toast 不再谎报「已发送中止请求」', r2?.toast?.content)
}

// ---------- 7. 按钮要带上话题上下文 ----------
{
  const st = new RunState('ses_a')
  st.status = 'running'
  const card = runCard(st, { directory: '/tmp', key: 'root:om_1', rootId: 'om_1' })
  const json = JSON.stringify(card)
  ok(json.includes('"k":"root:om_1"'), '执行卡片按钮带绑定键 k')
  ok(json.includes('"rt":"om_1"'), '执行卡片按钮带话题根 rt')
  ok(!JSON.stringify(runCard(st, { directory: '/tmp' })).includes('"k":'), '没有话题上下文时不塞空字段')

  const list = sessionsCard({ sessions: [], directory: '/tmp', k: 'root:om_1', rt: 'om_1' })
  ok(JSON.stringify(list).includes('"k":"root:om_1"'), '会话列表按钮也带绑定键')
}

// ---------- 8. 群消息走 reply_in_thread ----------
{
  const { FeishuTransport } = await import('../src/feishu.js')
  const ft = new FeishuTransport(
    { feishu: { appId: 'a', appSecret: 'b', domain: 'feishu' } },
    { onMessage() {}, onCardAction() {} },
  )
  const calls = []
  ft.client = {
    im: { v1: { message: {
      reply: async (a) => {
        calls.push(['reply', a])
        return { code: 0, data: { message_id: 'om_reply' } }
      },
      create: async (a) => {
        calls.push(['create', a])
        return { code: 0, data: { message_id: 'om_create' } }
      },
    } } },
  }

  const id1 = await ft.sendCard('oc_g', { schema: '2.0' }, { replyTo: 'om_1' })
  ok(calls[0][0] === 'reply' && calls[0][1].data.reply_in_thread === true, '群里发卡片走 reply_in_thread（进话题）')
  ok(calls[0][1].path.message_id === 'om_1', '回复挂在话题根消息下', calls[0][1]?.path?.message_id)
  ok(id1 === 'om_reply', '返回新建卡片的 message_id')

  await ft.sendText('oc_g', 'hi')
  ok(calls[1][0] === 'create' && calls[1][1].data.receive_id === 'oc_g', '没有话题根时仍走 create（私聊/主群）')
}

// ---------- 9. 绑定键与真实 chat_id 分开存 ----------
{
  const { Store } = await import('../src/store.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'oc-store-'))
  try {
    const st = new Store(join(dir, 'state.json'))
    st.set('root:om_1', { chatId: 'oc_g', replyTo: 'om_1', sessionId: 'ses_a', directory: '/tmp' })
    const r = st.get('root:om_1')
    ok(r.key === 'root:om_1' && r.chatId === 'oc_g', '绑定记录同时保留 key 和真实 chat_id')

    st.set('root:om_1', { sessionId: 'ses_b' })
    ok(st.get('root:om_1').chatId === 'oc_g', '再次写入不会把 chat_id 覆盖成绑定键')

    st.clearSession('root:om_1')
    const c = st.get('root:om_1')
    ok(!c.sessionId && c.chatId === 'oc_g' && c.replyTo === 'om_1', '换会话后还知道该发到哪个群哪条话题')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const { store, dir } of sourceStores) {
  store.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n${fail === 0 ? '✅ 全部通过' : '❌ 有失败'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
