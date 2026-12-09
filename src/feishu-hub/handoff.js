/**
 * 未 @ 时由谁接手：守护进程级的裁决器（docs/product/bot-admin.md §10.7）。
 *
 * 规则是一条所有 Bot 都遵守的固定约定，Chorus 里没有任何群级设置：同一个群里可能有
 * 几台机器上的 Bot，机器之间没有可共享的设置存储，飞书群本身是它们唯一共享的东西。
 * 所以判定只用飞书里读得到的事实，两台机器按同一条规则读同一份数据，结论自然一致。
 *
 * 判定输入两处：
 *   1. 本话题最后一次发言的 Bot（按 app_id 记）。本机任一 Bot 的长连接收到别的 Bot
 *      发言、以及本机 Bot 自己的答复确认送达，都会记一笔。
 *   2. 本群的默认接手人：最新一条发送者是 Bot 的 Pin 消息的发送者。走
 *      `GET /open-apis/im/v1/pins` 再逐条读消息发送者，按群缓存 60 秒。
 *
 * 裁决按 message_id 只算一次（保留 10 分钟）：同一个群里本机每个 Bot 都有自己的
 * 长连接，开了 im:message.group_msg 的会各自收到同一条消息，谁先问都拿到同一个答案。
 */

/** 一条消息的裁决结果保留多久：同一个群里多个 Bot 几乎同时问，够覆盖到达差 */
const DECISION_TTL_MS = 10 * 60_000
/** 默认接手人按群缓存多久：换人后其他机器最多晚一个缓存周期生效 */
const PIN_TTL_MS = 60_000
/** 冷启动回填「本话题最后发言的 Bot」的结果缓存多久（含「回填不到」这个结果） */
const RECOVERY_TTL_MS = 60_000

export class HandoffArbiter {
  /**
   * @param {{decisionTtlMs?:number, pinTtlMs?:number, now?:() => number, logger?:{warn?:Function, info?:Function}}} [o]
   */
  constructor({ decisionTtlMs = DECISION_TTL_MS, pinTtlMs = PIN_TTL_MS, recoveryTtlMs = RECOVERY_TTL_MS, now = () => Date.now(), logger = null } = {}) {
    this.decisionTtlMs = decisionTtlMs
    this.pinTtlMs = pinTtlMs
    this.recoveryTtlMs = recoveryTtlMs
    this.now = now
    this.log = logger
    /** message_id -> {at, promise}：同一条消息只裁决一次 */
    this.decisions = new Map()
    /** 「群 + 话题键」 -> {appId, at}：本话题最后一次发言的 Bot */
    this.speakers = new Map()
    /** chat_id -> {at, promise}：默认接手人 */
    this.defaults = new Map()
    /** 「群 + 话题键」 -> {at, promise}：冷启动回填结果，空结果也缓存一会儿 */
    this.recoveries = new Map()
  }

  static keyOf(chatId, threadKey) {
    return `${chatId || ''}|${threadKey || ''}`
  }

  /**
   * 记一次 Bot 发言。同一个位置后来的覆盖先前的：只关心最后一次。
   * @param {{chatId:string, threadKey:string, appId:string}} o
   */
  noteSpeaker({ chatId, threadKey, appId }) {
    if (!chatId || !threadKey || !appId) return
    const key = HandoffArbiter.keyOf(chatId, threadKey)
    const cur = this.speakers.get(key)
    if (cur?.appId === appId) {
      cur.at = this.now()
      return
    }
    this.speakers.set(key, { appId, at: this.now() })
    // 进一堆群之后这张表会一直长：超过上限时删最旧的一条
    while (this.speakers.size > 2000) this.speakers.delete(this.speakers.keys().next().value)
  }

  /** 本话题最后一次发言的 Bot 的 app_id；没记过返回空串 */
  lastSpeaker({ chatId, threadKey }) {
    return this.speakers.get(HandoffArbiter.keyOf(chatId, threadKey))?.appId || ''
  }

