import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as brand from '../../src/brand.js'
import * as config from '../../src/config.js'

const { BRAND } = brand

test('Chorus 品牌常量使用统一命名', () => {
  assert.equal(BRAND.displayName, 'Chorus')
  assert.equal(BRAND.npmName, '@qiu77777/chorus')
  assert.equal(BRAND.command, 'chorus')
  assert.equal(BRAND.envPrefix, 'CHORUS')
  assert.equal(BRAND.homeDirName, '.chorus')
  assert.equal(BRAND.appDataDirName, 'chorus')
  assert.equal(BRAND.launchdLabel, 'ai.qiguang.chorus')
  assert.equal(BRAND.windowsTaskName, 'Chorus Daemon')
  assert.equal(BRAND.keychainService, 'chorus')
  assert.equal(BRAND.cookieName, 'chorus_sid')
  assert.equal(BRAND.defaultPort, 18733)
  for (const key of ['legacyEnvPrefix', 'legacyHomeDirName', 'legacyAppDataDirName', 'legacyKeychainService', 'legacyNpmName']) {
    assert.equal(key in BRAND, false, `${key} 不应存在`)
  }
})

test('环境变量只读取 CHORUS_*', () => {
  assert.equal(brand.envName('HOME'), 'CHORUS_HOME')
  assert.equal(brand.envValue('HOME', { CHORUS_HOME: '/chorus' }), '/chorus')
  assert.equal(brand.envValue('HOME', {}), undefined)
})

test('配置目录只使用 Chorus 路径', () => {
  assert.equal(typeof config.resolveConfigDir, 'function')
  const home = mkdtempSync(join(tmpdir(), 'chorus-config-'))
  try {
    const current = join(home, '.config', 'chorus')
    assert.equal(config.resolveConfigDir({ env: {}, homeDir: home }), current)
    assert.equal(config.resolveConfigDir({ env: { CHORUS_CONFIG_DIR: '/custom' }, homeDir: home }), resolve('/custom'))
  } finally { rmSync(home, { recursive: true, force: true }) }
})
