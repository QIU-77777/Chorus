import { randomUUID, createHash } from 'node:crypto'

const DEDUP_MS = 60 * 60_000
const CONTINUATION_RETENTION_MS = 60_000
const EMPTY_ANSWER_TEXT = '执行已结束，未返回文字答复。'
const emptyAnswerText = (stopReason) => stopReason ? `${EMPTY_ANSWER_TEXT}（${stopReason}）` : EMPTY_ANSWER_TEXT

/** 通用任务交付：记录与副作用按顺序执行，失败记录与会话忙闲状态独立。 */
export class TaskDelivery {
  constructor(store, transport, logger, { delegationRetentionMs = 7 * 86400000, emptyAnswerGraceMs = 5_000, retain = null } = {}) {
    this.store = store
    this.t = transport
    this.log = logger
    this.active = new Map()
    this.emptyAnswerTimers = new Map()
    this.emptyAnswerResolvers = new Map()
    this.delegationRetentionMs = Math.max(0, Number(delegationRetentionMs) || 0)
    this.emptyAnswerGraceMs = Math.max(0, Number(emptyAnswerGraceMs) || 0)
    /** 由桥接层按会话生命周期决定续接记录是否仍可承接（而不是按时间过期） */
    this.retain = typeof retain === 'function' ? retain : null
  }

  owns(record) {
    const current = this.t.taskIdentity?.() || {}
    return record.ownerId === current.ownerId && record.memberId === current.memberId
  }

  seen(messageId) {
    if (!messageId) return false
    return [...(this.store.data.acceptedMessages || []), ...Object.values(this.store.data.deliveries || {})]
      .some((x) => x.messageId === messageId && this.owns(x))
  }

