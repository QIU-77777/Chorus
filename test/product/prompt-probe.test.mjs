import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tempHome } from './helpers.mjs'

test('提示词探针：隔离子进程中完成全部场景并生成布局差异', () => {
  const t = tempHome()
  try {
    const script = fileURLToPath(new URL('../../scripts/probe-prompt.mjs', import.meta.url))
    const output = execFileSync(process.execPath, [script, '--diff'], {
      env: { ...process.env, OCB_HOME: t.dir, HOME: t.dir },
      encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
    })
    assert.ok(output.trim().length > 0)
  } finally { t.cleanup() }
})
