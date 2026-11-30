/**
 * T6：文档里的文件引用与链接都指向真实存在的文件。
 * docs/archive/ 下是产品化之前的历史文档，开头有「归档说明」，文中的已删除文件名只作历史记录，
 * 因此只检查它的 Markdown 链接与归档说明，不检查正文里的路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const withoutFences = (s) => s.replace(/```[\s\S]*?```/g, '')

const current = ['README.md', ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)]
const archived = readdirSync(join(ROOT, 'docs', 'archive')).filter((f) => f.endsWith('.md')).map((f) => `docs/archive/${f}`)

function links(file) {
  const out = []
  for (const m of withoutFences(read(file)).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    if (!/^[a-z]+:/i.test(m[1])) out.push(m[1])
  }
  return out
}

test('Markdown 链接都能找到目标文件（含归档文档）', () => {
  const bad = []
  for (const f of [...current, ...archived]) {
    for (const l of links(f)) {
      if (!existsSync(normalize(join(ROOT, dirname(f), l)))) bad.push(`${f} → ${l}`)
    }
  }
  assert.deepEqual(bad, [])
})

test('当前文档里写出的仓库内路径都存在', () => {
  const re = /(?<![\w./<>-])((?:src|scripts|admin|bin|docs|test|install|\.github)\/[A-Za-z0-9_./-]+\.(?:json|m?js|md|sh|ps1|html|css|png|jpe?g|ya?ml)(?![\w]))/g
  const bad = []
  for (const f of current) {
    for (const m of read(f).matchAll(re)) if (!existsSync(join(ROOT, m[1]))) bad.push(`${f} → ${m[1]}`)
  }
  assert.deepEqual([...new Set(bad)], [])
})

test('README 不再出现已删除的后端与旧管理后台', () => {
  const text = read('README.md')
  for (const banned of [/opencode serve/, /\bOAR\b/, /pi 后端/, /backend\.type/, /up\.sh/, /admin\/server/, /本地管理后台/]) assert.ok(!banned.test(text), String(banned))
})

test('归档文档开头都有「归档说明」', () => {
  for (const f of archived) assert.match(read(f).split('\n').slice(0, 6).join('\n'), /归档说明/, f)
})
