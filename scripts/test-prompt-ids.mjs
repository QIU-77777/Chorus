#!/usr/bin/env node
/**
 * 前缀 id 的离线测试：不连飞书、不起后端，用桩配置构造 FeishuTransport，
 * 直接喂事件字段给 buildFacts，断言协作要用的 id 一个不少。
 *
 *   node scripts/test-prompt-ids.mjs
 *
 * 背景（真实事故形态）：agent 在话题里要回复，得先拿到话题根消息的 om_ id，
 * 而早期提示词里只给了 thread id，剩下的只能去 logs/bridge.log 里翻。修法是
 * 把 chat / thread / root / msg / self 一次给全，并把 feishu.names 里声明的
 * 同伴 id（本应用视角）渲染成可 @ 名单。
 *
 * 事实层只给值不拼句子：这些 id 会不会出现在模型看到的那一段，由 prompts.json
 * 的 system.ids / system.source 块决定（见 test/product/prompt-blocks.test.mjs）。
 * 这里同时把块渲染一遍，确保 id 真的落到 body 里。
 */
import { FeishuTransport } from '../src/feishu.js'
import { mergeDocs, renderBlocks, BUILTIN_PROMPTS_PATH } from '../src/prompt-blocks.js'
import { composeBody } from '../src/prompt-layout.js'
import { readFileSync } from 'node:fs'

const BUILTIN = JSON.parse(readFileSync(BUILTIN_PROMPTS_PATH, 'utf8'))

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) pass++
  else {
    fail++
    console.log(`❌ ${name}${extra ? ` → ${extra}` : ''}`)
  }
}

const quiet = { info() {}, warn() {}, error() {} }

/** 造一个传输层实例。names 可覆盖，用于验证「没有同伴」这条分支 */
function makeTransport({ names } = {}) {
  const cfg = {
    feishu: {
      appId: 'cli_test',
      appSecret: 'secret',
      domain: 'feishu',
      requireMention: true,
      names: names === undefined ? { ou_human: '邱琪光', ou_peer: 'Lil_O' } : names,
    },
    behavior: {},
  }
  return new FeishuTransport(cfg, {
    onMessage() {},
    onCardAction() {},
    nameOf() {},
    backendType: 'acp',
    logger: quiet,
  })
}

const SELF = { open_id: 'ou_me', name: 'Lil_P' }
const WHEN = '1794223530000'

/** 话题内的一条消息：thread / root / msg 三 id 齐全 */
const threadMsg = {
  chat_id: 'oc_chat1',
  chat_type: 'group',
  thread_id: 'omt_thread1',
  root_id: 'om_root1',
  message_id: 'om_msg1',
  create_time: WHEN,
}

/** 把事实拼成模型真正收到的那份 body（与 handler 同一条链路） */
function bodyOf(facts, doc = BUILTIN) {
  const rendered = renderBlocks({ doc, facts, persona: { role: '', instructions: '' }, groupRules: '', marks: {} })
  return composeBody(rendered)
}

