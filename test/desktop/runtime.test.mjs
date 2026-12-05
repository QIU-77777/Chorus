import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveNodeRuntime } from '../../desktop/runtime.js'

test('开发环境使用系统 Node', () => {
  const runtime = resolveNodeRuntime({ packaged: false, execPath: '/Applications/Electron.app/Contents/MacOS/Electron', env: {} })
  assert.deepEqual(runtime, { command: 'node', env: {} })
})

test('开发环境允许显式指定 Node', () => {
  const runtime = resolveNodeRuntime({ packaged: false, execPath: '/electron', env: { OCB_DESKTOP_NODE: '/opt/node/bin/node' } })
  assert.equal(runtime.command, '/opt/node/bin/node')
})

test('打包环境使用 Electron 的 Node 模式', () => {
  const runtime = resolveNodeRuntime({ packaged: true, execPath: '/Applications/OCB.app/Contents/MacOS/OCB', env: { PATH: '/usr/bin' } })
  assert.deepEqual(runtime, {
    command: '/Applications/OCB.app/Contents/MacOS/OCB',
    env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
  })
})
