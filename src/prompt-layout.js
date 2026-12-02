/**
 * 三段 XML 的拼装与中和。提示词的内容全在 prompts.json 的块里（见 src/prompt-blocks.js），
 * 这里只做两件事：
 *   1. 把 `{profile, context, task}` 拼成 `<profile>…</profile>\n<context>…</context>\n<task>…</task>`；
 *      profile 没有内容时整段不出现。
 *   2. 中和正文与变量里与三段同名的标签，防止消息内容顶开结构。
 *
 * 为什么只中和、不做整体 HTML 转义：规则与正文里本来就有 `<at user_id="...">`、
 * `<om_xxx>` 这类**字面命令模板**，全量 &lt; 转义会把命令写花。只把形如
 * `</task>` / `<context>` 的成对标记换成全角尖括号，正文仍可读，但闭合不了段。
 */
const TAG_RE = /<\s*(\/?)\s*(profile|context|task)\s*>/gi

export function neutralizeTags(value) {
  return String(value ?? '').replace(TAG_RE, (m) => m.replace(/</g, '＜').replace(/>/g, '＞'))
}

/**
 * `<profile>` 这一回合只含变化块时，段首的那行约定。
 *
 * 哈希判定只发变化过的块，模型因此会看到「缺了几块」的 profile。这行约定说明
 * 缺块的含义：没出现的部分与上一条消息里的一样。逐块加「以下内容已更新」只
 * 会重复三遍同一句话，没有额外信息。
 */
export const PROFILE_PARTIAL_NOTE = '**约定**：这是本回合变化的部分，没有出现的部分与之前相同。'

const SECTION_NAMES = ['profile', 'context', 'task']

/**
 * @param {{profile?:Array<{id:string,text:string}>, context?:Array<{id:string,text:string}>,
 *   task?:Array<{id:string,text:string}>, partial?:boolean}} o
 * @returns {string} 真正发给模型的 body
 */
export function composeBody({ profile = [], context = [], task = [], partial = false } = {}) {
  const blocks = { profile, context, task }
  const parts = []
  for (const name of SECTION_NAMES) {
    let lines = (blocks[name] || []).map((b) => neutralizeTags(b?.text)).filter((s) => s.trim())
    if (!lines.length) continue
    if (name === 'profile' && partial) lines = [PROFILE_PARTIAL_NOTE, ...lines]
    parts.push([`<${name}>`, ...lines, `</${name}>`].join('\n'))
  }
  return parts.join('\n')
}
