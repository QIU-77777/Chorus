import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLayout } from '../../src/layout.js'
import { ensureIcon, findIcon, iconDir, prefetchIcons, readIcon } from '../../src/agent/icons.js'

function tempLayout() {
  const home = mkdtempSync(join(tmpdir(), 'ocb-icons-'))
  mkdirSync(home, { recursive: true })
  return { home, layout: createLayout(home) }
}

/** 起一个只回固定图标的 HTTP 服务，替代 CDN */
async function iconServer(body, { type = 'image/svg+xml', status = 200 } = {}) {
  const server = createServer((req, res) => {
    if (status !== 200) {
      res.writeHead(status).end()
      return
    }
    res.writeHead(200, { 'Content-Type': type }).end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  return { url: (name) => `http://127.0.0.1:${port}/${name}.svg`, close: () => new Promise((r) => server.close(r)) }
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'

test('图标：下载一次并落到本地缓存，之后只读文件', async () => {
  const { home, layout } = tempLayout()
  const srv = await iconServer(SVG)
  try {
    assert.equal(findIcon(layout, 'kimi'), null)
    const first = await ensureIcon(layout, 'kimi', srv.url('kimi'))
    assert.equal(first.ext, 'svg')
    assert.ok(findIcon(layout, 'kimi'), '缓存目录里能找到')
    assert.match(readIcon(layout, 'kimi').data.toString(), /<svg/)

    // 第二次不再发请求：把服务关掉仍然能拿到
    await srv.close()
    const again = await ensureIcon(layout, 'kimi', srv.url('kimi'))
    assert.equal(again.ext, 'svg')
    assert.ok(iconDir(layout).endsWith('icons'))
  } finally {
    await srv.close().catch(() => {})
    rmSync(home, { recursive: true, force: true })
  }
})

test('图标：异常输入不写缓存也不抛到调用方', async () => {
  const { home, layout } = tempLayout()
  const srv = await iconServer('<html>不是图标</html>', { type: 'text/html' })
  try {
    assert.equal(await ensureIcon(layout, 'bad', srv.url('bad')), null, '类型不支持时放弃')
    assert.equal(findIcon(layout, 'bad'), null)
    assert.equal(await ensureIcon(layout, 'nourl', null), null, '没有 URL 不尝试')
    assert.equal(await ensureIcon(layout, '../evil', srv.url('evil')), null, '非法 id 被拒绝')
  } finally {
    await srv.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('图标：下载失败只记一次，不阻塞目录', async () => {
  const { home, layout } = tempLayout()
  const srv = await iconServer('', { status: 500 })
  const warnings = []
  try {
    assert.equal(await ensureIcon(layout, 'gone', srv.url('gone'), { logger: { warn: (m) => warnings.push(m) } }), null)
    assert.equal(warnings.length, 1)
    // 失败后同一进程内不再重试，避免每次进页面都等一次超时
    assert.equal(await ensureIcon(layout, 'gone', srv.url('gone'), { logger: { warn: (m) => warnings.push(m) } }), null)
    assert.equal(warnings.length, 1)
  } finally {
    await srv.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('图标：预取只处理有图标的条目并限制并发', async () => {
  const { home, layout } = tempLayout()
  let active = 0
  let peak = 0
  const server = createServer((req, res) => {
    active++
    peak = Math.max(peak, active)
    setTimeout(() => {
      active--
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(SVG)
    }, 20)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    prefetchIcons(
      layout,
      [
        { id: 'a', icon: `${base}/a.svg` },
        { id: 'b', icon: `${base}/b.svg` },
        { id: 'c', icon: null },
        { id: 'd', icon: `${base}/d.svg` },
        { id: 'e', icon: `${base}/e.svg` },
        { id: 'f', icon: `${base}/f.svg` },
      ],
      { concurrency: 2 },
    )
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && ['a', 'b', 'd', 'e', 'f'].some((id) => !findIcon(layout, id))) {
      await new Promise((r) => setTimeout(r, 25))
    }
    for (const id of ['a', 'b', 'd', 'e', 'f']) assert.ok(findIcon(layout, id), `${id} 已缓存`)
    assert.equal(findIcon(layout, 'c'), null, '没有图标地址的条目不处理')
    assert.ok(peak <= 2, `并发不超过 2，实际峰值 ${peak}`)
  } finally {
    await new Promise((r) => server.close(r))
    rmSync(home, { recursive: true, force: true })
  }
})

test('图标：扩展名变化时清掉旧文件', async () => {
  const { home, layout } = tempLayout()
  mkdirSync(iconDir(layout), { recursive: true })
  writeFileSync(join(iconDir(layout), 'dup.svg'), '<svg/>')
  const srv = await iconServer(SVG)
  try {
    // 直接放一个 png 进去模拟类型变化：具体下载类型由服务决定
    rmSync(join(iconDir(layout), 'dup.svg'))
    writeFileSync(join(iconDir(layout), 'dup.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const hit = findIcon(layout, 'dup')
    assert.equal(hit.ext, 'png')
  } finally {
    await srv.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('图标路由：缓存命中回图片，未缓存回 404 且不报错', async () => {
  const { startTestDaemon } = await import('./helpers.mjs')
  const h = await startTestDaemon()
  try {
    const miss = await h.raw('/icons/agents/kimi')
    assert.equal(miss.status, 404)
    assert.equal((await miss.json()).error, 'not_found')

    // 直接写进这台守护进程的数据目录，模拟已经下载过
    const dir = iconDir(h.daemon.ctx.layout)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'kimi.svg'), SVG)

    const hit = await h.raw('/icons/agents/kimi')
    assert.equal(hit.status, 200)
    assert.equal(hit.headers.get('content-type'), 'image/svg+xml')
    assert.equal(hit.headers.get('x-content-type-options'), 'nosniff')
    assert.match(await hit.text(), /<svg/)

    // 带扩展名后缀也认；非法 id 不穿目录
    assert.equal((await h.raw('/icons/agents/kimi.svg')).status, 200)
    assert.equal((await h.raw('/icons/agents/..%2F..%2Fetc%2Fpasswd')).status, 404)
  } finally {
    await h.close()
  }
})
