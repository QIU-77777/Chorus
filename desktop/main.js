import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } from 'electron'
import { resolve } from 'node:path'
import { createDesktopApplication } from './app.js'
import { createDaemonController } from './daemon.js'
import { resolveNodeRuntime } from './runtime.js'
import { createPlatform } from '../src/platform/index.js'
import { createLayout } from '../src/layout.js'

const platform = createPlatform()
const layout = createLayout(resolve(platform.ocbHome()))
const daemon = createDaemonController({
  runtime: resolveNodeRuntime({ packaged: app.isPackaged, execPath: process.execPath }),
})

const desktop = createDesktopApplication({
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  ipcMain,
  daemon,
  logsDir: layout.logsDir,
  shell,
})

try {
  await import('./updater.js')
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') {
    console.error('自动更新模块加载失败：', error)
  }
}

desktop.start().catch((error) => {
  console.error('桌面应用启动失败：', error)
  app.quit()
})
