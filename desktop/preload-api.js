import { IPC } from './contracts.js'

export function createPreload({ contextBridge, ipcRenderer }) {
  contextBridge.exposeInMainWorld('chorus', {
    startDaemon: () => ipcRenderer.invoke(IPC.DAEMON_START),
    stopDaemon: () => ipcRenderer.invoke(IPC.DAEMON_STOP),
    status: () => ipcRenderer.invoke(IPC.DAEMON_STATUS),
    openAdmin: () => ipcRenderer.invoke(IPC.ADMIN_OPEN),
    openLogs: () => ipcRenderer.invoke(IPC.LOGS_OPEN),
    getAutostart: () => ipcRenderer.invoke(IPC.AUTOSTART_GET),
    setAutostart: (enabled) => ipcRenderer.invoke(IPC.AUTOSTART_SET, enabled),
    getState: () => ipcRenderer.invoke(IPC.STATE_GET),
    onStateChanged: (callback) => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on(IPC.STATE_CHANGED, listener)
      return () => ipcRenderer.removeListener(IPC.STATE_CHANGED, listener)
    },
    quit: () => ipcRenderer.invoke(IPC.APP_QUIT),
  })
}
