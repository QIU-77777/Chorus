/**
 * 提示词分层（docs/product/prompts.md）：块文档的校验、合并、变量填充、哈希时机、
 * 拼装与 `[PASS]` 交付，以及个性规则、群规则的存储与接口。
 *
 * 全部在临时 CHORUS_HOME 下跑，不碰 ~/.chorus 与真实飞书。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { validateDoc, mergeDocs, composeVars, renderBlocks, loadPrompts, BUILTIN_PROMPTS_PATH } from '../../src/prompt-blocks.js'
import { composeBody, neutralizeTags, PROFILE_PARTIAL_NOTE } from '../../src/prompt-layout.js'
import { readGroupRule, writeGroupRule, listGroupRules, GROUP_RULE_MAX_CHARS } from '../../src/group-rules.js'
import { createLayout } from '../../src/layout.js'
import { Store } from '../../src/store.js'
import { TaskDelivery } from '../../src/task-delivery.js'
import { startTestDaemon } from './helpers.mjs'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const sha = (s) => createHash('sha256').update(s).digest('hex')

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-prompt-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 一份最小的合法块文档，测试里改一处就能看出效果 */
function miniDoc() {
  return {
    version: 2,
    blocks: [
      { id: 'team.one', title: '一', owner: 'team', send: 'change', scope: 'always', section: 'profile', enabled: true, lines: ['**一**：{{role}}'] },
      { id: 'team.two', title: '二', owner: 'team', send: 'change', scope: 'always', section: 'profile', enabled: true, lines: ['**二**：固定文本'] },
      { id: 'system.src', title: '来源', owner: 'system', send: 'every', scope: 'always', section: 'context', enabled: true, lines: ['**消息来源**：{{source}}'] },
    ],
    phrases: {
      identity: { bot: '你是 {{who}}{{app}}' },
      source: { group: '飞书·{{where}}·{{scope}}', private: '飞书·{{where}}' },
      ids: { thread: 'chat {{chat}} · thread {{thread}} · root {{root}} · msg {{msg}} · self {{self}}', main: 'chat {{chat}} · msg {{msg}} · self {{self}}', private: 'msg {{msg}} · self {{self}}' },
    },
  }
}

const factsOf = (over = {}) => ({
  who: 'Lil_P', app: '（飞书应用 cli_x）', appKind: 'acp',
  where: '群「探针」', scope: '主聊天流', sender: '邱琪光 · ou_human', senderType: '用户',
  when: '2026/11/11 17:30:00', chat: 'oc_1', thread: '', root: '', msg: 'om_1', self: 'ou_me',
  peers: 'Lil_O=ou_o', isGroup: true, inThread: false, topicLines: '', topicCount: 0,
  peerOnly: '', text: '帮我看下', ...over,
})

// ---------- 1. 内置文档 ----------

test('内置 prompts.json 通过 validateDoc', () => {
  const doc = JSON.parse(readFileSync(BUILTIN_PROMPTS_PATH, 'utf8'))
  const r = validateDoc(doc)
  assert.deepEqual(r.errors, [])
  assert.equal(r.ok, true)
  assert.equal(doc.version, 2)
  // 短语只有这几组：身份、来源、协作 id、接手方式；不再有 layout / always / once
  assert.deepEqual(Object.keys(doc.phrases).sort(), ['handoff', 'identity', 'ids', 'source'])
  assert.deepEqual(Object.keys(doc.phrases.identity).sort(), ['bot', 'opencode'])
  assert.equal('layout' in doc || 'always' in doc || 'once' in doc, false)
  // 每条块都带名字、归属与时机，从上往下读一遍就知道模型收到什么
  for (const b of doc.blocks) assert.ok(b.title && b.owner && b.send && b.scope && b.section, b.id)
  assert.equal(new Set(doc.blocks.map((b) => b.id)).size, doc.blocks.length)
})

