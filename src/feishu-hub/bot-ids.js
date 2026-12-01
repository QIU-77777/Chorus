/**
 * 智体身份缓存：open_id → app_id。
 *
 * 飞书里同一个飞书应用在不同应用视角下的 open_id 各不相同，跨应用唯一的是
 * app_id（cli_…）。所以闸门与黑名单都必须按 app_id 判，而 app_id 只能从
 * 「查消息」接口解析。这条路径对认不出的智体是每条消息一次接口调用，默认
 * 互通之后会撞限频，因此把解析结果按 open_id 缓存下来，命中即跳过接口。
 *
 * 与 external-bots.json 分开存：那张表直接决定页面上「哪些智体碰过我」的
 * 列表，这张表是纯派生缓存，整表删掉不丢信息，下次会重新认出。
 */
import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteJson } from '../platform/common.js'

export class BotIdBook {
  /** @param {{file?:string}} [o] 不给 file 就只在内存里 */
  constructor({ file = null } = {}) {
    this.file = file
    /** @type {Map<string, {appId:string, name:string, at:number}>} */
    this.byId = new Map()
    if (file && existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8'))
        for (const [id, v] of Object.entries(j.ids || {})) if (v?.appId) this.byId.set(id, { appId: v.appId, name: v.name || '', at: Number(v.at) || 0 })
      } catch {
        /* 损坏就当空：下一条消息会重新认出 */
      }
    }
  }

  get(openId) {
    return this.byId.get(openId) || null
  }

  nameOf(openId) {
    return this.byId.get(openId)?.name || ''
  }

  /** 按 app_id 反查名字：外部智体列表用 */
  nameOfApp(appId) {
    for (const v of this.byId.values()) if (v.appId === appId && v.name) return v.name
    return ''
  }

  /** 只知道 open_id 与名字时先记名字，app_id 等它发过言再补上 */
  rememberName(openId, name) {
    if (!openId || !name) return false
    const cur = this.byId.get(openId)
    if (cur?.name === name) return false
    this.byId.set(openId, { appId: cur?.appId || '', name, at: Date.now() })
    this.save()
    return true
  }

  appIdOf(openId) {
    return this.byId.get(openId)?.appId || ''
  }

  /**
   * 记一条。三个来源都会调用：消息里的 mention（带名字）、群机器人列表（带名字）、
   * 查消息接口（只有 app_id）。名字有值才覆盖，后来的空名字不盖掉之前的。
   */
  learn(openId, appId, name = '') {
    if (!openId || !appId) return false
    const cur = this.byId.get(openId)
    const next = { appId, name: name || cur?.name || '', at: Date.now() }
    if (cur && cur.appId === next.appId && cur.name === next.name) return false
    this.byId.set(openId, next)
    this.save()
    return true
  }

  /** 换绑飞书应用后旧 id 全部失效，整表丢弃 */
  clear() {
    if (!this.byId.size) return false
    this.byId.clear()
    this.save()
    return true
  }

  save() {
    if (!this.file) return
    try {
      atomicWriteJson(this.file, { version: 1, ids: Object.fromEntries(this.byId) })
    } catch {
      /* 落盘失败不影响收发消息 */
    }
  }
}
