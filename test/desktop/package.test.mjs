import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../src/brand.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pkg = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'))

test('桌面脚本与 Electron 开发依赖已配置', () => {
  assert.equal(pkg.scripts['desktop:dev'], 'electron desktop/main.js')
  assert.equal(pkg.scripts['desktop:build'], 'electron-builder --dir')
  assert.equal(pkg.scripts['desktop:dist'], 'electron-builder')
  assert.equal(pkg.scripts['test:desktop'], 'node --test "test/desktop/*.test.mjs"')
  for (const name of ['electron', 'electron-builder']) {
    assert.equal(typeof pkg.devDependencies[name], 'string', `缺少开发依赖 ${name}`)
  }
  assert.equal(typeof pkg.dependencies['electron-updater'], 'string', 'electron-updater 必须随应用发布')
  assert.equal(pkg.devDependencies['electron-updater'], undefined)
  assert.ok(pkg.files.includes('desktop'))
  assert.equal(pkg.name, BRAND.npmName)
  assert.equal(pkg.bin[BRAND.command], 'bin/chorus.js')
  const builder = readFileSync(`${root}/electron-builder.yml`, 'utf8')
  assert.match(builder, /^appId: com\.qiu77777\.chorus$/m)
  assert.match(builder, /^productName: Chorus$/m)
})

// electron-builder 只按 package.json 的 dependencies 树收集 node_modules，
// 由 npm 自动补装的 peer 依赖不会被收进 app.asar。0.2.1 的 Windows 安装包
// 就是因为 @agentclientprotocol/sdk 的 peer 依赖 zod 没被收集，启动时
// ERR_MODULE_NOT_FOUND 直接打不开管理页面。这里静态守住这条规则。
test('运行时依赖所需 peer 依赖必须显式写入 dependencies', () => {
  const lock = JSON.parse(readFileSync(`${root}/package-lock.json`, 'utf8'))
  const declared = new Set(Object.keys(pkg.dependencies))
  const missing = []
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path.startsWith('node_modules/')) continue
    if (entry.dev || entry.optional) continue
    const peers = entry.peerDependencies || {}
    const meta = entry.peerDependenciesMeta || {}
    for (const name of Object.keys(peers)) {
      if (meta[name]?.optional) continue
      if (!declared.has(name)) missing.push(`${path} 需要 ${name}@${peers[name]}`)
    }
  }
  assert.deepEqual(missing, [], `以下 peer 依赖不会被打包：\n${missing.join('\n')}`)
})

