/**
 * T6：npm 包内容清单。用 `npm pack --dry-run --json`（不联网、不生成文件）校验：
 * 该有的都在，不该发布的（测试、截图、内部文档、索引文件）都不在，
 * 并且包里每个 JS 文件的相对导入都能在包内找到目标。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../src/brand.js'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

function packList() {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    shell: process.platform === 'win32', // npm 在 Windows 上是 npm.cmd
  })
  assert.equal(r.status, 0, r.stderr)
  const info = JSON.parse(r.stdout)[0]
  return { files: info.files.map((f) => f.path.replace(/\\/g, '/')), size: info.size, unpackedSize: info.unpackedSize }
}

const { files, size } = packList()
const has = (p) => files.includes(p)

test('package.json 发布字段完整', () => {
  assert.equal(pkg.name, BRAND.npmName)
  assert.deepEqual(Object.keys(pkg.bin), [BRAND.command])
  assert.equal(pkg.bin[BRAND.command], 'bin/chorus.js')
  assert.match(pkg.engines.node, /^>=20/)
  assert.deepEqual(pkg.os.sort(), ['darwin', 'win32'])
  assert.ok(pkg.description && pkg.repository?.url && pkg.homepage && pkg.bugs?.url)
  assert.equal(pkg.homepage, 'https://github.com/QIU-77777/Chorus#readme')
  assert.equal(pkg.repository.url, 'https://github.com/QIU-77777/Chorus')
  assert.equal(pkg.bugs.url, 'https://github.com/QIU-77777/Chorus/issues')
  assert.notEqual(pkg.private, true, '需要能打成可安装、可发布的包')
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@agentclientprotocol/sdk', '@larksuiteoapi/node-sdk', 'croner', 'cross-spawn', 'electron-updater', 'zod'], '运行时依赖保持最少')
})

test('包内含运行所需文件', () => {
  for (const f of [
    'package.json', 'README.md', 'bin/chorus.js', 'prompts.json',
    'admin/public/index.html', 'admin/public/main.js', 'admin/public/copy.zh.js', 'admin/public/styles.css', 'admin/public/vendor/qrcode.mjs',
    'src/brand.js', 'src/layout.js', 'src/daemon/index.js', 'src/platform/darwin.js', 'src/platform/win32.js',
    'src/agent/registry-snapshot.json', 'src/agent/agent-hints.json', 'src/identity/passthrough.json',
    'desktop/main.js', 'desktop/app.js', 'desktop/daemon.js', 'desktop/runtime.js', 'desktop/preload.js', 'desktop/preload-api.js', 'desktop/preload-api.cjs', 'desktop/contracts.js', 'desktop/updater-hook.js',
    'install/install.sh', 'install/install.ps1', 'install/uninstall.sh', 'install/uninstall.ps1',
  ]) assert.ok(has(f), `缺少 ${f}`)
})

test('包内不含测试、截图、内部文档、索引与开发脚本', () => {
  const banned = [
    /^test\//, /^scripts\//, /^docs\//, /^skills\//, /^\.github\//, /^\.aoci\//, /^node_modules\//,
    /^aoci\./, /^AGENTS\.md$/, /^config\.example\.json$/, /^package-lock\.json$/, /\.test\.m?js$/, /screenshots?\//, /\.(png|jpe?g|gif)$/, /NOTES\.md$/,
  ]
  /** 页面自己要用的图片是产物的一部分：产品图标与智能体官方头像 */
  const allowedImage = (f) => f === 'admin/public/logo.png' || f.startsWith('admin/public/icons/')
  const bad = files.filter((f) => (banned.some((re) => re.test(f)) && !allowedImage(f)))
  assert.deepEqual(bad, [])
  assert.deepEqual(files.filter((f) => /\.md$/.test(f)), ['README.md'], '只发布 README')
  assert.ok(size < 600_000, `压缩包 ${size} 字节，超出预期（是否混入了截图或依赖）`)
})

test('包内每个 JS 文件的相对导入都能在包内找到', () => {
  const set = new Set(files)
  const missing = []
  const re = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]|new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url/g
  for (const f of files.filter((p) => /\.(m?js)$/.test(p))) {
    const text = readFileSync(join(ROOT, f), 'utf8')
    for (const m of text.matchAll(re)) {
      const spec = m[1] || m[2]
      const target = normalize(join(dirname(f), spec)).replace(/\\/g, '/')
      // 自动更新模块由后续功能提供；main 启动时必须允许它暂时不存在。
      if (f === 'desktop/main.js' && target === 'desktop/updater.js') continue
      if (!set.has(target)) missing.push(`${f} → ${spec}`)
    }
  }
  assert.deepEqual(missing, [])
})
