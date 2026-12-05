/**
 * 提示词块：默认块文档的读取、校验、合并，以及「本回合发哪几块」的选择。
 *
 * 分层与时机见 docs/product/prompts.md：
 *   - 内置默认在仓库根的 prompts.json；
 *   - 用户覆盖在 `<CHORUS_HOME>/prompts.json`，按 id 覆盖，`enabled:false` 关闭，新 id 追加；
 *   - `send: 'every'` 每条都发（不算哈希），`send: 'change'` 只有渲染结果变了才发。
 *
 * 本模块不写盘、不联网、不认识飞书：喂进来事实，返回要发的三段文字。
 * 发给模型的句子只来自 `doc.phrases` 与事实值，这里不写任何一句提示词。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { render } from './template.js'

/** 随包发布的内置文档 */
export const BUILTIN_PROMPTS_PATH = fileURLToPath(new URL('../prompts.json', import.meta.url))
export const DOC_VERSION = 2
/**
 * 点分 id：team.priority、system.source。
 *
 * 首段（命名空间）必须小写；末段允许驼峰，因为随包发布的 id 要与需求文档 §7
 * 逐字一致（`system.replyNote`），用户照文档改配置文件时不该因为大小写被拒。
 */
export const BLOCK_ID_RE = /^[a-z0-9]+(\.[a-zA-Z0-9]+)+$/
export const OWNERS = ['team', 'persona', 'chat', 'system']
export const SENDS = ['every', 'change']
export const SCOPES = ['always', 'group', 'private']
export const SECTIONS = ['profile', 'context', 'task']

const VAR_RE = /\{\{(\w+)\}\}/g
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonEmptyLines = (v) => Array.isArray(v) && v.length > 0 && v.every((l) => typeof l === 'string' && l.trim())

/**
 * 校验一份完整的块文档。返回 `{ok, errors}`：错误文本带位置，用户改坏 prompts.json 时
 * 能一眼看到是哪一块的哪个字段。
 */
export function validateDoc(doc) {
  const errors = []
  if (!isObj(doc)) return { ok: false, errors: ['文档必须是 JSON 对象'] }
  if (doc.version !== DOC_VERSION) errors.push(`version 必须是 ${DOC_VERSION}`)
  if (!Array.isArray(doc.blocks)) {
    errors.push('blocks 必须是数组')
    return { ok: false, errors }
  }
  const seen = new Set()
  doc.blocks.forEach((b, i) => {
    const at = `blocks[${i}]`
    if (!isObj(b)) {
      errors.push(`${at} 必须是对象`)
      return
    }
    if (typeof b.id !== 'string' || !BLOCK_ID_RE.test(b.id)) errors.push(`${at}.id 不合法：${JSON.stringify(b.id)}`)
    else if (seen.has(b.id)) errors.push(`${at}.id 与前面的块重复：${b.id}`)
    else seen.add(b.id)
    if (b.title !== undefined && typeof b.title !== 'string') errors.push(`${at}.title 必须是字符串`)
    if (!OWNERS.includes(b.owner)) errors.push(`${at}.owner 只能是 ${OWNERS.join(' / ')}`)
    if (!SENDS.includes(b.send)) errors.push(`${at}.send 只能是 ${SENDS.join(' / ')}`)
    if (!SCOPES.includes(b.scope)) errors.push(`${at}.scope 只能是 ${SCOPES.join(' / ')}`)
    if (!SECTIONS.includes(b.section)) errors.push(`${at}.section 只能是 ${SECTIONS.join(' / ')}`)
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') errors.push(`${at}.enabled 必须是布尔值`)
    if (!nonEmptyLines(b.lines)) errors.push(`${at}.lines 必须是非空字符串数组`)
  })
  if (doc.phrases !== undefined && !isObj(doc.phrases)) errors.push('phrases 必须是对象')
  return { ok: errors.length === 0, errors }
}

/**
 * 规范化用户覆盖里的一块。只接受用户真会写的几项；结构不合法的整块忽略，
 * 由调用方收集 warning——用户文件写错不该让整个提示词失效。
 *
 * @param {object} block
 * @param {boolean} isNew 这个 id 在默认文档里不存在
 * @returns {{block?:object, warning?:string}}
 */