// ---------- 1. 话题内：五类 id 一个不少 ----------
{
  const t = makeTransport()
  const facts = t.buildFacts({ m: threadMsg, self: SELF, userId: 'ou_human', chatName: '桥接话题探针', nick: '邱琪光' })
  ok(facts.chat === 'oc_chat1', '话题内：chat id', facts.chat)
  ok(facts.thread === 'omt_thread1', '话题内：thread id', facts.thread)
  ok(facts.root === 'om_root1', '话题内：root 消息 id（回复话题要用）', facts.root)
  ok(facts.msg === 'om_msg1', '话题内：本条消息 id', facts.msg)
  ok(facts.self === 'ou_me', '话题内：自己的 open_id', facts.self)
  ok(facts.where === '群「桥接话题探针」', '话题内：群名', facts.where)
  ok(facts.scope === '话题内', '话题内：位置描述', facts.scope)
  ok(facts.sender === '邱琪光 · ou_human', '话题内：发送者名字+id', facts.sender)
  ok(!facts.peers.includes('ou_me=Lil_P'), '话题内：同伴列表不含自己', facts.peers)
  ok(facts.peers.includes('Lil_O') && !facts.peers.includes('ou_peer'), '话题内：同伴只提供 mention 名字', facts.peers)

  const body = bodyOf({ ...facts, text: '帮我看下' })
  for (const token of ['chat oc_chat1', 'thread omt_thread1', 'root om_root1', 'msg om_msg1', 'self ou_me']) {
    ok(body.includes(token), `话题内：${token} 落到 <context> 里`)
  }
  ok(!/\{\{/.test(body), '话题内：没有未替换的占位符', body)
}

// ---------- 2. 主聊天流：只有 chat 与 msg，不出现 root ----------
{
  const t = makeTransport()
  const facts = t.buildFacts({
    m: { chat_id: 'oc_chat1', chat_type: 'group', root_id: '', message_id: 'om_msg2', create_time: WHEN },
    self: SELF,
    userId: 'ou_human',
  })
  ok(!facts.thread, '主聊天流：没有 thread id')
  ok(facts.scope === '主聊天流', '主聊天流：位置描述', facts.scope)
  const body = bodyOf({ ...facts, text: 'x' })
  ok(body.includes('chat oc_chat1') && body.includes('msg om_msg2'), '主聊天流：chat 与 msg')
  ok(!body.includes('root om_') && !body.includes('thread omt_'), '主聊天流：没有 root / thread 段')
  ok(!/\{\{/.test(body), '主聊天流：没有未替换的占位符', body)
}

// ---------- 2b. 主聊天流里的引用回复：root_id 有值、thread_id 缺失 ----------
// 真实事故形态：飞书对任何回复都返回 root_id（指向被引用的那条），只有真话题
// 消息才带 thread_id。拿 root_id 当「在话题里」的判据，会把这种消息标成话题内，
// thread 一行还会拿到 om_ 消息 id，模型照着跑 msg thread-messages 必然失败。
{
  const t = makeTransport()
  const facts = t.buildFacts({
    m: {
      chat_id: 'oc_chat1',
      chat_type: 'group',
      root_id: 'om_replied1',
      message_id: 'om_msg2b',
      create_time: WHEN,
    },
    self: SELF,
    userId: 'ou_human',
  })
  ok(facts.scope === '主聊天流', '引用回复：位置是主聊天流，不是话题内', facts.scope)
  ok(!facts.thread, '引用回复：没有 thread id（thread_id 缺失）')
  const body = bodyOf({ ...facts, text: 'x' })
  ok(!body.includes('root om_') && !body.includes('thread omt_'), '引用回复：不对模型说自己在话题里')
  ok(body.includes('chat oc_chat1') && body.includes('msg om_msg2b'), '引用回复：chat 与 msg 照常')
}

// ---------- 3. 私聊：只有 msg 与 self，不拼同伴 ----------
{
  const t = makeTransport()
  const facts = t.buildFacts({
    m: { chat_id: '', chat_type: 'p2p', message_id: 'om_msg3', create_time: WHEN },
    self: SELF,
    userId: 'ou_human',
  })
  ok(facts.msg === 'om_msg3' && facts.self === 'ou_me', '私聊：msg 与 self')
  ok(facts.chat === '', '私聊：没有 chat id')
  ok(facts.where === '私聊', '私聊：位置描述', facts.where)
  ok(facts.peers === '', '私聊：没有群可 @，同伴名单为空')
  const body = bodyOf({ ...facts, text: 'x' })
  ok(!body.includes('**可 @ 的 Bot**：'), '私聊：不出现同伴块', body)
  ok(!body.includes('与同伴协作'), '私聊：不出现同伴 mention 规则')
  ok(body.includes('msg om_msg3') && body.includes('self ou_me'), '私聊：msg 与 self 落到 <context>')
  ok(!/\{\{/.test(body), '私聊：没有未替换的占位符', body)
}

// ---------- 4. 拿不到自身 open_id：给「未知」而不是空占位 ----------
{
  const t = makeTransport()
  const facts = t.buildFacts({ m: threadMsg, self: { open_id: null, name: 'Lil_P' }, userId: 'ou_human' })
  ok(facts.self === '未知', '自身 id 缺失：显示未知', facts.self)
  ok(!/\{\{/.test(bodyOf({ ...facts, text: 'x' })), '自身 id 缺失：没有未替换的占位符')
  // 自身 id 拿不到时按名字排自己：names 里配了自己（同一个显示名）就不能进
  // 可 @ 名单，否则模型会 @ 自己，直接起循环
  const cfgSelf = makeTransport({ names: { ou_peer: 'Lil_O', ou_me2: 'Lil_P' } })
  const facts2 = cfgSelf.buildFacts({ m: threadMsg, self: { open_id: null, name: 'Lil_P' }, userId: 'ou_human' })
  ok(facts2.peers.includes('Lil_O'), '自身 id 缺失：同伴照常列出', facts2.peers)
  ok(!facts2.peers.includes('ou_me2'), '自身 id 缺失：同名自己不进可 @ 名单', facts2.peers)
}

// ---------- 5. 没有 names：同伴为空，整块不出现 ----------
{
  const t = makeTransport({ names: {} })
  const facts = t.buildFacts({ m: threadMsg, self: SELF, userId: 'ou_human', chatName: '群' })
  ok(facts.peers === '', '没有 names：同伴名单为空')
  const body = bodyOf({ ...facts, text: 'x' })
  ok(!body.includes('**可 @ 的 Bot**：'), '没有 names：不输出同伴块', body)
  ok(!/\{\{/.test(body), '没有 names：没有未替换的占位符', body)
}

// ---------- 6. 机器人发送者：senderType 走机器人，并出现答复去向 ----------
{
  const t = makeTransport()
  const facts = t.buildFacts({ m: threadMsg, self: SELF, userId: 'ou_peer', isBot: true, nick: 'Lil_O' })
  ok(facts.senderType === '机器人', '机器人发送者：类型标注', facts.senderType)
  ok(facts.peerOnly === '1', '机器人发送者：带答复去向开关')
  const human = t.buildFacts({ m: threadMsg, self: SELF, userId: 'ou_human', nick: '邱琪光' })
  const body = bodyOf({ ...facts, text: 'x' })
  ok(body.includes('**答复去向**：'), '同伴发来的消息带答复去向')
  ok(!bodyOf({ ...human, text: 'x' }).includes('**答复去向**'), '人类发来的消息不带答复去向')
}

// ---------- 7. 用户覆盖块后仍能拿到全部变量 ----------
{
  const { doc } = mergeDocs(BUILTIN, {
    version: 2,
    blocks: [{ id: 'system.ids', lines: ['IDS c={{chat}} t={{thread}} r={{root}} m={{msg}} s={{self}} p={{peers}}'] }],
  })
  const t = makeTransport()
  const facts = t.buildFacts({ m: threadMsg, self: SELF, userId: 'ou_human', chatName: '群' })
  ok(
    bodyOf({ ...facts, text: 'x' }, doc).includes('IDS c=oc_chat1 t=omt_thread1 r=om_root1 m=om_msg1 s=ou_me p=邱琪光，Lil_O'),
    '自定义 ids 块：全部变量可取',
    bodyOf({ ...facts, text: 'x' }, doc),
  )
}

console.log(`\n${pass} 通过, ${fail} 失败`)
process.exit(fail ? 1 : 0)
