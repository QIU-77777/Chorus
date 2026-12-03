import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { RunState } from './render.js'
import { truncate } from './render.js'
import { renderBlocks, builtinDoc } from './prompt-blocks.js'
import { composeBody } from './prompt-layout.js'
import { LoginSession } from './agent/login-session.js'
import { TaskDelivery } from './task-delivery.js'

const MAX_PROMPT_CHARS = 20000

/** 本地时区的 YYYYMMDD，用于会话默认名 */
export function dayStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

export class Bridge {
  /**
   * @param {object} opts
   * @param {import('./agent/backend.js').AcpBackend} opts.oc  智能体后端（历史变量名，保持不变）
   * @param {import('./store.js').Store} opts.store
   * @param {object} opts.config  由 src/agent/bridge-config.js 合成
   * @param {object} opts.transport  WorkspaceTransport（契约 §6.3），协作空间的发送端：
   *   sendCard / patchCard / sendText / nameOf / cards。Bridge 只依赖它与 HubHandlers.onMessage 传进来的
   *   标准化消息（sender / mentionedMe / workspace / memberId / chatName…），不接触任何协作空间的私有概念
   */
  constructor({ oc, store, config, transport, capabilities = {}, logger = console }) {
    // oc 是历史变量名：现在是 ACP 后端（src/agent/backend.js），
    // 事件形状沿用 RunState 消费的 session.* 一族。
    this.oc = oc
    this.store = store
    this.cfg = config
    this.t = transport
    this.caps = capabilities
    this.log = logger
    this.delivery = new TaskDelivery(store, transport, logger)
    this.delivery.live = (taskId) => [...this.runs.values()].some((r) => r.task?.taskId === taskId && r.state.status === 'running')

    /** @type {Map<string, {state: RunState, cardId: string|null, chatId: string, timer: any, lastFlush: number, meta: object}>} */
    this.runs = new Map()
    this.draining = new Set()
    this.admitting = new Map()
    /** @type {Map<string, {sessions: any[], expires: number}>} */
    this.sessionCache = new Map()
    this.seenMessages = new Map()
    this.serverInfo = null
    this.lastEnv = null
  }

  /** 协作空间的显示名，用于会话默认标题 */
  get wsLabel() {
    return this.t.label || '协作'
  }

  /** 卡片构造器由协作空间提供：换协作空间时卡片样式跟着换，handler 不用改 */
  get cards() {
    return this.t.cards
  }

  // ---------- 生命周期 ----------

  /** 后端能力变化时整体替换，渲染与命令降级跟着变 */
  setCaps(caps) {
    this.caps = caps
  }

  async start() {
    this.serverInfo = await this.oc.health().catch((e) => ({ ok: false, error: e.message }))
    this.lastEnv = await this.oc.location().catch(() => null)
    this.stopEvents = this.oc.subscribe(
      (ev) => this.onEvent(ev),
      (s) => {
        if (s.caps) this.setCaps(s.caps)
        const label = this.caps.label || '本地智能体'
        if (s.connected) this.log.info(`${label} 已就绪`)
        else this.log.warn(`${label} 连接断开: ${s.reason || ''}`)
      },
    )
    // 看门狗：事件静默太久就判定卡死，否则卡片会永远停在「执行中」。
    // 智能体进程挂住时不会再有事件，而回合可能还挂着。扫描间隔跟着阈值缩：
    // 固定 60 秒的话，阈值 120 秒时最坏检测延迟是 180 秒。取阈值的 1/4，最短 15 秒。
    // 扫描本身常开——即使 idleMs 为 0（关了静默判定），checkIdle 里
    // 「终态卡片 patch 卡死」的安全网仍然要跑
    const idleMs = this.watchdogIdleMs()
    const tick = idleMs > 0 ? Math.min(60_000, Math.max(15_000, Math.floor(idleMs / 4))) : 60_000
    this.watchdog = setInterval(() => this.checkIdle(idleMs), tick)
    this.watchdog.unref?.()

    // 恢复上次进程的任务交付、表情清理与旧卡片。
    await this.reconcileInflight()
  }

  /** 恢复未确认的交付与表情清理；在途任务中止，旧执行卡片按原协议收尾。 */
  async reconcileInflight() {
    await this.delivery.reconcile()
    const list = this.store.inflightList?.() || []
    for (const it of list) {
      if (it.taskId && this.delivery.live(it.taskId)) continue
      if (it.cardId) {
        const st = new RunState(it.sessionId)
        st.status = 'aborted'
        st.startedAt = it.startedAt || Date.now()
        st.updatedAt = Date.now()
        st.text =
          '这次执行被中断了：守护进程在它跑完之前退出过。\n\n' +
          '需要的话把刚才那句重发一次。'
        try {
          await this.t.patchCard(
            it.cardId,
            this.cards.runCard(st, {
              directory: it.directory,
              model: it.model,
              title: it.title,
              key: it.key,
              rootId: it.replyTo,
              isGroup: it.isGroup,
            }),
          )
          this.log.info(`已把上次遗留的执行卡片标为中断: ${it.cardId}`)
        } catch (err) {
          this.log.warn?.(`收尾遗留卡片失败 ${it.cardId}: ${err.message}`)
        }
      }
      this.store.clearInflight?.(it.sessionId)
    }
    // 重启后没有任何「运行中」的任务，收尾事件不会再来：队列里躺的消息
    // 在这里补一次排空，与卡片上「当前任务结束后自动发送」的承诺一致
    for (const qk of Object.keys(this.store.data?.queue || {})) {
      if (this.store.queueLength(qk) > 0) this.scheduleDrainIfIdle(qk)
    }
  }

  /** 看门狗的「事件静默」阈值（毫秒）。0 = 不按事件静默判定 */
  watchdogIdleMs() {
    return Number(this.cfg.behavior.idleTimeoutMs) || 0
  }

  /**
   * 工具在飞时的静默阈值（毫秒）。跑长 bash 或派生子代理时，智能体自己一条
   * 事件都不发，静默是预期行为，按模型档（idleTimeoutMs）判定就是误杀。
   * 工具档给到一个大的值，真挂住的工具仍然兜得住。
   */
  watchdogToolIdleMs() {
    return Number(this.cfg.behavior.toolIdleTimeoutMs) || 30 * 60_000
  }