function normalizeOverride(block, isNew) {
  if (!isObj(block)) return { warning: '覆盖里有一项不是对象，已忽略' }
  if (typeof block.id !== 'string' || !BLOCK_ID_RE.test(block.id)) {
    return { warning: `覆盖里有非法 id（${JSON.stringify(block.id)}），已忽略` }
  }
  const id = block.id
  const out = { id }
  if (block.title !== undefined) {
    if (typeof block.title !== 'string' || !block.title.trim()) return { warning: `块 ${id} 的 title 不合法，已忽略` }
    out.title = block.title.trim()
  }
  for (const [field, allowed] of [['owner', OWNERS], ['send', SENDS], ['scope', SCOPES], ['section', SECTIONS]]) {
    if (block[field] === undefined) continue
    if (!allowed.includes(block[field])) return { warning: `块 ${id} 的 ${field} 取值非法，已忽略` }
    out[field] = block[field]
  }
  if (block.enabled !== undefined) {
    if (typeof block.enabled !== 'boolean') return { warning: `块 ${id} 的 enabled 必须是布尔值，已忽略` }
    out.enabled = block.enabled
  }
  if (block.lines !== undefined) {
    if (!nonEmptyLines(block.lines)) return { warning: `块 ${id} 的 lines 必须是非空字符串数组，已忽略` }
    out.lines = [...block.lines]
  }
  if (isNew) {
    if (!out.lines) return { warning: `新增块 ${id} 缺少 lines，已忽略` }
    out.title ??= id
    out.owner ??= 'team'
    out.send ??= 'change'
    out.scope ??= 'always'
    out.section ??= 'profile'
    out.enabled ??= true
  }
  return { block: out }
}

/**
 * 合并内置默认与用户覆盖：按 id 覆盖，`enabled:false` 关闭，新 id 追加末尾。
 * 覆盖文件本身不可用时（版本不对、blocks 不是数组）整份忽略并给 warning。
 *
 * @returns {{doc:{version:number, blocks:object[], phrases:object}, warnings:string[]}}
 */
export function mergeDocs(builtin, override) {
  const warnings = []
  const base = Array.isArray(builtin?.blocks) ? builtin.blocks : []
  const blocks = base.map((b) => ({ ...b, lines: Array.isArray(b?.lines) ? [...b.lines] : [] }))
  const phrases = isObj(builtin?.phrases) ? builtin.phrases : {}

  const empty = () => ({ doc: { version: DOC_VERSION, blocks, phrases }, warnings })
  if (override === null || override === undefined) return empty()
  if (!isObj(override)) {
    warnings.push('用户覆盖文件不是 JSON 对象，已忽略')
    return empty()
  }
  if (override.version !== undefined && override.version !== DOC_VERSION) {
    warnings.push(`用户覆盖文件的 version 不是 ${DOC_VERSION}，已忽略`)
    return empty()
  }
  if (override.blocks === undefined) return empty()
  if (!Array.isArray(override.blocks)) {
    warnings.push('用户覆盖文件的 blocks 不是数组，已忽略')
    return empty()
  }

  const indexOf = new Map(blocks.map((b, i) => [b.id, i]))
  for (const raw of override.blocks) {
    const { block, warning } = normalizeOverride(raw, !indexOf.has(raw?.id))
    if (warning) {
      warnings.push(warning)
      continue
    }
    const at = indexOf.get(block.id)
    if (at === undefined) {
      indexOf.set(block.id, blocks.length)
      blocks.push(block)
    } else {
      blocks[at] = { ...blocks[at], ...block }
    }
  }
  return empty()
}

/**
 * 读内置默认与用户覆盖并合并。按两份文件的 mtime 缓存：每条消息都要取一次文档，
 * 每次重读重解析是白烧 IO；文件没变就复用上次的结果对象。
 *
 * @param {string} [builtinPath]
 * @param {string|null} [overridePath]
 * @returns {{doc:object, warnings:string[]}}
 */
export function loadPrompts(builtinPath = BUILTIN_PROMPTS_PATH, overridePath = null) {
  const sig = (p) => {
    if (!p) return '-'
    try {
      const st = statSync(p)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return 'missing'
    }
  }
  const key = `${sig(builtinPath)}|${sig(overridePath)}`
  const slot = overridePath || builtinPath
  const hit = promptCache.get(slot)
  if (hit && hit.key === key) return hit.result

  const warnings = []
  let builtin = { version: DOC_VERSION, blocks: [], phrases: {} }
  try {
    builtin = JSON.parse(readFileSync(builtinPath, 'utf8'))
  } catch (err) {
    warnings.push(`内置提示词读取失败：${err.message}`)
  }
  let override = null
  if (overridePath && existsSync(overridePath)) {
    try {
      override = JSON.parse(readFileSync(overridePath, 'utf8'))
    } catch (err) {
      warnings.push(`用户覆盖文件解析失败：${err.message}（本轮全用内置）`)
    }
  }
  const merged = mergeDocs(builtin, override)
  const result = { doc: merged.doc, warnings: [...warnings, ...merged.warnings] }
  promptCache.set(slot, { key, result })
  return result
}

/** 进程内的文档缓存：键是覆盖文件路径，值是它对应的整份合并结果 */
const promptCache = new Map()

/** 不带用户覆盖的内置文档（手工构造 Bridge 时兜底） */
export function builtinDoc() {
  return loadPrompts(BUILTIN_PROMPTS_PATH, null).doc
}

