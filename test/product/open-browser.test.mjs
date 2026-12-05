import test from 'node:test'
import assert from 'node:assert/strict'
import { main } from '../../bin/chorus.js'
import { startTestDaemon } from './helpers.mjs'

test('chorus start/open 在守护进程已运行时通过 Platform.openBrowser 打开带令牌的链接（注入 mock，不真实打开浏览器）', async () => {
  const h = await startTestDaemon()
  try {
    const opened = []
    const platform = { ...h.daemon.ctx.platform, chorusHome: () => h.daemon.ctx.layout.home, openBrowser: async (u) => { opened.push(u) } }
    const lines = []
    const code = await main(['open'], { platform, out: (l) => lines.push(l) })
    assert.equal(code, 0)
    assert.equal(opened.length, 1)
    const r = await fetch(opened[0], { redirect: 'manual' })
    assert.equal(r.status, 302, '链接里的令牌可换取会话')
    // 打开浏览器失败时退回打印链接
    const platform2 = { ...platform, openBrowser: async () => { throw new Error('no display') } }
    const out2 = []
    assert.equal(await main(['open'], { platform: platform2, out: (l) => out2.push(l) }), 0)
    assert.match(out2.join('\n'), /无法自动打开浏览器.*no display[\s\S]*auth\/exchange/)
  } finally { await h.close() }
})