  /**
   * 看门狗的扫描体，两个独立职责：
   *   1. 事件静默判定卡死（idleMs > 0 时）：翻成失败卡片并请求智能体取消该回合
   *   2. 终态卡片 patch 卡死的安全网
   */
  checkIdle(idleMs) {
    const now = Date.now()
    if (idleMs > 0) {
      for (const [sid, run] of this.runs) {
        if (run.state.status !== 'running') continue
        // 工具在飞时静默是预期的：按模型档判定会把正在干活的运行误杀。
        // 切到工具档阈值，真挂死的工具仍然兜得住
        const toolFlying = run.state.tools.some((t) => t.status === 'running')
        const limit = toolFlying ? Math.max(idleMs, this.watchdogToolIdleMs()) : idleMs
        const idle = now - (run.state.updatedAt || run.state.startedAt)
        if (idle < limit) continue
        const mins = Math.round(limit / 60000)
        run.state.status = 'failed'
        run.state.error = {
          message: `超过 ${mins} 分钟没有收到任何事件，判定为卡死。\n常见原因：模型长时间无响应、或本地智能体进程挂住。\n发 /stop 中止后重试，或在管理页面重启这个成员。`,
        }
        this.log.warn(`会话 ${sid} 空闲 ${Math.round(idle / 1000)}s（工具在飞=${toolFlying}），判定卡死并收尾`)
        this.flushRun(sid)
        // 卡片翻成失败后，也要让智能体停手，否则它还会继续占着这个会话
        Promise.resolve(this.oc.interrupt?.(sid)).catch(() => {})
      }
    }
    // 安全网：终态已到但终态 patch 始终没完成（传输层请求挂死过），
    // runs 表项和 inflight 记录会永远堆着。超过 2 分钟直接收殓状态——
    // 卡片可能停在旧样子，但桥接的状态是干净的，重启也能 reconcile
    const WEDGE_MS = 2 * 60_000
    for (const [sid, run] of this.runs) {
      if (run.flushed) continue
      if (!['done', 'failed', 'aborted'].includes(run.state.status)) continue
      const since = run.terminalAt || run.state.updatedAt || run.state.startedAt
      if (now - since < WEDGE_MS) continue
      if (run.task) {
        this.log.warn?.(`会话 ${sid} 交付耗时超过运行清理预算，保留交付记录并继续队列`)
        this._finalizeRun(sid, run)
        continue
      }
      this.log.warn(`会话 ${sid} 终态卡片更新疑似卡死（${Math.round((now - since) / 1000)}s 未完成），强制收殓状态`)
      run.flushed = true
      this.store.clearInflight?.(sid)
      this.runs.delete(sid)
    }
  }

  stop() {
    this.stopEvents?.()
    if (this.watchdog) clearInterval(this.watchdog)
    for (const run of this.runs.values()) {
      if (run.timer) clearTimeout(run.timer)
    }
  }

  // ---------- 事件 ----------

  onEvent(ev) {
    const sid = ev?.data?.sessionID
    if (!sid) return
    const current = this.runs.get(sid)
    if (current && ev.data?.turnId && current.task?.taskId !== ev.data.turnId) return
    if (current && current.state.status !== 'running') return

    // 智能体在会话建立后才报出真实模型，用它补上卡片前缀
    if (ev.type === 'backend.meta' && ev.data?.model) {
      const run = this.runs.get(sid)
      if (run) run.meta.model = ev.data.model
      return
    }

    // 权限请求：立即推卡片，不等事件聚合
    if (ev.type?.startsWith('session.permission.')) {
      this.onPermissionEvent(ev)
      return
    }

    const run = this.runs.get(sid)
    if (!run) return

    // 兜底：任何带 error/failed 又不是工具级的事件，都把运行态翻成失败，
    // 并原地把「执行中」卡片转成报错卡片（不新发消息）。不依赖具体事件名：
    // 类型里带 error/failed，或载荷里带 error 字段，都算。工具级错误只标记
    // 那个工具，不终结整个 run
    const type = String(ev.type || '')
    const isToolEvent = /tool/i.test(type)
    const payloadError = isToolEvent ? null : ev.data?.error
    if (run.state.status === 'running' && (payloadError || (!isToolEvent && /error|failed/i.test(type)))) {
      // 只存原始错误文本，「这是什么问题 + 接下来干什么」由卡片渲染层统一
      // 翻译（src/errors.js 的 classifyError）——曾经在这里临时拼过一句
      // 上下文过长的续命提示，和 cards.js 的已知错误翻译各一份，改一处漏
      // 一处，收敛成单点后两边不会漂
      const message =
        payloadError?.message || ev.data?.message || `执行失败（${type || '未知事件'}）`
      run.state.status = 'failed'
      run.state.error = { message }
      run.state.updatedAt = Date.now()
      this.log.warn?.(`会话 ${sid} 事件 ${type} 判定失败: ${message}`)
      this.flushRun(sid)
      return
    }

    if (!run.state.apply(ev)) return

    const terminal = ['done', 'failed', 'aborted'].includes(run.state.status)
    if (terminal) {
      // 结束态立即刷新，并且关闭节流定时器
      if (run.timer) {
        clearTimeout(run.timer)
        run.timer = null
      }
      if (!run.terminalAt) run.terminalAt = Date.now()
      this.flushRun(sid)
      return
    }
    this.scheduleFlush(sid)
  }

  onPermissionEvent(ev) {
    const req = ev.data?.request || ev.data
    const sid = ev.data?.sessionID
    if (!sid) return
    const chat = this.store.chatsBySession(sid)[0]
    if (!chat) return
    const card = this.cards.permissionCard({
      request: { ...req, id: req?.id || ev.data?.requestID, sessionID: sid },
      sessionTitle: this.shortSessionTitle(sid),
      k: chat.key || chat.chatId,
      rt: chat.replyTo || '',
    })
    this.t
      .sendCard(chat.chatId, card, { replyTo: chat.replyTo || null })
      .catch((e) => this.log.error('推送权限卡片失败: ' + e.message))
  }

  scheduleFlush(sid) {
    const run = this.runs.get(sid)
    if (!run || run.task || run.state.status !== 'running') return
    const interval = this.cfg.behavior.streamIntervalMs
    const now = Date.now()
    const elapsed = now - run.lastFlush
    if (elapsed >= interval) {
      this.flushRun(sid)
      return
    }
    if (run.timer) return
    run.timer = setTimeout(() => {
      run.timer = null
      this.flushRun(sid)
    }, interval - elapsed)
  }

  /** 普通任务仅交付终态；旧执行卡片的更新保持串行。 */
  flushRun(sid) {
    const run = this.runs.get(sid)
    if (run?.task) {
      if (run.state.status === 'running') return
      if (run.deliveryPromise) return run.deliveryPromise
      run.state.endedAt ??= run.terminalAt || Date.now()
      this.delivery.finish(run.task, run.state)
      run.deliveryPromise = this.delivery.deliver(run.task).finally(() => this._finalizeRun(sid, run))
      return run.deliveryPromise
    }
    if (!run?.cardId) return
    run.patchDue = true
    // 有一次 patch 在途：交给它收尾时一起发，这里只记状态
    if (run.patching) return
    run.patching = true
    this._drainPatch(sid)
  }

