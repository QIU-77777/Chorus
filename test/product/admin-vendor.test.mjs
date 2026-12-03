/**
 * 管理页界面框架的本地 vendor 产物（Preact + hooks + htm）。
 *
 * 页面是零构建的：浏览器直接加载 admin/public 下的 .js，index.html 的 CSP 只有
 * default-src 'self'（没有 unsafe-eval，也没有 CDN）。所以这三个文件必须满足：
 *  - 存在于 admin/public/vendor/，是纯 ESM，首行就能看到 export；
 *  - 全文不含 eval( 与 new Function，否则会在浏览器里被 CSP 拦掉；
 *  - 合计体积有上限，避免把多份未压缩构建塞进包；
 *  - hooks 的裸说明符 from"preact" 必须已经被改写成相对路径（浏览器没有 import map
 *    就解析不了裸说明符，而内联 import map 会被 default-src 'self' 拦掉）。
 *
 * 产物由 npm run ui:vendor 从 node_modules 复制，见 scripts/vendor-ui.mjs。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PUBLIC = join(ROOT, 'admin', 'public')
const VENDOR = join(PUBLIC, 'vendor')
const MAX_BYTES = 24 * 1024

const FILES = {
  preact: join(VENDOR, 'preact.module.mjs'),
  hooks: join(VENDOR, 'preact-hooks.module.mjs'),
  htm: join(VENDOR, 'htm.module.mjs'),
}
const read = (p) => readFileSync(p, 'utf8')

/** vendor 之外的页面脚本：同样不许出现 eval / new Function */
function pageScripts(dir = PUBLIC, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) {
      if (f !== 'vendor') pageScripts(p, out)
    } else if (f.endsWith('.js')) out.push(p)
  }
  return out
}

test('三个 vendor 文件都在，且是纯 ESM（首行含 export）', () => {
  for (const [name, file] of Object.entries(FILES)) {
    assert.ok(existsSync(file), `缺少 ${name}：${file}`)
    const first = read(file).split('\n')[0]
    assert.match(first, /\bexport\b/, `${name} 不是 ESM 模块`)
  }
})

test('vendor 与页面脚本都不含 eval( 与 new Function（CSP 没有 unsafe-eval）', () => {
  for (const file of [...Object.values(FILES), ...pageScripts()]) {
    const src = read(file)
    assert.ok(!src.includes('eval('), `${file} 含 eval(`)
    assert.ok(!src.includes('new Function'), `${file} 含 new Function`)
  }
})

test('三个 vendor 文件合计不超过 24 KB', () => {
  const total = Object.values(FILES).reduce((n, f) => n + statSync(f).size, 0)
  assert.ok(total <= MAX_BYTES, `vendor 合计 ${total} 字节，超过 ${MAX_BYTES}`)
})

test('hooks 的裸说明符已改写为相对路径', () => {
  const src = read(FILES.hooks)
  assert.ok(!/from\s*["']preact["']/.test(src), 'hooks 仍从裸说明符 "preact" 导入：浏览器解析不了，import map 又会被 CSP 拦')
  assert.ok(src.includes('./preact.module.mjs'), 'hooks 应当从 ./preact.module.mjs 取 preact')
})

test('NOTICE.md 写明来源、版本与许可', () => {
  const text = read(join(VENDOR, 'NOTICE.md'))
  assert.match(text, /preact/i)
  assert.match(text, /htm/i)
  assert.match(text, /MIT/)
  assert.match(text, /Apache-2\.0/)
  assert.match(text, /ui:vendor/)
})

test('package.json 的 files 覆盖 admin/public（vendor 会随包发布）', () => {
  const pkg = JSON.parse(read(join(ROOT, 'package.json')))
  assert.ok(
    pkg.files.some((f) => f === 'admin/public' || f.startsWith('admin/public/')),
    'files 里没有 admin/public',
  )
})
