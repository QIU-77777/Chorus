import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { atomicWriteJson } from '../platform/common.js'
import { ApiError } from './api-error.js'

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'

export const SETTINGS_DEFAULTS = Object.freeze({
  schemaVersion: 1,
  /** null = 用默认端口，被占用时由系统分配 */
  port: null,
  autostart: false,
  openBrowserOnStart: true,
  logLevel: 'info',
  registryUrl: REGISTRY_URL,
  /** 自定义 lark-cli 路径；null = 守护进程自己查找或安装 */
  larkCliPath: null,
  /** 目录选择器里的常用目录（绝对路径，最多 12 个） */
  favoriteDirs: [],
})

export const MAX_FAVORITE_DIRS = 12

const VALIDATORS = {
  port: (v) => v === null || (Number.isInteger(v) && v >= 1024 && v <= 65535),
  autostart: (v) => typeof v === 'boolean',
  openBrowserOnStart: (v) => typeof v === 'boolean',
  logLevel: (v) => ['debug', 'info', 'warn', 'error'].includes(v),
  registryUrl: (v) => typeof v === 'string' && /^https:\/\//.test(v),
  larkCliPath: (v) => v === null || (typeof v === 'string' && v.length > 0),
  favoriteDirs: (v) =>
    Array.isArray(v) && v.length <= MAX_FAVORITE_DIRS && v.every((p) => typeof p === 'string' && p.length <= 1024 && isAbsolute(p)) && new Set(v).size === v.length,
}

export class SettingsStore {
  constructor({ layout }) {
    this.layout = layout
    this.data = { ...SETTINGS_DEFAULTS }
    if (existsSync(layout.settingsJson)) {
      try {
        Object.assign(this.data, JSON.parse(readFileSync(layout.settingsJson, 'utf8')))
      } catch {
        /* 损坏则回到默认值 */
      }
    }
  }
  get() {
    return { ...this.data }
  }
  /** @param {object} patch 只允许已知键；值不合法整体拒绝 */
  update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ApiError(400, 'invalid_settings', '设置必须是 JSON 对象')
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in VALIDATORS)) throw new ApiError(400, 'invalid_settings', `未知设置项：${k}`, { field: k })
      if (!VALIDATORS[k](v)) throw new ApiError(400, 'invalid_settings', `设置项取值不合法：${k}`, { field: k })
    }
    Object.assign(this.data, patch)
    atomicWriteJson(this.layout.settingsJson, this.data)
    return this.get()
  }
}

