import test from 'node:test'
import assert from 'node:assert/strict'
import { activateUpdater } from '../../desktop/updater-hook.js'

test('开发环境不创建自动更新控制器', () => {
  let called = false
  const result = activateUpdater({
    isPackaged: false,
    updaterModule: { createUpdater: () => { called = true } },
    dependencies: {},
  })
  assert.equal(result, null)
  assert.equal(called, false)
})

test('打包环境缺少更新模块时安全跳过', () => {
  assert.equal(activateUpdater({ isPackaged: true, updaterModule: undefined, dependencies: {} }), null)
  assert.equal(activateUpdater({ isPackaged: true, updaterModule: {}, dependencies: {} }), null)
})

test('打包环境使用 Electron 依赖和 logger 创建更新控制器', () => {
  const dependencies = { app: {}, BrowserWindow: {}, dialog: {}, logger: console }
  const controller = { update() {} }
  let received
  const result = activateUpdater({
    isPackaged: true,
    updaterModule: { createUpdater: (value) => { received = value; return controller } },
    dependencies,
  })
  assert.equal(received, dependencies)
  assert.equal(result, controller)
})