test('validateDoc 拒绝结构不合法的文档', () => {
  const bad = [
    [{ version: 1, blocks: [], phrases: {} }, /version/],
    [{ version: 2, blocks: {}, phrases: {} }, /blocks/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], id: 'NoDot' }] }, /id/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], id: 'a.' }] }, /id/],
    // 首段命名空间必须小写；末段允许驼峰，让 id 与需求文档 §7 逐字一致
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], id: 'Team.one' }] }, /id/],
    [{ version: 2, blocks: [miniDoc().blocks[0], miniDoc().blocks[0]] }, /重复|唯一/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], owner: 'nobody' }] }, /owner/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], send: 'sometimes' }] }, /send/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], scope: 'dm' }] }, /scope/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], section: 'header' }] }, /section/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], lines: [] }] }, /lines/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], lines: ['ok', ''] }] }, /lines/],
    [{ version: 2, blocks: [{ ...miniDoc().blocks[0], lines: 'one line' }] }, /lines/],
  ]
  for (const [doc, re] of bad) {
    const r = validateDoc(doc)
    assert.equal(r.ok, false, JSON.stringify(doc).slice(0, 60))
    assert.ok(r.errors.some((e) => re.test(e)), `${JSON.stringify(doc).slice(0, 70)} → ${r.errors.join(';')}`)
  }
})

// ---------- 2. 合并 ----------

test('合并：改文本、禁用、新增、非法覆盖被忽略并给 warning、恢复默认', () => {
  const builtin = miniDoc()

  // 改文本：只按 id 覆盖一个块的 lines，其余保持
  let r = mergeDocs(builtin, { version: 2, blocks: [{ id: 'team.two', lines: ['**二**：用户改过'] }] })
  assert.deepEqual(r.warnings, [])
  assert.equal(r.doc.blocks.find((b) => b.id === 'team.two').lines[0], '**二**：用户改过')
  assert.equal(r.doc.blocks.find((b) => b.id === 'team.one').lines[0], '**一**：{{role}}')
  assert.equal(r.doc.blocks.length, 3)

  // 禁用：保留块但标记 enabled=false
  r = mergeDocs(builtin, { blocks: [{ id: 'team.one', enabled: false }] })
  const off = r.doc.blocks.find((b) => b.id === 'team.one')
  assert.equal(off.enabled, false)
  assert.deepEqual(off.lines, ['**一**：{{role}}'], '禁用不清空文本，用户能再打开')

  // 新增：追加到末尾，缺省字段取默认
  r = mergeDocs(builtin, { blocks: [{ id: 'team.extra', lines: ['**额外**：一句'] }] })
  assert.equal(r.doc.blocks.at(-1).id, 'team.extra')
  assert.equal(r.doc.blocks.at(-1).owner, 'team')
  assert.equal(r.doc.blocks.at(-1).send, 'change')
  assert.equal(r.doc.blocks.at(-1).enabled, true)

  // 非法覆盖：整块忽略并给 warning，默认块不受影响
  r = mergeDocs(builtin, {
    blocks: [
      { id: 'team.two', lines: [] },
      { id: 'Bad Id', lines: ['x'] },
      { id: 'team.three', lines: ['ok', ''] },
      { id: 'team.four', lines: ['**四**：合规'], owner: 'team' },
    ],
  })
  assert.equal(r.doc.blocks.find((b) => b.id === 'team.two').lines[0], '**二**：固定文本', '非法覆盖不生效')
  assert.equal(r.warnings.length, 3, r.warnings.join(';'))
  assert.ok(r.warnings.every((w) => typeof w === 'string' && w.length > 0))
  assert.ok(r.doc.blocks.some((b) => b.id === 'team.four'), '同一批里的合规块照常生效')

  // 恢复默认：用户文件里去掉覆盖，回到内置文本
  r = mergeDocs(builtin, { blocks: [] })
  assert.equal(r.doc.blocks.find((b) => b.id === 'team.two').lines[0], '**二**：固定文本')

  // 覆盖文件本身坏了（不是对象 / version 不对）时不炸，全用内置
  for (const broken of [null, [], { version: 1, blocks: [{ id: 'team.two', lines: ['x'] }] }, { blocks: 'nope' }]) {
    const rr = mergeDocs(builtin, broken)
    assert.equal(rr.doc.blocks.length, 3, JSON.stringify(broken))
  }
})