  /** 把在途 patch 之后积压的状态全部发完。快照在发送时构建，永远是最新的 */
  async _drainPatch(sid) {
    try {
      let run = this.runs.get(sid)
      while (run?.cardId && run.patchDue) {
        run.patchDue = false
        run.lastFlush = Date.now()
        const card = this.cards.runCard(run.state, {
          ...run.meta,
          maxBodyChars: this.cfg.behavior.maxBodyChars,
          showReasoning: this.cfg.behavior.showReasoning,
          showTools: this.cfg.behavior.showTools,
        })
        try {
          await this.t.patchCard(run.cardId, card)
        } catch (err) {
          // patch 有 QPS 和「内容未变化」限制，失败不致命
          this.log.warn?.(`卡片更新失败: ${err.message}`)
        }
        if (['done', 'failed', 'aborted'].includes(run.state.status)) this._finalizeRun(sid, run)
        // 终态收尾会把 run 排进 60 秒后删除，这里按 id 重新取，删了就不再发
        run = this.runs.get(sid)
      }
    } finally {
      const cur = this.runs.get(sid)
      if (!cur) return
      cur.patching = false
      // 等待在途 patch 的过程中又来了新状态：接着发
      if (cur.patchDue) this.flushRun(sid)
    }
  }

  /** 终态交付尝试结束后清理运行记录；未交付正文和遗留表情独立保留。 */
  _finalizeRun(sid, run) {
    if (run.flushed) return
    run.flushed = true
    // 仅清除属于本任务的在途记录，不影响同会话后续任务。
    this.store.clearInflight?.(sid, run.task?.taskId)
    this.store.flush?.()
    // 清理定时器只删除同一个运行对象。
    const cleanup = setTimeout(() => {
      if (this.runs.get(sid) === run) this.runs.delete(sid)
    }, 60_000)
    cleanup.unref?.()
    // 本轮结束后继续处理同一会话的队列。
    const qk = run.meta?.key
    if (qk && (this.store.queueLength?.(qk) || 0) > 0) {
      this.scheduleDrainIfIdle(qk)
    }
  }

  /**
   * 把排队/插队的下一条发出去。当前任务收尾后由 flushRun 触发，
   * 「中止当前改发这条」的 interrupt 收尾时也会走到这里。
   */
  async drainQueue(key) {
    if (this.draining.has(key)) return
    const binding = this.store.get(key)
    const active = binding?.sessionId && this.runs.get(binding.sessionId)
    if (active?.state.status === 'running' || (active?.task && !active.flushed)) return
    this.draining.add(key)
    try {
      const cap = Number(this.cfg.behavior?.maxParallel) || 0
      if (cap > 0 && this.runningCount() >= cap) {
        // 撞并发上限：消息还压在队首（没出队），稍后重试。已经出队再被拒
        // 会把内容丢掉。定时器 unref，不拖住事件循环
        const head = this.store.data?.queue?.[key]?.[0]
        if (head) {
          const t = setTimeout(() => this.drainQueue(key), 10_000)
          t.unref?.()
        }
        return
      }
      const head = this.store.data?.queue?.[key]?.[0]
      if (head?.taskId) {
        const record = this.store.data.deliveries?.[head.taskId]
        if (record && !this.delivery.owns(record)) {
          this.log.warn?.(`队列身份已改变，保留原记录 ${head.taskId}`)
          return
        }
      }
      const msg = this.store.dequeue(key)
      if (!msg) return
      // 队列卡片独立更新，不能让显示状态的网络请求延迟任务执行与持久化。
      this.refreshQueuedCard(msg, this.cards.queuedSentCard)
      const ctx = { key, chatId: msg.chatId, replyTo: msg.replyTo || null }
      try {
        await this.runPrompt(msg, ctx)
      } catch (err) {
        this.log.error?.(`排队消息发送失败: ${err.message}`)
        this.t
          .sendText(ctx.chatId, `排队的内容发送失败: ${err.message}`, { replyTo: ctx.replyTo })
          ?.catch?.(() => { })
      }
    } finally {
      this.draining.delete(key)
    }
  }

  /**
   * 该 key 没有运行中的任务时，补一次排空。
   * 用户可能盯着卡片看半分钟才点「加入队列」——那时任务早已收尾，收尾
   * 事件不会再来，不补这一下消息就要躺到下一次任务结束。重启后的
   * reconcile 也走这里。
   */
  scheduleDrainIfIdle(key, delay = 1500) {
    const binding = this.store.get(key)
    const running = binding?.sessionId
      ? (this.runs.get(binding.sessionId)?.state?.status === 'running' || Boolean(this.runs.get(binding.sessionId)?.task && !this.runs.get(binding.sessionId).flushed))
      : false
    if (running) return
    const t = setTimeout(() => this.drainQueue(key), delay)
    t.unref?.()
  }

  /**
   * 翻新一张排队卡片。卡片旧着不影响消息本身发出去，所以失败只记日志。
   *
   * 没有 cardId 的条目（改动之前入的队、重启前留下的）跳过——那些卡只能
   * 靠人工忽略，或者下次任务结束时由 reconcile 兜底
   */
  refreshQueuedCard(item, build) {
    if (!item?.cardId) return
    const card = build({
      preview: item.text,
      from: this.senderLabel(item.sender),
    })
    return this.t
      .patchCard(item.cardId, card)
      .catch((e) => this.log.warn?.(`排队卡片翻新失败: ${e.message}`))
  }

  // ---------- 消息入口 ----------

  /**
   * 发言人的显示名：优先用标准化消息自带的名字，其次问协作空间的通讯录，最后退回稳定标识。
   * 放行闸门（谁能使唤成员、@ 判定、成员间可见、卡片回调的点击者）都在协作空间那一层完成，
   * 这里收到的消息与卡片回调都已经放行。
   */
  senderLabel(sender) {
    if (!sender) return ''
    return sender.name || this.t.nameOf?.(sender.id) || sender.id || ''
  }

  dedupe(messageId) {
    if (!messageId) return false
    if (this.seenMessages.has(messageId)) return true
    this.seenMessages.set(messageId, Date.now())
    if (this.seenMessages.size > 2000) {
      const cutoff = Date.now() - 10 * 60_000
      for (const [k, v] of this.seenMessages) if (v < cutoff) this.seenMessages.delete(k)
    }
    return false
  }

