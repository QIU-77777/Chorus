#!/usr/bin/env node
/**
 * 协作分层（提示词硬约束 + skill 长篇经验）的离线测试。不装 harness、不连飞书。
 *   node scripts/test-skill.mjs
 *
 * 三层：
 *   1. skill 文件本身：frontmatter 有 name 与 description、名字与目录一致、
 *      正文覆盖六件必做的事
 *   2. 提示词与 skill 的分工：prompts.json 的块里必须留住的硬约束还在；
 *      细则留在 skill 里；提示词指向 skill 名
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const SKILL_NAME = 'bridge-collaboration'

const REPO = fileURLToPath(new URL('..', import.meta.url))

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

// ---------- 1. skill 文件 ----------

const skillPath = join(REPO, 'skills', SKILL_NAME, 'SKILL.md')
const skill = readFileSync(skillPath, 'utf8')

{
  const fm = skill.match(/^---\n([\s\S]*?)\n---\n/)
  ok(Boolean(fm), 'SKILL.md 以 frontmatter 开头')
  const head = fm ? fm[1] : ''
  ok(/^name:\s*bridge-collaboration\s*$/m.test(head), 'frontmatter 的 name 与目录名一致', head.slice(0, 60))
  const desc = (head.match(/^description:\s*(.+)$/m) || [, ''])[1].trim()
  ok(desc.length > 40, 'description 写清什么时候该用（够长才有用）', `${desc.length} 字`)

  // 六件必做的事，少一件这份手册就不完整
  const musts = [
    ['身份：怎么确认自己是哪个应用', /FEISHU_APP_ID/],
    ['发言：答复由桥接发送', /最终答复[\s\S]*桥接/],
    ['派活：最终答复使用纯文本 @名字', /最终答复[\s\S]*@同伴名/],
    ['@：桥接转换纯文本 mention', /桥接[\s\S]*转换/],
    ['忙时：引导与排队的语义', /排队/],
    ['更早历史：230027 如实说明', /230027/],
  ]
  for (const [label, re] of musts) ok(re.test(skill), `手册覆盖：${label}`)
  ok(!/轮询|poll/i.test(skill), 'skill 里没有轮询要求')
  ok(!/feishu-cli/.test(skill), 'skill 只提 lark-cli，不提 feishu-cli')
  // 命令名只允许留在 230027 那一条权限说明里，不能当成查询教法
  const tmLines = skill.split('\n').filter((l) => l.includes('thread-messages'))
  ok(tmLines.every((l) => /230027/.test(l)), 'thread-messages 只出现在 230027 的权限说明里')
  ok(!/--sort|ByCreateTimeDesc|--start-time/.test(skill), 'skill 里没有 thread-messages 的查询用法')
}

// ---------- 2. 提示词与 skill 的分工 ----------

{
  // prompts.json 坏了就该在这里喊出来，别让后面的断言拿空字符串继续跑
  let prompts = null
  try {
    prompts = JSON.parse(readFileSync(join(REPO, 'prompts.json'), 'utf8'))
  } catch (err) {
    console.log(`❌ prompts.json 解析失败：${err.message}`)
    process.exit(1)
  }
  // 发给模型的团队规则 = 所有 team 块拼起来（分层之后没有 once.rules 了）
  const blocks = (prompts.blocks || []).filter((b) => b.owner === 'team' && b.enabled !== false)
  const rules = blocks.map((b) => (b.lines || []).join('\n')).join('\n')
  ok(blocks.length > 0, 'prompts.json 里有团队规则块', String(blocks.length))

  // 硬约束：不知道就会发错消息，必须无条件送达，不能只放在 skill 里
  const hard = [
    ['派活用最终答复 @名字', /最终答复[\s\S]*@/],
    ['不要用 CLI 给 Bot 派活', /不要[\s\S]*飞书 CLI[\s\S]*发送/],
    ['不要查找 Bot open_id', /不要[\s\S]*open_id/],
    ['230027 时请人贴原文或开权限', /230027[\s\S]*贴原文/],
    ['指向 skill 名', /bridge-collaboration/],
  ]
  for (const [label, re] of hard) ok(re.test(rules), `提示词留住硬约束：${label}`)

  // 反过来：一条消息只发一次，答复由桥接送，都不该让模型自己轮询
  ok(!/轮询|poll|thread-messages|ByCreateTimeDesc|sleep 60/i.test(rules), '提示词里没有轮询要求')
  ok(rules.length < 1600, '提示词保持精简（细则在 skill 里）', `${rules.length} 字`)

  // 提示词只提当前实际使用的 lark-cli，不教模型用 CLI 给 Bot 派活或发言
  ok(!/feishu-cli/.test(rules), '提示词不再提 feishu-cli')
  ok(!/lark-cli[^\n]*(messages-send|messages-reply|msg (send|reply))/.test(rules), '提示词没有教模型用 CLI 给 Bot 派活或发言')

  // 提示词的 description 要能被「正忙」「派活」两个场景命中
  const fmDesc = (skill.match(/^---\n([\s\S]*?)\n---\n/) || [, ''])[1]
  ok(/正忙/.test(fmDesc) && /派活/.test(fmDesc), 'description 含「正忙」与「派活」触发词')
}

console.log()
if (fail) {
  console.log(`❌ 有失败：${pass} 通过 / ${fail} 失败`)
  process.exit(1)
} else {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
}
