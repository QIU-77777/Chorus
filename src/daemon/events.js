/**
 * 进程内事件总线 + SSE 推送。
 *
 * 为什么保留一小段回放缓冲：浏览器的 EventSource 断线重连会带 Last-Event-ID，
 * 重放缓冲里的事件可以避免页面在重连间隙漏掉「成员已启动」「向导已完成」这类一次性状态变化。
 * 缓冲放不下（断得太久）时前端应重新拉一次列表，所以 hello 事件带 `resync:true`。
 */
const RING_SIZE = 200
const HEARTBEAT_MS = 15_000

export class EventBus {
  constructor({ heartbeatMs = HEARTBEAT_MS } = {}) {
    this.seq = 0
    this.ring = []
    this.clients = new Set()
    this.heartbeatMs = heartbeatMs
    this.timer = null
  }

  /**
   * @param {string} type 形如 `member.status`、`flow.updated`；点号前的部分是 topic
   * @param {object} data 必须是可 JSON 序列化的对象，且不得含密钥明文
   */
  emit(type, data = {}) {
    const evt = { id: ++this.seq, type, data }
    this.ring.push(evt)
    if (this.ring.length > RING_SIZE) this.ring.shift()
    for (const c of this.clients) this.#write(c, evt)
    return evt
  }

  #write(client, evt) {
    if (client.topics && !client.topics.has(evt.type.split('.')[0])) return
    try {
      client.res.write(`id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`)
    } catch {
      this.clients.delete(client)
    }
  }

  /**
   * 接管一个响应作为 SSE 流。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {{topics?: string[]}} [opts]
   */
  attach(req, res, { topics } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const client = { res, topics: topics?.length ? new Set(topics) : null }
    const last = Number(req.headers['last-event-id'])
    const oldest = this.ring[0]?.id ?? this.seq + 1
    const resync = Number.isFinite(last) && last > 0 ? last + 1 < oldest : false
    res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ lastEventId: this.seq, resync })}\n\n`)
    if (Number.isFinite(last) && last > 0) {
      for (const evt of this.ring) if (evt.id > last) this.#write(client, evt)
    }
    this.clients.add(client)
    this.#ensureHeartbeat()
    const drop = () => {
      this.clients.delete(client)
      if (!this.clients.size) this.#stopHeartbeat()
    }
    req.on('close', drop)
    res.on('close', drop)
  }

  #ensureHeartbeat() {
    if (this.timer) return
    this.timer = setInterval(() => {
      for (const c of this.clients) {
        try {
          c.res.write(': ping\n\n')
        } catch {
          this.clients.delete(c)
        }
      }
    }, this.heartbeatMs)
    this.timer.unref?.()
  }

  #stopHeartbeat() {
    clearInterval(this.timer)
    this.timer = null
  }

  /** 关闭所有 SSE 连接（守护进程退出前） */
  closeAll() {
    for (const c of this.clients) {
      try {
        c.res.end()
      } catch {
        /* 已断开 */
      }
    }
    this.clients.clear()
    this.#stopHeartbeat()
  }
}