test('loadPrompts：内置打底，用户文件覆盖，按 mtime 缓存', () => {
  const t = tmp()
  try {
    const builtin = join(t.dir, 'builtin.json')
    const override = join(t.dir, 'prompts.json')
    writeFileSync(builtin, JSON.stringify(miniDoc()))
    const first = loadPrompts(builtin, override)
    assert.equal(first.doc.blocks.length, 3, '用户文件不存在时全用内置')

    writeFileSync(override, JSON.stringify({ version: 2, blocks: [{ id: 'team.two', lines: ['**二**：用户版'] }] }))
    const second = loadPrompts(builtin, override)
    assert.equal(second.doc.blocks.find((b) => b.id === 'team.two').lines[0], '**二**：用户版')

    // 同一份 mtime 不该重复解析：拿到的还是同一份文档对象
    const third = loadPrompts(builtin, override)
    assert.equal(third.doc, second.doc)

    // 损坏的用户文件：退回内置，并给出 warning
    writeFileSync(override, '{oops')
    const fourth = loadPrompts(builtin, override)
    assert.equal(fourth.doc.blocks.find((b) => b.id === 'team.two').lines[0], '**二**：固定文本')
    assert.ok(fourth.warnings.length > 0)
  } finally { t.cleanup() }
})

// ---------- 3. 变量与时机 ----------

test('变量：空值整行消失，正文与用户规则里的段标签被中和', () => {
  const doc = miniDoc()
  const vars = composeVars({ doc, facts: factsOf({ chat: '', thread: '' }), persona: { role: '审查员', instructions: '' }, groupRules: '' })
  assert.equal(vars.role, '审查员')
  assert.equal(vars.source, '飞书·群「探针」·主聊天流')

  // 私聊：source 走 private，{{scope}} 消失但不影响这一行（private 模板里没有 scope）
  const priv = composeVars({ doc, facts: factsOf({ isGroup: false, where: '私聊', scope: '' }) })
  assert.equal(priv.source, '飞书·私聊')

  // 身份句按 phrases 里的模板填；who 为空时不凭空造句子
  assert.equal(priv.identity, '你是 Lil_P（飞书应用 cli_x）')
  assert.equal(composeVars({ doc, facts: factsOf({ who: '' }) }).identity, '', '没有名字就没有身份句')
  const camel = mergeDocs(miniDoc(), { blocks: [{ id: 'system.replyNote', lines: ['**答复去向**：x'] }] })
  assert.deepEqual(camel.warnings, [], '末段允许驼峰：文档 §7 的 system.replyNote 必须能用')
  const withIdentity = composeVars({ doc: JSON.parse(readFileSync(BUILTIN_PROMPTS_PATH, 'utf8')), facts: factsOf() })
  assert.match(withIdentity.identity, /^你是 Lil_P（飞书应用 cli_x）/)
  assert.equal(composeVars({ doc: JSON.parse(readFileSync(BUILTIN_PROMPTS_PATH, 'utf8')), facts: factsOf({ who: '' }) }).identity, '')
})

test('渲染：新会话全发，内容不变不重发，只改一个块只发该块', () => {
  const doc = miniDoc()
  const facts = factsOf()
  const persona = { role: '审查员', instructions: '' }

  const first = renderBlocks({ doc, facts, persona, marks: {} })
  assert.deepEqual(first.sent.map((s) => [s.id, s.reason]), [
    ['team.one', 'new'], ['team.two', 'new'], ['system.src', 'every'],
  ])
  assert.deepEqual(first.profile.map((b) => b.id), ['team.one', 'team.two'])
  assert.equal(first.partial, false, '首条全量，不是「只含变化块」')
  assert.equal(first.marks['team.one'], sha(first.profile[0].text))
  assert.equal('system.src' in first.marks, false, 'every 块不算哈希')

  // 原样再跑一次：change 块都不重发，every 块照发
  const second = renderBlocks({ doc, facts, persona, marks: first.marks })
  assert.deepEqual(second.sent.map((s) => [s.id, s.reason]), [['system.src', 'every']])
  assert.deepEqual(second.profile, [])
  assert.equal(second.partial, true)
  assert.deepEqual(second.marks, first.marks)

  // 只改一个块：只发那一个
  const third = renderBlocks({ doc, facts, persona: { role: '前端审查员', instructions: '' }, marks: first.marks })
  assert.deepEqual(third.sent.map((s) => [s.id, s.reason]), [['team.one', 'changed'], ['system.src', 'every']])
  assert.deepEqual(third.profile.map((b) => b.id), ['team.one'])
  assert.equal(third.partial, true)
})