  #clearEmptyAnswerTimer(taskId) {
    const timer = this.emptyAnswerTimers.get(taskId)
    if (timer) clearTimeout(timer)
    this.emptyAnswerTimers.delete(taskId)
  }

  #resolveEmptyAnswer(taskId) {
    const entry = this.emptyAnswerResolvers.get(taskId)
    if (!entry) return
    this.emptyAnswerResolvers.delete(taskId)
    entry.resolve()
  }

  #scheduleEmptyAnswerFallback(record) {
    if (record.emptyAnswerCancelled) return
    this.#clearEmptyAnswerTimer(record.taskId)
    const timer = setTimeout(() => {
      this.emptyAnswerTimers.delete(record.taskId)
      this.#deliverEmptyAnswerFallback(record).catch((err) => this.log.warn?.(`空回答兜底交付失败 ${record.taskId}: ${err.message}`))
    }, Math.max(0, record.emptyAnswerDeadline - Date.now()))
    timer.unref?.()
    this.emptyAnswerTimers.set(record.taskId, timer)
  }

  async #deliverEmptyAnswerFallback(record) {
    if (!this.owns(record) || !record.awaitingEmptyAnswer) return
    record.emptyAnswerCancelled = true
    await this.append(record, emptyAnswerText(record.stopReason), { at: Date.now() })
    record.awaitingEmptyAnswer = false
    record.emptyAnswerCancelled = false
    record.emptyAnswerTextQueued = false
    record.emptyAnswerTextReady = false
    record.emptyAnswerDeadline = null
    await this.deliver(record)
  }

  #clearRecord(taskId) {
    this.#clearEmptyAnswerTimer(taskId)
    this.#resolveEmptyAnswer(taskId)
    this.store.clearDelivery(taskId)
  }

  cancelEmptyAnswerFallback(record) {
    if (!record?.awaitingEmptyAnswer) return false
    record.emptyAnswerCancelled = true
    this.#clearEmptyAnswerTimer(record.taskId)
    this.store.saveDelivery(record)
    return true
  }

  waitForEmptyAnswer(record) {
    if (!record?.awaitingEmptyAnswer) return Promise.resolve()
    this.#scheduleEmptyAnswerFallback(record)
    let entry = this.emptyAnswerResolvers.get(record.taskId)
    if (!entry) {
      let resolve
      const promise = new Promise((done) => { resolve = done })
      entry = { promise, resolve }
      this.emptyAnswerResolvers.set(record.taskId, entry)
    }
    return entry.promise
  }

  stop() {
    for (const timer of this.emptyAnswerTimers.values()) clearTimeout(timer)
    this.emptyAnswerTimers.clear()
    this.emptyAnswerResolvers.clear()
  }

  /** 连接/会话生命周期结束时清掉不再有路由承接的续接交付记录。 */
  clearContinuations(match = null) {
    let removed = 0
    for (const [taskId, record] of Object.entries(this.store.data?.deliveries || {})) {
      if (!record || (record.continuation !== true && record.continuationPending !== true)) continue
      if (match && !match(record)) continue
      this.#clearRecord(taskId)
      removed++
    }
    return removed
  }

  async accept(msg, ctx, phase = 'running', onAccepted = null, options = {}) {
    let record = msg.taskId && this.store.data.deliveries?.[msg.taskId]
    if (record) return record
    const internal = Boolean(options.internal || msg.internal || msg.delegationTaskId)
    // receipt：收活回执，二段式。表情打在对方那条结果消息上：收到先贴敲键盘
    // （与普通任务的 accepted 同语义：已收到、处理中），自己的最终答复发出后
    // 由 cleanup 换成比心；处理失败换 CrossMark，中止只清敲键盘不补终态
    const receipt = Boolean(options.receipt || msg.receipt)
    record = { taskId: randomUUID(), ...this.t.taskIdentity?.(), messageId: msg.messageId,
      chatId: ctx.chatId, receiveIdType: ctx.receiveIdType || 'chat_id', fallbackChatId: ctx.fallbackChatId || null,
      routineId: ctx.routineId || null, replyTo: ctx.replyTo, key: ctx.key, phase, startedAt: Date.now(), internal,
      receipt, reactionMessageId: options.reactionMessageId || msg.reactionMessageId || null }
    if (record.messageId && !internal) {
      const accepted = this.store.data.acceptedMessages || (this.store.data.acceptedMessages = [])
      accepted.push({ messageId: record.messageId, ownerId: record.ownerId, memberId: record.memberId })
      if (accepted.length > 2000) accepted.splice(0, accepted.length - 2000)
    }
    // 入队内容与接收记录一起原子保存，表情请求开始前原消息已经可以恢复。
    onAccepted?.(record)
    this.store.saveDelivery(record)
    const reactionTarget = record.reactionMessageId || record.messageId
    if (reactionTarget && this.t.setTaskStatus && (record.receipt || !internal)) {
      record.getAttempted = true
      record.getUnknown = true
      this.store.saveDelivery(record)
      try {
        record.reactionId = await this.t.setTaskStatus(reactionTarget, record.receipt ? 'receipt' : 'accepted')
        record.getUnknown = false
      } catch (err) {
        record.sourceGone = Boolean(err.sourceGone)
        // 不明结果需要通过本身份的表情列表恢复，不能假定敲键盘未添加。
        record.getUnknown = err.deliveryUnknown !== false
        record.reactionError = err.message
        this.log.warn?.(`任务接收状态失败 ${record.taskId}: ${err.message}`)
      }
      this.store.saveDelivery(record)
    }
    return record
  }

  async finish(record, state) {
    if (record.phase === 'pending' || record.phase === 'cleanup') return
    record.endedAt = state.endedAt || Date.now()
    record.status = state.status
    record.stopReason = state.stopReason || null
    record.phase = 'pending'
    // 最终答复就是 [PASS]：这一轮没有新内容。不发任何文本片段，只把敲键盘换成 DONE。
    // 只裁掉文本：失败与中止的说明照旧发，那两句话用户必须看到。
    // 比较不区分大小写：提示词仍只写 [PASS]，但模型偶尔写成 [pass] 或 [Pass]，
    // 认不出来就会把这三个字发进群里。
    if (state.status === 'done' && String(state.finalText || '').trim().toLowerCase() === '[pass]') {
      record.pieces = []
      record.awaitingEmptyAnswer = false
      record.emptyAnswerCancelled = false
      record.emptyAnswerTextQueued = false
      record.emptyAnswerTextReady = false
      record.emptyAnswerDeadline = null
      this.#clearEmptyAnswerTimer(record.taskId)
      this.store.saveDelivery(record)
      return
    }
    if (state.status === 'done' && !String(state.finalText || '').trim() && this.emptyAnswerGraceMs > 0) {
      record.pieces = []
      record.awaitingEmptyAnswer = true
      record.emptyAnswerCancelled = false
      record.emptyAnswerTextQueued = false
      record.emptyAnswerTextReady = false
      record.emptyAnswerDeadline = Date.now() + this.emptyAnswerGraceMs
      this.store.saveDelivery(record)
      this.#scheduleEmptyAnswerFallback(record)
      return
    }
    let body = state.status === 'done' ? (state.finalText || emptyAnswerText(state.stopReason))
      : state.status === 'failed' ? `执行失败：${String(state.error?.message || '未知错误').slice(0, 500)}`
      : '执行已中止。'
    record.pieces = []
    record.awaitingEmptyAnswer = false
    record.emptyAnswerCancelled = false
    record.emptyAnswerTextQueued = false
    record.emptyAnswerTextReady = false
    record.emptyAnswerDeadline = null
    this.#clearEmptyAnswerTimer(record.taskId)
    await this.#appendPieces(record, body, '', state.status === 'done')
    this.store.saveDelivery(record)
  }

  /** 追加一条迟到助手消息。同一事件重复到达时保留原片段与 uuid。 */
  async append(record, text, { messageId = null, runId = null, at = Date.now() } = {}) {
    if (!record || !this.owns(record)) return false
    const normalized = String(text || '').trim()
    if (record.awaitingEmptyAnswer && normalized && normalized.toLowerCase() !== '[pass]') {
      record.emptyAnswerCancelled = true
      record.emptyAnswerTextQueued = true
      this.#clearEmptyAnswerTimer(record.taskId)
    }
    const entries = record.continuations || (record.continuations = [])
    const textHash = createHash('sha256').update(String(text)).digest('hex')
    // 有消息 ID 时使用稳定键；重复事件的 at 可能变化。
    const key = messageId ? `${messageId}:${textHash}`
      : createHash('sha256').update(`${runId}:${at}:${text}`).digest('hex')
    if (entries.some((entry) => entry.key === key)) return false
    entries.push({ key, text, runId, at, ...(messageId ? { messageId } : {}) })
    record.continuation = true
    record.phase = 'pending'
    let added = 0
    if (record.status === 'done' && String(text).trim().toLowerCase() !== '[pass]') {
      added = await this.#appendPieces(record, text, `continuation:${key}`)
      record.emptyAnswerTextReady = true
    }
    record.phase = 'pending'
    this.store.saveDelivery(record)
    return added > 0
  }

  async #appendPieces(record, body, namespace = '', mentions = true) {
    if (mentions && this.t.resolveMentions) {
      try {
        body = await this.t.resolveMentions(record.chatId, body)
      } catch (err) {
        this.log.warn?.(`任务 ${record.taskId} mention 解析失败: ${err.message}`)
      }
    }
    let texts
    try {
      texts = this.t.splitText?.(body) || [body]
    } catch (err) {
      texts = [body]
      record.deliveryError = err.message
      this.log.warn?.(`任务 ${record.taskId} 答复分片失败: ${err.message}`)
    }
    const pieces = texts.map((text, index) => ({
      text,
      uuid: createHash('sha256').update(`${record.ownerId}:${record.memberId}:${record.taskId}${namespace ? `:${namespace}` : ''}:${index}`).digest('hex').slice(0, 40),
      ...(record.deliveryError ? { blocked: true, error: record.deliveryError } : {}),
    }))
    record.pieces = [...(record.pieces || []), ...pieces]
    return pieces.length
  }

  deliver(record) {
    if (!this.owns(record)) {
      this.log.warn?.(`任务身份已改变，保留原身份交付记录 ${record.taskId}`)
      return Promise.resolve()
    }
    if (this.active.has(record.taskId)) {
      return this.active.get(record.taskId).then(() => {
        if ((record.pieces || []).some((piece) => !piece.messageId)) {
          record.phase = 'pending'
          this.store.saveDelivery(record)
        }
        return this.deliver(record)
      })
    }
    const promise = this._deliver(record).catch((err) => {
      this.log.warn?.(`任务交付失败 ${record.taskId}: ${err.message}`)
    }).finally(() => {
      this.active.delete(record.taskId)
      if (record.emptyAnswerTextReady) {
        record.awaitingEmptyAnswer = false
        record.emptyAnswerCancelled = false
        record.emptyAnswerTextQueued = false
        record.emptyAnswerTextReady = false
        record.emptyAnswerDeadline = null
        this.store.saveDelivery(record)
      }
      if (!record.awaitingEmptyAnswer) this.#resolveEmptyAnswer(record.taskId)
    })
    this.active.set(record.taskId, promise)
    return promise
  }

  async _deliver(record) {
    if (record.phase === 'pending') {
      for (const piece of record.pieces || []) {
        if (!this.owns(record)) return
        if (piece.messageId) continue
        if (piece.blocked || (piece.attemptedAt && piece.unknown !== false && Date.now() - piece.attemptedAt >= DEDUP_MS)) {
          this.log.warn?.(`任务交付暂停 ${record.taskId}: ${piece.blocked ? (piece.error || '接口明确拒绝') : '结果不明且已超过去重窗口'}`)
          return
        }
        // 首次请求起点永不刷新。请求尚在进行时也视为结果不明。
        const priorUnknown = Boolean(piece.attemptedAt && piece.unknown !== false)
        piece.attemptedAt ??= Date.now()
        piece.unknown = true
        this.store.saveDelivery(record)
        try {
          const options = { replyTo: record.fallback ? null : record.replyTo, uuid: piece.uuid, requireMessageId: true, attemptedAt: piece.attemptedAt }
          const messageId = record.receiveIdType === 'open_id'
            ? await this.t.sendDirectText(record.chatId, piece.text, options)
            : await this.t.sendText(record.chatId, piece.text, options)
          if (typeof messageId !== 'string' || !messageId.trim()) throw new Error('消息发送未返回有效消息 ID')
          piece.messageId = messageId
          piece.unknown = false
        } catch (err) {
          // 先前不明请求可能成功，即使本次明确拒绝也不能消除原来的不明结果。
          piece.unknown = priorUnknown || err.deliveryUnknown !== false
          piece.error = err.message
          piece.blocked = Boolean(err.permanent && !piece.unknown)
          if (err.permanent && err.deliveryUnknown === false && record.receiveIdType === 'open_id' && record.fallbackChatId && !record.fallback) {
            record.fallback = true
            record.chatId = record.fallbackChatId
            record.receiveIdType = 'chat_id'
            record.replyTo = null
            piece.blocked = false
            this.store.saveDelivery(record)
            return this._deliver(record)
          }
          if (err.sourceGone && !piece.unknown && record.replyTo && !record.fallback) {
            record.fallback = true
            piece.blocked = false
            this.store.saveDelivery(record)
            return this._deliver(record)
          }
          this.store.saveDelivery(record)
          this.log.warn?.(`任务交付失败 ${record.taskId}: ${err.message}`)
          return
        }
        this.store.saveDelivery(record)
      }
      record.phase = 'cleanup'
      this.store.saveDelivery(record)
    }
    if (record.phase !== 'cleanup') return
    await this.cleanup(record)
  }

  async cancel(record) {
    if (!record || !this.owns(record)) return
    record.status = 'aborted'
    record.phase = 'cleanup'
    this.store.saveDelivery(record)
    await this.deliver(record)
  }

  async cleanup(record) {
    if (!this.owns(record) || record.reactionBlocked) return
    // 收活回执二段式的第二段：收到对方结果时贴了敲键盘，自己的最终答复发出后
    // 换成比心（FINGERHEART）——委托闭环的致意；处理失败换 CrossMark。
    // 中止只清敲键盘，不补终态——这一轮没有产出。
    if (record.receipt && (record.reactionMessageId || record.messageId) && !record.sourceGone) {
      const target = record.reactionMessageId || record.messageId
      try {
        if (!record.getCleared) {
          // 添加请求结果不明时，查询本应用的敲键盘；已知 ID 直接删除。
          const id = record.reactionId || (record.getUnknown && await this.t.findTaskStatus?.(target, 'receipt'))
          if (record.getUnknown && !id) {
            this.log.warn?.(`收活回执表情结果仍不明，保留清理记录 ${record.taskId}`)
            return
          }
          if (id) await this.t.clearTaskStatus?.(target, id)
          record.getCleared = true
          this.store.saveDelivery(record)
        }
        if (!this.owns(record)) return
        if (!record.completionPosted && (record.status === 'done' || record.status === 'failed')) {
          await this.t.setTaskStatus?.(target, record.status === 'done' ? 'receiptDone' : 'failed')
          record.completionPosted = true
          this.store.saveDelivery(record)
        }
      } catch (err) {
        record.sourceGone = Boolean(err.sourceGone)
        record.reactionBlocked = Boolean(err.permanent && !err.sourceGone)
        record.reactionError = err.message
        this.store.saveDelivery(record)
        this.log.warn?.(`任务表情清理失败 ${record.taskId}: ${err.message}`)
        if (!record.sourceGone) return
      }
    } else if (!record.receipt && record.messageId && !record.sourceGone) {
      try {
        if (!record.getCleared) {
          // 添加请求结果不明时，查询本应用的敲键盘；已知 ID 直接删除。
          const id = record.reactionId || (record.getUnknown && await this.t.findTaskStatus?.(record.messageId, 'accepted'))
          if (record.getUnknown && !id) {
            this.log.warn?.(`任务接收表情结果仍不明，保留清理记录 ${record.taskId}`)
            return
          }
          if (id) await this.t.clearTaskStatus?.(record.messageId, id)
          record.getCleared = true
          this.store.saveDelivery(record)
        }
        if (!this.owns(record)) return
        if (!record.completionPosted && (record.status === 'done' || record.status === 'failed')) {
          await this.t.setTaskStatus?.(record.messageId, record.status)
          record.completionPosted = true
          this.store.saveDelivery(record)
        }
      } catch (err) {
        record.sourceGone = Boolean(err.sourceGone)
        record.reactionBlocked = Boolean(err.permanent && !err.sourceGone)
        record.reactionError = err.message
        this.store.saveDelivery(record)
        this.log.warn?.(`任务表情清理失败 ${record.taskId}: ${err.message}`)
        if (!record.sourceGone) return
      }
    }
    // 空回答兜底、委托回传和迟到文字都需要保留原投递位置。
    if (record.awaitingEmptyAnswer || record.continuation || record.delegationTaskId) {
      if (!this.#retainRecord(record)) {
        this.#clearRecord(record.taskId)
        return
      }
      record.phase = 'returned'
      record.returnedAt = Date.now()
      this.store.saveDelivery(record)
      return
    }
    this.#clearRecord(record.taskId)
  }

  #retainRecord(record) {
    if (record.awaitingEmptyAnswer || !record.returnedAt) return true
    const age = Date.now() - record.returnedAt
    if (record.continuation) {
      if (this.retain) return this.retain(record)
      return age <= CONTINUATION_RETENTION_MS
    }
    return Boolean(record.delegationTaskId && age <= this.delegationRetentionMs)
  }

  sweepExpiredDelegations() {
    for (const record of Object.values(this.store.data?.deliveries || {})) {
      if (this.owns(record) && record.phase === 'returned' && !this.#retainRecord(record)) this.#clearRecord(record.taskId)
    }
  }

  async reconcile() {
    const queued = new Set(Object.values(this.store.data.queue || {}).flat().map((x) => x.taskId))
    for (const record of Object.values(this.store.data.deliveries || {})) {
      if (!this.owns(record)) continue
      if (record.awaitingEmptyAnswer) {
        if (record.emptyAnswerTextQueued) {
          record.phase = 'pending'
          this.store.saveDelivery(record)
        } else {
          if (record.emptyAnswerCancelled) {
            record.emptyAnswerCancelled = false
            record.emptyAnswerDeadline = Date.now() + this.emptyAnswerGraceMs
            this.store.saveDelivery(record)
          }
          if (Date.now() >= record.emptyAnswerDeadline) await this.#deliverEmptyAnswerFallback(record)
          else this.#scheduleEmptyAnswerFallback(record)
        }
      }
      if (record.phase === 'returned' && !this.#retainRecord(record)) {
        this.#clearRecord(record.taskId)
        continue
      }
      if (record.phase === 'queued' && queued.has(record.taskId)) continue
      if (record.phase === 'running') {
        // 活跃进程的检查不改变正在执行的任务；启动恢复由 Bridge 传入运行集合。
        if (this.live?.(record.taskId)) continue
        await this.finish(record, { status: 'aborted', finalText: '' })
      } else if (record.phase === 'queued') {
        await this.cancel(record)
        continue
      }
      await this.deliver(record)
    }
  }
}
