import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rawCopy } from '../../admin/public/copy.zh.js'

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'admin', 'public')
const BANNED = /实例|后端|OAR|运行时|backend|runtime/i

function leaves(o, path = '', out = []) {
  for (const [k, v] of Object.entries(o)) typeof v === 'object' ? leaves(v, `${path}${k}.`, out) : out.push([`${path}${k}`, v])
  return out
}
function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) { if (f !== 'vendor') walk(p, out) } else if (/\.(js|html)$/.test(f)) out.push(p)
  }
  return out
}

test('文案文件不含旧术语', () => {
  for (const [k, v] of leaves(rawCopy)) assert.doesNotMatch(v, BANNED, `${k}: ${v}`)
})

test('代码里引用的文案键都已定义', () => {
  const missing = []
  for (const file of walk(PUBLIC)) {
    if (file.endsWith('copy.zh.js')) continue
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/\bt\.([a-zA-Z]+)\.([a-zA-Z]+)(?:\.([a-zA-Z]+))?/g)) {
      const [, a, b, c] = m
      let node = rawCopy[a]?.[b]
      if (node === undefined) missing.push(`${a}.${b}`)
      else if (c && typeof node === 'object' && node[c] === undefined) missing.push(`${a}.${b}.${c}`)
    }
  }
  assert.deepEqual([...new Set(missing)], [])
})

test('页面源码没有残留旧术语（页面文字与注释之外的标识符除外）', () => {
  const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
  assert.doesNotMatch(html, BANNED)
})
