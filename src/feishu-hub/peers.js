/**
 * 同伴通讯录：本成员视角下，其他成员（机器人）的 open_id。
 *
 * open_id 按应用隔离，别的机器人在我眼里的 id 只能从我收到的事件里认出来：
 *   1. 消息里 @ 的名字等于某个成员的机器人名 → 该 mention 的 id 就是它；
 *   2. 机器人发来的消息，经「查消息」接口拿到发送者 app_id，对上某个成员的 appId。
 * 认出一次就落盘，重启后同伴名单不丢。
 */
import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteJson } from '../platform/common.js'

export class PeerBook {
  /** @param {{file?:string}} [o] 不给 file 就只在内存里 */
  constructor({ file = null } = {}) {
    this.file = file
    /** @type {Map<string, {memberId:string, name:string}>} */
    this.byId = new Map()
    if (file && existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8'))
        for (const [id, v] of Object.entries(j.peers || {})) if (v?.memberId) this.byId.set(id, { memberId: v.memberId, name: v.name || '' })
      } catch {
        /* 损坏就当空：下一条消息会重新认出 */
      }
    }
  }

  get(openId) {
    return this.byId.get(openId) || null
  }

  /** 记录一次认识；有变化才落盘 */
  learn(openId, memberId, name) {
    if (!openId || !memberId) return false
    const cur = this.byId.get(openId)
    if (cur && cur.memberId === memberId && cur.name === (name || cur.name)) return false
    this.byId.set(openId, { memberId, name: name || cur?.name || '' })
    if (this.file) {
      try {
        atomicWriteJson(this.file, { version: 1, peers: Object.fromEntries(this.byId) })
      } catch {
        /* 落盘失败不影响收发消息 */
      }
    }
    return true
  }

  /** 换绑飞书应用后整表失效 */
  clear() {
    if (!this.byId.size) return false
    this.byId.clear()
    if (this.file) {
      try {
        atomicWriteJson(this.file, { version: 1, peers: {} })
      } catch {
        /* 落盘失败不影响收发消息 */
      }
    }
    return true
  }

  /** memberId -> open_id（我视角下的值） */
  idOf(memberId) {
    for (const [id, v] of this.byId) if (v.memberId === memberId) return id
    return null
  }
}
