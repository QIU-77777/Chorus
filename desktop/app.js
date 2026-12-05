import { fileURLToPath } from 'node:url'
import { BRAND } from '../src/brand.js'
import { IPC } from './contracts.js'

const PRELOAD_PATH = fileURLToPath(new URL('./preload.js', import.meta.url))
const ICON_PATH = fileURLToPath(new URL('../admin/public/logo.png', import.meta.url))
const BRAND_NAME = BRAND.displayName

export function createDesktopApplication({
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  daemon,
  logsDir,
  shell,
  setInterval: schedule = setInterval,
  clearInterval: cancel = clearInterval,
  onError = (error) => console.error(error),
}) {
  let window
  let windowReady = false
  let tray
  let timer
  let quitting = false
  let started = false
  let state = { running: false, error: null }
  let resolveQuit
  const quitDone = new Promise((resolve) => { resolveQuit = resolve })

  function sendState(event) {
    const payload = { ...state, autostart: app.getLoginItemSettings().openAtLogin }
    if (event?.sender) event.sender.send(IPC.STATE_CHANGED, payload)
    return payload
  }

  function updateState(next) {
    state = { ...state, ...next, error: next.error ?? null }
    if (window && !window.isDestroyed()) window.webContents.send(IPC.STATE_CHANGED, sendState())
    updateTray()
    return state
  }

  function updateTray() {
    if (!tray) return
    tray.setToolTip(`${BRAND_NAME} · ${state.running ? '运行中' : '未运行'}`)
    const autostart = app.getLoginItemSettings().openAtLogin
    const items = [
      { label: '打开管理页面', click: () => showAdmin() },
      { label: `守护进程：${state.running ? '运行中' : '未运行'}`, enabled: false },
      { label: state.running ? '停止守护进程' : '启动守护进程', click: () => toggleDaemon() },
      { type: 'separator' },
      { label: '开机自启', type: 'checkbox', checked: autostart, click: (item) => setAutostart(item.checked) },
      { label: '查看日志', click: () => openLogs() },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]
    tray.setContextMenu(Menu.buildFromTemplate(items))
  }

  function createWindow(url) {
    if (window && !window.isDestroyed()) return window
    window = new BrowserWindow({
      title: BRAND_NAME,
      width: 1180,
      height: 760,
      minWidth: 860,
      minHeight: 560,
      show: false,
      icon: nativeImage.createFromPath(ICON_PATH).resize({ width: 32, height: 32 }),
      webPreferences: {
        preload: PRELOAD_PATH,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    })
    window.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const protocol = new URL(url).protocol
        if (protocol === 'http:' || protocol === 'https:') {
          Promise.resolve().then(() => shell.openExternal(url)).catch(onError)
        }
      } catch {
        // 无效 URL 保持拒绝。
      }
      return { action: 'deny' }
    })
    windowReady = false
    window.on('closed', () => { window = null; windowReady = false })
    window.on('close', (event) => {
      if (!quitting) {
        event.preventDefault()
        window.hide()
      }
    })
    window.once('ready-to-show', () => {
      windowReady = true
      window.show()
    })
    if (url) window.loadURL(url)
    return window
  }

  async function showAdmin() {
    const current = createWindow()
    try {
      const url = await daemon.open()
      if (!current.isDestroyed()) await current.loadURL(url)
    } catch (error) {
      onError(error)
    }
    if (windowReady && !current.isDestroyed()) current.show()
  }

  async function refresh() {
    try {
      return updateState(await daemon.status())
    } catch (error) {
      return updateState({ running: false, error: error.message })
    }
  }

  async function startDaemon() {
    try {
      await daemon.start()
      await refresh()
    } catch (error) {
      updateState({ running: false, error: error.message })
      throw error
    }
  }

  async function stopDaemon() {
    try {
      await daemon.stop()
      await refresh()
    } catch (error) {
      updateState({ error: error.message })
      throw error
    }
  }

  async function toggleDaemon() {
    try {
      if (state.running) await stopDaemon()
      else await startDaemon()
    } catch (error) {
      onError(error)
    }
  }

  function setAutostart(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('开机自启状态必须是布尔值')
    app.setLoginItemSettings({ openAtLogin: enabled })
    updateState({})
  }

  async function openLogs() {
    const error = await shell.openPath(logsDir)
    if (error) throw new Error(error)
  }

  function registerIpc() {
    const entries = [
      [IPC.DAEMON_START, startDaemon],
      [IPC.DAEMON_STOP, stopDaemon],
      [IPC.DAEMON_STATUS, refresh],
      [IPC.ADMIN_OPEN, showAdmin],
      [IPC.LOGS_OPEN, openLogs],
      [IPC.AUTOSTART_GET, () => app.getLoginItemSettings()],
      [IPC.AUTOSTART_SET, (_event, enabled) => setAutostart(enabled)],
      [IPC.STATE_GET, (event) => sendState(event)],
      [IPC.APP_QUIT, () => app.quit()],
    ]
    for (const [channel, handler] of entries) ipcMain.handle(channel, handler)
  }

  function onBeforeQuit(event) {
    if (quitting) return
    event.preventDefault()
    quitting = true
    Promise.resolve()
      .then(() => daemon.stop())
      .then(() => {
        cancel(timer)
        tray?.destroy()
        app.quit()
        resolveQuit()
      })
      .catch((error) => {
        quitting = false
        updateState({ error: error.message })
        onError(error)
      })
  }

  app.on('second-instance', showAdmin)
  app.on('activate', showAdmin)
  app.on('before-quit', onBeforeQuit)
  app.on('window-all-closed', () => {})

  return {
    async start() {
      if (!app.requestSingleInstanceLock()) {
        app.quit()
        return false
      }
      if (started) return true
      started = true
      await app.whenReady()
      registerIpc()
      tray = new Tray(nativeImage.createFromPath(ICON_PATH).resize({ width: 18, height: 18 }))
      updateTray()
      let url
      try {
        await startDaemon()
        url = await daemon.open()
      } catch (error) {
        onError(error)
      }
      createWindow(url)
      timer = schedule(refresh, 5000)
      return true
    },
    quit() {
      app.quit()
      return quitDone
    },
    getState() {
      return sendState()
    },
  }
}
