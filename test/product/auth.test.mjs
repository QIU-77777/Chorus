import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { existsSync, readdirSync } from 'node:fs'
import { startTestDaemon } from './helpers.mjs'
import { BRAND } from '../../src/brand.js'

test('无令牌/无 Cookie 访问 API 返回 401，/healthz 公开', async () => {
  const h = await startTestDaemon()
  try {
    const r = await h.raw('/api/members')
    assert.equal(r.status, 401)
    assert.equal((await r.json()).error, 'unauthorized')
    const hz = await h.raw('/healthz')
    assert.equal(hz.status, 200)
    assert.equal((await hz.json()).name, BRAND.npmName)
  } finally { await h.close() }
})

test('未登录页面可通过本机接口获取新的完整登录链接', async () => {
  const h = await startTestDaemon()
  try {
    const r = await h.raw('/auth/request', { method: 'POST' })
    assert.equal(r.status, 200)
    const body = await r.json()
    const url = new URL(body.url)
    assert.equal(url.origin, h.daemon.origin)
    assert.equal(url.pathname, '/auth/exchange')
    assert.match(url.searchParams.get('token'), /^[A-Za-z0-9_-]{32,128}$/)
    const exchange = await fetch(url, { redirect: 'manual' })
    assert.equal(exchange.status, 302)
    assert.match(exchange.headers.get('set-cookie'), new RegExp(`^${BRAND.cookieName}=`))
  } finally { await h.close() }
})

test('错误令牌与格式不合法的令牌返回 403，且不下发 Cookie', async () => {
  const h = await startTestDaemon()
  try {
    for (const t of ['', 'abc', 'x'.repeat(43), '../../etc/passwd']) {
      const r = await h.raw(`/auth/exchange?token=${encodeURIComponent(t)}`)
      assert.equal(r.status, 403, t)
      assert.equal(r.headers.get('set-cookie'), null)
    }
  } finally { await h.close() }
})

test('令牌一次性：第二次使用返回 403；成功换取得到 HttpOnly + SameSite=Strict Cookie', async () => {
  const h = await startTestDaemon()
  try {
    const url = h.daemon.loginUrl()
    const ok = await fetch(url, { redirect: 'manual' })
    assert.equal(ok.status, 302)
    assert.equal(ok.headers.get('location'), '/')
    const cookie = ok.headers.get('set-cookie')
    assert.match(cookie, new RegExp(`^${BRAND.cookieName}=`))
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
    const again = await fetch(url, { redirect: 'manual' })
    assert.equal(again.status, 403)
  } finally { await h.close() }
})

test('令牌过期后不可换取', async () => {
  const h = await startTestDaemon()
  try {
    const { mintPendingToken } = await import('../../src/daemon/auth.js')
    const { token } = mintPendingToken(h.daemon.ctx.layout, { now: Date.now() - 20 * 60_000 })
    const r = await h.raw(`/auth/exchange?token=${token}`)
    assert.equal(r.status, 403)
  } finally { await h.close() }
})

test('next 参数只允许站内相对路径', async () => {
  const h = await startTestDaemon()
  try {
    const url = h.daemon.loginUrl() + '&next=' + encodeURIComponent('//evil.example')
    const r = await fetch(url, { redirect: 'manual' })
    assert.equal(r.headers.get('location'), '/')
    const url2 = h.daemon.loginUrl() + '&next=' + encodeURIComponent('/members/a')
    assert.equal((await fetch(url2, { redirect: 'manual' })).headers.get('location'), '/members/a')
  } finally { await h.close() }
})

test('Cookie 会话：带 Cookie 可访问，登出后失效，伪造 Cookie 无效', async () => {
  const h = await startTestDaemon()
  try {
    assert.equal((await h.api('GET', '/api/session')).status, 200)
    const forged = await fetch(h.url('/api/session'), { headers: { cookie: `${BRAND.cookieName}=forged` } })
    assert.equal(forged.status, 401)
    assert.equal((await h.api('POST', '/api/auth/logout', {})).status, 200)
    assert.equal((await h.api('GET', '/api/session')).status, 401)
  } finally { await h.close() }
})

test('会话持久化：磁盘上只存哈希，重启守护进程后会话仍有效', async () => {
  const h = await startTestDaemon()
  try {
    const { readFileSync } = await import('node:fs')
    const raw = readFileSync(h.daemon.ctx.layout.sessionsJson, 'utf8')
    const sid = (await h.login()).split('=')[1]
    assert.ok(!readFileSync(h.daemon.ctx.layout.sessionsJson, 'utf8').includes(sid))
    assert.ok(raw.length > 0)
    const { AuthManager } = await import('../../src/daemon/auth.js')
    const again = new AuthManager({ layout: h.daemon.ctx.layout })
    assert.ok(again.verifySession(sid))
  } finally { await h.close() }
})

test('Host 头不是 127.0.0.1/localhost 时拒绝（防 DNS rebinding）', async () => {
  const h = await startTestDaemon()
  try {
    const r = await new Promise((resolve) => {
      const s = net.connect(h.daemon.port, '127.0.0.1', () => s.write('GET /healthz HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n'))
      let d = ''
      s.on('data', (c) => (d += c))
      s.on('close', () => resolve(d))
    })
    assert.match(r, /^HTTP\/1.1 403/)
  } finally { await h.close() }
})

test('跨站 Origin 的写请求被拒绝', async () => {
  const h = await startTestDaemon()
  try {
    const cookie = await h.login()
    for (const path of ['/api/auth/logout', '/auth/request']) {
      const r = await fetch(h.url(path), { method: 'POST', headers: { cookie, origin: 'http://evil.example' } })
      assert.equal(r.status, 403, path)
    }
  } finally { await h.close() }
})

test('只监听 127.0.0.1', async () => {
  const h = await startTestDaemon()
  try {
    const addr = h.daemon.ctx.modules && h.daemon.port
    assert.ok(addr > 0)
    // 通过 server.address() 校验绑定地址
    const { createDaemonServer } = await import('../../src/daemon/server.js')
    const probe = createDaemonServer(h.daemon.ctx)
    await probe.listen(0)
    assert.equal(probe.server.address().address, '127.0.0.1')
    await probe.close()
  } finally { await h.close() }
})

test('daemon.json 写入端口与 pid，停止后删除；令牌目录不留明文', async () => {
  const h = await startTestDaemon()
  const layout = h.daemon.ctx.layout
  const { readFileSync } = await import('node:fs')
  const dj = JSON.parse(readFileSync(layout.daemonJson, 'utf8'))
  assert.equal(dj.port, h.daemon.port)
  assert.equal(dj.pid, process.pid)
  const url = h.daemon.loginUrl()
  const token = new URL(url).searchParams.get('token')
  for (const f of readdirSync(layout.pendingTokensDir)) assert.ok(!f.includes(token))
  await h.close()
  assert.equal(existsSync(layout.daemonJson), false)
})
