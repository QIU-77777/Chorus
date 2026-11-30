/** Workspace 抽象的边界：handler 不认识任何协作空间私有概念（契约 §6.3） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const src = readFileSync(join(ROOT, 'src', 'handler.js'), 'utf8')
/** 去掉注释：注释里允许解释历史原因，代码里不允许出现私有概念 */
const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/.*$/gm, '$1')

test('handler 代码里没有飞书私有词，也不 import cards.js', () => {
  for (const word of [/open_id/i, /openId/, /feishu/i, /飞书/, /lark/i, /"tag"\s*:\s*"/, /tag:\s*'(button|div|markdown)'/, /schema:\s*'2\.0'/]) {
    assert.doesNotMatch(code, word, `handler.js 出现 ${word}`)
  }
  assert.doesNotMatch(src, /from '\.\/cards\.js'/)
  assert.doesNotMatch(src, /from '\.\/feishu/)
})

test('handler 不做放行判定：没有 allowlist / isAllowed / userId / chatType', () => {
  for (const word of [/allowlist/, /isAllowed/, /\buserId\b/, /chatType/, /\.listen\b/]) assert.doesNotMatch(code, word, `handler.js 出现 ${word}`)
})
