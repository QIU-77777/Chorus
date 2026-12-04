/** 契约「错误码与页面状态」表与前端 core/status.js 的判断逐行一致，并覆盖契约里的归类规则 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STATUS_BY_CODE, deriveStatus, botStatus } from '../../admin/public/core/status.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const contract = readFileSync(join(ROOT, 'docs', 'product', 'contract.md'), 'utf8')
const STATE_KEY = { 需登录: 'needsLogin', 需配置: 'needsConfig', 出错: 'error' }

function tableFromContract() {
  const block = contract.split('<!-- STATUS-CODES:BEGIN -->')[1]?.split('<!-- STATUS-CODES:END -->')[0]
  assert.ok(block, '契约里缺少 STATUS-CODES 表')
  const rows = {}
  for (const line of block.split('\n')) {
    const m = /^\| `([a-z_]+)` \| [^|]+ \| (需登录|需配置|出错) \| ([^|]+) \|$/.exec(line.trim())
    if (m) rows[m[1]] = [STATE_KEY[m[2]], m[3].trim() === '—' ? null : m[3].trim()]
  }
  return rows
}

test('错误码对照表：契约与 status.js 逐行一致', () => {
  const doc = tableFromContract()
  assert.ok(Object.keys(doc).length >= 20)
  assert.deepEqual(doc, { ...STATUS_BY_CODE })
})

test('契约里登记的成员状态错误码都在表里（来自后端源码的启动失败码）', () => {
  for (const code of ['secret_missing', 'agent_not_installed', 'agent_unmapped', 'bot_identity_unknown', 'start_failed', 'agent_start_failed', 'auth_required', 'mcp_env_missing', 'env_not_found']) {
    assert.ok(code in STATUS_BY_CODE, code)
  }
})

const member = (over = {}) => ({ id: 'm', feishu: {}, agent: { registryId: 'claude-acp' }, ...over })

test('deriveStatus：按表归类，表外的码与缺失的码都是「出错」', () => {
  const err = (code) => deriveStatus(member(), { state: 'error', error: { code, message: 'x' } })
  assert.equal(err('secret_missing').key, 'needsConfig')
  assert.equal(err('secret_missing').fix, 'account')
  assert.equal(err('agent_unmapped').fix, 'profile')
  assert.equal(err('mcp_env_missing').key, 'needsConfig')
  assert.equal(err('mcp_env_missing').fix, 'profile')
  assert.equal(err('env_not_found').key, 'needsConfig')
  assert.equal(err('env_not_found').fix, 'environment')
  assert.equal(err('auth_required').key, 'needsLogin')
  assert.equal(err('start_failed').key, 'error')
  assert.equal(err('some_future_code').key, 'error')
  assert.equal(deriveStatus(member(), { state: 'error', error: null }).key, 'error')
})

test('deriveStatus：过渡态、运行中的飞书连接、已停止的附加规则', () => {
  assert.equal(deriveStatus(member(), { state: 'starting' }).key, 'starting')
  assert.equal(deriveStatus(member(), { state: 'stopping' }).key, 'stopping')
  assert.equal(deriveStatus(member(), { state: 'running', feishu: { connected: true, state: 'connected' } }).key, 'running')
  assert.equal(deriveStatus(member({ feishu: null, channels: { admin: true, feishu: false } }), { state: 'running', feishu: { connected: false, state: 'error', error: { code: 'ws_error' } } }).key, 'running', 'feishu:null 不映射为需配置或出错')
  assert.equal(deriveStatus(member({ feishu: null, channels: { admin: true, feishu: false } }), { state: 'running', feishu: null }).key, 'running')
  assert.equal(deriveStatus(member(), { state: 'running', feishu: { connected: false, state: 'connecting' } }).key, 'starting')
  const f = deriveStatus(member(), { state: 'running', feishu: { connected: false, state: 'error', error: { code: 'bot_identity_unknown', message: 'x' } } })
  assert.equal(f.key, 'needsConfig')
  assert.equal(deriveStatus(member(), { state: 'running', feishu: { connected: false, state: 'error', error: { code: 'ws_error', message: 'x' } } }).key, 'error')
  assert.equal(deriveStatus(member({ agent: { registryId: 'unmapped' } }), { state: 'stopped' }).key, 'needsConfig')
  assert.equal(deriveStatus(member({ agent: { registryId: 'unmapped' } }), { state: 'stopped' }).fix, 'profile')
  assert.equal(deriveStatus(member(), { state: 'stopped' }, { state: 'needs_login' }).key, 'needsLogin')
  assert.equal(deriveStatus(member(), { state: 'stopped' }, { state: 'ready' }).key, 'stopped')
})

test('botStatus：运行中再按运行态细分为工作中、空闲、等待处理', () => {
  const run = { state: 'running', feishu: { connected: true, state: 'connected' } }
  assert.equal(botStatus(member(), run).key, 'idle')
  assert.equal(botStatus(member(), { ...run, activeRuns: 2 }).key, 'working')
  assert.equal(botStatus(member({ activeRuns: 1 }), null).key, 'stopped', '没有状态时按已停止，不看计数')
  assert.equal(botStatus(member({ activeRuns: 1, status: run }), undefined).key, 'working', 'MemberView 上的计数也算')
  assert.equal(botStatus(member(), { ...run, activeRuns: 1, pendingApprovals: 1 }).key, 'pending', '有待批准时优先显示等待处理')
  // 运行中以外的状态不受计数影响
  assert.equal(botStatus(member(), { state: 'stopped', activeRuns: 3 }).key, 'stopped')
  assert.equal(botStatus(member(), { state: 'error', error: { code: 'secret_missing' }, pendingApprovals: 1 }).key, 'needsConfig')
  assert.equal(botStatus(member(), { state: 'starting' }).key, 'starting')
})
