const { contextBridge, ipcRenderer } = require('electron')
const { createPreload } = require('./preload-api.cjs')

createPreload({ contextBridge, ipcRenderer })
