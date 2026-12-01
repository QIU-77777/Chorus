/**
 * 外部机器人通讯录：不在本守护进程里的机器人，按 app_id 记住。
 *
 * 为什么按 app_id：机器人在每个应用视角下的 open_id 都不同，只有 app_id（cli_…）
 * 是跨应用一致的。app_id 拿不到 open_id 的反向映射，只能等它在这个群里发过一次消息，
 * 通过「查消息」接口解析出来；认到一次就落盘，页面据此提供「仅指定外部机器人」的勾选。
 */
import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteJson } from '../platform/common.js'

export class ExternalBotBook {
  /** @param {{file?:string}} [o] 不给 file 就只在内存里 */
  constructor({ file = null } = {}) {
    this.file = file
    /** @type {Map<string, {name:string, at:number}>} app_id → 记录 */
    this.byAppId = new Map()
    if (file && existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8'))
        for (const [id, v] of Object.entries(j.bots || {})) this.byAppId.set(id, { name: v?.name || '', at: Number(v?.at) || 0 })
      } catch {
        /* 损坏就当空：下一条消息会重新认出 */
      }
    }
  }

  get(appId) {
    return this.byAppId.get(appId) || null
  }

  list() {
    return [...this.byAppId.entries()].map(([appId, v]) => ({ appId, name: v.name, at: v.at })).sort((a, b) => b.at - a.at)
  }

  /** 记录一次识别；名字有了新值才覆盖，避免后来的空名字盖掉之前的 */
  learn(appId, name) {
    if (!appId || !appId.startsWith('cli_')) return false
    const cur = this.byAppId.get(appId)
    const next = { name: name || cur?.name || '', at: Date.now() }
    if (cur && cur.name === next.name) return false
    this.byAppId.set(appId, next)
    if (this.file) {
      try {
        atomicWriteJson(this.file, { version: 1, bots: Object.fromEntries(this.byAppId) })
      } catch {
        /* 落盘失败不影响收发消息 */
      }
    }
    return true
  }
}
