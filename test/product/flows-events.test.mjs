import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { FlowManager } from '../../src/daemon/flows.js'
import { EventBus } from '../../src/daemon/events.js'
import { memorySecrets, startTestDaemon, tempHome } from './helpers.mjs'

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)) }
  throw new Error('等待超时')
}

test('flow：创建→更新→完成，终态不可再变；事件按顺序发出', async () => {
  const events = new EventBus()
  const seen = []
  events.emit = ((orig) => (t, d) => { seen.push([t, d.flow?.state, d.flow?.step]); return orig.call(events, t, d) })(events.emit)
  const fm = new FlowManager({ events, secrets: memorySecrets() })
  const f = fm.start({ kind: 'demo', owner: 'T0', run: async (h) => { h.update({ state: 'running', step: 'a', data: { n: 1 } }); await new Promise((r) => setTimeout(r, 20)); h.update({ data: { m: 2 } }); h.succeed({ ok: 1 }) } })
  assert.equal(f.state, 'pending')
  assert.match(f.id, /^fl[0-9a-f]{18}$/)
  const done = await until(() => { const g = fm.get(f.id); return g.state === 'done' && g })
  assert.deepEqual(done.data, { n: 1, m: 2 })
  assert.deepEqual(done.result, { ok: 1 })
  assert.match(done.createdAt, /^\d{4}-\d\d-\d\dT/)
  assert.deepEqual(seen.map((s) => s[1]), ['pending', 'running', 'running', 'done'])
  await fm.dispose()
})

test('flow：run 抛错 → failed 并带错误码；取消 → cancelled 且 signal 触发；暂存密钥被清理', async () => {
  const secrets = memorySecrets()
  const fm = new FlowManager({ secrets })
  const bad = fm.start({ kind: 'demo', owner: 'T0', run: async (h) => { await h.storeSecret('k', 'v'); const e = new Error('坏了'); e.code = 'boom'; throw e } })
  const failed = await until(() => { const g = fm.get(bad.id); return g.state === 'failed' && g })
  assert.deepEqual(failed.error, { code: 'boom', message: '坏了' })
  await until(() => secrets.map.size === 0)

  let aborted = false
  const slow = fm.start({ kind: 'demo', owner: 'T0', run: (h) => new Promise((res) => { h.signal.addEventListener('abort', () => { aborted = true; res() }); h.update({ state: 'awaiting_user', step: 'wait' }) }) })
  await until(() => fm.get(slow.id).state === 'awaiting_user')
  assert.equal(fm.cancel(slow.id).state, 'cancelled')
  assert.equal(aborted, true)
  assert.throws(() => fm.get('fl_none'), (e) => e.code === 'flow_not_found')
  await fm.dispose()
})

test('flow：recheck 与 input 委托给流程；过户（adoptSecrets）把暂存密钥移到成员作用域', async () => {
  const secrets = memorySecrets()
  const fm = new FlowManager({ secrets })
  let rechecks = 0
  let input = null
  let ref
  const f = fm.start({
    kind: 'demo', owner: 'T0',
    run: async (h) => { ref = await h.storeSecret('feishu.appSecret', 'S'); h.update({ state: 'awaiting_user', step: 'perm' }); await new Promise((r) => h.signal.addEventListener('abort', r)) },
    onRecheck: async (h) => { rechecks++; h.update({ data: { rechecked: rechecks } }) },
    onInput: async (h, body) => { input = body; h.succeed({ ref }) },
  })
  await until(() => ref)
  assert.equal((await fm.recheck(f.id)).data.rechecked, 1)
  const adopted = await fm.adoptSecrets({ feishu: { appSecretRef: ref }, other: 'secret://m1/x' }, 'm1')
  assert.equal(adopted.feishu.appSecretRef, 'secret://m1/feishu.appSecret')
  assert.equal(adopted.other, 'secret://m1/x', '非暂存引用原样保留')
  assert.equal(await secrets.get('secret://m1/feishu.appSecret'), 'S')
  assert.equal(await secrets.get(ref), null)
  await assert.rejects(() => fm.adoptSecrets({ a: ref }, 'm1'), (e) => e.code === 'secret_ref_expired')
  assert.equal((await fm.input(f.id, { pick: 1 })).state, 'done')
  assert.deepEqual(input, { pick: 1 })
  await assert.rejects(() => fm.input(f.id, {}), (e) => e.code === 'flow_finished')
  await fm.dispose()
})