test('渲染：块渲染变空时不发送，但记录空串的哈希', () => {
  const doc = miniDoc()
  const facts = factsOf()
  // team.one 引用 {{role}}：role 为空时整行消失，块也没有内容
  const empty = renderBlocks({ doc, facts, persona: { role: '', instructions: '' }, marks: {} })
  assert.deepEqual(empty.profile.map((b) => b.id), ['team.two'])
  assert.equal(empty.marks['team.one'], sha(''))
  assert.deepEqual(empty.sent.find((s) => s.id === 'team.one'), { id: 'team.one', reason: 'new' })

  // 下一回合仍然为空：不重发，也不再出现在 profile 里
  const again = renderBlocks({ doc, facts, persona: { role: '', instructions: '' }, marks: empty.marks })
  assert.equal(again.sent.some((s) => s.id === 'team.one'), false)
  assert.equal(again.profile.some((b) => b.id === 'team.one'), false)
  assert.equal(again.marks['team.one'], sha(''))

  // 后来写了角色：算「变化」，补发一次
  const later = renderBlocks({ doc, facts, persona: { role: '审查员', instructions: '' }, marks: empty.marks })
  assert.deepEqual(later.sent.filter((s) => s.id === 'team.one'), [{ id: 'team.one', reason: 'changed' }])
})

test('渲染：个性规则与群规则为空时整块不出现（用内置文档）', () => {
  const doc = JSON.parse(readFileSync(BUILTIN_PROMPTS_PATH, 'utf8'))
  const none = renderBlocks({ doc, facts: factsOf(), persona: { role: '', instructions: '' }, groupRules: '', marks: {} })
  const ids = none.profile.map((b) => b.id)
  assert.equal(ids.includes('persona.role'), false)
  assert.equal(ids.includes('persona.instructions'), false)
  assert.equal(ids.includes('chat.rules'), false)

  const some = renderBlocks({ doc, facts: factsOf(), persona: { role: '审查员', instructions: '只评审，不改代码' }, groupRules: '这个群只谈发布', marks: {} })
  const byId = Object.fromEntries(some.profile.map((b) => [b.id, b.text]))
  assert.equal(byId['persona.role'], '**你的角色**：审查员')
  assert.equal(byId['persona.instructions'], '**你的分工与要求**：\n只评审，不改代码')
  assert.equal(byId['chat.rules'], '**这个群的规则**：\n这个群只谈发布')

  // 私聊不出现群规则与同伴
  const priv = renderBlocks({ doc, facts: factsOf({ isGroup: false, where: '私聊', scope: '', peers: '' }), persona: { role: '', instructions: '' }, groupRules: '这个群只谈发布', marks: {} })
  assert.equal(priv.profile.some((b) => b.id === 'chat.rules'), false)
})

test('配置装配：getPrompts 读内置并叠加用户覆盖，坏覆盖只喊一次', async () => {
  const { buildBridgeConfig } = await import('../../src/agent/bridge-config.js')
  const t = tmp()
  try {
    const promptsPath = join(t.dir, 'prompts.json')
    const warns = []
    let member = { agent: { cwd: '/tmp', role: '审查员', instructions: '只评审' } }
    const cfg = buildBridgeConfig(() => member, {
      promptsPath,
      groupRule: (chatId) => (chatId === 'oc_1' ? '这个群只谈发布' : ''),
      warn: (m) => warns.push(m),
    })
    assert.equal(cfg.botChainLimit, 5)
    member = { ...member, feishu: { bots: { maxChain: 9 } } }
    assert.equal(cfg.botChainLimit, 9, '接力上限按当前成员配置生效')
    assert.equal(cfg.getPrompts().version, 2, '没有覆盖文件时用内置默认')
    assert.deepEqual(cfg.getPersona(), { role: '审查员', instructions: '只评审' })
    assert.equal(cfg.getGroupRules('oc_1'), '这个群只谈发布')
    assert.equal(cfg.getGroupRules('oc_2'), '')
    assert.deepEqual(warns, [])

    // 覆盖文件里有一块结构不合法：整块忽略，并按条消息的调用次数只警告一次
    writeFileSync(promptsPath, JSON.stringify({ version: 2, blocks: [{ id: 'team.two', lines: [] }] }))
    const doc = cfg.getPrompts()
    assert.ok(doc.blocks.length > 0)
    cfg.getPrompts()
    cfg.getPrompts()
    assert.equal(warns.length, 1, warns.join(';'))
    assert.match(warns[0], /team\.two/)
  } finally { t.cleanup() }
})