  /**
   * 一条消息的寻址上下文。
   *   key      —— 会话绑定的键。私聊就是 chat_id；群里一个话题一个键（root:<话题根消息>）
   *   chatId   —— 发消息的目标会话
   *   replyTo  —— 有值就往这个消息下面回（群里进话题），私聊为空
   */
  ctxOf(msg) {
    if (!msg.isGroup) {
      return { key: msg.chatId, chatId: msg.chatId, replyTo: null }
    }
    const rootId = msg.rootId || msg.messageId
    return { key: msg.key || `root:${rootId}`, chatId: msg.chatId, replyTo: rootId }
  }

  /** 一条消息是否落在某个作用域里 */
  _inScope(scope, msg) {
    if (!scope) return false
    return scope.chatId === msg.chatId && (scope.threadId || '') === (msg.rootId || '')
  }

  async onMessage(msg) {
    const text = (msg.text || '').trim()
    if (!text) return
    if (this.dedupe(msg.messageId) || this.delivery.seen(msg.messageId)) return

    // 登录卡片发在哪个话题就只收那个话题里的「取消」
    if (this.loginSession && this._inScope(this.loginScope, msg) && ['/取消', '/cancel'].includes(text)) {
      this.loginSession.cancel()
      return null
    }

    const ctx = this.ctxOf(msg)
    // 群名只用于管理页的会话列表展示；协作空间给了就记在绑定上
    if (msg.chatName && this.store.get(ctx.key)?.chatName !== msg.chatName) this.store.set(ctx.key, { chatName: msg.chatName })
    // 命令分流用 cmdText（协作空间剥掉开头 @ 的版本），不用 text：
    // @ 占位符全部还原之后，群里「@Lil_P /help」的 text 不再以 / 开头，
    // 拿 text 判定会把命令当普通消息发给模型。老调用方没有 cmdText 时
    // 退回 text，行为与改动前一致
    const cmd = (msg.cmdText ?? msg.text ?? '').trim()
    if (cmd.startsWith('/')) return this.onCommand({ ...msg, text: cmd }, ctx)
    return this.runPrompt(msg, ctx)
  }

  /** 同时在跑的任务数 / 上限（0 = 不限） */
  runningCount() {
    let n = 0
    for (const r of this.runs.values()) if (r.state.status === 'running') n++
    return n
  }

  /** 同一会话的准入串行完成，避免表情请求延迟期间同时建立两个运行记录。 */
  async runPrompt(msg, ctx) {
    const prior = this.admitting.get(ctx.key) || Promise.resolve()
    const pending = prior.catch(() => {}).then(() => this._runPrompt(msg, ctx))
    this.admitting.set(ctx.key, pending)
    try {
      return await pending
    } finally {
      if (this.admitting.get(ctx.key) === pending) this.admitting.delete(ctx.key)
    }
  }

  async _runPrompt(msg, ctx) {
    let binding = this.store.get(ctx.key)
    const directory = binding?.directory || this.cfg.agent.defaultDirectory

    // 两个闸门都必须在「建会话」之前判断：先建再拒，会话索引里就会留一串没有任何消息的空会话。
    //
    // 一个会话同时只跑一个任务。否则新 run 会覆盖旧的，旧卡片永远停在「执行中」
    const busy = binding?.sessionId ? this.runs.get(binding.sessionId) : null
    if (busy?.state?.status === 'running' || (busy?.task && !busy.flushed)) {
      // 加塞的消息（人或其他机器人）默认按 follow-up 处理：直接排进队列，
      // 不用用户点任何按钮。ACP 不支持往正在跑的回合里注入消息，所以改主意
      // 有两个选择：取消（摘掉）、中止并改发（取消当前回合，这条接着发）。
      // 回一张卡片告诉用户排在第几位。队列在任务收尾后自动排空
      let qid, position
      await this.delivery.accept(msg, ctx, 'queued', (task) => {
        const item = {
          taskId: task.taskId,
          text: msg.text,
          sender: msg.sender,
          messageId: msg.messageId,
          // 保存入队时的事实：出队时按原消息的视角渲染，不按那时的群名
          facts: msg.facts,
          isGroup: msg.isGroup,
          chatId: ctx.chatId,
          replyTo: ctx.replyTo,
        }
        qid = this.store.qidOf(item)
        position = this.store.enqueue(ctx.key, { ...item, qid })
      })
      let cardId
      try {
        cardId = await this.t.sendCard(
          ctx.chatId,
          this.cards.queuedCard({
            preview: msg.text,
            from: this.senderLabel(msg.sender),
            qid,
            position,
            k: ctx.key,
            rt: ctx.replyTo,
          }),
          { replyTo: ctx.replyTo },
        )
      } catch (err) {
        this.log.warn?.(`排队卡片发送失败: ${err.message}`)
      }
      this.scheduleDrainIfIdle(ctx.key)
      // 记住这张卡的 ID：消息出队、取消或引导时要翻新它，不然它会一直挂着
      // 「已加入队列」和两个点不动的按钮，而消息早就处理完了
      this.store.setQueuedCard(ctx.key, qid, cardId)
      return cardId
    }

    // 话题之间可以并行，但不能无限并行：每个会话都在真跑 bash / node，开太多会打满本机
    const cap = Number(this.cfg.behavior?.maxParallel) || 0
    if (cap > 0 && this.runningCount() >= cap) {
      return this.t.sendText(
        ctx.chatId,
        `现在已经有 ${cap} 个任务在同时执行（同一个成员的并行上限），等一个结束再发。`,
        { replyTo: ctx.replyTo },
      )
    }

    const task = await this.delivery.accept(msg, ctx)
    task.phase = 'running'
    this.store.saveDelivery(task)
    // 没有绑定或不存在的会话 -> 自动建一个。首条消息不需要特殊处理：新会话的
    // 哈希记录是空的，所有 change 块自然全发一次
    let session
    try {
      if (binding?.sessionId) {
        session = await this.oc.getSession(binding.sessionId)
      }
    } catch {
      this.log.warn(`绑定会话 ${binding?.sessionId} 已不存在，重建`)
      binding = null
    }
    if (!session) {
      try {
        session = await this.createAndBind(ctx, directory)
      } catch (err) {
        this.delivery.finish(task, { status: 'failed', error: { message: err.message }, startedAt: task.startedAt })
        await this.delivery.deliver(task)
        this.scheduleDrainIfIdle(ctx.key)
        return
      }
    }

    const raw = msg.text || ''
    const promptText = raw.length > MAX_PROMPT_CHARS ? raw.slice(0, MAX_PROMPT_CHARS) : raw
    /**
     * 发给模型的 body 由块拼成（docs/product/prompts.md）：
     *   <profile>   身份、团队规则、个性规则、群规则、同伴 —— 只在块变了或者没有记录时出现
     *   <context>   来源、协作 id、话题近况 —— 每条都带
     *   <task>      发送者、时间、正文 —— 每条都带
     * 哪一块发不发由块自己的 send 决定，哈希记在会话上（store.promptMarks），
     * 所以规则改了，已有会话的下一条消息就能收到新版本，不用新建会话。
     *
     * 没有 facts 的消息（内部调用、手工构造）没有来源、发送者与近况，拼出来只会是
     * 一个各字段都空着的空壳，这类调用直接给正文。
     */
    let body = promptText
    let marks = null
    if (msg.facts) {
      const rendered = renderBlocks({
        doc: this.cfg.getPrompts?.() || builtinDoc(),
        facts: { ...msg.facts, text: promptText },
        persona: this.cfg.getPersona?.() || { role: '', instructions: '' },
        groupRules: msg.isGroup ? this.cfg.getGroupRules?.(msg.chatId) || '' : '',
        marks: this.store.promptMarks(session.id),
      })
      body = composeBody(rendered)
      marks = rendered.marks
    }

    const state = new RunState(session.id)
    const meta = {
      directory: session.location?.directory || directory,
      model: modelLabel(session.model),
      title: session.title || this.caps.label || '智能体',
      key: ctx.key,
      rootId: ctx.replyTo,
      isGroup: Boolean(msg.isGroup),
    }
    const run = { state, task, cardId: null, chatId: ctx.chatId, replyTo: ctx.replyTo, timer: null, lastFlush: 0, meta }
    this.runs.set(session.id, run)
    task.sessionId = session.id
    task.startedAt = state.startedAt
    // meta 保留为交付记录的审计字段，finish() 不再消费
    task.meta = meta
    this.store.saveDelivery(task)
    this.store.setInflight?.(session.id, {
      taskId: task.taskId, messageId: msg.messageId, chatId: ctx.chatId, replyTo: ctx.replyTo,
      key: ctx.key, directory: meta.directory, model: meta.model, startedAt: state.startedAt,
    })
    this.store.flush?.()

    try {
      await this.oc.prompt(session.id, body, { userText: promptText, senderName: this.senderLabel(msg.sender) || null, turnId: task.taskId })
      // 发出去之后才记哈希：没送到的回合（进程挂了、接口报错）下一轮要重发
      if (marks) this.store.setPromptMarks(session.id, marks)
    } catch (err) {
      if (this.runs.get(session.id) !== run || state.status !== 'running') return
      state.status = 'failed'
      state.error = { message: err.message }
      this.flushRun(session.id)
    }
  }