test('flow：暂存的手填密钥过期后被清扫', async () => {
  const secrets = memorySecrets()
  let now = 1_000_000
  const fm = new FlowManager({ secrets, now: () => now })
  const { ref } = await fm.stage('k', 'v')
  now += 31 * 60_000
  await fm.sweep()
  assert.equal(await secrets.get(ref), null)
  await assert.rejects(() => fm.adoptSecrets({ a: ref }, 'm1'), (e) => {
    assert.equal(e.code, 'secret_ref_expired')
    assert.match(e.message, /已过期/)
    return true
  })
})

test('flow：手填暂存密钥跨优雅停机与重启恢复，仍可过户给成员', async () => {
  const t = tempHome()
  try {
    const layout = { flowSecretsJson: join(t.dir, 'secrets.json') }
    const secrets = memorySecrets()
    let now = 1_000_000
    const fm1 = new FlowManager({ secrets, layout, now: () => now })
    const { ref } = await fm1.stage('feishu.appSecret', 'fs-secret')
    await fm1.dispose()
    assert.equal(await secrets.get(ref), 'fs-secret', '优雅停机不应删除暂存密钥')

    now += 60_000
    const fm2 = new FlowManager({ secrets, layout, now: () => now })
    await fm2.sweepOrphans()
    const adopted = await fm2.adoptSecrets({ feishu: { appSecretRef: ref } }, 'm1')
    assert.equal(adopted.feishu.appSecretRef, 'secret://m1/feishu.appSecret')
    assert.equal(await secrets.get('secret://m1/feishu.appSecret'), 'fs-secret')
    assert.equal(await secrets.get(ref), null)
    await fm2.dispose()
  } finally {
    t.cleanup()
  }
})

test('flow：重启恢复保留未过期暂存密钥，同时清理过期项与旧版日志里的 flow 密钥', async () => {
  const t = tempHome()
  try {
    const journal = join(t.dir, 'secrets.json')
    const secrets = memorySecrets()
    const staged = 'secret://_flow-sabc123/github.privateKey'
    const oldFlow = 'secret://_flow-fl000001/feishu.appSecret'
    await secrets.set(staged, 'pem')
    await secrets.set(oldFlow, 'old-flow-secret')
    // 模拟旧版（v1）日志：没有 staged 过期时间，flow 作用域密钥不能在重启后恢复
    const legacy = { version: 1, refs: [staged, oldFlow] }
    const now = 5_000_000
    const fm = new FlowManager({ secrets, layout: { flowSecretsJson: journal }, now: () => now })
    writeFileSync(journal, JSON.stringify(legacy))
    await fm.sweepOrphans()
    assert.equal(await secrets.get(oldFlow), null, 'flow 作用域密钥重启后应清理')
    assert.equal(await secrets.get(staged), 'pem', '未过期的旧版暂存密钥应恢复')
    const adopted = await fm.adoptSecrets({ github: { app: { privateKeyRef: staged } } }, 'm1')
    assert.equal(adopted.github.app.privateKeyRef, 'secret://m1/github.privateKey')

    // v2 日志：过期暂存密钥不再恢复
    const { ref: expRef } = await fm.stage('github.pat', 'tok')
    await fm.dispose()
    const later = new FlowManager({ secrets, layout: { flowSecretsJson: journal }, now: () => now + 31 * 60_000 })
    await later.sweepOrphans()
    assert.equal(await secrets.get(expRef), null, '已过期暂存密钥应清理')
    assert.equal(secrets.map.has(expRef), false)
    await later.dispose()
  } finally {
    t.cleanup()
  }
})