/**
 * 算出块文本里可用的变量值。全部来自 `doc.phrases` 与事实，代码不替模型写句子。
 *
 * @param {{doc:object, facts:object, persona?:{role?:string, instructions?:string}, groupRules?:string}} o
 */
export function composeVars({ doc, facts = {}, persona = {}, groupRules = '' } = {}) {
  const phrases = isObj(doc?.phrases) ? doc.phrases : {}
  const isGroup = Boolean(facts.isGroup)
  // 只有 ACP 一条路径：pi 与 acp 共用 bot 一句；opencode 那句留着给直连 serve 的部署
  const identityKey = facts.appKind === 'opencode' ? 'opencode' : 'bot'
  const identityTpl = phrases.identity?.[identityKey] || ''
  const identity = facts.who ? render(identityTpl, { who: facts.who, app: facts.app || '' }) : ''
  const sourceTpl = (isGroup ? phrases.source?.group : phrases.source?.private) || ''
  const source = render(sourceTpl, { where: facts.where || '', scope: facts.scope || '' })
  const idsKey = !isGroup ? 'private' : facts.inThread ? 'thread' : 'main'
  const idsTpl = phrases.ids?.[idsKey] || ''
  const ids = render(idsTpl, facts)
  // 接手方式：句子留在 prompts.json 的 phrases 里，这里只决定这一回合发不发
  const handoff = facts.handoff ? render(typeof phrases.handoff === 'string' ? phrases.handoff : '', facts) : ''
  return {
    identity,
    peers: facts.peers || '',
    source,
    ids,
    role: persona?.role || '',
    instructions: persona?.instructions || '',
    groupRules: groupRules || '',
    who: facts.who || '',
    app: facts.app || '',
    chat: facts.chat || '',
    thread: facts.thread || '',
    root: facts.root || '',
    msg: facts.msg || '',
    self: facts.self || '',
    where: facts.where || '',
    scope: facts.scope || '',
    sender: facts.sender || '',
    senderType: facts.senderType || '',
    when: facts.when || '',
    text: facts.text || '',
    lines: facts.topicLines || '',
    n: facts.topicCount ? String(facts.topicCount) : '',
    peerOnly: facts.peerOnly || '',
    handoff,
  }
}

/** 一条模板行：引用的任一变量取到空值，整行不出现；否则填值返回 */
function renderLine(tpl, vars) {
  const keys = [...String(tpl).matchAll(VAR_RE)].map((m) => m[1])
  if (keys.some((k) => vars[k] === '' || vars[k] === undefined || vars[k] === null)) return ''
  return render(tpl, vars)
}

function inScope(scope, facts) {
  if (scope === 'always') return true
  return Boolean(facts.isGroup) ? scope === 'group' : scope === 'private'
}

/**
 * 选出本回合要发的块，按 section 分三段返回。
 *
 * - `send: 'every'` 每次都发，不进哈希表；
 * - `send: 'change'` 对渲染结果算 SHA-256，与 `marks` 里记的值不同才发，
 *   理由是 `new`（没有记录）或 `changed`；
 * - 渲染为空的块不出现，但记下空串的哈希，免得下一回合又「变化」一次。
 *
 * @param {{doc:object, facts:object, persona?:object, groupRules?:string, marks?:object}} o
 * @returns {{profile:Array<{id:string,text:string}>, context:Array<{id:string,text:string}>, task:Array<{id:string,text:string}>,
 *   marks:Object<string,string>, sent:Array<{id:string,reason:'every'|'new'|'changed'}>, partial:boolean}}
 */
export function renderBlocks({ doc, facts = {}, persona = {}, groupRules = '', marks = {} } = {}) {
  const vars = composeVars({ doc, facts, persona, groupRules })
  const sections = { profile: [], context: [], task: [] }
  const nextMarks = {}
  const sent = []
  /** 渲染出内容、且落在 profile 的块；用来判断这一回合的 profile 是不是「只有变化的部分」 */
  const profileTotal = []

  for (const block of doc?.blocks || []) {
    if (!isObj(block) || block.enabled === false) continue
    if (!inScope(block.scope, facts)) continue
    const section = sections[block.section]
    if (!section) continue
    const text = (Array.isArray(block.lines) ? block.lines : []).map((l) => renderLine(l, vars)).filter(Boolean).join('\n')
    if (block.send === 'every') {
      sent.push({ id: block.id, reason: 'every' })
      if (text) section.push({ id: block.id, text })
      continue
    }
    if (block.section === 'profile' && text) profileTotal.push(block.id)
    const hash = sha256(text)
    nextMarks[block.id] = hash
    if (marks && marks[block.id] === hash) continue
    sent.push({ id: block.id, reason: marks && block.id in marks ? 'changed' : 'new' })
    if (text) section.push({ id: block.id, text })
  }

  const sentProfile = sections.profile.map((b) => b.id)
  return { ...sections, marks: nextMarks, sent, partial: sentProfile.length < profileTotal.length }
}
