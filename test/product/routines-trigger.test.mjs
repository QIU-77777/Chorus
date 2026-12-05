import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoutineManager } from '../../src/routines.js'
import { memorySecrets, startTestDaemon } from './helpers.mjs'

const member = { id: 'alice', feishu: { ownerOpenId: 'ou_owner', access: { mode: 'owner' } } }
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'routine-trigger-'))
  const secrets = memorySecrets()
  const calls = []
  const runs = []
  const manager = new RoutineManager({ layout: { memberRoutinesJson: () => join(dir, 'routines.json') }, secrets, getMember: () => member, members: () => [member], liveOf: () => ({ bridge: { routineRun: async (r, t) => { calls.push(t); return 'delivered' } } }), runsOf: () => ({ list: () => ({ runs }), append: (r) => runs.push(r), get: () => null }) })
  return { dir, secrets, calls, manager }
}
const raw = { id: 'audit', name: '审计', enabled: true, schedule: { cron: '0 21 * * *', tz: 'Asia/Shanghai' }, instruction: '检查 {{input}}', delivery: { kind: 'dm' } }

test('令牌生成、轮换、认证与重复触发', async () => {
  const ctx = setup()
  try {
    await ctx.manager.save('alice', raw)
    const first = await ctx.manager.rotateToken('alice', 'audit')
    assert.equal(Buffer.from(first.token, 'base64url').length, 24)
    assert.equal(ctx.manager.get('alice', 'audit').token, undefined)
    assert.equal((await ctx.manager.authenticate(`Bearer ${first.token}`)).routine.id, 'audit')
    await assert.rejects(() => ctx.manager.authenticate('Bearer wrong'), (e) => e.code === 'routine_trigger_unauthorized')
    await ctx.manager.trigger('alice', 'audit', { type: 'trigger', input: '昨天' })
    await assert.rejects(() => ctx.manager.trigger('alice', 'audit', { type: 'trigger' }), (e) => e.code === 'routine_rate_limited')
    assert.equal(ctx.calls[0].input, '昨天')
    const second = await ctx.manager.rotateToken('alice', 'audit')
    await assert.rejects(() => ctx.manager.authenticate(`Bearer ${first.token}`), (e) => e.code === 'routine_trigger_unauthorized')
    assert.equal((await ctx.manager.authenticate(`Bearer ${second.token}`)).routine.id, 'audit')
    await ctx.manager.remove('alice', 'audit')
    assert.equal(await ctx.secrets.get(second.tokenRef), null)
  } finally { rmSync(ctx.dir, { recursive: true, force: true }) }
})

test('daemon 例行任务 CRUD、令牌认证与现有认证回归', async () => {
  const h = await startTestDaemon()
  try {
    h.daemon.ctx.members.create({ name: 'Alice', feishu: { appId: 'cli_routine', appSecretRef: 'secret://alice/feishu.appSecret', ownerOpenId: 'ou_owner' } })
    let r = await h.api('POST', '/api/members/alice/routines', { ...raw, enabled: false })
    assert.equal(r.status, 200)
    assert.equal(r.json.id, 'audit')
    r = await h.api('GET', '/api/members/alice/routines')
    assert.equal(r.json.routines.length, 1)
    r = await h.api('PATCH', '/api/members/alice/routines/missing', { name: '不存在' })
    assert.equal(r.status, 404)
    assert.equal(r.json.error, 'routine_not_found')
    r = await h.api('POST', '/api/members/alice/routines/audit/token', {})
    assert.equal(r.status, 200)
    const token = r.json.token
    r = await h.raw('/api/routines/trigger', { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: JSON.stringify({ routineId: 'audit' }) })
    assert.equal(r.status, 401)
    assert.equal((await r.json()).error, 'routine_trigger_unauthorized')
    r = await h.raw('/api/routines/trigger', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ routineId: 'audit', input: 'x' }) })
    assert.equal(r.status, 409)
    assert.equal((await r.json()).error, 'routine_disabled')
    assert.equal((await h.raw('/healthz')).status, 200)
    assert.equal((await h.raw('/api/session')).status, 401)
    assert.equal((await h.raw('/github/callback?code=x&state=invalid')).status, 400)
    assert.equal((await h.api('DELETE', '/api/members/alice/routines/audit')).status, 200)
  } finally { await h.close() }
})

test('未启用任务不能触发', async () => {
  const ctx = setup()
  try {
    await ctx.manager.save('alice', { ...raw, enabled: false })
    await assert.rejects(() => ctx.manager.trigger('alice', 'audit'), (e) => e.code === 'routine_disabled')
  } finally { rmSync(ctx.dir, { recursive: true, force: true }) }
})
