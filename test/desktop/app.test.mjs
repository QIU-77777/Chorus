import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createDesktopApplication } from '../../desktop/app.js'
import { IPC } from '../../desktop/contracts.js'

function events(target = {}) {
  const emitter = new EventEmitter()
  return Object.assign(target, {
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    emit: emitter.emit.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
  })
}

function fixture({ hasLock = true, startError, stopError } = {}) {
  const calls = []
  const windows = []
  const handlers = new Map()
  const sender = { send: (channel, state) => calls.push(['state', channel, state]) }
  const app = events({
    isPackaged: false,
    requestSingleInstanceLock: () => { calls.push(['lock']); return hasLock },
    quit: () => { calls.push(['quit']); app.emit('before-quit', { preventDefault() {} }) },
    whenReady: async () => {},
    setLoginItemSettings: (settings) => { calls.push(['autostart', settings]); return true },
    getLoginItemSettings: () => ({ openAtLogin: true }),
  })
  class Window extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.destroyed = false
      this.visible = false
      this.webContents = { setWindowOpenHandler: (handler) => { this.openHandler = handler }, on: () => {}, send: (channel, state) => calls.push(['state', channel, state]), getURL: () => this.url }
      windows.push(this)
      calls.push(['window', options])
    }
    async loadURL(url) { this.url = url; calls.push(['load', url]); return Promise.resolve() }
    show() { this.visible = true; calls.push(['show']) }
    hide() { this.visible = false }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    destroy() { this.destroyed = true; this.emit('closed') }
  }
  const tray = events({ setToolTip: (text) => calls.push(['tooltip', text]), setContextMenu: (menu) => { tray.menu = menu }, destroy: () => calls.push(['tray-destroy']) })
  let intervalCallback
  let intervalMs
  let openCount = 0
  const daemon = {
    start: async () => { calls.push(['daemon-start']); if (startError) throw startError; return {} },
    stop: async () => { calls.push(['daemon-stop']); if (stopError) throw stopError; return {} },
    status: async () => { calls.push(['daemon-status']); return { running: true, pid: 42, port: 18733, version: '0.1.0' } },
    open: async () => { calls.push(['daemon-open']); openCount += 1; return `http://127.0.0.1:18733/auth/exchange?token=token-${openCount}` },
  }
  const desktop = createDesktopApplication({
    app, BrowserWindow: Window, Tray: function () { return tray },
    Menu: { buildFromTemplate: (items) => { calls.push(['menu', items]); return { items } } },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: (channel) => handlers.delete(channel) },
    daemon,
    logsDir: '/custom/chorus/logs',
    shell: {
      openPath: async (path) => { calls.push(['logs', path]); return '' },
      openExternal: async (url) => { calls.push(['external', url]) },
    },
    setInterval: (callback, ms) => { intervalCallback = callback; intervalMs = ms; return 1 },
    clearInterval: () => calls.push(['clear-interval']),
    onError: (error) => calls.push(['error', error.message]),
  })
  return { app, desktop, windows, tray, daemon, handlers, calls, sender, tick: () => intervalCallback?.(), intervalMs: () => intervalMs }
}

test('单实例锁获取失败时退出', async () => {
  const f = fixture({ hasLock: false })
  await f.desktop.start()
  assert.equal(f.windows.length, 0)
  assert.ok(f.calls.some(([name]) => name === 'quit'))
})

test('就绪后启动守护进程并创建安全管理窗口', async () => {
  const f = fixture()
  await f.desktop.start()
  assert.ok(f.calls.some(([name]) => name === 'daemon-start'))
  assert.ok(f.calls.some(([name]) => name === 'daemon-open'))
  assert.equal(f.windows.length, 1)
  const options = f.windows[0].options
  assert.equal(options.webPreferences.nodeIntegration, false)
  assert.equal(options.webPreferences.contextIsolation, true)
  assert.equal(options.webPreferences.sandbox, true)
  assert.match(options.webPreferences.preload, /desktop[\\/]preload\.js$/)
  assert.ok(f.calls.some(([name, url]) => name === 'load' && url.includes('token=token-1')))
  assert.equal(f.calls.some(([name]) => name === 'show'), false)
  f.windows[0].emit('ready-to-show')
  assert.equal(f.windows[0].visible, true)
  assert.ok(f.calls.some(([name]) => name === 'menu'))
  assert.equal(f.intervalMs(), 5000)
})