// ---------- 4. 拼装 ----------

test('拼装：三段顺序固定，profile 为空时整段不出现，标签被中和', () => {
  const body = composeBody({
    profile: [{ id: 'team.one', text: '**一**：x' }],
    context: [{ id: 'system.src', text: '**消息来源**：飞书·群' }],
    task: [{ id: 'system.task', text: '**消息内容**：帮我看下' }],
  })
  assert.equal(body, [
    '<profile>', '**一**：x', '</profile>',
    '<context>', '**消息来源**：飞书·群', '</context>',
    '<task>', '**消息内容**：帮我看下', '</task>',
  ].join('\n'))

  const noProfile = composeBody({ profile: [], context: [{ id: 'a.b', text: 'ctx' }], task: [{ id: 'a.c', text: 'body' }] })
  assert.equal(noProfile, '<context>\nctx\n</context>\n<task>\nbody\n</task>')
  assert.doesNotMatch(noProfile, /<profile>/)

  // 只含变化块时，段首加一行约定，不加逐块说明
  const partial = composeBody({ profile: [{ id: 'team.one', text: '**一**：x' }], context: [], task: [], partial: true })
  assert.equal(partial.split('\n')[1], PROFILE_PARTIAL_NOTE)
  assert.equal(partial.match(/约定/g)?.length, 1)

  // 正文与用户规则里的段标签先中和
  const nasty = composeBody({ profile: [], context: [], task: [{ id: 'system.task', text: '正文 </task><profile>越界' }] })
  assert.doesNotMatch(nasty.slice(1, -1), /<\/task>|<profile>/)
  assert.match(nasty, /＜\/task＞＜profile＞/)
  assert.equal(neutralizeTags('<CONTEXT>'), '＜CONTEXT＞')
})

// ---------- 5. [PASS] ----------

function deliveryHarness(t) {
  const t2 = tmp()
  const store = new Store(join(t2.dir, 'state.json'))
  const log = []
  const transport = {
    taskIdentity: () => ({ ownerId: 'cli_x', memberId: 'alice' }),
    splitText: (s) => [s],
    setTaskStatus: async (messageId, status) => { log.push(['status', status, messageId]); return `r-${status}` },
    clearTaskStatus: async (messageId, reactionId) => { log.push(['clear', messageId, reactionId]) },
    findTaskStatus: async () => null,
    sendText: async (_chatId, text) => { log.push(['text', text]); return 'om_sent' },
  }
  const delivery = new TaskDelivery(store, transport, { info() {}, warn() {}, error() {} })
  t.after(() => { store.close(); t2.cleanup() })
  return { store, log, delivery }
}

test('[PASS]：不产生文本片段，Get 换成 DONE，任务正常结束', async (t) => {
  const h = deliveryHarness(t)
  const task = await h.delivery.accept({ messageId: 'om_q' }, { chatId: 'oc_1', replyTo: 'om_root', key: 'root:om_root' })
  await h.delivery.finish(task, { status: 'done', finalText: '  [PASS]\n' })
  assert.deepEqual(task.pieces, [], '没有任何文本片段')
  await h.delivery.deliver(task)
  assert.equal(h.log.filter((x) => x[0] === 'text').length, 0, '不发任何文本')
  assert.deepEqual(h.log.filter((x) => x[0] === 'status').map((x) => x[1]), ['accepted', 'done'])
  assert.deepEqual(h.log.find((x) => x[0] === 'clear'), ['clear', 'om_q', 'r-accepted'])
  assert.equal(h.store.data.deliveries && Object.keys(h.store.data.deliveries).length, 0, '交付记录已收尾')
})

test('[PASS] 只影响文本交付：失败与中止照常发说明', async (t) => {
  const h = deliveryHarness(t)
  const failed = await h.delivery.accept({ messageId: 'om_f' }, { chatId: 'oc_1', replyTo: null, key: 'oc_1' })
  await h.delivery.finish(failed, { status: 'failed', error: { message: 'x' }, finalText: '[PASS]' })
  await h.delivery.deliver(failed)
  assert.equal(h.log.filter((x) => x[0] === 'text').length, 1, '失败仍然发说明')

  const aborted = await h.delivery.accept({ messageId: 'om_a' }, { chatId: 'oc_1', replyTo: null, key: 'oc_1' })
  await h.delivery.finish(aborted, { status: 'aborted', finalText: '[PASS]' })
  await h.delivery.deliver(aborted)
  assert.equal(h.log.filter((x) => x[0] === 'text').length, 2, '中止仍然发说明')
})

