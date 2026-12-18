#!/usr/bin/env node
/**
 * 提示词实测探针：把「真正发给模型的 body」原样截下来打印，并逐块说明这一回合
 * 为什么发、为什么不发。
 *
 *   node scripts/probe-prompt.mjs                     # 四个场景，输出 Markdown
 *   node scripts/probe-prompt.mjs --diff              # 群聊首条 与 群聊更新 的逐行差异
 *   node scripts/probe-prompt.mjs --all --out docs/prompt-samples.md
 *
 * 为什么叫「实测」而不是示意：走的是生产拼装链路——
 *   FeishuTransport.handleImMessage（含 @ 闸门与话题近况采集）
 *     → onMessage（Bridge 命令分流、去重）
 *     → runPrompt（读取块文档、按会话哈希选块、拼三段 XML）
 *     → oc.prompt(sessionId, body)
 * 只 stub 掉飞书 HTTP（client.request）和后端（prompt 捕获 body），
 * 块渲染、变量填充、哈希判定、近况快照全是真实代码。不连飞书、不发消息、
 * 不起 serve，也不写用户配置目录（store 落在临时目录）。
 *
 * 用途：改 prompts.json 的文案后重跑，直接看模型实际会收到什么。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { FeishuTransport } from '../src/feishu.js'
import { Bridge } from '../src/handler.js'
import * as cards from '../src/cards.js'
import { Store } from '../src/store.js'
import { BUILTIN_PROMPTS_PATH, loadPrompts, renderBlocks } from '../src/prompt-blocks.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))

/** 进程内还开着的 store；脚本结束前必须逐个 close，否则 Windows 上删除被 fs.watch 监视的目录后事件会空转不退出 */
const openStores = []

const argv = process.argv.slice(2)
const argOf = (flag) => {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : null
}

// 固定时刻，保证每次跑出来的样本可对照。飞书 create_time 是**毫秒**级（13 位）
const TS_MS = new Date('2026-11-11T17:30:00+08:00').getTime()

const ME = { key: '@_user_1', id: { open_id: 'ou_self', user_id: 'ou_self' }, name: 'Lil_P' }
const HUMAN = 'ou_human'
const OTHER_BOT = 'ou_o'

/** 探针里这个智体的分工与某个群的规则：让 profile 的每一种块都能被看到 */
const PERSONA = { role: '审查员', instructions: '只评审前端改动，指出问题但不动手改代码' }
const GROUP_RULES = '这个群只讨论发布流程，代码问题去别的群'

const cfgOf = ({ persona, groupRules } = {}) => ({
  feishu: {
    appId: 'cli_a1b2c3d4e5f6g7h8',
    appSecret: 'secret',
    requireMention: true,
    allowlist: [],
    botOpenId: 'ou_self',
    botName: 'Lil_P',
    names: { [OTHER_BOT]: 'Lil_O', [HUMAN]: '邱琪光' },
  },
  behavior: {
    topicContext: true,
    topicContextMessages: 20,
    topicContextChars: 2500,
    maxParallel: 0,
    streamIntervalMs: 1800,
    idleTimeoutMs: 0,
    maxBodyChars: 6000,
  },
  agent: { defaultDirectory: '/Users/me/proj', defaultModel: '' },
  getPrompts: () => loadPrompts(BUILTIN_PROMPTS_PATH, null).doc,
  getPersona: () => persona,
  getGroupRules: () => groupRules || '',
})

const ocStub = (captured) => ({
  health: async () => ({ ok: true }),
  location: async () => ({ directory: '/Users/me/proj' }),
  subscribe: () => () => {},
  getSession: async (id) => ({ id, location: { directory: '/Users/me/proj' } }),
  createSession: async () => ({ id: 'ses_probe', location: { directory: '/Users/me/proj' } }),
  prompt: async (sid, body) => {
    captured.push({ sid, body })
    return {}
  },
  interrupt: async () => true,
  listSessions: async () => [],
  listModels: async () => [],
  listAgents: async () => [],
  deleteSession: async () => true,
  renameSession: async () => null,
  switchModel: async () => true,
  switchAgent: async () => true,
  replyPermission: async () => true,
})