  // ---------- 命令 ----------

  async onCommand(msg, ctx = this.ctxOf(msg)) {
    const raw = msg.text.trim()
    const [, nameRaw, ...restParts] = raw.match(/^\/(\S+)\s*([\s\S]*)$/) || []
    const name = (nameRaw || '').toLowerCase()
    const arg = restParts.join(' ').trim()
    const to = (text) => this.t.sendText(ctx.chatId, text, { replyTo: ctx.replyTo })

    switch (name) {
      case 'help':
      case '?':
        return this.t.sendCard(ctx.chatId, this.cards.helpCard(this.caps), { replyTo: ctx.replyTo })

      case 'new':
        return this.cmdNew(ctx, arg)

      case 'sessions':
      case 'ls':
        return this.cmdSessions(ctx, 0)

      case 'switch':
      case 'use':
        return this.cmdSwitch(ctx, arg)

      case 'cd':
        return this.cmdCd(ctx, arg)

      case 'status':
        return this.cmdStatus(ctx)

      case 'stop':
      case 'abort':
        return this.cmdStop(ctx)

      case 'rename':
        return this.cmdRename(ctx, arg)

      case 'del':
      case 'delete':
        return this.cmdDelete(ctx, arg)

      case 'agent':
        return this.cmdAgent(ctx, arg)

      case 'login':
        return this.cmdLogin(ctx)

      case 'logout':
        return this.cmdLogout(ctx)

      default:
        return to(`未知命令 /${name}，发送 /help 查看可用命令`)
    }
  }

  async cmdNew(ctx, arg) {
    const binding = this.store.get(ctx.key)
    let dir = binding?.directory || this.cfg.agent.defaultDirectory
    if (arg) {
      const resolved = this.resolveDir(arg)
      if (!resolved) return this.t.sendText(ctx.chatId, `目录不存在: ${arg}`, { replyTo: ctx.replyTo })
      dir = resolved
    }
    const session = await this.createAndBind(ctx, dir)
    return this.t.sendCard(
      ctx.chatId,
      this.cards.textCard(
        '🆕 新会话已绑定',
        [
          `**会话** \`${session.id}\``,
          `**目录** \`${shortDir(dir)}\``,
          session.model ? `**模型** \`${modelLabel(session.model)}\`` : '',
          '',
          '直接发消息即可开始。',
        ]
          .filter(Boolean)
          .join('\n'),
        'green',
        [this.cards.sessionsButton(ctx)],
      ),
      { replyTo: ctx.replyTo },
    )
  }

  async cmdSessions(ctx, page) {
    const binding = this.store.get(ctx.key)
    const dir = binding?.directory || this.cfg.agent.defaultDirectory
    let cached = this.sessionCache.get(ctx.key)
    if (!cached || cached.expires < Date.now()) {
      // force：人类刚在终端 pi 里建的会话也要马上看到，不吃扫描缓存
      const all = await this.oc.listSessions({ limit: '100', force: true })
      const filtered = all.filter((s) => (s.location?.directory || '') === dir)
      cached = { sessions: filtered, expires: Date.now() + 15_000 }
      this.sessionCache.set(ctx.key, cached)
    }
    const card = this.cards.sessionsCard({
      sessions: cached.sessions,
      currentId: binding?.sessionId,
      directory: dir,
      page,
      k: ctx.key,
      rt: ctx.replyTo,
    })
    return this.t.sendCard(ctx.chatId, card, { replyTo: ctx.replyTo })
  }