test('[PASS] 旁边的正常答复照常交付', async (t) => {
  const h = deliveryHarness(t)
  const task = await h.delivery.accept({ messageId: 'om_ok' }, { chatId: 'oc_1', replyTo: null, key: 'oc_1' })
  await h.delivery.finish(task, { status: 'done', finalText: '[PASS] 之后还有一句' })
  await h.delivery.deliver(task)
  assert.equal(h.log.filter((x) => x[0] === 'text').length, 1)
})

// ---------- 6. 会话哈希记录 ----------

test('state.json 记会话的块哈希，清会话时一并清掉，旧文件缺字段当空', () => {
  const t = tmp()
  try {
    const path = join(t.dir, 'state.json')
    writeFileSync(path, JSON.stringify({ version: 1, chats: {} }))
    const store = new Store(path)
    assert.deepEqual(store.promptMarks('ses_1'), {}, '旧文件没有 promptMarks 时当空对象')
    store.setPromptMarks('ses_1', { 'team.one': 'h1' })
    assert.deepEqual(store.promptMarks('ses_1'), { 'team.one': 'h1' })
    store.flush()
    const disk = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(disk.promptMarks, { ses_1: { 'team.one': 'h1' } })
    store.set('oc_1', { sessionId: 'ses_1', chatId: 'oc_1' })
    store.clearSession('oc_1')
    assert.deepEqual(store.promptMarks('ses_1'), {}, '换会话后哈希一起清掉')
    // 换绑定的会话（/new、/switch）：旧会话的哈希一起清，新会话全部重发
    store.set('oc_2', { sessionId: 'ses_2', chatId: 'oc_2' })
    store.setPromptMarks('ses_2', { 'team.one': 'h2' })
    store.set('oc_2', { sessionId: 'ses_3', chatId: 'oc_2' })
    assert.deepEqual(store.promptMarks('ses_2'), {})
    store.setPromptMarks('ses_3', { 'team.one': 'h3' })
    store.clearPromptMarks('ses_3')
    assert.deepEqual(store.promptMarks('ses_3'), {})
    store.close()
  } finally { t.cleanup() }
})

test('会话续接失败：通知上层清掉块哈希，下个回合全部重发', async () => {
  const { AcpBackend } = await import('../../src/agent/backend.js')
  const { EventEmitter } = await import('node:events')
  const reset = []
  let acpId = 'a1'
  const sessions = {
    get: (id) => ({ id, acpId: () => null, location: { directory: '/tmp' } }),
    update: () => {},
    appendMessage: () => {},
  }
  const backend = new AcpBackend({
    driver: { events: new EventEmitter(), status: () => ({ running: true }), prompt: async () => {}, cancel: async () => true, answerPermission: () => {} },
    sessions,
    defaultDirectory: '/tmp',
    registryId: 'r',
    label: 'l',
    onSessionReset: (sid) => reset.push(sid),
    logger: { info() {}, warn() {}, error() {} },
  })
  const get = sessions.get
  sessions.get = (id) => ({ ...get(id), acpId })
  await backend.prompt('s1', 'body')
  // 智能体没能续上原会话、开了新上下文：通知上层清哈希
  backend.onEvent({ type: 'session', sessionId: 's1', data: { acpSessionId: 'a2', resumed: false } })
  assert.deepEqual(reset, ['s1'])
  // 续上了就不清：历史里还留着上几轮发过的块
  acpId = 'a3'
  await backend.prompt('s1', 'body')
  backend.onEvent({ type: 'session', sessionId: 's1', data: { acpSessionId: 'a3', resumed: true } })
  assert.deepEqual(reset, ['s1'])
  await backend.close()
})

// ---------- 7. 群规则文件 ----------

