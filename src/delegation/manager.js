import { randomUUID } from 'node:crypto'

const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const RETURN_PENDING = new Set(['pending', 'group_pending', 'internal_queued'])

function statusLabel(status) {
  return status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'cancelled'
}

/** 单守护进程内的主从委托与可靠回传。 */
export class DelegationManager {
  constructor({ store, getLive, now = () => Date.now(), returnWindowMs = 1500, retryMs = 250, maxReturnRetryMs = 30000, recoveryMs = 30000, maxDepth = 5, maxDelegationsPerWindow = 10, delegationWindowMs = 600000, cleanupIntervalMs = 60000, logger = console }) {
    if (!store) throw new Error('DelegationManager 需要 store')
    this.store = store
    this.getLive = getLive || (() => null)
    this.now = now
    this.returnWindowMs = Math.max(0, Number(returnWindowMs) || 0)
    this.retryMs = Math.max(10, Number(retryMs) || 250)
    /** 回传被拒（对方并发满）后的退避上限：每拒一次翻倍，直到这个值 */
    this.maxReturnRetryMs = Math.max(this.retryMs, Number(maxReturnRetryMs) || 30000)
    this.recoveryMs = Math.max(1000, Number(recoveryMs) || 30000)
    this.maxDepth = Math.max(1, Number(maxDepth) || 5)
    this.maxDelegationsPerWindow = Math.max(1, Number(maxDelegationsPerWindow) || 10)
    this.delegationWindowMs = Math.max(1000, Number(delegationWindowMs) || 600000)
    this.cleanupIntervalMs = Math.max(1000, Number(cleanupIntervalMs) || 60000)
    this.logger = logger
    this.timers = new Map()
    this.timer = null
    this.lastCleanupAt = 0
    this.stopping = false
    this.reactionChains = new Map()
    this.pendingReactions = new Set()
  }

  async start() {
    this.stopping = false
    await this.store.start()
    this.#trackReaction(this.#recoverReactions())
    this.timer = setInterval(() => this.tick().catch((error) => this.logger.warn?.(`主从回传调度失败: ${error.message}`)), this.retryMs)
    this.timer.unref?.()
  }

  async stop() {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    let timer
    await Promise.race([
      this.whenReactionsIdle(),
      new Promise((resolve) => { timer = setTimeout(resolve, 1000) }),
    ])
    clearTimeout(timer)
    await this.store.stop()
  }

  async whenReactionsIdle() {
    while (this.pendingReactions.size) await Promise.allSettled([...this.pendingReactions])
  }

