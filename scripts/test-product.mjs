#!/usr/bin/env node
/**
 * 跑 test/product 下的测试：node scripts/test-product.mjs [文件名前缀]
 *
 * 为什么不用 `node --test "test/product/*.test.mjs"`：引号让 shell 不展开通配符，
 * 而 Node 20 的 --test 不支持 glob，会报 Could not find …*.test.mjs；反过来写成
 * `node --test test/product`（目录）在 Node 22 及以上又被当成路径而不是目录，
 * 报 MODULE_NOT_FOUND。两代 Node 的行为没有交集，所以在脚本里自己列文件，
 * 再交给同版本的 node --test —— Node 20 与 22+、bash 与 pwsh 上都是同一份结果。
 */
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = 'test/product'
const prefix = process.argv[2] || ''

const files = readdirSync(join(REPO, DIR))
  .filter((f) => f.endsWith('.test.mjs') && f.startsWith(prefix))
  .sort()
  .map((f) => join(DIR, f))

if (!files.length) {
  console.error(`没有匹配的测试文件：${DIR}/${prefix}*.test.mjs`)
  process.exit(1)
}

const r = spawnSync(process.execPath, ['--test', ...files], { cwd: REPO, stdio: 'inherit' })
process.exit(r.status ?? 1)
