import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  assert.equal(BRAND.legacyKeychainService, 'ocb')
  assert.equal(BRAND.cookieName, 'chorus_sid')
  assert.equal(BRAND.defaultPort, 18733)
})

test('环境变量主前缀为 CHORUS，并回退读取 OCB', () => {
  assert.equal(brand.envName('HOME'), 'CHORUS_HOME')
  assert.equal(typeof brand.envValue, 'function')
  assert.equal(brand.envValue('HOME', { CHORUS_HOME: '/new', OCB_HOME: '/old' }), '/new')
  assert.equal(brand.envValue('HOME', { OCB_HOME: '/old' }), '/old')
  assert.equal(brand.envValue('HOME', {}), undefined)
})

test('配置目录使用 Chorus，并回退到旧配置目录', () => {
  assert.equal(typeof config.resolveConfigDir, 'function')
  const home = mkdtempSync(join(tmpdir(), 'chorus-config-'))
  try {
    const current = join(home, '.config', 'chorus')
    const legacy = join(home, '.config', 'opencode-feishu-bridge')
    assert.equal(config.resolveConfigDir({ env: {}, homeDir: home }), current)
    mkdirSync(legacy, { recursive: true })
    assert.equal(config.resolveConfigDir({ env: {}, homeDir: home }), legacy)
    mkdirSync(current, { recursive: true })
    assert.equal(config.resolveConfigDir({ env: {}, homeDir: home }), current)
    assert.equal(config.resolveConfigDir({ env: { CHORUS_CONFIG_DIR: '/new', OCB_CONFIG_DIR: '/old' }, homeDir: home }), '/new')
    assert.equal(config.resolveConfigDir({ env: { OCB_CONFIG_DIR: '/old' }, homeDir: home }), '/old')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
