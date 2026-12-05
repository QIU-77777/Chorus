import { contextBridge, ipcRenderer } from 'electron'
import { createPreload } from './preload-api.js'

createPreload({ contextBridge, ipcRenderer })