function makeHarness(over = {}) {
  const dir = harnessDir
  const cfg = cfgOf(over)
  const captured = []
  const transport = {
    workspace: 'feishu',
    label: '飞书',
    cards,
    nameOf: () => '',
    sendCard: async () => 'om_card_probe',
    sendText: async () => 'om_text_probe',
    patchCard: async () => true,
  }
  const store = new Store(join(dir, `state-${Math.random().toString(36).slice(2)}.json`))
  openStores.push(store)
  const bridge = new Bridge({
    oc: ocStub(captured),
    store,
    config: cfg,
    transport,
    capabilities: { type: 'acp', label: '本地智能体' },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const msgs = []
  const ft = new FeishuTransport(cfg, {
    onMessage: async (msg) => {
      msgs.push(msg)
      return bridge.onMessage(msg)
    },
    onCardAction: async () => ({ toast: {} }),
    nameOf: (id) => cfg.feishu.names[id] || '',
    backendType: 'acp',
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  ft.self = { open_id: 'ou_self', name: 'Lil_P' }
  // 只 stub 网络：群名与群成员接口返回可用数据，其余返回空对象
  ft.client.request = async ({ url }) => {
    if (url?.includes('/members')) {
      return { data: { items: [{ member_id: HUMAN, name: '邱琪光' }, { member_id: OTHER_BOT, name: 'Lil_O' }] } }
    }
    if (url?.includes('/chats/')) return { data: { name: '桥接话题探针' } }
    return {}
  }
  // 注意：不要把 bridge.t 换成 ft。runPrompt 发卡片走 bridge.t，换成真实
  // transport 会触发飞书 SDK 取 tenant_access_token（假凭证 → 10003）。
  return { ft, bridge, cfg, captured, msgs, store }
}

/** 构造一条飞书 im.message.receive_v1 事件（字段按真实事件形状） */
function ev({ id, text, sender = HUMAN, senderType = 'user', root = 'om_root', thread = 'omt_topic', group = true, atMe = false, type = 'text', content = null, ms = TS_MS }) {
  return {
    sender: { sender_id: { open_id: sender }, sender_type: senderType },
    message: {
      message_id: id,
      chat_id: 'oc_eaae4e2d9fa07208665004e2b84e2a4b',
      chat_type: group ? 'group' : 'p2p',
      message_type: type,
      content: content ?? JSON.stringify({ text }),
      root_id: group ? root : '',
      parent_id: group ? root : '',
      thread_id: group ? thread : '',
      create_time: String(ms),
      mentions: atMe ? [ME] : [],
    },
  }
}

/**
 * 喂一串没 @ 的讨论攒近况，再喂一条唤醒消息。
 * 返回 body、这一回合的块决策（发送 + 原因），以及参与渲染的输入。
 */
async function run(h, events, wake) {
  for (const e of events) await h.ft.handleImMessage(e)
  const before = h.captured.length
  // 唤醒之前先取一次这个会话的块哈希：它决定这一回合哪些块算「变了」
  const sid = 'ses_probe'
  const marks = h.store.promptMarks(sid)
  await h.ft.handleImMessage(wake)
  // 静默返回上一次 body 会造出「看起来对、其实张冠李戴」的样本，直接报错
  if (h.captured.length === before) {
    throw new Error(`场景构造错误：唤醒消息 ${wake.message.message_id} 没产生 prompt（可能被排队或闸门挡住）`)
  }
  const msg = h.msgs.find((m) => m.messageId === wake.message.message_id) || h.msgs.at(-1)
  const doc = h.cfg.getPrompts()
  const rendered = renderBlocks({
    doc,
    facts: { ...(msg.facts || {}), text: msg.text },
    persona: h.cfg.getPersona(),
    groupRules: msg.isGroup ? h.cfg.getGroupRules(msg.chatId) : '',
    marks,
  })
  return { body: h.captured.at(-1).body, msg, rendered, doc }
}

/** 四个场景，覆盖块的每一种发送时机 */
async function scenarios() {
  const out = []

  // A · 群聊话题内，新会话：所有块都发
  {
    const h = makeHarness({ persona: PERSONA, groupRules: GROUP_RULES })
    const { body, msg, rendered, doc } = await run(
      h,
      [
        ev({ id: 'om_1', text: '我倾向方案 A，部署顺序要先改配置', ms: TS_MS - 300_000 }),
        ev({ id: 'om_2', text: '同意，但先确认回滚路径', sender: OTHER_BOT, senderType: 'app', ms: TS_MS - 240_000 }),
        ev({ id: 'om_3', text: '@Lil_P 之前说的结论还作数吗', ms: TS_MS - 180_000 }),
        ev({ id: 'om_4', text: '补一张架构图', type: 'image', content: '{}', ms: TS_MS - 120_000 }),
      ],
      ev({ id: 'om_5', text: '@_user_1 按刚才那个方案继续改', atMe: true }),
    )
    out.push({
      name: 'A · 群聊 / 话题内 / 首条',
      note: '新会话，哈希表是空的：所有 `change` 块各发一次，`every` 块照常。' +
        '这一条同时带了智体的分工（`persona.role`、`persona.instructions`）与这个群的规则（`chat.rules`）。',
      body, msg, rendered, doc,
    })
  }

  // B · 同一话题续聊：只发变了的块
  {
    const h = makeHarness({ persona: PERSONA, groupRules: GROUP_RULES })
    await run(h, [ev({ id: 'om_1', text: '先把配置改了', ms: TS_MS - 200_000 })], ev({ id: 'om_2', text: '@_user_1 开个头', atMe: true, ms: TS_MS - 150_000 }))
    // 上一回合收尾，这条才能接着发
    const run0 = h.bridge.runs.get('ses_probe')
    if (run0) {
      run0.state.status = 'done'
      await h.bridge.flushRun('ses_probe')
    }
    // 中途改一句分工：下一回合只补发这一块，段首一行约定
    h.cfg.getPersona = () => ({ role: '前端审查员', instructions: PERSONA.instructions })
    const { body, msg, rendered, doc } = await run(h, [ev({ id: 'om_3', text: '改完了，下一步看测试', ms: TS_MS - 60_000 })], ev({ id: 'om_4', text: '@_user_1 继续', atMe: true }))
    out.push({
      name: 'B · 群聊 / 话题内 / 续聊（改了一句分工）',
      note: '同一个会话的第二条：没变的块不再发，`<profile>` 里只剩改过的 `persona.role`，' +
        '段首一行「约定」说明其余部分与上一条消息相同。`<context>` 与 `<task>` 每条都带。',
      body, msg, rendered, doc,
    })
  }

  // C · 私聊
  {
    const h = makeHarness({ persona: { role: '', instructions: '' }, groupRules: GROUP_RULES })
    const { body, msg, rendered, doc } = await run(h, [], ev({ id: 'om_p1', text: '看下昨天的改动', group: false }))
    out.push({
      name: 'C · 私聊',
      note: '私聊：没有群名、没有话题近况、没有同伴与群规则（`scope: group` 的块整块不出现），' +
        '来源只剩「飞书·私聊」，协作 id 只有 msg 与 self。',
      body, msg, rendered, doc,
    })
  }

  // D · 同伴发来的消息
  {
    const h = makeHarness({ persona: { role: '', instructions: '' }, groupRules: '' })
    const { body, msg, rendered, doc } = await run(
      h,
      [ev({ id: 'om_1', text: '先看下接口定义', ms: TS_MS - 120_000 })],
      ev({ id: 'om_2', text: '@_user_1 我改完了，你评审一下', sender: OTHER_BOT, senderType: 'app', atMe: true }),
    )
    out.push({
      name: 'D · 同伴发来的消息',
      note: '发送者是同伴：`<task>` 末尾多一行「答复去向」，告诉它最终答复会由桥接发回这个话题。' +
        '人类发来的消息没有这一行。',
      body, msg, rendered, doc,
    })
  }

  return out
}

/** 段落来源：让人知道每一行是哪一块拼出来的 */
function provenance(s) {
  const byId = new Map([...(s.rendered.profile || []), ...(s.rendered.context || []), ...(s.rendered.task || [])].map((b) => [b.id, b.text]))
  const out = []
  for (const name of ['profile', 'context', 'task']) {
    const blocks = s.rendered[name] || []
    if (!blocks.length) {
      out.push([`<${name}>`, '（这一回合没有要发的块，整段不出现）'])
      continue
    }
    out.push([`<${name}>`, blocks.map((b) => byId.get(b.id)).join('\n')])
  }
  return out
}

/**
 * 每块的发送决策：发没发、为什么。
 * 「发了」以正文里真的出现为准——`every` 块渲染为空时同样不进 body。
 */
function decisions(s) {
  const why = new Map(s.rendered.sent.map((x) => [x.id, x.reason]))
  const inBody = new Set([...(s.rendered.profile || []), ...(s.rendered.context || []), ...(s.rendered.task || [])].map((b) => b.id))
  const isGroup = Boolean(s.msg.facts?.isGroup)
  const inScope = (scope) => scope === 'always' || (isGroup ? scope === 'group' : scope === 'private')
  const rows = []
  for (const b of s.doc.blocks || []) {
    if (inBody.has(b.id)) {
      rows.push([b.id, b.section, '是', why.get(b.id) || 'every'])
      continue
    }
    const reason = b.enabled === false
      ? '已关闭'
      : !inScope(b.scope)
        ? `不在这一回合的范围（${b.scope}）`
        : why.has(b.id)
          ? '渲染为空，不发'
          : '没有变化'
    rows.push([b.id, b.section, '否', reason])
  }
  return rows
}

function renderOne(label, list) {
  const chunks = []
  chunks.push(`## ${label}\n`)
  chunks.push(`文案文件：\`./${relative(REPO, BUILTIN_PROMPTS_PATH)}\`\n`)
  for (const s of list) {
    chunks.push(`### ${s.name}\n`)
    chunks.push(`${s.note}\n`)
    chunks.push('**发给模型的 body（原样，未截断）**\n')
    chunks.push('```text')
    chunks.push(s.body)
    chunks.push('```\n')
    chunks.push('| 块 | 段 | 这一回合发了 | 原因 |')
    chunks.push('|---|---|---|---|')
    for (const [id, section, did, reason] of s.decisions) {
      chunks.push(`| \`${id}\` | ${section} | ${did} | ${reason} |`)
    }
    chunks.push('')
    chunks.push('| 段 | 内容 | 字数 |')
    chunks.push('|---|---|---|')
    for (const [k, v] of provenance(s)) {
      // 段落是多行文本，直接塞进表格会撑破表格；反引号也会提前结束 inline code
      const sample = (v.length > 70 ? v.slice(0, 70) + '…' : v)
        .replace(/\n/g, ' ⏎ ')
        .replace(/\|/g, '\\|')
        .replace(/`/g, "'")
      chunks.push(`| \`${k}\` | ${sample ? `\`${sample}\`` : '—'} | ${v.length} |`)
    }
    chunks.push(`| **合计** | body 总字数 | **${s.body.length}** |`)
    chunks.push('')
  }
  return chunks.join('\n')
}

/** 群聊首条 与 续聊 的逐行差异：改一句规则之后模型多收到什么、少收到什么 */
function renderDiff(list) {
  const a = list.find((x) => x.name.startsWith('A'))
  const b = list.find((x) => x.name.startsWith('B'))
  const lines = ['## 首条 与 续聊 的逐行差异\n', '左边（-）是首条 body 里的行，右边（+）是续聊那条。\n']
  for (const s of [a, b]) {
    lines.push(`### ${s.name}\n`)
    lines.push('```diff')
    for (const line of s.body.split('\n')) lines.push(`- ${line}`)
    lines.push('```\n')
  }
  const la = a.body.split('\n')
  const lb = b.body.split('\n')
  lines.push('### 直接对比\n')
  lines.push('```diff')
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] === lb[i]) continue
    if (la[i] !== undefined) lines.push(`- ${la[i]}`)
    if (lb[i] !== undefined) lines.push(`+ ${lb[i]}`)
  }
  lines.push('```\n')
  return lines.join('\n')
}

let harnessDir = ''
const dir = mkdtempSync(join(tmpdir(), 'chorus-probe-prompt-'))
harnessDir = dir
try {
  const list = await scenarios()
  const doc = loadPrompts(BUILTIN_PROMPTS_PATH, null).doc
  for (const s of list) s.decisions = decisions(s)

  const mode = argv.includes('--diff') ? 'diff' : argv.includes('--all') ? 'all' : 'list'
  let out = ''
  if (mode === 'diff') {
    out = renderDiff(list)
  } else if (mode === 'list') {
    out = renderOne('块拼装 · 实测样本', list)
  } else {
    out = [
      '# 发给桥接 Agent 的提示词实测样本',
      '',
      '> 由 `node scripts/probe-prompt.mjs --all --out docs/prompt-samples.md` 生成。',
      '> 走生产拼装链路（真实 `handleImMessage` / `runPrompt` / 块渲染），只 stub 飞书 HTTP 与后端；不连飞书、不发消息。',
      '> 样本里的 id、群名、人名、凭证都是夹具数据；`when` 固定为 2026/11/11 17:30:00 便于对照。',
      `> 默认块文本逐字写在 \`./${relative(REPO, BUILTIN_PROMPTS_PATH)}\` 里，打开即可审阅；本文件是它填好实例数据后的样子。`,
      '> 每块发不发由它自己的 `send` 决定：`every` 每条都发，`change` 只有渲染结果变了才发（按会话记哈希）。',
      '',
      renderOne('一、四个场景的完整 body', list),
      renderDiff(list),
    ].join('\n')
  }

  const outPath = argOf('--out')
  if (outPath) {
    writeFileSync(outPath, out, 'utf8')
    console.log(`已写入 ${outPath}（${out.length} 字，${doc.blocks.length} 块）`)
  } else {
    console.log(out)
  }
} finally {
  for (const store of openStores) store.close()
  rmSync(dir, { recursive: true, force: true })
}
