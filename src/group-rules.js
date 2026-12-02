/**
 * 群规则：一个智体在某个群里的共同约束，用户手写的一段纯文本。
 *
 * 存在 `members/<id>/group-rules.json`：`{version:1, rules:{<chat_id>:{text, updatedAt}}}`。
 * 按智体 + 群分文件，与 prompts.json（团队规则）、member.json（个性规则）一起构成三层。
 *
 * 每条消息都要读一次，所以按 mtime 缓存：文件没变就不重新解析。文件损坏当作空表，
 * 不能因为用户手改坏一个 JSON 就让这个智体发不出消息。
 */
import { readFileSync, statSync } from 'node:fs'
import { atomicWriteJson } from './platform/common.js'

export const GROUP_RULE_MAX_CHARS = 4000
const VERSION = 1

/** path -> {mtimeMs, size, rules} */
const cache = new Map()

/** @returns {Record<string,string>} */
function readTable(path) {
  let st
  try {
    st = statSync(path)
  } catch {
    cache.delete(path)
    return {}
  }
  const hit = cache.get(path)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.rules

  let rules = {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    for (const [chatId, v] of Object.entries(raw?.rules || {})) {
      if (chatId && typeof v?.text === 'string' && v.text.trim()) rules[chatId] = v.text
    }
  } catch {
    // 损坏当空表：下一条消息照常发送，只是没有群规则
    rules = {}
  }
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, rules })
  return rules
}

/** 某个群在这个智体眼里的规则；没有就是空串 */
export function readGroupRule(layout, memberId, chatId) {
  if (!memberId || !chatId) return ''
  return readTable(layout.memberGroupRules(memberId))[chatId] || ''
}

/** 全部群规则 `{ [chatId]: text }`，接口与渲染用 */
export function listGroupRules(layout, memberId) {
  return { ...readTable(layout.memberGroupRules(memberId)) }
}

/**
 * 写一个群的规则；空字符串表示删除该群规则。
 * @returns {Record<string,string>} 写完之后的全表
 */
export function writeGroupRule(layout, memberId, chatId, text) {
  if (typeof text !== 'string') throw new Error('群规则必须是文本')
  if (!memberId || !chatId) throw new Error('群规则需要智体与群')
  const clean = text.trim()
  if (clean.length > GROUP_RULE_MAX_CHARS) throw new Error(`群规则最长 ${GROUP_RULE_MAX_CHARS} 个字`)
  const path = layout.memberGroupRules(memberId)
  const next = { ...readTable(path) }
  if (clean) next[chatId] = clean
  else delete next[chatId]

  const rules = {}
  for (const [id, value] of Object.entries(next)) rules[id] = { text: value, updatedAt: new Date().toISOString() }
  atomicWriteJson(path, { version: VERSION, rules })
  // 写完把缓存丢掉，下一次读以新文件的 mtime 重新解析
  cache.delete(path)
  return next
}
