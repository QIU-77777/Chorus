import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tempHome } from './helpers.mjs'

const script = fileURLToPath(new URL('../../scripts/probe-prompt.mjs', import.meta.url))

function probe(t, args) {
  return execFileSync(process.execPath, [script, ...args], {
    env: { ...process.env, CHORUS_HOME: t.dir, HOME: t.dir },
    encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  })
}

test('提示词探针：隔离子进程中完成全部场景并生成块决策与布局差异', () => {
  const t = tempHome()
  try {
    const output = probe(t, ['--diff'])
    assert.ok(output.trim().length > 0)
    assert.match(output, /逐行差异/)
    assert.match(output, /约定/)

    const list = probe(t, [])
    // 四个场景各给出一次实际 body 与逐块决策
    for (const name of ['群聊 / 话题内 / 首条', '续聊', '私聊', '同伴发来的消息']) assert.ok(list.includes(name), name)
    for (const reason of ['every', 'new', 'changed', '没有变化', '不在这一回合的范围']) assert.ok(list.includes(reason), reason)
    // body 来自生产链路：三段标签、真实块文本、没有未替换的占位符
    assert.match(list, /<profile>[\s\S]*<context>[\s\S]*<task>/)
    assert.match(list, /\*\*指令优先级\*\*/)
    assert.doesNotMatch(list, /\{\{/)
  } finally { t.cleanup() }
})