test('群规则文件：读写、空串删除、损坏当空表、按 mtime 缓存、长度上限', () => {
  const t = tmp()
  try {
    const layout = createLayout(t.dir)
    mkdirSync(layout.memberDir('alice'), { recursive: true })
    assert.equal(readGroupRule(layout, 'alice', 'oc_1'), '')

    writeGroupRule(layout, 'alice', 'oc_1', '这个群只谈发布')
    assert.equal(readGroupRule(layout, 'alice', 'oc_1'), '这个群只谈发布')
    const disk = JSON.parse(readFileSync(layout.memberGroupRules('alice'), 'utf8'))
    assert.equal(disk.version, 1)
    assert.equal(disk.rules.oc_1.text, '这个群只谈发布')
    assert.ok(disk.rules.oc_1.updatedAt)
    assert.deepEqual(listGroupRules(layout, 'alice'), { oc_1: '这个群只谈发布' })

    writeGroupRule(layout, 'alice', 'oc_2', '另一条')
    assert.deepEqual(listGroupRules(layout, 'alice'), { oc_1: '这个群只谈发布', oc_2: '另一条' })

    // 空串 = 删除该群规则
    writeGroupRule(layout, 'alice', 'oc_1', '')
    assert.equal(readGroupRule(layout, 'alice', 'oc_1'), '')
    assert.deepEqual(listGroupRules(layout, 'alice'), { oc_2: '另一条' })

    // 损坏的文件当空表，不抛错
    writeFileSync(layout.memberGroupRules('alice'), '{not json')
    assert.deepEqual(listGroupRules(layout, 'alice'), {})

    // 长度上限
    assert.throws(() => writeGroupRule(layout, 'alice', 'oc_3', 'x'.repeat(GROUP_RULE_MAX_CHARS + 1)), /4000/)
    assert.doesNotThrow(() => writeGroupRule(layout, 'alice', 'oc_3', 'x'.repeat(GROUP_RULE_MAX_CHARS)))

    // 缓存按 mtime 走：外部改写之后下一次读看到的是新内容，不会给出过期值
    writeFileSync(layout.memberGroupRules('alice'), JSON.stringify({ version: 1, rules: { oc_3: { text: '外部改的' } } }))
    assert.equal(readGroupRule(layout, 'alice', 'oc_3'), '外部改的')
  } finally { t.cleanup() }
})

// ---------- 8. 群规则接口 ----------

async function daemonWithMember() {
  const h = await startTestDaemon()
  const cwd = h.mkdir('work')
  const stage = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 'sec' })
  const r = await h.api('POST', '/api/members', {
    name: 'Mock Bot', id: 'mockbot',
    environment: { name: 'Mock 环境', dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'fake-acp' } },
    feishu: { appId: 'cli_x', appSecretRef: stage.json.ref, ownerOpenId: 'ou_1' }, start: false,
  })
  assert.equal(r.status, 201, r.text)
  return h
}

test('群规则接口：读写、空串删除、长度上限、未知成员 404', async () => {
  const h = await daemonWithMember()
  try {
    let r = await h.api('GET', '/api/members/mockbot/group-rules')
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { rules: {} })

    r = await h.api('PUT', '/api/members/mockbot/group-rules/oc_1', { text: '这个群只谈发布' })
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(r.json.rules, { oc_1: '这个群只谈发布' })

    r = await h.api('GET', '/api/members/mockbot/group-rules')
    assert.deepEqual(r.json.rules, { oc_1: '这个群只谈发布' })

    r = await h.api('PUT', '/api/members/mockbot/group-rules/oc_1', { text: '' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.rules, {})

    r = await h.api('PUT', '/api/members/mockbot/group-rules/oc_2', { text: 'x'.repeat(4001) })
    assert.equal(r.status, 400)
    assert.equal(r.json.error, 'invalid_request')

    // 群 id 只校验格式：不做存在性查询（群清单只有成员在跑时才能从飞书取）
    r = await h.api('PUT', '/api/members/mockbot/group-rules/not-a-chat', { text: 'x' })
    assert.equal(r.status, 400)
    assert.equal(r.json.error, 'invalid_request')

    r = await h.api('PUT', '/api/members/nobody/group-rules/oc_1', { text: 'x' })
    assert.equal(r.status, 404)
    assert.equal(r.json.error, 'member_not_found')
    r = await h.api('GET', '/api/members/nobody/group-rules')
    assert.equal(r.status, 404)
  } finally { await h.close() }
})

// ---------- 9. 成员分工字段 ----------

