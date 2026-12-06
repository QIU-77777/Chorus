import test from 'node:test'
import assert from 'node:assert/strict'
import { activateUpdater, createUpdaterLifecycle } from '../../desktop/updater-hook.js'

test('开发环境不创建自动更新控制器', async () => {
  let called = false
  const result = await activateUpdater({
    isPackaged: false,
    updaterModule: { createUpdater: () => { called = true } },
    dependencies: {},
  })
  assert.equal(result, null)
  assert.equal(called, false)
})

test('打包环境缺少更新模块时安全跳过', async () => {
  assert.equal(await activateUpdater({ isPackaged: true, updaterModule: undefined, dependencies: {} }), null)
  assert.equal(await activateUpdater({ isPackaged: true, updaterModule: {}, dependencies: {} }), null)
})

test('打包环境使用 Electron 依赖和 logger 创建更新控制器', async () => {
  const dependencies = { app: {}, BrowserWindow: {}, dialog: {}, logger: console }
  const controller = { update() {} }
  let received
  const result = await activateUpdater({
    isPackaged: true,
    updaterModule: { createUpdater: (value) => { received = value; return controller } },
    dependencies,
  })
  assert.equal(received, dependencies)
  assert.equal(result, controller)
})

test('激活接口统一返回 Promise 以强制调用方等待工厂完成', async () => {
  const controller = { checkForUpdates() {} }
  const pending = activateUpdater({
    isPackaged: true,
    updaterModule: { createUpdater: () => controller },
    dependencies: {},
  })
  assert.equal(typeof pending?.then, 'function')
  assert.equal(await pending, controller)
})

test('异步更新工厂完成后才返回可用的控制器', async () => {
  const controller = { checkForUpdates() {} }
  const result = await activateUpdater({
    isPackaged: true,
    updaterModule: { createUpdater: async () => controller },
    dependencies: {},
  })
  assert.equal(result, controller)
})

test('打包环境创建控制器后立即检查，每 6 小时复查，退出时清理', async () => {
  const calls = []
  const timer = { unref: () => calls.push(['unref']) }
  const controller = {
    checkForUpdates: async () => { calls.push(['check']) },
    dispose: async () => { calls.push(['dispose']) },
  }
  const updaterController = await activateUpdater({
    isPackaged: true,
    updaterModule: { createUpdater: async () => controller },
    dependencies: {},
  })
  let intervalCallback
  let intervalMs
  const lifecycle = createUpdaterLifecycle({
    controller: updaterController,
    setInterval: (callback, ms) => { intervalCallback = callback; intervalMs = ms; calls.push(['timer']); return timer },
    clearInterval: (value) => calls.push(['clear', value]),
  })

  await lifecycle.start()
  assert.deepEqual(calls, [['check'], ['timer'], ['unref']])
  assert.equal(intervalMs, 6 * 60 * 60 * 1000)
  intervalCallback()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.filter(([name]) => name === 'check').length, 2)

  calls.length = 0
  await lifecycle.dispose()
  assert.deepEqual(calls, [['clear', timer], ['dispose']])
  await lifecycle.dispose()
  assert.equal(calls.filter(([name]) => name === 'dispose').length, 1)
})

test('开发环境没有控制器时不检查、不创建定时器', async () => {
  const updaterController = await activateUpdater({ isPackaged: false, updaterModule: { createUpdater() {} }, dependencies: {} })
  let scheduled = false
  const lifecycle = createUpdaterLifecycle({
    controller: updaterController,
    setInterval: () => { scheduled = true; return { unref() {} } },
  })
  await lifecycle.start()
  await lifecycle.dispose()
  assert.equal(scheduled, false)
})

test('首次检查失败仍保留后续定时检查', async () => {
  const errors = []
  let checks = 0
  let callback
  const lifecycle = createUpdaterLifecycle({
    controller: { checkForUpdates: async () => { checks += 1; throw new Error('检查失败') }, dispose() {} },
    setInterval: (value) => { callback = value; return { unref() {} } },
    clearInterval: () => {},
    onError: (error) => errors.push(error.message),
  })
  await lifecycle.start()
  callback()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(checks, 2)
  assert.deepEqual(errors, ['检查失败', '检查失败'])
  await lifecycle.dispose()
})