  /**
   * 本群的默认接手人：最新一条发送者是 Bot 的 Pin 消息的发送者（app_id）。
   * 人发的 Pin 跳过；读 Pin 或读消息失败时按「没有默认接手人」处理并记一条日志。
   * @param {string} chatId
   * @param {{listPins?:Function, fetchSender?:Function, isBotInChat?:Function}} reader
   * @returns {Promise<string|null>}
   */
  defaultOf(chatId, reader) {
    if (!chatId || !reader?.listPins || !reader?.fetchSender) return Promise.resolve(null)
    const hit = this.defaults.get(chatId)
    if (hit && this.now() - hit.at < this.pinTtlMs) return hit.promise
    const promise = this.#readDefault(chatId, reader).catch((err) => {
      this.log?.warn?.(`读取群 ${chatId} 的 Pin 失败，按没有默认接手人处理：${err?.message || err}`)
      return null
    })
    this.defaults.set(chatId, { at: this.now(), promise })
    while (this.defaults.size > 256) this.defaults.delete(this.defaults.keys().next().value)
    return promise
  }

  async #readDefault(chatId, reader) {
    const pins = (await reader.listPins(chatId)) || []
    // 按 Pin 的创建时间从新到旧：接口本身是倒序，这里再排一次，换域名后口径变了也不会挑错
    const list = [...pins].sort((a, b) => (Number(b.createTime) || 0) - (Number(a.createTime) || 0))
    for (const p of list) {
      // Pin 列表不含消息发送者，只能按消息 id 再读一次
      const sender = await reader.fetchSender(p.messageId)
      if (!sender || sender.senderType !== 'app' || !String(sender.id || '').startsWith('cli_')) continue
      // 发送者已不在群里时视为没有设置
      if (reader.isBotInChat && !(await reader.isBotInChat(chatId, sender.id))) {
        this.log?.info?.(`群 ${chatId} 最新的 Bot Pin 来自 ${sender.id}，它已不在群里，视为没有默认接手人`)
        return null
      }
      return sender.id
    }
    return null
  }

  /**
   * 一条消息该由谁接手：话题里有 Bot 发过言就是它最后发言的那个，否则是本群的默认接手人。
   * 同一条消息只算一次；之后的调用拿同一个结果。
   * @param {{messageId:string, chatId:string, threadKey:string, threadId?:string|null, reader?:object}} o
   * @returns {Promise<{appId:string|null, source:'thread'|'history'|'pin'|null, cached:boolean}>}
   */
  choose({ messageId, chatId, threadKey, threadId = null, reader }) {
    const id = String(messageId || '')
    const hit = id ? this.decisions.get(id) : null
    if (hit && this.now() - hit.at < this.decisionTtlMs) return hit.promise.then((v) => ({ ...v, cached: true }))
    const promise = this.#resolve({ chatId, threadKey, threadId, reader }).catch(() => ({ appId: null, source: null }))
    if (id) {
      this.decisions.set(id, { at: this.now(), promise })
      while (this.decisions.size > 2000) this.decisions.delete(this.decisions.keys().next().value)
    }
    return promise.then((v) => ({ ...v, cached: false }))
  }

  async #resolve({ chatId, threadKey, threadId, reader }) {
    // 话题内且话题里有 Bot 发过言：本话题最后发言的 Bot 优先于默认接手人
    if (String(threadKey || '').startsWith('root:')) {
      const appId = this.lastSpeaker({ chatId, threadKey })
      if (appId) return { appId, source: 'thread' }
      // 表是内存的：守护进程重启后它一定是空的，而「本话题最后发言的 Bot」本来就在
      // 飞书历史里。不回填就会出现「重启后每条未 @ 消息都没人接」，见 handoff 冷启动问题
      const recovered = await this.#recoverSpeaker({ chatId, threadKey, threadId, reader })
      if (recovered) return { appId: recovered, source: 'history' }
    }
    const appId = await this.defaultOf(chatId, reader)
    return appId ? { appId, source: 'pin' } : { appId: null, source: null }
  }

  /**
   * 冷启动回填：表里没有就按话题拉一次历史，找最后一条 Bot 发言并写回表里。
   * 缓存的是**进行中的 Promise**，不是结果：重启后同一话题的多条未 @ 消息往往同时
   * 到达，逐个等请求回来再写缓存会让它们各发一次历史请求，白白放大接口限频。
   * 回填不到也缓存一会儿，避免每条未 @ 消息都去翻一次历史。读失败按「没有」处理。
   */
  #recoverSpeaker({ chatId, threadKey, threadId, reader }) {
    if (!threadId || typeof reader?.lastBotInThread !== 'function') return Promise.resolve('')
    const key = HandoffArbiter.keyOf(chatId, threadKey)
    const hit = this.recoveries.get(key)
    if (hit && this.now() - hit.at < this.recoveryTtlMs) return hit.promise
    const promise = this.#readLastBotInThread({ chatId, threadKey, threadId, reader })
    this.recoveries.set(key, { at: this.now(), promise })
    while (this.recoveries.size > 2000) this.recoveries.delete(this.recoveries.keys().next().value)
    return promise
  }

  /** 真正去读一次历史，并把结果写回 speaker 表。同话题的并发调用共用这一次请求 */
  async #readLastBotInThread({ chatId, threadKey, threadId, reader }) {
    let appId = ''
    try {
      appId = (await reader.lastBotInThread({ chatId, threadId })) || ''
    } catch (err) {
      this.log?.warn?.(`回填话题 ${threadId} 的最后发言 Bot 失败，按没有处理：${err?.message || err}`)
      appId = ''
    }
    if (appId) this.noteSpeaker({ chatId, threadKey, appId })
    return appId
  }

  /** 测试与诊断用：清空全部状态 */
  reset() {
    this.decisions.clear()
    this.speakers.clear()
    this.defaults.clear()
    this.recoveries.clear()
  }
}
