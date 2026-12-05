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