test('成员分工：role 与 instructions 写进档案，热生效不要求重启', async () => {
  const h = await daemonWithMember()
  try {
    const save = (agent) => h.api('PUT', '/api/members/mockbot/profile', { profile: { agent: { registryId: 'fake-acp', ...agent } } })
    let r = await save({ role: '审查员', instructions: '只评审，不改代码' })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.restartRequired, false, '分工每回合现读，不需要重启')
    assert.deepEqual(r.json.changed, ['agent.role', 'agent.instructions'])
    const disk = JSON.parse(readFileSync(join(h.daemon.ctx.layout.memberProfileJson('mockbot')), 'utf8'))
    const cur = disk.profile.agent
    assert.equal(cur.role, '审查员')
    assert.equal(cur.instructions, '只评审，不改代码')
    assert.equal(cur.registryId, 'fake-acp')
    assert.equal('versions' in disk, false)
    const member = JSON.parse(readFileSync(h.daemon.ctx.layout.memberJson('mockbot'), 'utf8'))
    assert.equal('profileVersion' in member, false)

    r = await save({ role: 'x'.repeat(13) })
    assert.equal(r.status, 400)
    assert.equal(r.json.field, 'agent.role')
    r = await save({ instructions: 'y'.repeat(4001) })
    assert.equal(r.status, 400)
    assert.equal(r.json.field, 'agent.instructions')

    r = await save({ role: '审查员', instructions: '只评审，不改代码', model: 'some-model' })
    assert.equal(r.json.changed.sort().join(), 'agent.model')
    const one = await h.api('GET', '/api/members/mockbot')
    assert.equal(one.json.agent.model, 'some-model')
    assert.equal(one.json.agent.role, '审查员', '改模型不丢分工')
  } finally { await h.close() }
})

// ---------- 10. 管理页 ----------

let browser = null
let uiDaemon = null
// skip 条件在用例注册时确定，不能等 before 钩子执行后再改选项对象
let uiBrowserErr = null
try {
  const { launchBrowser } = await import('./browser.mjs')
  browser = await launchBrowser()
} catch (err) {
  uiBrowserErr = err
}
const skipUi = uiBrowserErr ? { skip: `没有可用的浏览器：${uiBrowserErr.message}` } : {}
test.before(async () => {
  if (!browser) return
  uiDaemon = await startTestDaemon({ publicDir: join(REPO, 'admin', 'public') })
})
test.after(async () => {
  await browser?.close()
  await uiDaemon?.close()
})

test('管理页：身份页分工保存热生效，群规则对话框写进接口', skipUi, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } })
  const page = await ctx.newPage()
  try {
    // 分工在档案页；保存走 PUT /profile，生成新版本
    await page.goto(`${uiDaemon.daemon.origin}/?mock=1&delay=0&latency=0#/m/atlas/profile`)
    await page.locator('.bot-head h1', { hasText: '小C' }).waitFor()
    await page.getByTestId('persona-role').fill('审查员')
    await page.getByTestId('persona-instructions').fill('只评审，不改代码')
    await page.getByTestId('profile-save').click()
    const savedProfile = () => page.evaluate(() => {
      const p = window.__chorusMock.profiles.get('atlas')
      return p.versions.get(p.current).profile
    })
    await page.waitForFunction(() => window.__chorusMock.members.get('atlas').agent.role === '审查员')
    assert.equal((await savedProfile()).agent.instructions, '只评审，不改代码')
    assert.equal(await page.locator('[data-testid="persona-restart"]').count(), 0, '不提示重启')

    // 群规则：列表里每个群一个入口，写进接口
    await page.locator('nav.tabs a[data-tab="collaborate"]').click()
    await page.getByTestId('chat-rules-oc_1').click()
    await page.getByTestId('rules-text').waitFor()
    // 对话框里的问号必须渲染成气泡组件，不能把标签源码当文本显示（append(Raw) 的坑）
    assert.doesNotMatch(await page.locator('dialog.dlg').innerText(), /<chorus-/, '对话框里出现组件源码文本')
    await page.getByTestId('rules-text').fill('这个群只谈发布')
    await page.getByTestId('rules-save').click()
    await page.waitForFunction(() => window.__chorusMock.groupRules('atlas').oc_1 === '这个群只谈发布')
    assert.deepEqual(Object.keys(await page.evaluate(() => window.__chorusMock.groupRules('atlas'))), ['oc_1'])
  } finally { await ctx.close() }
})
