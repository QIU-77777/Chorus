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
  dialog,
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
  const errorPages = new WeakSet()
  const quitDone = new Promise((resolve) => { resolveQuit = resolve })

  function errorPageUrl(message) {
    const escape = (value) => value.replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character])
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${BRAND_NAME} 启动失败</title>
<style>
body { margin: 0; padding: 48px; box-sizing: border-box; background: #f7f7f8; color: #1f2328; font: 16px/1.6 system-ui, sans-serif; }
main { max-width: 720px; margin: 8vh auto; padding: 32px; border: 1px solid #d0d7de; border-radius: 12px; background: #fff; }
h1 { margin-top: 0; font-size: 24px; }
[role="alert"] { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
</head>
<body><main><h1>${BRAND_NAME} 无法打开管理页面</h1><div role="alert">${escape(message)}</div></main></body>
</html>`
    return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
  }

  async function showError(current, error) {
    if (!current || current.isDestroyed()) return
    const message = error?.message || String(error)
    updateState({ error: message })
    onError(error)
    current.show()
    if (errorPages.has(current)) return
    errorPages.add(current)
    try {
      await current.loadURL(errorPageUrl(message))
    } catch (loadError) {
      onError(loadError)
      dialog?.showErrorBox(`${BRAND_NAME} 启动失败`, `${message}\n\n${loadError.message}`)
    } finally {
      errorPages.delete(current)
    }
  }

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

  function createWindow(url, error) {
    if (window && !window.isDestroyed()) return window
    const current = new BrowserWindow({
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
    window = current
    current.webContents.setWindowOpenHandler(({ url }) => {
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
    current.on('closed', () => { window = null; windowReady = false })
    current.on('close', (event) => {
      if (!quitting) {
        event.preventDefault()
        current.hide()
      }
    })
    current.once('ready-to-show', () => {
      windowReady = true
      if (!current.isDestroyed()) current.show()
    })
    current.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (isMainFrame === false || errorCode === -3 || errorPages.has(current)) return
      void showError(current, new Error(`页面加载失败（${errorCode}）：${errorDescription}`))
    })
    current.webContents.on('render-process-gone', (_event, details) => {
      void showError(current, new Error(`渲染进程已退出（${details.reason}）`))
    })
    if (url) Promise.resolve(current.loadURL(url)).catch((loadError) => showError(current, loadError))
    if (error) void showError(current, error)
    return current
  }

  async function showAdmin() {
    const current = createWindow()
    try {
      const url = await daemon.open()
      if (!url) throw new Error('未取得管理页面链接')
      if (!current.isDestroyed()) await current.loadURL(url)
    } catch (error) {
      await showError(current, error)
      return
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
        app.exit(0)
        return false
      }
      if (started) return true
      started = true
      await app.whenReady()
      registerIpc()
      tray = new Tray(nativeImage.createFromPath(ICON_PATH).resize({ width: 18, height: 18 }))
      updateTray()
      let url
      let startupError
      try {
        await startDaemon()
        url = await daemon.open()
        if (!url) throw new Error('未取得管理页面链接')
      } catch (error) {
        startupError = error
      }
      createWindow(url, startupError)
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