test('flow：adoptSecrets 预校验全部引用，部分过期时不消耗已有效的密钥并说明具体字段', async () => {
  const secrets = memorySecrets()
  const fm = new FlowManager({ secrets })
  const good = await fm.stage('feishu.appSecret', 'fs')
  const missing = 'secret://_flow-sffffffffffff/github.privateKey'
  await assert.rejects(
    () => fm.adoptSecrets({ feishu: { appSecretRef: good.ref }, github: { app: { privateKeyRef: missing } } }, 'm1'),
    (e) => {
      assert.equal(e.code, 'secret_ref_expired')
      assert.equal(e.extra.field, 'github.app.privateKeyRef')
      assert.match(e.message, /GitHub App 私钥/)
      return true
    },
  )
  assert.equal(await secrets.get(good.ref), 'fs', '失败时不应提前删除有效暂存密钥')
  assert.equal(secrets.map.has('secret://m1/feishu.appSecret'), false)
  await fm.dispose()
})

test('SSE：/api/events 发送 hello 与事件，支持 topics 过滤与 Last-Event-ID 回放', async () => {
  const h = await startTestDaemon()
  try {
    const cookie = await h.login()
    const ctrl = new AbortController()
    const res = await fetch(h.url('/api/events?topics=member'), { headers: { cookie }, signal: ctrl.signal })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    const read = async (needle) => {
      const end = Date.now() + 2000
      while (!buf.includes(needle)) {
        if (Date.now() > end) throw new Error(`没等到 ${needle}，已收到：${buf}`)
        const { value } = await reader.read()
        buf += dec.decode(value)
      }
    }
    await read('event: hello')
    h.daemon.ctx.events.emit('flow.updated', { flow: { id: 'x' } })
    h.daemon.ctx.events.emit('member.status', { id: 'a', status: { state: 'running' } })
    await read('event: member.status')
    assert.ok(!buf.includes('flow.updated'), '被 topics 过滤')
    assert.match(buf, /data: \{"id":"a"/)
    ctrl.abort()

    // 回放：带 Last-Event-ID 重连能收到缺失的事件
    const first = h.daemon.ctx.events.emit('member.status', { id: 'b' })
    h.daemon.ctx.events.emit('member.status', { id: 'c' })
    const ctrl2 = new AbortController()
    const res2 = await fetch(h.url('/api/events'), { headers: { cookie, 'last-event-id': String(first.id) }, signal: ctrl2.signal })
    const r2 = res2.body.getReader()
    let b2 = ''
    while (!b2.includes('"id":"c"')) { const { value } = await r2.read(); b2 += dec.decode(value) }
    assert.ok(!b2.includes('"id":"b"'))
    ctrl2.abort()
  } finally { await h.close() }
})

test('SSE 未登录返回 401', async () => {
  const h = await startTestDaemon()
  try { assert.equal((await h.raw('/api/events')).status, 401) } finally { await h.close() }
})

test('POST /api/flows/:id 系列：不存在返回 404 flow_not_found', async () => {
  const h = await startTestDaemon()
  try {
    assert.equal((await h.api('GET', '/api/flows/fl_x')).json.error, 'flow_not_found')
    assert.equal((await h.api('DELETE', '/api/flows/fl_x')).status, 404)
    assert.equal((await h.api('POST', '/api/flows/fl_x/recheck', {})).status, 404)
  } finally { await h.close() }
})

test('其他任务注入的模块路由优先于 501 占位', async () => {
  const h = await startTestDaemon({
    modules: { agent: () => ({ routes: { 'GET /api/agents': async () => ({ agents: [] }) }, async start() {}, async stop() {} }) },
  })
  try {
    assert.deepEqual((await h.api('GET', '/api/agents')).json, { agents: [] })
    const other = await h.api('POST', '/api/agents/scan', {})
    assert.equal(other.status, 501)
    assert.equal(other.json.owner, 'T1')
  } finally { await h.close() }
})