  async cmdSwitch(ctx, arg) {
    if (!arg) {
      return this.t.sendText(ctx.chatId, '用法: /switch <序号|sessionId>，先用 /sessions 查看', {
        replyTo: ctx.replyTo,
      })
    }
    const binding = this.store.get(ctx.key)
    const dir = binding?.directory || this.cfg.agent.defaultDirectory

    let targetId = arg
    if (/^\d+$/.test(arg)) {
      const cached = this.sessionCache.get(ctx.key)
      const list =
        cached?.sessions ||
        (await this.oc.listSessions({ limit: '100' })).filter((s) => (s.location?.directory || '') === dir)
      const idx = Number(arg) - 1
      if (idx < 0 || idx >= list.length) {
        return this.t.sendText(ctx.chatId, `序号超出范围（共 ${list.length} 个）`, { replyTo: ctx.replyTo })
      }
      targetId = list[idx].id
    }

    let session
    try {
      session = await this.oc.getSession(targetId)
    } catch {
      return this.t.sendText(ctx.chatId, `会话不存在: ${targetId}`, { replyTo: ctx.replyTo })
    }
    this.store.set(ctx.key, {
      sessionId: session.id,
      directory: session.location?.directory || dir,
      chatId: ctx.chatId,
      replyTo: ctx.replyTo,
    })
    return this.t.sendCard(
      ctx.chatId,
      this.cards.textCard(
        '✅ 已切换会话',
        [
          `**会话** \`${session.id}\``,
          `**标题** ${session.title || '(无标题)'}`,
          `**目录** \`${shortDir(session.location?.directory)}\``,
        ].join('\n'),
        'green',
      ),
      { replyTo: ctx.replyTo },
    )
  }

  async cmdCd(ctx, arg) {
    if (!arg) {
      const b = this.store.get(ctx.key)
      return this.t.sendText(
        ctx.chatId,
        `当前工作目录: ${b?.directory || this.cfg.agent.defaultDirectory}\n用法: /cd <绝对路径>`,
        { replyTo: ctx.replyTo },
      )
    }
    const resolved = this.resolveDir(arg)
    if (!resolved) return this.t.sendText(ctx.chatId, `目录不存在: ${arg}`, { replyTo: ctx.replyTo })
    this.store.set(ctx.key, { directory: resolved, sessionId: undefined, chatId: ctx.chatId, replyTo: ctx.replyTo })
    return this.t.sendText(
      ctx.chatId,
      `工作目录已切到 ${resolved}，会话绑定已重置，发送 /new 新建会话（或直接发消息自动创建）`,
      { replyTo: ctx.replyTo },
    )
  }

  async cmdStatus(ctx) {
    const binding = this.store.get(ctx.key)
    let session = null
    if (binding?.sessionId) {
      session = await this.oc.getSession(binding.sessionId).catch(() => null)
    }
    const health = await this.oc.health().catch((e) => ({ ok: false, error: e.message }))
    return this.t.sendCard(
      ctx.chatId,
      this.cards.statusCard({
        session,
        binding,
        directory: this.lastEnv?.directory,
        server: health,
        backendLabel: this.caps.label || '本地智能体',
        k: ctx.key,
        rt: ctx.replyTo,
      }),
      { replyTo: ctx.replyTo },
    )
  }

  async cmdStop(ctx) {
    const binding = this.store.get(ctx.key)
    if (!binding?.sessionId) {
      return this.t.sendText(ctx.chatId, '这条话题还没有绑定会话', { replyTo: ctx.replyTo })
    }
    const ok = await this.oc.interrupt(binding.sessionId)
    // false：这个会话没有正在执行的回合（早就结束）。说清是「已经结束」，不要说成失败
    return this.t.sendText(ctx.chatId, ok ? '已发送中止请求' : '没有正在执行的任务，它已经结束了', {
      replyTo: ctx.replyTo,
    })
  }

  async cmdRename(ctx, arg) {
    const binding = this.store.get(ctx.key)
    if (!binding?.sessionId) {
      return this.t.sendText(ctx.chatId, '当前没有绑定会话', { replyTo: ctx.replyTo })
    }
    if (!arg) return this.t.sendText(ctx.chatId, '用法: /rename <新标题>', { replyTo: ctx.replyTo })
    // 终端 pi 的会话改不了名（标题写在 jsonl 里，由 pi 维护），抛错时回一句
    // 清楚的说明，别让异常冒泡到事件循环里没了下文
    let s
    try {
      s = await this.oc.renameSession(binding.sessionId, arg)
    } catch (err) {
      return this.t.sendText(ctx.chatId, `重命名失败: ${err.message}`, { replyTo: ctx.replyTo })
    }
    this.sessionCache.delete(ctx.key)
    return this.t.sendText(ctx.chatId, `已重命名为「${s?.title || arg}」`, { replyTo: ctx.replyTo })
  }

  async cmdDelete(ctx, arg) {
    const binding = this.store.get(ctx.key)
    const dir = binding?.directory || this.cfg.agent.defaultDirectory
    if (!arg) return this.t.sendText(ctx.chatId, '用法: /del <序号>，先用 /sessions 查看', { replyTo: ctx.replyTo })
    const cached = this.sessionCache.get(ctx.key)
    const list =
      cached?.sessions ||
      (await this.oc.listSessions({ limit: '100' })).filter((s) => (s.location?.directory || '') === dir)
    let targetId = arg
    if (/^\d+$/.test(arg)) {
      const idx = Number(arg) - 1
      if (idx < 0 || idx >= list.length) {
        return this.t.sendText(ctx.chatId, `序号超出范围（共 ${list.length} 个）`, { replyTo: ctx.replyTo })
      }
      targetId = list[idx].id
    }
    // 终端 pi 的会话不在桥接目录里，删它等于删人类自己的一份数据，明确拒绝
    try {
      await this.oc.deleteSession(targetId)
    } catch (err) {
      return this.t.sendText(ctx.chatId, `删除失败: ${err.message}`, { replyTo: ctx.replyTo })
    }
    this.sessionCache.delete(ctx.key)
    if (binding?.sessionId === targetId) this.store.clearSession(ctx.key)
    return this.t.sendText(ctx.chatId, `已删除会话 ${targetId}`, { replyTo: ctx.replyTo })
  }

  // ---------- 登录 ----------

  /**
   * /login：跑一次智能体自己的登录，把过程摊在卡片上。
   *
   * 登录改的是本机凭据，不属于任何会话，所以卡片发到发起 /login 的那个话题里；
   * 同时只跑一个，谁发起谁看。
   */
  async cmdLogin(ctx) {
    if (typeof this.oc.login !== 'function') {
      return this.t.sendText(ctx.chatId, '这个智能体没有登录接口', { replyTo: ctx.replyTo })
    }
    if (this.loginSession) this.loginSession.cancel()
    const label = this.caps.label || '本地智能体'
    const session = new LoginSession({
      run: (o) => this.oc.login(o),
      onState: () => this.patchLoginCard(session),
    })
    this.loginSession = session
    this.loginCardId = null
    this.loginNavKey = ctx.key
    this.loginNavRt = ctx.replyTo || ''
    this.loginScope = { chatId: ctx.chatId, threadId: ctx.replyTo || '' }

    // 卡片先落地，登录过程在它上面 patch：人看到的是一张卡在变，不是一堆新消息
    this.loginCardId = (await this.t.sendCard(ctx.chatId, this.cards.loginCard(session.state, { label, k: ctx.key, rt: ctx.replyTo || '' }), { replyTo: ctx.replyTo })) || null

    const result = await session.start()
    if (this.loginSession === session) this.loginSession = null
    await this.patchLoginCard(session)
    this.log.info?.(`登录结束：${result?.kind || '?'}`)
    return null
  }