test('HTTP 链接使用系统浏览器打开，其他协议保持拒绝', async () => {
  const f = fixture()
  await f.desktop.start()
  assert.equal(f.windows[0].openHandler({ url: 'https://example.com/path' }).action, 'deny')
  assert.equal(f.windows[0].openHandler({ url: 'http://example.com/path' }).action, 'deny')
  assert.equal(f.windows[0].openHandler({ url: 'file:///tmp/test' }).action, 'deny')
  assert.equal(f.windows[0].openHandler({ url: 'javascript:alert(1)' }).action, 'deny')
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(f.calls.some(([name, url]) => name === 'external' && url === 'https://example.com/path'))
  assert.ok(f.calls.some(([name, url]) => name === 'external' && url === 'http://example.com/path'))
  assert.equal(f.calls.filter(([name]) => name === 'external').length, 2)
})

test('重新打开管理页时总是取得新的令牌链接', async () => {
  const f = fixture()
  await f.desktop.start()
  f.windows[0].emit('ready-to-show')
  f.calls.length = 0
  await f.handlers.get(IPC.ADMIN_OPEN)({ sender: f.sender })
  assert.equal(f.calls.filter(([name]) => name === 'daemon-open').length, 1)
  assert.ok(f.calls.some(([name, url]) => name === 'load' && url.includes('token=token-2')))
})

test('关闭窗口隐藏到托盘，退出时停止守护进程', async () => {
  const f = fixture()
  await f.desktop.start()
  f.windows[0].emit('close', { preventDefault: () => f.calls.push(['prevent-close']) })
  assert.equal(f.windows[0].visible, false)
  assert.equal(f.windows[0].destroyed, false)
  await f.desktop.quit()
  assert.equal(f.calls.filter(([name]) => name === 'daemon-stop').length, 1)
  assert.ok(f.calls.some(([name]) => name === 'tray-destroy'))
})

test('停止守护进程失败时取消退出并保留托盘', async () => {
  const f = fixture({ stopError: new Error('停止失败') })
  await f.desktop.start()
  f.app.quit()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.calls.filter(([name]) => name === 'quit').length, 1)
  assert.equal(f.calls.some(([name]) => name === 'tray-destroy'), false)
  const state = await f.handlers.get(IPC.STATE_GET)({ sender: f.sender })
  assert.equal(state.error, '停止失败')
})

test('第二个实例唤起现有窗口', async () => {
  const f = fixture()
  await f.desktop.start()
  f.windows[0].emit('ready-to-show')
  f.windows[0].hide()
  f.app.emit('second-instance')
  await new Promise((resolve) => setImmediate(resolve))
  f.windows[0].emit('ready-to-show')
  assert.equal(f.windows[0].visible, true)
  assert.ok(f.calls.some(([name, url]) => name === 'load' && url.includes('token=token-2')))
})

test('启动守护进程失败时仍创建窗口和错误状态', async () => {
  const f = fixture({ startError: new Error('启动失败') })
  await f.desktop.start()
  assert.equal(f.windows.length, 1)
  assert.equal(f.windows[0].visible, false)
  assert.ok(f.calls.some(([name, message]) => name === 'error' && message === '启动失败'))
  const state = await f.handlers.get(IPC.STATE_GET)()
  assert.equal(state.running, false)
  assert.equal(state.error, '启动失败')
})

test('IPC 提供守护进程、日志和登录项操作', async () => {
  const f = fixture()
  await f.desktop.start()
  await f.handlers.get(IPC.DAEMON_START)({ sender: f.sender })
  await f.handlers.get(IPC.DAEMON_STOP)({ sender: f.sender })
  const status = await f.handlers.get(IPC.DAEMON_STATUS)({ sender: f.sender })
  assert.equal(status.running, true)
  await f.handlers.get(IPC.ADMIN_OPEN)({ sender: f.sender })
  await f.handlers.get(IPC.LOGS_OPEN)({ sender: f.sender })
  assert.deepEqual(await f.handlers.get(IPC.AUTOSTART_GET)(), { openAtLogin: true })
  await f.handlers.get(IPC.AUTOSTART_SET)({}, true)
  assert.deepEqual(f.calls.find(([name]) => name === 'autostart')[1], { openAtLogin: true })
  assert.ok(f.calls.some(([name, path]) => name === 'logs' && path === '/custom/chorus/logs'))
})

test('状态轮询将更新发送给渲染进程', async () => {
  const f = fixture()
  await f.desktop.start()
  f.calls.length = 0
  await f.tick()
  assert.ok(f.calls.some(([name, channel, state]) => name === 'state' && channel === IPC.STATE_CHANGED && state.running === true))
})

test('托盘退出执行与 IPC 退出相同的清理流程', async () => {
  const f = fixture()
  await f.desktop.start()
  const items = f.tray.menu.items
  const quit = items.find((item) => item.label === '退出')
  assert.ok(quit)
  quit.click()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.calls.filter(([name]) => name === 'daemon-stop').length, 1)
})
