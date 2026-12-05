import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rawCopy } from '../../admin/public/copy.zh.js'
import { deriveStatus } from '../../admin/public/core/status.js'
import { thoughtLabel } from '../../admin/public/core/util.js'

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'admin', 'public')
const BANNED = /实例|后端|OAR|运行时|智体|backend|runtime/i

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

test('协作页删除 Bot 开关与黑名单文案', () => {
  for (const key of ['botsEnabled', 'botsEnabledHint', 'listTitle', 'listNote', 'extEmpty', 'unknownBot']) {
    assert.equal(rawCopy.collab[key], undefined, key)
  }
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

test('思考强度选项只显示档位，不显示 Thinking 前缀', () => {
  assert.equal(thoughtLabel({ id: 'high', name: 'thinking: high' }), 'high')
  assert.equal(thoughtLabel({ id: 'high', name: 'Thinking High' }), 'high')
  assert.equal(thoughtLabel({ id: 'off', name: 'Thinking Off' }), 'off')
  assert.equal(thoughtLabel('Thinking: medium'), 'medium')
  assert.equal(thoughtLabel({ id: 'low' }), 'low')
})

test('档案页面不包含版本历史相关控件与接口', () => {
  const source = readFileSync(join(PUBLIC, 'components', 'bot-profile.js'), 'utf8')
  const apiSource = readFileSync(join(PUBLIC, 'core', 'api.js'), 'utf8')
  assert.doesNotMatch(source, /profile-version|profile-history|profile-compare|profile-rollback|profileVersion|rollbackProfile/)
  assert.doesNotMatch(apiSource, /profileVersion|rollbackProfile|profile\/versions|profile\/rollback/)
})

test('Bot 运行状态映射为页面状态', () => {
  const m = { feishu: {} }
  const st = (state, error, feishu) => ({ state, error, feishu })
  assert.equal(deriveStatus(m, st('running', null, { connected: true, state: 'connected' })).key, 'running')
  assert.equal(deriveStatus({ channels: { admin: true, feishu: false }, feishu: null }, st('running', null, { connected: false, state: 'error', error: { code: 'ws_error' } })).key, 'running', '没有飞书连接时忽略飞书连接错误')
  assert.equal(deriveStatus({ channels: { admin: true, feishu: true }, feishu: {} }, st('running', null, { connected: false, state: 'error', error: { code: 'ws_error' } })).key, 'error')
  assert.equal(deriveStatus(m, st('running', null, { connected: false, state: 'connecting' })).key, 'starting')
  assert.equal(deriveStatus(m, st('running', null, { connected: false, state: 'error', error: { message: 'x' } })).key, 'error')
  assert.equal(deriveStatus(m, st('stopped')).key, 'stopped')
  assert.equal(deriveStatus(m, st('stopped'), { state: 'needs_login' }).key, 'needsLogin', '已停止且智能体未登录')
  assert.equal(deriveStatus(m, st('error', { code: 'auth_required' })).key, 'needsLogin')
  assert.equal(deriveStatus(m, st('error', { code: 'secret_missing' })).key, 'needsConfig')
  assert.equal(deriveStatus(m, st('error', { code: 'github_error' })).key, 'needsConfig')
  assert.equal(deriveStatus(m, st('error', { code: 'github_unauthorized' })).key, 'error', '表里没有的码按「出错」')
  assert.equal(deriveStatus(m, st('error', { code: 'not_implemented' })).key, 'error')
  assert.equal(deriveStatus(m, st('starting')).key, 'starting')
})