  /** 登录卡片原地更新。卡片没了（被删、过期）就安静收场，不重发 */
  async patchLoginCard(session) {
    if (!this.loginCardId) return
    const label = this.caps.label || '本地智能体'
    try {
      await this.t.patchCard(this.loginCardId, this.cards.loginCard(session.state, { label, k: this.loginNavKey || '', rt: this.loginNavRt || '' }))
    } catch (err) {
      this.log.warn?.('登录卡片更新失败: ' + (err?.message || err))
    }
  }

  async cmdLogout(ctx) {
    return this.t.sendText(ctx.chatId, '请在智能体自己的命令行里登出，桥接不代理登出。', { replyTo: ctx.replyTo })
  }

  async cmdAgent(ctx, arg) {
    if (this.caps.agents === false) {
      return this.t.sendText(
        ctx.chatId,
        `${this.caps.label} 没有 agent 切换的概念，行为由它自己的配置决定。`,
        { replyTo: ctx.replyTo },
      )
    }
    const binding = this.store.get(ctx.key)
    if (!binding?.sessionId) {
      return this.t.sendText(ctx.chatId, '当前没有绑定会话，先 /new', { replyTo: ctx.replyTo })
    }
    const agents = await this.oc.listAgents()
    if (!arg) {
      const lines = agents.map((a, i) => `${i + 1}. \`${a.id}\` ${a.description || ''}`)
      return this.t.sendCard(
        ctx.chatId,
        this.cards.textCard('🧩 Agent 列表', lines.join('\n') + '\n\n用 `/agent <名字>` 切换', 'violet'),
        { replyTo: ctx.replyTo },
      )
    }
    const idx = Number(arg)
    const target = Number.isFinite(idx) && idx > 0 ? agents[idx - 1] : agents.find((a) => a.id === arg)
    if (!target) return this.t.sendText(ctx.chatId, `找不到 agent: ${arg}`, { replyTo: ctx.replyTo })
    await this.oc.switchAgent(binding.sessionId, target.id)
    this.store.set(ctx.key, { agent: target.id, chatId: ctx.chatId, replyTo: ctx.replyTo })
    return this.t.sendText(ctx.chatId, `已切换到 agent ${target.id}`, { replyTo: ctx.replyTo })
  }

  // ---------- 卡片回调 ----------

