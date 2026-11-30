import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ROUTES, OWNER_MODULE, compileRoute, matchRoute } from '../../src/daemon/routes.js'
import { startTestDaemon } from './helpers.mjs'

/** 已有真实实现的任务：它们的端点不再是 501 占位，由各自的测试覆盖 */
const IMPLEMENTED_OWNERS = new Set(['T1', 'T2', 'T3', 'T5'])

const contract = readFileSync(new URL('../../docs/product/contract.md', import.meta.url), 'utf8')
const table = contract.split('<!-- ENDPOINTS:BEGIN -->')[1].split('<!-- ENDPOINTS:END -->')[0]
const rows = [...table.matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \| (T\d) \| (\w+) \|/gm)].map((m) => ({ method: m[1], path: m[2], owner: m[3], auth: m[4] }))

test('契约端点表与 ROUTES 逐行一致', () => {
  const fromCode = ROUTES.map((r) => `${r.method} ${r.path} ${r.owner} ${r.auth}`)
  const fromDoc = rows.map((r) => `${r.method} ${r.path} ${r.owner} ${r.auth}`)
  assert.deepEqual(fromDoc, fromCode)
  assert.ok(rows.length >= 50)
})

test('路由键唯一，owner 都有对应模块', () => {
  assert.equal(new Set(ROUTES.map((r) => r.key)).size, ROUTES.length)
  for (const r of ROUTES) assert.ok(r.owner === 'T0' || OWNER_MODULE[r.owner], r.key)
})

test('每个非 T0 模块的占位 routes 覆盖契约里它负责的全部端点，且没有多余键', async () => {
  const h = await startTestDaemon()
  try {
    for (const [owner, key] of Object.entries(OWNER_MODULE)) {
      const expected = ROUTES.filter((r) => r.owner === owner).map((r) => r.key).sort()
      assert.deepEqual(Object.keys(h.daemon.ctx.modules[key].routes).sort(), expected, owner)
    }
  } finally { await h.close() }
})

/** 负责任务已经交付真实实现的端点不再是 501 占位；任务合入后在这里登记 */

test('占位端点返回 501 not_implemented 并带 owner；T0 端点不是 501', async () => {
  const h = await startTestDaemon()
  try {
    for (const r of ROUTES) {
      const path = r.path.replace(/:([A-Za-z]+)/g, (_, n) => (n === 'id' ? 'someone' : n === 'flowId' ? 'flx' : 'x'))
      if (r.owner === 'T0' || IMPLEMENTED_OWNERS.has(r.owner) || r.auth !== 'session') continue
      const res = await h.api(r.method, path, r.method === 'GET' || r.method === 'DELETE' ? undefined : {})
      assert.equal(res.status, 501, r.key)
      assert.deepEqual(res.json, { error: 'not_implemented', message: res.json.message, owner: r.owner }, r.key)
    }
    // public / state 路由的占位：无需 Cookie 也走到 501，而不是 401
    for (const r of ROUTES.filter((x) => x.auth === 'state' && !IMPLEMENTED_OWNERS.has(x.owner))) {
      const res = await h.raw(r.path)
      assert.equal(res.status, 501, r.key)
      assert.equal((await res.json()).owner, r.owner)
    }
  } finally { await h.close() }
})

test('所有 session 端点未登录返回 401（含 501 占位）', async () => {
  const h = await startTestDaemon()
  try {
    for (const r of ROUTES.filter((x) => x.auth === 'session')) {
      const path = r.path.replace(/:[A-Za-z]+/g, 'x')
      const res = await h.raw(path, { method: r.method, headers: r.method === 'GET' ? {} : { 'content-type': 'application/json' }, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : '{}' })
      assert.equal(res.status, 401, r.key)
      await res.arrayBuffer()
    }
  } finally { await h.close() }
})

test('路由匹配：路径参数解码、方法不匹配 405、未知路径 404', async () => {
  const compiled = ROUTES.map(compileRoute)
  const m = matchRoute(compiled, 'GET', '/api/members/a/sessions/chat%3Aoc_1/messages')
  assert.deepEqual(m.params, { id: 'a', key: 'chat:oc_1' })
  assert.deepEqual(matchRoute(compiled, 'PUT', '/api/members'), { methodNotAllowed: true })
  assert.equal(matchRoute(compiled, 'GET', '/nope'), null)
  const h = await startTestDaemon()
  try {
    assert.equal((await h.api('PUT', '/api/members', {})).status, 405)
    assert.equal((await h.api('GET', '/api/nope')).status, 404)
  } finally { await h.close() }
})