  #trackReaction(promise) {
    const tracked = promise.catch((error) => this.logger.warn?.(`委托表情更新失败: ${error.message}`))
    this.pendingReactions.add(tracked)
    tracked.finally(() => this.pendingReactions.delete(tracked)).catch(() => {})
    return tracked
  }

  #queueReaction(task, status) {
    const prior = this.reactionChains.get(task.id) || Promise.resolve()
    const run = prior.catch(() => {}).then(() => this.stopping ? undefined : this.#react(task, status))
    this.reactionChains.set(task.id, run)
    run.finally(() => {
      if (this.reactionChains.get(task.id) === run) this.reactionChains.delete(task.id)
    }).catch(() => {})
    return this.#trackReaction(run)
  }

  async getTask(id) {
    return this.store.getTask(id)
  }

  async onBotMessage({ memberId, msg, ctx }) {
    if (!memberId || !msg?.isGroup) return { kind: 'none' }
    const fromMemberId = msg.senderMemberId || null
    if (!fromMemberId || fromMemberId === memberId) return { kind: 'none' }

    await this.store.mutate((draft) => {
      draft.mentions[msg.messageId] = {
        messageId: msg.messageId,
        fromMemberId,
        toMemberId: memberId,
        chatId: msg.chatId,
        threadId: msg.threadId || msg.rootId || '',
        at: this.now(),
      }
      return { type: 'mention.received' }
    })

    const mapped = msg.messageId ? await this.store.findByReturnMessageId(msg.messageId) : null
    if (mapped && mapped.returnTo === memberId) {
      const current = await this.store.getTask(mapped.id)
      if (current.returnState !== 'pending') {
        const claimed = current.groupMessageId === msg.messageId || (current.claimedReturnMessageIds || []).includes(msg.messageId)
        return claimed ? { kind: 'return_duplicate', task: current } : { kind: 'none' }
      }
      await this.#claimGroup(mapped.id, msg.messageId)
      return { kind: 'return', task: await this.store.getTask(mapped.id) }
    }

    if (!msg.mentionedMe) return { kind: 'none' }

    // 完成报告和 mention 事件可能竞争。若同一对 Bot 刚有委托，先等交付报告写入消息映射。
    const candidates = await this.store.listTasks({ fromMemberId: memberId, toMemberId: fromMemberId, returnState: 'pending' })
    if (candidates.length) {
      if (msg.messageId) {
        const deadline = this.now() + Math.min(300, this.returnWindowMs || 300)
        while (this.now() < deadline) {
          const found = await this.store.findByReturnMessageId(msg.messageId)
          if (found) {
            const current = await this.store.getTask(found.id)
            if (current.returnState !== 'pending') {
              const claimed = current.groupMessageId === msg.messageId || (current.claimedReturnMessageIds || []).includes(msg.messageId)
              return claimed ? { kind: 'return_duplicate', task: current } : { kind: 'none' }
            }
            await this.#claimGroup(found.id, msg.messageId)
            return { kind: 'return', task: await this.store.getTask(found.id) }
          }
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      // 可能是回传 mention 已到、完成报告尚未落盘。按普通消息处理，避免创建反向委托。
      return { kind: 'none' }
    }

    const businessKey = `${fromMemberId}|${msg.messageId}|${memberId}`
    const existing = await this.store.findByBusinessKey(businessKey)
    if (existing) return { kind: 'delegation', task: existing }

    const threadId = msg.threadId || msg.rootId || ''
    const since = this.now() - this.delegationWindowMs
    const recent = (await this.store.listTasks()).filter((task) => task.source?.chatId === msg.chatId && (task.source?.threadId || '') === threadId && (task.createdAt || 0) >= since)
    if (recent.length >= this.maxDelegationsPerWindow) return { kind: 'blocked', reason: 'delegation_budget' }

    const origin = msg.messageId ? await this.store.findByReturnMessageId(msg.messageId) : null
    const depth = origin ? origin.depth + 1 : 0
    if (depth > this.maxDepth) return { kind: 'blocked', reason: 'delegation_depth_limit' }

    const id = `del_${randomUUID()}`
    const task = {
      id,
      businessKey,
      parentTaskId: origin?.id || null,
      depth,
      fromMemberId,
      toMemberId: memberId,
      returnTo: fromMemberId,
      source: {
        chatId: msg.chatId,
        chatName: msg.chatName || '',
        threadId: msg.threadId || msg.rootId || '',
        rootId: msg.rootId || null,
        messageId: msg.messageId,
        sessionKey: ctx?.key || msg.key || null,
      },
      text: String(msg.text || '').slice(0, 20000),
      executionState: 'queued',
      returnState: 'pending',
      resultText: '',
      error: null,
      runId: null,
      returnMessageIds: [],
      createdAt: this.now(),
      updatedAt: this.now(),
      dispatchedAt: null,
      startedAt: null,
      completedAt: null,
      fallbackAt: null,
    }
    await this.store.mutate((draft) => {
      draft.tasks[id] = task
      return { type: 'task.created', taskId: id }
    })
    await this.#dispatch(task)
    return { kind: 'delegation', task: await this.store.getTask(id) }
  }

  async #dispatch(task) {
    const live = this.getLive(task.toMemberId)
    if (!live?.bridge?.runPrompt) return
    if (task.dispatchedAt && live.bridge.hasDelegationTask?.(task.id)) return
    if (task.dispatchedAt && this.now() - task.dispatchedAt < this.recoveryMs) return
    const msg = {
      ...task.source,
      messageId: null,
      text: this.#delegationPrompt(task),
      originalText: task.text,
      isGroup: true,
      isBot: true,
      mentionedMe: true,
      sender: { id: task.fromMemberId, name: task.fromMemberId, isBot: true },
      senderMemberId: task.fromMemberId,
      delegationTaskId: task.id,
      internal: true,
    }
    const ctx = { key: task.source.sessionKey, chatId: task.source.chatId, replyTo: task.source.rootId }
    await this.store.mutate((draft) => {
      const current = draft.tasks[task.id]
      if (!current || current.executionState !== 'queued') return { type: 'task.dispatch_skipped', taskId: task.id }
      current.dispatchedAt = this.now()
      current.updatedAt = this.now()
      return { type: 'task.dispatched', taskId: task.id }
    })
    try {
      await live.bridge.runPrompt(msg, ctx)
    } catch (error) {
      await this.onTaskRejected({ taskId: task.id, memberId: task.toMemberId, error })
    }
  }

  #delegationPrompt(task) {
    return [
      '【委托任务】',
      `delegationTaskId: ${task.id}`,
      `委托方: ${task.fromMemberId}`,
      `执行方: ${task.toMemberId}`,
      '',
      task.text,
    ].join('\n')
  }

  async onTaskStarted({ taskId, memberId }) {
    const before = await this.store.getTask(taskId)
    if (!before || before.toMemberId !== memberId || TERMINAL.has(before.executionState)) return
    if (before.executionState === 'running') return
    await this.store.mutate((draft) => {
      const task = draft.tasks[taskId]
      if (!task || task.toMemberId !== memberId || TERMINAL.has(task.executionState)) return { type: 'task.start_ignored', taskId }
      if (task.executionState === 'running') return { type: 'task.start_ignored', taskId }
      task.executionState = 'running'
      task.startedAt = this.now()
      task.updatedAt = this.now()
      return { type: 'task.started', taskId }
    })
    await this.#queueReaction(before, 'accepted')
  }

  async onTaskRejected({ taskId, memberId, error }) {
    const task = await this.store.getTask(taskId)
    if (!task || task.toMemberId !== memberId || TERMINAL.has(task.executionState)) return
    await this.#finish(taskId, { status: 'failed', finalText: '', error: error?.message || String(error || '任务被拒绝'), runId: task.runId, messageIds: task.returnMessageIds || [] })
  }

  async onChildDelivery({ taskId, memberId, status, finalText = '', error = null, runId = null, messageIds = [] }) {
    const task = await this.store.getTask(taskId)
    if (!task || task.toMemberId !== memberId || TERMINAL.has(task.executionState)) return
    await this.#finish(taskId, { status, finalText, error, runId, messageIds })
  }

  async #finish(taskId, result) {
    const executionState = result.status === 'done' ? 'completed' : result.status === 'failed' ? 'failed' : 'cancelled'
    const task = await this.store.mutate((draft) => {
      const current = draft.tasks[taskId]
      if (!current || TERMINAL.has(current.executionState)) return { type: 'task.finish_ignored', taskId }
      current.executionState = executionState
      current.resultText = String(result.finalText || '')
      current.error = result.error ? String(result.error.message || result.error) : null
      current.runId = result.runId || current.runId
      current.returnMessageIds = [...new Set([...(current.returnMessageIds || []), ...(result.messageIds || [])])]
      current.completedAt = this.now()
      current.updatedAt = this.now()
      current.returnState = 'pending'
      current.fallbackAt = this.now() + this.returnWindowMs
      return { type: 'task.completed', taskId }
    })
    const finished = await this.store.getTask(taskId)
    if (!finished) return
    this.#queueReaction(finished, result.status)
    await this.#matchMentions(finished)
    this.#schedule(taskId)
  }

  /**
   * 把委托的进行状态同步到源消息的表情上：开始敲键盘（Typing），完成 DONE，失败 CrossMark，中止只清敲键盘。
   * 用执行方（被 @ 的 bot）自己的身份操作；清除旧表情失败时保留原状态，不能叠加终态表情。
   */
  async #react(task, status) {
    const messageId = task?.source?.messageId
    const transport = this.getLive(task?.toMemberId)?.transport
    if (!messageId || (!transport?.setTaskStatus && !transport?.clearTaskStatus)) return
    const emoji = { accepted: 'accepted', done: 'done', failed: 'failed' }[status] || null
    const current = await this.store.getTask(task.id) || task
    if (current.reactionId) {
      if (!transport.clearTaskStatus) {
        this.logger.warn?.(`清除委托表情失败 ${task.id}: 当前频道不支持删除表情`)
        return
      }
      try {
        await transport.clearTaskStatus(messageId, current.reactionId)
      } catch (error) {
        let confirmedAbsent = false
        if (transport.findTaskStatus) {
          try { confirmedAbsent = !(await transport.findTaskStatus(messageId, current.reactionState || 'accepted')) } catch { /* 查询失败时不能确认已清除 */ }
        }
        if (!confirmedAbsent) {
          this.logger.warn?.(`清除委托表情失败 ${task.id}: ${error.message}`)
          return
        }
      }
      if (this.stopping) return
      await this.#saveReaction(task.id, null, emoji ? null : status, 'task.reaction_cleared')
    }
    if (!emoji) {
      await this.#saveReaction(task.id, null, status, 'task.reaction_cleared')
      return
    }
    if (!transport.setTaskStatus) return
    try {
      const reactionId = await transport.setTaskStatus(messageId, emoji)
      if (this.stopping) return
      await this.#saveReaction(task.id, reactionId || null, emoji, 'task.reaction')
    } catch (error) {
      this.logger.warn?.(`更新委托表情失败 ${task.id}: ${error.message}`)
    }
  }

  async #saveReaction(taskId, reactionId, reactionState, type) {
    await this.store.mutate((draft) => {
      const current = draft.tasks[taskId]
      if (!current) return { type: 'task.reaction_ignored', taskId }
      current.reactionId = reactionId
      current.reactionState = reactionState
      current.updatedAt = this.now()
      return { type, taskId, value: reactionState }
    })
  }

  #desiredReactionState(task) {
    if (task.executionState === 'running') return 'accepted'
    if (task.executionState === 'completed') return 'done'
    if (task.executionState === 'failed') return 'failed'
    if (task.executionState === 'cancelled') return 'aborted'
    return null
  }

  #needsReactionRecovery(task) {
    if (!task?.source?.messageId || !this.getLive(task.toMemberId)?.transport) return false
    const desired = this.#desiredReactionState(task)
    if (!desired || task.reactionState === desired) return false
    return true
  }

  async #recoverReactions() {
    for (const task of await this.store.listTasks()) {
      if (this.#needsReactionRecovery(task)) this.#queueReaction(task, this.#desiredReactionState(task))
    }
  }

  async #recoverMemberReactions(memberId) {
    for (const task of await this.store.listTasks({ toMemberId: memberId })) {
      if (this.#needsReactionRecovery(task)) this.#queueReaction(task, this.#desiredReactionState(task))
    }
  }

  async #matchMentions(task) {
    for (const messageId of task.returnMessageIds || []) {
      const mention = this.store.data.mentions[messageId]
      if (mention && mention.fromMemberId === task.toMemberId && mention.toMemberId === task.returnTo) {
        await this.#claimGroup(task.id, messageId)
        return
      }
    }
  }

  async #claimGroup(taskId, messageId) {
    const task = await this.store.mutate((draft) => {
      const current = draft.tasks[taskId]
      if (!current || current.returnState !== 'pending') return { type: 'return.claim_ignored', taskId }
      current.returnState = 'group_pending'
      current.groupMessageId = messageId
      current.returnRetries = 0
      current.updatedAt = this.now()
      return { type: 'return.group_claimed', taskId }
    })
    if (task) this.#clearTimer(taskId)
  }

  async onMentionEvent(event) {
    if (!event?.messageId) return null
    await this.store.mutate((draft) => {
      draft.mentions[event.messageId] = { ...event, at: this.now() }
      return { type: 'mention.received', taskId: null }
    })
    const task = await this.store.findByReturnMessageId(event.messageId)
    if (!task || task.returnTo !== event.toMemberId || task.toMemberId !== event.fromMemberId) return null
    await this.#claimGroup(task.id, event.messageId)
    return this.store.getTask(task.id)
  }

  async onReturnRejected({ taskId, memberId }) {
    await this.store.mutate((draft) => {
      const task = draft.tasks[taskId]
      if (!task || task.returnTo !== memberId || !RETURN_PENDING.has(task.returnState)) return { type: 'return.reject_ignored', taskId }
      task.returnState = 'pending'
      // 对方并发满才会被拒：按指数退避重试，否则每 retryMs（默认 250ms）都会
      // 唤醒一次 → 撞上限 → 退回，既空转又每次全量重写任务板
      task.returnRetries = (task.returnRetries || 0) + 1
      const backoff = this.retryMs * 2 ** Math.min(task.returnRetries - 1, 10)
      task.fallbackAt = this.now() + Math.min(backoff, this.maxReturnRetryMs)
      task.updatedAt = this.now()
      return { type: 'return.rejected', taskId }
    })
  }

  async acknowledgeReturn({ taskId, memberId, via }) {
    await this.store.mutate((draft) => {
      const task = draft.tasks[taskId]
      if (!task || task.returnTo !== memberId || !RETURN_PENDING.has(task.returnState)) return { type: 'return.ack_ignored', taskId }
      task.returnState = 'acknowledged'
      task.acknowledgedVia = via === 'group' ? 'group' : 'internal'
      task.acknowledgedAt = this.now()
      // 交付成功，退避计数归零：同一任务后续若再被拒重新从 retryMs 起步
      task.returnRetries = 0
      task.updatedAt = this.now()
      return { type: 'return.acknowledged', taskId }
    })
    this.#clearTimer(taskId)
  }

  /**
   * 立即重试某个成员的 pending 回传。
   * onlyRejected=true 时只处理「被并行上限拒过」的任务（returnRetries > 0）：
   * 运行结束、额度刚释放时用这个口径。刚完成、还处在 returnWindowMs 群内回传
   * 等待期的任务不能被这里抢跑，否则会破坏「群里 @ 回帖」与「内部回传」的竞争窗口
   * （见 delegation 的群 mention 优先规则）。
   */
  async retryForMember(memberId, { onlyRejected = false } = {}) {
    if (!onlyRejected) this.#trackReaction(this.#recoverMemberReactions(memberId))
    for (const task of await this.store.listTasks({ returnTo: memberId, returnState: 'pending' })) {
      if (onlyRejected && !(Number(task.returnRetries) > 0)) continue
      await this.#wakeParent(task)
    }
  }

  #schedule(taskId) {
    this.#clearTimer(taskId)
    const timer = setTimeout(() => this.#wakeParent(taskId).catch((error) => this.logger.warn?.(`内部唤醒失败 ${taskId}: ${error.message}`)), Math.max(0, this.returnWindowMs))
    timer.unref?.()
    this.timers.set(taskId, timer)
  }

  #clearTimer(taskId) {
    const timer = this.timers.get(taskId)
    if (timer) clearTimeout(timer)
    this.timers.delete(taskId)
  }

  async #wakeParent(taskOrId) {
    const task = typeof taskOrId === 'string' ? await this.store.getTask(taskOrId) : taskOrId
    if (!task || task.returnState !== 'pending' || !TERMINAL.has(task.executionState)) return
    const claimed = await this.store.mutate((draft) => {
      const current = draft.tasks[task.id]
      if (!current || current.returnState !== 'pending' || !TERMINAL.has(current.executionState)) return { type: 'return.wake_ignored', taskId: task.id }
      current.returnState = 'internal_queued'
      current.claimedReturnMessageIds = [...(current.returnMessageIds || [])]
      current.updatedAt = this.now()
      return { type: 'return.internal_claimed', taskId: task.id, value: structuredClone(current) }
    })
    if (!claimed) return
    const live = this.getLive(task.returnTo)
    if (!live?.bridge?.runPrompt) {
      await this.store.mutate((draft) => {
        const current = draft.tasks[task.id]
        if (current?.returnState === 'internal_queued') {
          current.returnState = 'pending'
          current.fallbackAt = this.now() + (this.maxReturnRetryMs || 30_000)
        }
        return { type: 'return.waiting_member', taskId: task.id }
      })
      return
    }
    const reason = task.error ? '委托任务执行失败，桥接层自动回传错误。' : '执行方未在群内 @ 你，桥接层自动回传结果。'
    // 收活回执打在执行方最后一条结果消息上（碰拳）；没有可见结果消息时跳过
    const lastReturnMessageId = [...(task.returnMessageIds || [])].filter(Boolean).pop() || null
    const msg = {
      messageId: null,
      reactionMessageId: lastReturnMessageId,
      text: [
        '【委托任务结果】',
        `taskId: ${task.id}`,
        `委托方: ${task.fromMemberId}`,
        `执行方: ${task.toMemberId}`,
        `状态: ${statusLabel(task.executionState)}`,
        `唤醒原因：${reason}`,
        '',
        '结果：',
        task.resultText || task.error || '（没有文字结果）',
      ].join('\n'),
      isGroup: true,
      isBot: false,
      mentionedMe: false,
      internal: true,
      chatId: task.source.chatId,
      chatName: task.source.chatName,
      rootId: task.source.rootId,
      threadId: task.source.threadId,
      key: task.source.sessionKey,
      sender: null,
      delegationReturnId: task.id,
    }
    const ctx = { key: task.source.sessionKey, chatId: task.source.chatId, replyTo: task.source.rootId }
    try {
      await live.bridge.runPrompt(msg, ctx)
    } catch (error) {
      await this.store.mutate((draft) => {
        const current = draft.tasks[task.id]
        if (current?.returnState === 'internal_queued') {
          current.returnState = 'pending'
          current.fallbackAt = this.now() + this.retryMs
        }
        return { type: 'return.wake_failed', taskId: task.id }
      })
    }
  }

  async tick() {
    if (this.now() - this.lastCleanupAt >= this.cleanupIntervalMs) {
      await this.store.cleanup?.()
      this.lastCleanupAt = this.now()
    }
    for (const task of await this.store.listTasks({ executionState: 'queued' })) await this.#dispatch(task)
    for (const task of await this.store.listTasks({ returnState: 'pending' })) {
      if (TERMINAL.has(task.executionState) && task.fallbackAt && task.fallbackAt <= this.now()) await this.#wakeParent(task)
    }
    for (const task of await this.store.listTasks({ executionState: 'running' })) {
      // 运行中任务的恢复计时从真正开始执行算起：排队很久后才出队启动的任务，
      // 不能拿最初入队/派发的旧 dispatchedAt 当“已跑很久无终态”。
      if (this.now() - (task.startedAt || task.dispatchedAt || task.createdAt) < this.recoveryMs) continue
      const live = this.getLive(task.toMemberId)
      if (live?.bridge?.hasDelegationTask?.(task.id)) continue
      await this.onTaskRejected({ taskId: task.id, memberId: task.toMemberId, error: '执行进程中断，未收到终态' })
    }
  }
}