  /**
   * 卡片回调。
   *
   * 两条铁律：
   * 1. 响应体里**只返回 toast**，不带 card：卡片回调响应的 card 字段格式要求极严，
   *    稍偏就整体报错。
   * 2. **不动历史消息**。点按钮产生的结果一律新发一条卡片，
   *    绝不 patch 原来那条回复——否则用户的历史答案会被顶掉。
   *    唯一例外：会话列表内部的翻页，patch 的是列表卡片自己。
   */
  async onCardAction({ chatId, action, messageId }) {
    const a = action || {}

    // 绑定键从按钮 value 里带过来（cards.js 的 nav）；
    // 老卡片没带 k 的，按卡片 message_id 反查属于哪个 run，再不行退回 chatId（私聊老行为）
    const key = a.k || this.keyForCard(messageId) || chatId
    const replyTo = a.rt || null
    const ctx = { key, chatId, replyTo }
    if (a.a === 'drop' || a.a === 'steer') {
      const item = this.store.data.queue?.[key]?.find((x) => x.qid === a.q)
      const record = item?.taskId && this.store.data.deliveries?.[item.taskId]
      if (record && !this.delivery.owns(record)) return { toast: { type: 'info', content: '此任务属于原应用身份，已保留原记录' } }
    }

    // 新发一条消息承载结果，历史保持不变
    const replyNew = (toast, card) => {
      if (card) {
        setTimeout(() => {
          this.t
            .sendCard(chatId, card, { replyTo })
            .catch((e) => this.log.warn?.(`回调后发卡片失败: ${e.message}`))
        }, 250)
      }
      return { toast }
    }

    // 仅用于列表自身翻页：原地替换自己，避免翻页刷屏
    const replySelf = (toast, card) => {
      if (card && messageId) {
        setTimeout(() => {
          this.t.patchCard(messageId, card).catch((e) => this.log.warn?.(`翻页更新失败: ${e.message}`))
        }, 250)
      }
      return { toast }
    }

    try {
      switch (a.a) {
        case 'new': {
          const b = this.store.get(key)
          const dir = b?.directory || this.cfg.agent.defaultDirectory
          const s = await this.createAndBind(ctx, dir)
          return replyNew(
            { type: 'success', content: '已新建会话' },
            this.cards.textCard('🆕 新会话已绑定', `**会话** \`${s.id}\`\n**目录** \`${shortDir(dir)}\`\n\n直接发消息开始。`, 'green'),
          )
        }
        case 'sessions': {
          const b = this.store.get(key)
          const dir = b?.directory || this.cfg.agent.defaultDirectory
          // force：翻页也重扫终端目录，人类新建的会话不用等缓存过期
          const all = await this.oc.listSessions({ limit: '100', force: true })
          const filtered = all.filter((s) => (s.location?.directory || '') === dir)
          this.sessionCache.set(key, { sessions: filtered, expires: Date.now() + 15_000 })
          const card = this.cards.sessionsCard({
            sessions: filtered,
            currentId: b?.sessionId,
            directory: dir,
            page: a.p || 0,
            k: key,
            rt: replyTo || '',
          })
          const toast = { type: 'success', content: `共 ${filtered.length} 个会话` }
          // 翻页（带 p）就地更新列表自己；首次点击新发一条
          return 'p' in a ? replySelf(toast, card) : replyNew(toast, card)
        }
        case 'switch': {
          if (!a.s) return { toast: { type: 'error', content: '缺少会话 ID，请重新打开 /sessions' } }
          const session = await this.oc.getSession(a.s)
          this.store.set(key, {
            sessionId: session.id,
            directory: session.location?.directory,
            chatId,
            replyTo,
          })
          return replyNew(
            { type: 'success', content: `已切换到 ${truncate(session.title || session.id, 20)}` },
            this.cards.textCard('✅ 已切换会话', `**${session.title || '(无标题)'}**\n\`${session.id}\`\n\n后续消息将进入这个会话。`, 'green'),
          )
        }
        case 'abort': {
          const stopped = await this.oc.interrupt(a.s)
          /**
           * 不能只发中断就完事。
           *
           * 以前这里只 `await interrupt` + 一个 toast，卡片靠智能体回吐的
           * 终态事件来更新。但会话已经结束、或守护进程重启过之后，那个事件永远
           * 不会来了 —— 用户点了「中止」，toast 说成功，卡片上却还写着「正在
           * 等待模型响应…」，完全没法判断到底停没停。所以这里自己动手改卡片。
           */
          const run = this.runs.get(a.s)
          if (run) {
            run.state.status = 'aborted'
            run.state.updatedAt = Date.now()
            this.flushRun(a.s)
            return { toast: { type: 'success', content: '已中止' } }
          }
          if (messageId) {
            // 内存里已经没有这个 run 了，说明是上个进程留下的僵尸卡片
            const st = new RunState(a.s || 'ses_unknown')
            st.status = 'aborted'
            st.startedAt = Date.now()
            st.updatedAt = Date.now()
            st.text =
              '这条执行已经中断了（守护进程重启过，或它早就结束了），没有正在跑的任务。\n\n' +
              '重新发一句就能开新的。'
            const binding = this.store.get(key)
            await this.t
              .patchCard(
                messageId,
                this.cards.runCard(st, {
                  directory: binding?.directory,
                  title: this.caps.label || '智能体',
                  key,
                  rootId: replyTo,
                  isGroup: Boolean(replyTo),
                }),
              )
              .catch((e) => this.log.warn?.(`中止后更新卡片失败: ${e.message}`))
            return { toast: { type: 'info', content: stopped ? '已中止' : '这条早就不在跑了' } }
          }
          return { toast: { type: 'success', content: '已中止' } }
        }
        case 'login-cancel': {
          const session = this.loginSession
          if (!session) return { toast: { type: 'info', content: '登录已经结束' } }
          session.cancel()
          return { toast: { type: 'success', content: '已取消登录' } }
        }

        case 'perm': {
          if (this.caps.permissions === false) {
            return { toast: { type: 'info', content: `${this.caps.label} 没有交互式授权` } }
          }
          await this.oc.replyPermission(a.s, a.r, a.d)
          const label = a.d === 'reject' ? '已拒绝' : a.d === 'always' ? '已允许（永久）' : '已允许一次'
          return replyNew({ type: 'success', content: label }, this.cards.textCard('🔐 授权已处理', label, a.d === 'reject' ? 'red' : 'green'))
        }
        case 'steer': {
          // 中止当前改发：ACP 不能往正在跑的回合里注入消息，所以把这条提到队首、
          // 取消当前回合，收尾时 drainQueue 把它发出去。按 qid 找，找不到说明它
          // 已经发出去（或被取消了），按钮点不动
          const p = this.store.promoteQueued(key, a.q)
          if (!p) return { toast: { type: 'error', content: '这条消息不在队列里（可能已经发出或被取消）' } }
          const binding2 = this.store.get(key)
          const stopped = binding2?.sessionId ? await this.oc.interrupt(binding2.sessionId) : false
          // 当前任务已经不在了（刚点过 /stop、或已结束）：没有终态事件会来，补一次排空
          this.scheduleDrainIfIdle(key)
          return replyNew(
            { type: 'success', content: stopped ? '已中止当前任务' : '当前任务已结束' },
            this.cards.textCard(
              '🛑 中止当前任务',
              [`**改发** ${truncate(p.text, 120)}`, '', '当前任务已中止，这条消息接着发送。'].join('\n'),
              'red',
            ),
          )
        }
        case 'drop': {
          // 取消 = 把这条已排队的消息从队列里摘掉。摘不到说明它已经发出去了
          const p = this.store.removeQueued(key, a.q)
          if (!p) return { toast: { type: 'error', content: '这条消息不在队列里（可能已经发出）' } }
          await this.delivery.cancel(this.store.data.deliveries?.[p.taskId])
          // 翻新那张「已加入队列」：消息已经取消，按钮也该撤掉
          await this.refreshQueuedCard(p, this.cards.queuedDroppedCard)
          return { toast: { type: 'info', content: '已取消，消息没有发送' } }
        }
        case 'noop':
          return { toast: { type: 'info', content: '无需操作' } }
        default:
          return { toast: { type: 'error', content: `未知操作 ${a.a}` } }
      }
    } catch (err) {
      this.log.error?.(`卡片回调处理失败: ${err.message}`)
      return { toast: { type: 'error', content: `处理失败: ${truncate(err.message, 60)}` } }
    }
  }

  // ---------- 工具 ----------

  async createAndBind(ctx, directory) {
    // 不指定模型：每个 agent harness 用它本机配置里的默认模型。桥接不保存、
    // 不传入任何模型选择，换模型只改 harness 自己的配置文件
    // 会话默认名：<协作空间名>·YYYYMMDD·新建会话n。n 按天从 1 开始，只增不减——
    // 删会话、改会话名都不回收序号（按现存同名会话数推会把发过的号再发
    // 出去，与历史重名），计数器在 store 里落盘，见 Store.nextSessionSeq。
    // 先同步占号再发起创建：两个话题同时新建不会撞号；后端创建失败会跳过
    // 一个号，跳号无害
    const day = dayStamp()
    const title = `${this.wsLabel}·${day}·新建会话${this.store.nextSessionSeq(day)}`
    const session = await this.oc.createSession({ title, directory })
    this.store.set(ctx.key, {
      sessionId: session.id,
      directory,
      chatId: ctx.chatId,
      replyTo: ctx.replyTo,
    })
    this.sessionCache.delete(ctx.key)
    return session
  }

  /** 老卡片没带绑定键时，按卡片 message_id 找回它是哪个 run 的 */
  keyForCard(messageId) {
    if (!messageId) return null
    for (const run of this.runs.values()) {
      if (run.cardId === messageId && run.meta?.key) return run.meta.key
    }
    return null
  }

  resolveDir(input) {
    let p = input.trim()
    if (p.startsWith('~')) p = homedir() + p.slice(1)
    const abs = resolve(p)
    try {
      if (existsSync(abs) && statSync(abs).isDirectory()) return abs
    } catch {
      /* noop */
    }
    return null
  }

  shortSessionTitle(sid) {
    const binding = this.store.chatsBySession(sid)[0]
    return binding ? `${this.wsLabel}会话 ${binding.chatId.slice(-6)}` : sid
  }
}

function shortDir(dir) {
  if (!dir) return '—'
  const home = process.env.HOME || ''
  return home && dir.startsWith(home) ? '~' + dir.slice(home.length) : dir
}

/** 会话模型 {providerID,id} → 显示文本；providerID 为空时只显示 id */
export function modelLabel(model) {
  if (!model || !model.id) return ''
  return model.providerID ? `${model.providerID}/${model.id}` : String(model.id)
}
