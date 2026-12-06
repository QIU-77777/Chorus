const IPC = {
  DAEMON_START: 'chorus:daemon:start',
  DAEMON_STOP: 'chorus:daemon:stop',
  DAEMON_STATUS: 'chorus:daemon:status',
  ADMIN_OPEN: 'chorus:admin:open',
  LOGS_OPEN: 'chorus:logs:open',
  AUTOSTART_GET: 'chorus:autostart:get',
  AUTOSTART_SET: 'chorus:autostart:set',
  STATE_GET: 'chorus:state:get',
  STATE_CHANGED: 'chorus:state-changed',
  APP_QUIT: 'chorus:app:quit',
}

function createPreload({ contextBridge, ipcRenderer }) {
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

module.exports = { createPreload, IPC }
