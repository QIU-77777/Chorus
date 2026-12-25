import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { RunState } from './render.js'
import { truncate } from './render.js'
import { renderBlocks, builtinDoc } from './prompt-blocks.js'
import { composeBody } from './prompt-layout.js'
import { LoginSession } from './agent/login-session.js'
import { TaskDelivery } from './task-delivery.js'
import { triggerOf } from './runs.js'
import { renderInstruction, DIRECT_RECEIVE_TYPE } from './routines.js'

/** 仅用于清理已结束运行的内存态；迟到续接的接收与投递不按时间过期，跟随会话/连接生命周期。 */
const RUN_STATE_RETENTION_MS = 60_000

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
   * @param {object} [opts.runs] 运行表（src/runs.js 的 RunStore）；不传时桥接只做运行时不落记录
   * @param {import('./agent/trace.js').TraceStore} [opts.traces] 统一执行轨迹存储
   * @param {(type:string, data:object) => void} [opts.emit] 推送 SSE 事件的出口
   * @param {() => object|null} [opts.getMember] 现读成员，取档案版本与模型
   */
  constructor({ oc, store, config, transport, capabilities = {}, logger = console, runs = null, traces = null, emit = null, getMember = null, getProfileMeta = null, delegation = null }) {
    // oc 是历史变量名：现在是 ACP 后端（src/agent/backend.js），
    // 事件形状沿用 RunState 消费的 session.* 一族。
    this.oc = oc
    this.store = store
    this.cfg = config
    this.t = transport
    this.caps = capabilities
    this.log = logger
    this.delivery = new TaskDelivery(store, transport, logger, {
      emptyAnswerGraceMs: config.behavior?.emptyAnswerGraceMs,
      // 续接记录只服务于该会话当前路由指向的那次运行；路由被替换后由清理钩子回收。
      retain: (record) => this.store.data?.followupRoutes?.[record.sessionId]?.task?.taskId === record.taskId,
    })
    this.delivery.live = (taskId) => [...this.runs.values()].some((r) => r.task?.taskId === taskId && r.state.status === 'running')

    /** 运行表：每次运行一行记录（规格 §9.4）。名字与下面的运行态表区分开，两个都在用 */
    this.runLog = runs
    this.traces = traces
    this.emitEvent = emit || (() => {})
    this.getMember = getMember || (() => null)
    this.getProfileMeta = getProfileMeta || (() => ({ hash: null, updatedAt: null }))
    this.delegation = typeof delegation === 'function' ? delegation : () => delegation
    /**
     * 待批准登记（规格 §10.5）：requestId → 记录。只在本进程内有效——
     * 守护进程重启后挂起的授权申请随智能体进程一起消失，登记项自然清空，不落盘。
     */
    this.approvals = new Map()

    /**
     * 进程内的运行态表：桥接会话 id → 这一轮的 RunState。落盘的运行记录是上面的 runLog，
     * 两者不是一回事：这里随进程消失，那里一次运行一行地留着。
     * @type {Map<string, {state: RunState, cardId: string|null, chatId: string, timer: any, lastFlush: number, meta: object}>}
     */
    this.runs = new Map()
    this.draining = new Set()
    this.admitting = new Map()
    /** 委托任务从进入 Bridge 到 run 完成收尾的活跃声明，覆盖排队出队到运行建立之间的异步启动窗口。 */
    this.delegationClaims = new Set()
    this.followupQueues = new Map()
    /** 会话续接代际：生命周期清理时递增，用来取消排队中/在途的续接交付。 */
    this.followupEpochs = new Map()
    /** @type {Map<string, {sessions: any[], expires: number}>} */
    this.sessionCache = new Map()
    this.seenMessages = new Map()
    /** 会话键 -> 运行期间来的最后一条未 @ 接手消息：结束后合并跑一次（§10.7） */
    this.pendingHandoff = new Map()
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
    this.oc.setDriverEventSink?.((ev) => {
      // continuation 是桥接层事件，不经过 ACP 事件翻译器。
      if (ev.type === 'followup_text') return this.onEvent(ev)
      const run = ev.runId ? [...this.runs.values()].find((item) => item.runId === ev.runId) : this.runs.get(ev.sessionId)
      run?.trace?.recordDriverEvent(ev)
    })
    this.stopEvents = this.oc.subscribe(
      (ev) => this.onEvent(ev),
      (s) => {
        if (s.caps) this.setCaps(s.caps)
        const label = this.caps.label || '本地智能体'
        if (s.connected) this.log.info(`${label} 已就绪`)
        else {
          this.log.warn(`${label} 连接断开: ${s.reason || ''}`)
          // 连接已经断开，不会再有该进程的异步续接；连同缓冲路由和续接交付记录一起清理。
          this._clearMemberFollowupState()
        }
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
    // 重启后旧进程的 ACP 连接已经不存在：历史续接路由与续接交付记录都是孤儿。
    this._clearMemberFollowupState()
    const pendingEmptyAnswers = Object.values(this.store.data?.deliveries || {})
      .filter((record) => this.delivery.owns(record) && record.awaitingEmptyAnswer && !record.delegationTaskId)
    await this.delivery.reconcile()
    for (const record of pendingEmptyAnswers) {
      this.delivery.waitForEmptyAnswer(record)
        .then(() => this.delivery.deliver(record))
        .then(() => this._recordDelivery(record))
        .catch((err) => this.log.warn?.(`恢复空回答交付失败 ${record.taskId}: ${err.message}`))
    }
    for (const record of Object.values(this.store.data?.deliveries || {})) {
      if (!record.delegationTaskId || !this.delivery.owns(record)) continue
      if (record.awaitingEmptyAnswer) {
        this._notifyChildDelivery(record)
          .then(() => this._recordDelivery(record))
          .catch((err) => this.log.warn?.(`恢复委托空回答失败 ${record.delegationTaskId}: ${err.message}`))
      } else {
        await this._notifyChildDelivery(record)
      }
    }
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
      if (it.delegationTaskId) await this.delegationService()?.onTaskRejected?.({ taskId: it.delegationTaskId, memberId: this.memberId(), error: '执行进程中断，未收到终态' })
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
    this.delivery.sweepExpiredDelegations()
    const now = Date.now()
    if (idleMs > 0) {
      for (const [sid, run] of this.runs) {
        if (run.state.status !== 'running') continue
        // 工具在飞时静默是预期的：按模型档判定会把正在干活的运行误杀。
        // 切到工具档阈值，真挂死的工具仍然兜得住
        const toolFlying = run.state.tools.some((t) => t.status === 'running')
        // 等待后台任务时驱动层自己会在 backgroundWaitMs 后收尾；这里不能按模型静默档提前误杀
        const waitingBackground = run.state.turnState === 'waiting_background'
        const limit = toolFlying || waitingBackground ? Math.max(idleMs, this.watchdogToolIdleMs()) : idleMs
        const idle = now - (run.state.updatedAt || run.state.startedAt)
        if (idle < limit) continue
        const mins = Math.round(limit / 60000)
        run.state.status = 'failed'
        run.state.error = {
          message: `超过 ${mins} 分钟没有收到任何事件，判定为卡死。\n常见原因：模型长时间无响应、或本地智能体进程挂住。\n发 /stop 中止后重试，或在管理页面重启这个成员。`,
        }
        this.log.warn(`会话 ${sid} 空闲 ${Math.round(idle / 1000)}s（工具在飞=${toolFlying}，等待后台=${waitingBackground}），判定卡死并收尾`)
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
    // 成员停止时 ACP 连接也断开，不可能再有该连接的异步续接；按会话生命周期清理路由与续接记录。
    this._clearMemberFollowupState()
    this.delivery.stop()
    this.delegationClaims?.clear()
    if (this.watchdog) clearInterval(this.watchdog)
    // 挂起的授权申请随智能体进程一起消失，登记项在这里一并清掉
    this.approvals.clear()
    // 还没跑完的运行不会再有终态事件：现在就写成 interrupted，页面上不会一直挂着「运行中」
    for (const run of this.runs.values()) {
      if (run.runId && !run.endedLogged) this._endRunRecord(run, { outcome: 'interrupted', outcomeDetail: '成员停止时任务还没跑完' })
    }
    for (const run of this.runs.values()) {
      if (run.timer) clearTimeout(run.timer)
    }
  }

  // ---------- 事件 ----------

  onEvent(ev) {
    if (ev?.type === 'followup_text') return this.onFollowupText(ev)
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
    if (run.routine?.limits?.maxTokens) {
      const tokens = run.state.tokens || {}
      const total = (Number(tokens.input) || 0) + (Number(tokens.output) || 0) + (Number(tokens.cacheRead) || 0)
      if (total > run.routine.limits.maxTokens) {
        run.state.status = 'failed'
        run.state.error = { message: '超出单次用量上限' }
        run.state.updatedAt = Date.now()
        this.oc.interrupt?.(run.state.sessionId).catch?.(() => {})
        this.flushRun(run.state.sessionId)
        return
      }
    }
    this._runProgress(run)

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

  /** 已结束运行的异步续接：按会话路由投递，只追加交付，不调用模型。 */
  async onFollowupText(ev) {
    const data = ev.data || {}
    const runId = data.runId || ev.runId || null
    const sid = data.sessionID || ''
    const key = sid || runId
    const epoch = this._followupEpoch(sid)
    const prior = this.followupQueues.get(key) || Promise.resolve()
    const pending = prior.catch(() => {}).then(() => this._deliverFollowupText(data, runId, epoch)).catch((err) => {
      this.log.warn?.(`异步续接文字交付失败 run=${runId || sid} message=${data.messageId || ''}: ${err.message}`)
    })
    this.followupQueues.set(key, pending)
    try {
      return await pending
    } finally {
      if (this.followupQueues.get(key) === pending) this.followupQueues.delete(key)
    }
  }

  _followupEpoch(sid) {
    return this.followupEpochs.get(sid) || 0
  }

  _bumpFollowupEpoch(sid) {
    if (!sid) return
    this.followupEpochs.set(sid, (this.followupEpochs.get(sid) || 0) + 1)
    this.followupQueues.delete(sid)
  }

  _bumpAllFollowupEpochs() {
    const sids = new Set(this.followupEpochs.keys())
    for (const [key, route] of Object.entries(this.store.data?.followupRoutes || {})) {
      sids.add(key)
      if (route?.sessionId) sids.add(route.sessionId)
    }
    for (const record of Object.values(this.store.data?.deliveries || {})) {
      if (record?.continuation && record.sessionId) sids.add(record.sessionId)
    }
    for (const key of this.followupQueues.keys()) sids.add(key)
    for (const run of this.runs.values()) if (run.state?.sessionId) sids.add(run.state.sessionId)
    for (const sid of sids) this._bumpFollowupEpoch(sid)
  }

  async _deliverFollowupText(data, runId, epoch = null) {
    const sid = data.sessionID
    const text = String(data.text || '')
    const normalized = text.trim()
    if (!normalized || normalized.toLowerCase() === '[pass]') return
    const stillCurrent = () => epoch === null || this._followupEpoch(sid) === epoch
    if (!stillCurrent()) return
    const rec = runId ? this.runLog?.get?.(runId) : null
    if (runId && rec && rec.sessionId !== sid) {
      this.log.warn(`异步续接文字会话不匹配，跳过 run=${runId} session=${sid}`)
      return
    }
    const routeFor = () => this.store.data?.followupRoutes?.[sid] || null
    const runFor = (id) => id
      ? [...this.runs.values()].find((item) => item.runId === id && item.state.sessionId === sid)
      : null
    let run = runFor(runId)
    let route = routeFor()
    const sessionRun = () => [...this.runs.values()].findLast((item) => item.state.sessionId === sid && item.task) || null
    // 正常收尾中路由还没写入时，等当前运行的交付收尾完成后再取路由；绝不回退内存对象重建。
    if (!route && run?.deliveryPromise) {
      await run.deliveryPromise.catch(() => {})
      if (!stillCurrent()) return
      route = routeFor()
      run = runFor(runId)
    } else if (!route) {
      const pending = sessionRun()
      if (pending?.deliveryPromise) {
        await pending.deliveryPromise.catch(() => {})
        if (!stillCurrent()) return
        route = routeFor()
        run = runFor(runId)
      }
    }
    // 会话路由被生命周期清理后不再根据内存运行对象重建交付。
    if (!route?.task) {
      this.log.warn(`异步续接文字找不到会话投递位置，跳过 run=${runId} session=${sid}`)
      return
    }
    const pendingRecord = this.store.data?.deliveries?.[route.task.taskId]
    if (pendingRecord) this.delivery.cancelEmptyAnswerFallback(pendingRecord)
    const ownerRun = runFor(route.runId)
    if (ownerRun?.deliveryPromise) {
      await ownerRun.deliveryPromise.catch(() => {})
      if (!stillCurrent()) return
    }
    route = routeFor()
    if (!route?.task) return
    const taskId = route.task.taskId
    const at = typeof data.at === 'number' ? data.at : Date.parse(data.at) || Date.now()
    let record = this.store.data?.deliveries?.[taskId]
    if (!record) {
      if (!stillCurrent()) return
      record = structuredClone(route.task)
      record.pieces = []
      record.continuations ||= []
      record.phase = 'pending'
      record.deliveryError = null
      record.continuationPending = true
      this.store.saveDelivery(record)
    }
    const previous = record.continuations?.length || 0
    const piecesBefore = record.pieces?.length || 0
    const atIso = new Date(at).toISOString()
    const attributedRunId = route.runId || runId || ownerRun?.runId || null
    const added = await this.delivery.append(record, text, { messageId: data.messageId || null, runId: attributedRunId, at: atIso })
    if (!stillCurrent()) {
      if (this.store.data?.deliveries?.[taskId] === record) this.store.clearDelivery(taskId)
      return
    }
    delete record.continuationPending
    if (!added) return
    // 一旦进入 transport 发送就按实际送达处理：发送成功后照常写会话历史、轨迹与交付记录；
    // 若发送失败/结果不明且会话已无承接路由，清理孤儿记录，但已送达的片段仍补写历史与轨迹。
    await this.delivery.deliver(record)
    const continuations = record.continuations || []
    let recordedText = text
    let incomplete = false
    if (!stillCurrent() || routeFor()?.task?.taskId !== taskId) {
      const newPieces = (record.pieces || []).slice(piecesBefore)
      const sentPieces = newPieces.filter((piece) => piece.messageId)
      if (!sentPieces.length) {
        if (this.store.data?.deliveries?.[taskId] === record) this.store.clearDelivery(taskId)
        return
      }
      if (this.store.data?.deliveries?.[taskId] === record) this.store.clearDelivery(taskId)
      incomplete = sentPieces.length < newPieces.length
      if (incomplete) recordedText = sentPieces.map((piece) => piece.text).join('')
    }
    if (continuations.length === previous) return
    if (ownerRun) ownerRun.delivery = record
    // 原回合已经结束，后端不会再把这段文字写进助手消息历史。
    const lateRunId = attributedRunId || record.runId || null
    try {
      this.oc.sessions?.appendMessage?.(sid, { role: 'assistant', text: recordedText, runId: lateRunId })
    } catch (err) {
      this.log.warn?.(`异步续接文字会话历史写入失败 run=${lateRunId || sid}: ${err.message}`)
    }
    // 异步续接也是该运行归属下的助手正文：补记进执行轨迹，admin 运行详情才看得到
    if (this.traces && lateRunId) {
      try {
        this.traces.appendLateText(this.memberId(), lateRunId, recordedText, {
          at,
          messageId: data.messageId || null,
          ...(incomplete ? { incomplete: true } : {}),
        })
      } catch (err) {
        this.log.warn?.(`异步续接文字执行轨迹写入失败 run=${lateRunId}: ${err.message}`)
      }
    }
    this._recordDelivery(record, ownerRun)
  }

  /**
   * 清掉成员或指定会话的异步续接状态：投递路由、带 continuation 的交付记录，
   * 以及 driver 中对应的已结束回合/续接缓冲；递增代际取消排队和尚未开始发送的续接。
   * 已进入 transport 发送的续接不会被撤回，发送完成后仍记录历史、轨迹与交付。
   * 成员停止、连接断开、会话删除/切换或启动 reconcile 时调用。
   */
  _clearMemberFollowupState(sessionId = null) {
    if (sessionId) {
      this._bumpFollowupEpoch(sessionId)
      this.oc.clearSessionContinuation?.(sessionId)
    } else {
      this._bumpAllFollowupEpochs()
      this.oc.clearContinuationState?.()
    }
    const routes = this.store.data?.followupRoutes
    let changed = false
    if (routes) {
      for (const [key, route] of Object.entries(routes)) {
        if (sessionId && key !== sessionId && route?.sessionId !== sessionId) continue
        delete routes[key]
        changed = true
      }
    }
    const removed = this.delivery.clearContinuations((record) => !sessionId || record.sessionId === sessionId)
    if (changed || removed) {
      this.store.markDirty?.()
      this.store.flush?.()
    }
  }

  onPermissionEvent(ev) {
    const req = ev.data?.request || ev.data
    const sid = ev.data?.sessionID
    if (!sid) return
    const run = this.runs.get(sid)
    const chat = this.store.chatsBySession(sid)[0]
    if (!chat) return
    if (run?.routine?.approval === 'allow-all') {
      this.oc.replyPermission(sid, req?.id || ev.data?.requestID, 'once').catch((e) => this.log.warn?.(`例行任务自动批准失败: ${e.message}`))
      return
    }
    // 发卡片之前先登记待办：卡片发没发出去，管理页都要能看到有人在等一个批准
    const requestId = req?.id || ev.data?.requestID || null
    if (requestId) {
      this.approvals.set(requestId, {
        requestId,
        sessionId: sid,
        memberId: this.memberId(),
        sessionKey: chat.key || chat.chatId,
        chatId: chat.chatId,
        chatName: chat.chatName || null,
        threadRootId: chat.replyTo || null,
        title: req?.action || null,
        toolKind: req?.kind || null,
        detail: [...(req?.resources || []), req?.message].filter(Boolean).join(' · ') || null,
        at: Date.now(),
        cardId: null,
      })
      this._notifyInbox()
    }
    const card = this.cards.permissionCard({
      request: { ...req, id: requestId, sessionID: sid },
      sessionTitle: this.shortSessionTitle(sid),
      k: chat.key || chat.chatId,
      rt: chat.replyTo || '',
    })
    const target = run?.routine?.delivery?.delegate
    const send = target
      ? this.t.sendDirectCard(target, card)
      : this.t.sendCard(chat.chatId, card, { replyTo: chat.replyTo || null })
    send.then((cardId) => {
      const entry = requestId ? this.approvals.get(requestId) : null
      if (entry) entry.cardId = cardId || null
    }).catch((e) => this.log.error('推送权限卡片失败: ' + e.message))
    if (run?.routine && requestId) {
      run.approvalTimer = setTimeout(() => this.expireRoutineApproval(sid, requestId), 2 * 60 * 60_000)
      run.approvalTimer.unref?.()
    }
  }

  async expireRoutineApproval(sid, requestId) {
    const run = this.runs.get(sid)
    if (!run?.routine || run.endedLogged || !this.approvals.has(requestId)) return
    this._dropApproval(requestId)
    run.state.status = 'failed'
    run.state.error = { message: '等待批准超时' }
    run.state.updatedAt = Date.now()
    this.oc.replyPermission(sid, requestId, 'reject').catch(() => {})
    this.flushRun(sid)
    await this.notifyRoutine(run.routine, '等待批准超时，本次运行失败。').catch(() => {})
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
      run.deliveryPromise = (async () => {
        if (run.routine?.delivery.kind === 'topic' && !(run.state.status === 'done' && String(run.state.finalText || '').trim().toLowerCase() === '[pass]')) {
          try {
            const rootId = await this.t.sendText(run.task.chatId, `${run.routine.name} · ${new Date().toLocaleString('zh-CN', { hour12: false })}`, { replyTo: null })
            run.task.replyTo = rootId || null
            run.task.topicRootId = rootId || null
          } catch (err) { this.log.warn?.(`例行任务话题根消息发送失败: ${err.message}`) }
        }
        await this.delivery.finish(run.task, run.state)
        // 留住交付记录：交付成功后 store 会把记录删掉，运行记录还要用它写交付结果
        run.delivery = this.store.data?.deliveries?.[run.task.taskId] || null
        await this.delivery.deliver(run.task)
        if (run.delegationTaskId) {
          if (run.task.awaitingEmptyAnswer) {
            this._notifyChildDelivery(run.task)
              .then(() => this._recordDelivery(run.task, run))
              .catch((err) => this.log.warn?.(`委托空回答回传失败 ${run.delegationTaskId}: ${err.message}`))
          } else {
            await this._notifyChildDelivery(run.task)
          }
        } else if (run.task.awaitingEmptyAnswer) {
          this.delivery.waitForEmptyAnswer(run.task)
            .then(() => this.delivery.deliver(run.task))
            .then(() => this._recordDelivery(run.task, run))
            .catch((err) => this.log.warn?.(`空回答兜底回写失败 ${run.task.taskId}: ${err.message}`))
        }
      })().finally(() => this._finalizeRun(sid, run))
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
    if (run.delegationTaskId) this.delegationClaims?.delete(run.delegationTaskId)
    this._endRunRecord(run)
    if (run.routineId) {
      this.oc.routineApprovals?.delete(run.state.sessionId)
      if (run.approvalTimer) clearTimeout(run.approvalTimer)
    }
    // 仅清除属于本任务的在途记录，不影响同会话后续任务。
    this.store.clearInflight?.(sid, run.task?.taskId)
    if (run.task && run.state.status === 'done') {
      const sid = run.state.sessionId
      // 运行期间会话被删除/切换或连接已断开时，代际已变化，不能再把旧路由写回持久化状态。
      if (run.followupEpoch === undefined || run.followupEpoch === this._followupEpoch(sid)) {
        const routes = this.store.data.followupRoutes || (this.store.data.followupRoutes = {})
        const previous = routes[sid]
        // 每个会话只保留一条续接路由，指向该会话最近一次正常结束的运行；路由不随运行数增长。
        routes[sid] = {
          task: { ...run.task, pieces: [], continuations: run.delivery?.continuations || [] },
          runId: run.runId || null,
          sessionId: sid,
          endedAt: new Date(run.state.endedAt || run.terminalAt || Date.now()).toISOString(),
        }
        this.store.markDirty?.()
        if (previous?.task?.taskId && previous.task.taskId !== run.task.taskId) {
          // 会话路由已换到新任务，旧任务的续接交付记录不再有承接方。
          this.delivery.clearContinuations((record) => record.sessionId === sid && record.taskId !== run.task.taskId)
        }
      }
    }
    this.store.flush?.()
    // 清理定时器只删除同一个运行对象。
    const cleanup = setTimeout(() => {
      if (this.runs.get(sid) === run) this.runs.delete(sid)
    }, RUN_STATE_RETENTION_MS)
    cleanup.unref?.()
    // 本轮结束后继续处理同一会话的队列。
    const qk = run.meta?.key
    if (qk && (this.store.queueLength?.(qk) || 0) > 0) {
      this.scheduleDrainIfIdle(qk)
    } else if (qk) {
      // 队列空了再看有没有合并进来的未 @ 消息：有人 @ 的消息优先，先跑排队的那几条
      this.runPendingHandoff(qk)
    }
    // 并发额度刚腾出来：立刻重试本成员被「并行上限」挡住的委托回传。
    // 不靠 tick 轮询的话，回传最多要等一个退避周期（默认 30s）才送出去
    try {
      const memberId = this.memberId()
      this.delegationService()?.retryForMember?.(memberId, { onlyRejected: true })
        ?.catch?.((err) => this.log.warn?.(`运行结束后重试委托回传失败: ${err.message}`))
    } catch (err) {
      this.log.warn?.(`运行结束后重试委托回传失败: ${err.message}`)
    }
  }

  /**
   * Bot 之间的接力上限（§10.3）。chainCount 是协作空间算好的「本话题里从最后一条
   * 用户消息之后连续由 Bot 发起的条数」：达到上限就不受理这一轮。上限为 0 表示
   * 不设上限，直接放行。
   *
   * 说明只发一次：计数恰好等于上限说明这是刚撞上的那一轮，之后每一轮都再发一条
   * 说明只会把群里刷得更乱。人回一句，计数从零开始。
   */
  chainStopped(msg, ctx) {
    // 0 是「不设上限」的有效取值，不能用 || 回落到默认 5
    const raw = Number(this.cfg.botChainLimit)
    const limit = Number.isFinite(raw) ? raw : 5
    if (limit <= 0) return false
    const n = Number(msg.chainCount) || 0
    if (n < limit) return false
    if (n === limit) {
      this.t
        .sendText(ctx.chatId, '已达到连续协作上限，已暂停。请有人回复后再继续，或在管理页调整上限。', { replyTo: ctx.replyTo })
        .catch((err) => this.log.warn?.(`接力上限说明发送失败: ${err.message}`))
    }
    this.log.warn(`连续 ${n} 次由 Bot 触发，达到上限 ${limit}，不受理本轮 msg=${msg.messageId}`)
    this.recordChainStopped(msg, ctx, n, limit)
    return true
  }

  /**
   * 被接力上限拦下的那一次留一条运行记录：它没有生命周期，只有一行（§10.3）。
   * 运行表还没接上时静默跳过。
   */
  recordChainStopped(msg, ctx, n, limit) {
    const store = this.runLog
    if (typeof store?.append !== 'function') return
    const sender = msg.sender || {}
    try {
      store.append({
        memberId: this.t.taskIdentity?.()?.memberId || null,
        sessionKey: ctx.key,
        chatId: ctx.chatId,
        threadRootId: ctx.replyTo || null,
        trigger: { type: 'bot', name: this.senderLabel(sender), appId: sender.id || '' },
        outcome: 'chain_stopped',
        outcomeDetail: `同一话题连续 ${n} 次由 Bot 触发，达到上限 ${limit}`,
      })
    } catch (err) {
      this.log.warn?.(`接力上限的运行记录写入失败: ${err.message}`)
    }
  }

  /**
   * 补跑合并进来的未 @ 消息：正文是最后一条，前面几条已经在它的「话题近况」里。
   * 会话还在跑或队列里还有人 @ 的消息时不抢跑，等它们收尾。
   */
  runPendingHandoff(key) {
    const msg = this.pendingHandoff.get(key)
    if (!msg) return
    const binding = this.store.get(key)
    const active = binding?.sessionId && this.runs.get(binding.sessionId)
    if (active?.state?.status === 'running' || (active?.task && !active.flushed)) return
    if ((this.store.queueLength?.(key) || 0) > 0) return
    this.pendingHandoff.delete(key)
    this.runPrompt(msg, this.ctxOf(msg)).catch((err) => this.log.warn?.(`未 @ 接手补跑失败: ${err.message}`))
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
   * 卡片一出现在飞书里就能点，而 sendCard 的返回值要等接口响应才落到队列项上。
   * 用户在这段窗口里点按钮时，item.cardId 还是空的；回调自带的卡片 messageId
   * 是同一张卡，用它兜底，避免第一下点击只改了队列、卡片却停在「已加入队列」。
   *
   * 既没有 cardId 也没有回调 ID 的条目（改动之前入的队、重启前留下的）跳过——
   * 那些卡只能靠人工忽略，或者下次任务结束时由 reconcile 兜底。
   */
  refreshQueuedCard(item, build, fallbackCardId = null) {
    const cardId = item?.cardId || fallbackCardId
    if (!item || !cardId) return
    const card = build({
      preview: item.text,
      from: this.senderLabel(item.sender),
    })
    return this.t
      .patchCard(cardId, card)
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
    const images = Array.isArray(msg.images) ? msg.images.filter((img) => img?.path) : []
    if (!(msg.text || '').trim() && !images.length) return
    // 纯图片消息没有文字：补一个占位正文，prompt 布局、运行记录与队列卡片都需要非空 text
    if (!(msg.text || '').trim() && images.length) msg = { ...msg, text: '[图片]' }
    const text = (msg.text || '').trim()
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
    if (msg.isBot && !msg.delegationReturnId && this.chainStopped(msg, ctx)) return
    const delegated = await this.onDelegationMessage(msg, ctx)
    if (delegated?.handled) return delegated.result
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
    const delegationTaskId = msg?.delegationTaskId || null
    if (delegationTaskId) this.delegationClaims.add(delegationTaskId)
    const prior = this.admitting.get(ctx.key) || Promise.resolve()
    const pending = prior.catch(() => {}).then(() => this._runPrompt(msg, ctx))
    this.admitting.set(ctx.key, pending)
    try {
      return await pending
    } finally {
      // 进入队列或提前返回的委托由队列/终态接管声明；已建立运行的委托保持声明到 _finalizeRun。
      if (delegationTaskId && ![...this.runs.values()].some((run) => run.delegationTaskId === delegationTaskId)) {
        this.delegationClaims.delete(delegationTaskId)
      }
      if (this.admitting.get(ctx.key) === pending) this.admitting.delete(ctx.key)
    }
  }

  async routineRun(routine, trigger = { type: 'manual', input: '' }) {
    const dm = routine.delivery.kind === 'dm'
    const delegate = routine.delivery.delegate
    const msg = {
      text: '', messageId: null, sender: null, isGroup: false, channel: this.t.workspace, workspace: this.t.workspace,
      chatId: dm ? delegate : routine.delivery.chatId, chatName: routine.name,
      routine, routineTrigger: trigger,
      facts: { isGroup: false, who: '例行任务', where: routine.name, scope: '例行运行', appKind: 'bot' },
    }
    const ctx = {
      key: `routine:${routine.id}`, chatId: msg.chatId, replyTo: null, routineId: routine.id,
      receiveIdType: dm ? DIRECT_RECEIVE_TYPE : 'chat_id', fallbackChatId: dm ? routine.delivery.fallbackChatId : null,
    }
    return this.runPrompt(msg, ctx)
  }

  async notifyRoutine(routine, text) {
    const delegate = routine.delivery.delegate
    if (!delegate) return null
    return this.t.sendDirectCard(delegate, this.cards.textCard(`例行任务 · ${routine.name}`, text, 'red'))
  }

  async _runPrompt(msg, ctx) {
    const routine = msg.routine || null
    // 接力上限挡在受理之前：Bot 之间互相 @ 没有次数上限，两个 Bot 礼貌互谢就能把额度烧完
    if (msg.isBot && !msg.delegationReturnId && this.chainStopped(msg, ctx)) {
      if (msg.delegationTaskId) await this.delegationService()?.onTaskRejected?.({ taskId: msg.delegationTaskId, memberId: this.memberId(), error: '已达到连续协作上限' })
      return
    }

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
      // 未 @ 接手的轮次不排队：同一条话题里十几条连发只补跑一次，正文是最后一条，
      // 前面几条本来就在话题近况里。排进队列会一条一张卡片、一条一次运行
      if (msg.handoff) {
        this.pendingHandoff.set(ctx.key, msg)
        this.log.info(`未 @ 接手：这条话题正在运行，合并进本轮之后的补跑 msg=${msg.messageId}`)
        return null
      }
      let qid, position
      const internal = Boolean(msg.internal || msg.delegationTaskId || msg.delegationReturnId)
      await this.delivery.accept(msg, ctx, 'queued', (task) => {
        const item = {
          taskId: task.taskId,
          text: msg.text,
          // 图片路径随队列持久化，出队时再交给驱动读成 ACP ImageContent
          images: Array.isArray(msg.images) ? msg.images : [],
          sender: msg.sender,
          messageId: msg.messageId,
          // 保存入队时的事实：出队时按原消息的视角渲染，不按那时的群名
          facts: msg.facts,
          isGroup: msg.isGroup,
          channel: this.channelOf(msg),
          workspace: this.channelOf(msg),
          chatId: ctx.chatId,
          replyTo: ctx.replyTo,
          delegationTaskId: msg.delegationTaskId || null,
          delegationReturnId: msg.delegationReturnId || null,
          internal: Boolean(msg.internal),
        }
        qid = this.store.qidOf(item)
        position = this.store.enqueue(ctx.key, { ...item, qid })
      }, {
        internal,
        receipt: Boolean(msg.delegationReturnId),
        reactionMessageId: msg.reactionMessageId || null,
      })
      if (msg.delegationReturnId) {
        await this.delegationService()?.acknowledgeReturn?.({ taskId: msg.delegationReturnId, memberId: this.memberId(), via: msg.internal ? 'internal' : 'group' })
      }
      let cardId = null
      if (!internal) {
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
        // 记住这张卡的 ID：消息出队、取消或引导时要翻新它，不然它会一直挂着
        this.store.setQueuedCard(ctx.key, qid, cardId)
      }
      this.scheduleDrainIfIdle(ctx.key)
      return routine ? { routineOutcome: 'queued' } : cardId
    }

    // 话题之间可以并行，但不能无限并行：每个会话都在真跑 bash / node，开太多会打满本机
    const cap = Number(this.cfg.behavior?.maxParallel) || 0
    if (cap > 0 && this.runningCount() >= cap) {
      if (routine) {
        this.runLog?.append({
          memberId: this.memberId(), channel: this.channelOf(msg), sessionKey: ctx.key,
          chatId: ctx.chatId, chatName: msg.chatName || null, threadRootId: ctx.replyTo || null,
          trigger: { type: msg.routineTrigger?.type || 'manual', name: '例行任务' },
          routineId: routine.id, routineName: routine.name, skippedReason: null,
          outcome: 'failed', outcomeDetail: 'Bot 并行任务已达上限',
        })
      }
      if (msg.delegationTaskId) await this.delegationService()?.onTaskRejected?.({ taskId: msg.delegationTaskId, memberId: this.memberId(), error: 'Bot 并行任务已达上限' })
      if (msg.delegationReturnId) await this.delegationService()?.onReturnRejected?.({ taskId: msg.delegationReturnId, memberId: this.memberId() })
      // 内部消息（委托下发 / 委托回传）不发用户可见提示：回传被拒后由调度器按 retryMs
      // 重试，每撞一次上限都发一条同样的提示，就是几十秒刷满整个话题（#102）。
      // 排队分支对同类消息已经做了 internal 跳过卡片，这里保持一致。
      const internal = Boolean(msg.internal || msg.delegationTaskId || msg.delegationReturnId)
      if (!internal) {
        const notice = `现在已经有 ${cap} 个任务在同时执行（同一个成员的并行上限），等一个结束再发。`
        if (routine?.delivery.kind === 'dm') await this.t.sendDirectText(ctx.chatId, notice)
        else await this.t.sendText(ctx.chatId, notice, { replyTo: ctx.replyTo })
      }
      return routine ? { routineOutcome: 'failed', outcomeDetail: 'Bot 并行任务已达上限' } : undefined
    }

    const now = new Date()
    const date = now.toLocaleDateString('en-CA')
    const time = now.toLocaleTimeString('zh-CN', { hour12: false })
    const promptText = routine ? renderInstruction(routine, { date, time, lastRun: routine.lastRunAt || '', input: msg.routineTrigger?.input || '' }) : msg.text || (msg.images?.length ? '[图片]' : '')
    let body = promptText
    let routineMarks = null
    if (routine) {
      const rendered = renderBlocks({
        doc: this.cfg.getPrompts?.() || builtinDoc(),
        facts: { ...msg.facts, text: promptText },
        persona: this.cfg.getPersona?.() || { role: '', instructions: '' },
        groupRules: '', marks: this.store.promptMarks(`routine:${routine.id}`),
      })
      body = composeBody(rendered)
      routineMarks = rendered.marks
    }
    const task = await this.delivery.accept(msg, ctx, 'running', null, {
      internal: Boolean(msg.internal || msg.delegationTaskId),
      receipt: Boolean(msg.delegationReturnId),
      reactionMessageId: msg.reactionMessageId || null,
    })
    if (msg.delegationTaskId) task.delegationTaskId = msg.delegationTaskId
    if (msg.delegationReturnId) task.delegationReturnId = msg.delegationReturnId
    task.phase = 'running'
    this.store.saveDelivery(task)
    if (msg.delegationTaskId) await this.delegationService()?.onTaskStarted?.({ taskId: msg.delegationTaskId, memberId: this.memberId() })
    if (msg.delegationReturnId) await this.delegationService()?.acknowledgeReturn?.({ taskId: msg.delegationReturnId, memberId: this.memberId(), via: msg.internal ? 'internal' : 'group' })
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
        // 会话没建起来也是一次运行：失败原因要在运行记录里查得到
        const failedRunId = this.runLog?.append({
          memberId: this.memberId(),
          sessionKey: ctx.key,
          chatId: ctx.chatId,
          chatName: msg.chatName || null,
          threadRootId: ctx.replyTo || null,
          trigger: msg.routine ? { type: msg.routineTrigger?.type || 'manual', name: '例行任务' } : triggerOf(msg, this.senderLabel(msg.sender)),
          routineId: msg.routine?.id || null,
          routineName: msg.routine?.name || null,
          skippedReason: null,
          outcome: 'failed',
          outcomeDetail: '会话创建失败',
          error: err.message,
        })
        if (failedRunId) this.runLog.update(failedRunId, { channel: this.channelOf(msg) })
        if (failedRunId && this.traces) {
          try {
            const trace = this.traces.start({ memberId: this.memberId(), runId: failedRunId, sessionKey: ctx.key, userMessage: { text: promptText, senderName: this.senderLabel(msg.sender) || null }, prompt: body })
            trace.recordDriverEvent({ type: 'error', sessionId: null, data: { message: err.message } })
            trace.finish({ status: 'failed', error: err.message })
          } catch (traceErr) {
            this.log.warn?.(`记录执行轨迹失败（${failedRunId}）：${traceErr.message}`)
          }
        }
        await this.delivery.finish(task, { status: 'failed', error: { message: err.message } })
        await this.delivery.deliver(task)
        this.scheduleDrainIfIdle(ctx.key)
        return routine ? { routineOutcome: 'failed', outcomeDetail: '会话创建失败' } : undefined
      }
    }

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
    let marks = routineMarks
    if (!routine && msg.facts) {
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
    const run = { state, task, cardId: null, chatId: ctx.chatId, replyTo: ctx.replyTo, timer: null, lastFlush: 0, meta, routine, routineId: routine?.id || null, delegationTaskId: msg.delegationTaskId || null, followupEpoch: this._followupEpoch(session.id) }
    if (routine) this.oc.routineApprovals?.set(session.id, routine.approval)
    this.runs.set(session.id, run)
    // 运行记录先写一行再发回合：进程中途被杀时这一行没有终态，下次启动补成 interrupted
    this._startRunRecord(run, { msg, ctx, sessionId: session.id, chatName: msg.chatName || binding?.chatName || null, body, userText: promptText })
    if (routine) {
      this.runLog?.update(run.runId, { routineId: routine.id, routineName: routine.name })
      this.emitEvent?.('routine.updated', { id: this.memberId(), routineId: routine.id })
    }
    task.sessionId = session.id
    task.runId = run.runId || null
    task.startedAt = state.startedAt
    // meta 保留为交付记录的审计字段，finish() 不再消费
    task.meta = meta
    this.store.saveDelivery(task)
    this.store.setInflight?.(session.id, {
      taskId: task.taskId, messageId: msg.messageId, chatId: ctx.chatId, replyTo: ctx.replyTo,
      key: ctx.key, directory: meta.directory, model: meta.model, startedAt: state.startedAt,
      delegationTaskId: msg.delegationTaskId || null,
    })
    this.store.flush?.()

    try {
      await this.oc.prompt(session.id, body, {
        userText: routine ? routine.instruction : promptText,
        senderName: this.senderLabel(msg.sender) || null,
        turnId: task.taskId,
        runId: run.runId || null,
        images: Array.isArray(msg.images) ? msg.images : [],
      })
      // 发出去之后才记哈希：没送到的回合（进程挂了、接口报错）下一轮要重发
      if (marks) this.store.setPromptMarks(session.id, marks)
    } catch (err) {
      if (this.runs.get(session.id) !== run || state.status !== 'running') return
      state.status = 'failed'
      state.error = { message: err.message }
      this.flushRun(session.id)
    }
  }

  // ---------- 运行记录与待批准登记 ----------

  /** 协作空间里的成员 id；拿不到时记 null，运行记录照样能用 */
  memberId() {
    return this.t.taskIdentity?.()?.memberId || null
  }

  delegationService() {
    try { return this.delegation?.() || null } catch { return null }
  }

  _recordDelivery(record, run = null) {
    const runId = record?.runId || run?.runId
    if (!this.runLog || !runId || record?.status !== 'done') return
    const pieces = record.pieces || []
    const uncertain = pieces.some((piece) => piece.unknown === true && !piece.messageId)
    const blocked = pieces.some((piece) => piece.blocked && !piece.messageId)
    const outcome = uncertain ? 'uncertain' : blocked ? 'failed' : 'delivered'
    const confirmedAt = pieces.length && pieces.every((piece) => piece.messageId) ? new Date().toISOString() : null
    const latest = this.runLog.get(runId)
    if (!latest) return
    this.runLog.append({
      ...latest,
      outcome,
      outcomeDetail: uncertain ? '有片段送达结果不明' : blocked ? '答复没能送达' : null,
      delivery: { segments: pieces.length, confirmedAt, uncertain, continuations: record.continuations || [] },
    })
    this.emitEvent('run.updated', { id: this.memberId(), channel: run?.channel || latest.channel || null, run: this.runLog.summary(runId) })
  }

  async _notifyChildDelivery(record) {
    const service = this.delegationService()
    if (!service?.onChildDelivery || !record?.delegationTaskId) return
    if (record.awaitingEmptyAnswer) await this.delivery.waitForEmptyAnswer(record)
    await this.delivery.deliver(record)
    const pieces = record.pieces || []
    await service.onChildDelivery({
      taskId: record.delegationTaskId,
      memberId: this.memberId(),
      status: record.status || 'done',
      finalText: pieces.map((piece) => piece.text).join('\n'),
      error: record.deliveryError || null,
      runId: record.runId || null,
      messageIds: pieces.map((piece) => piece.messageId).filter(Boolean),
    })
  }

  async onDelegationMessage(msg, ctx) {
    const service = this.delegationService()
    if (!service || !msg.isBot || !msg.isGroup) return null
    let result
    try { result = await service.onBotMessage({ memberId: this.memberId(), msg, ctx }) }
    catch (error) { this.log.warn?.(`主从委托处理失败，按普通消息处理: ${error.message}`); return null }
    if (result?.kind === 'delegation') return { handled: true, result: result.task }
    if (result?.kind === 'return') {
      msg.delegationReturnId = result.task.id
      return { handled: false }
    }
    if (result?.kind === 'return_duplicate') return { handled: true, result: null }
    if (result?.kind === 'blocked') {
      const notice = result.reason === 'delegation_budget'
        ? '当前话题的委托次数已达上限，已暂停新的委托。'
        : '委托层级过深，已停止继续派发。'
      await this.t.sendText(ctx.chatId, notice, { replyTo: ctx.replyTo }).catch?.(() => {})
      return { handled: true, result: null }
    }
    return null
  }

  hasDelegationTask(taskId) {
    if (this.delegationClaims?.has(taskId)) return true
    for (const run of this.runs.values()) {
      if (run.delegationTaskId !== taskId) continue
      // 回合状态可能已经是 done/failed，但只要交付与回传还没收尾（flushed 未置位），
      // 这条委托就仍在处理中；否则 30 秒恢复检查会在长任务收尾瞬间把它误判成执行进程中断。
      if (run.state.status === 'running' || !run.flushed) return true
    }
    // 空回答等待期间 run 可能已经 finalize，但交付记录仍在等后续文字/兜底回传。
    if (Object.values(this.store.data?.deliveries || {}).some((r) => r?.delegationTaskId === taskId && r.awaitingEmptyAnswer)) return true
    return Object.values(this.store.data?.queue || {}).some((items) => items.some((item) => item.delegationTaskId === taskId))
  }

  channelOf(msg) {
    if (msg?.workspace === 'admin' || msg?.channel === 'admin' || String(msg?.chatId).startsWith('admin:')) return 'admin'
    return msg?.channel || msg?.workspace || this.t.workspace || 'admin'
  }

  /** 开一次运行：先落一行记录，再推 run.started */
  _startRunRecord(run, { msg, ctx, sessionId, chatName, body, userText }) {
    run.channel = this.channelOf(msg)
    if (!this.runLog) return
    const member = this.getMember?.() || {}
    const profile = this.cfg.getProfile?.() || (member.agent ? { agent: member.agent } : {})
    const profileMeta = this.getProfileMeta()
    const runId = this.runLog.start({
      memberId: this.memberId(),
      channel: run.channel,
      sessionId,
      sessionKey: ctx.key,
      chatId: ctx.chatId,
      chatName: chatName || null,
      threadRootId: ctx.replyTo || null,
      trigger: msg.routine ? { type: msg.routineTrigger?.type || 'manual', name: '例行任务' } : triggerOf(msg, this.senderLabel(msg.sender)),
      routineId: msg.routine?.id || null,
      routineName: msg.routine?.name || null,
      skippedReason: null,
      profileHash: profileMeta.hash,
      profileUpdatedAt: profileMeta.updatedAt,
      model: profile.agent?.model ?? null,
      thoughtLevel: profile.agent?.thoughtLevel ?? null,
    })
    run.runId = runId
    if (this.traces) {
      try {
        run.trace = this.traces.start({
          memberId: this.memberId(), runId, sessionKey: ctx.key, startedAt: run.state.startedAt ? new Date(run.state.startedAt).toISOString() : null,
          userMessage: { text: userText ?? msg.text ?? '', senderName: this.senderLabel(msg.sender) || null, at: run.state.startedAt ? new Date(run.state.startedAt).toISOString() : null },
          prompt: body,
        })
      } catch (err) {
        this.log.warn?.(`记录执行轨迹失败（${runId}）：${err.message}`)
      }
    }
    this.emitEvent('run.started', { id: this.memberId(), channel: run.channel, run: this.runLog.summary(runId) })
  }

  /**
   * 进度写进运行记录并推 run.updated。同一次运行每秒最多一条：
   * 文本增量每秒来好几次，照抄会把 SSE 和日期文件都刷成流水账。
   */
  _runProgress(run) {
    if (!run?.runId || !this.runLog) return
    const now = Date.now()
    if (now - (run.progressAt || 0) < 1000) return
    run.progressAt = now
    const rec = this.runLog.update(run.runId, this._runPatch(run))
    if (rec) this.emitEvent('run.updated', { id: this.memberId(), channel: run.channel, run: this.runLog.summary(run.runId) })
  }

  /** 运行记录里的进度字段：步数、token（只留用量需要的三项）、实际使用的模型 */
  _runPatch(run) {
    const st = run.state
    return {
      steps: st.steps,
      tokens: st.tokens ? { input: st.tokens.input || 0, output: st.tokens.output || 0, cacheRead: st.tokens.cacheRead || 0 } : undefined,
      model: run.meta?.model || undefined,
    }
  }

  /**
   * 终态写进运行记录并推 run.ended。交付结果取自这次任务的交付记录：
   * 最终答复是 [PASS] 时交付不给任何文本片段，所以「没有片段」就是静默通过，
   * 这里直接用这个既有信号，不再重复判断正文内容。
   */
  _endRunRecord(run, forced = null) {
    if (!run?.runId || run.endedLogged) return
    run.endedLogged = true
    if (forced) {
      this.runLog.update(run.runId, this._runPatch(run))
      this.runLog.end(run.runId, forced)
      this.emitEvent('run.ended', { id: this.memberId(), channel: run.channel, run: this.runLog.summary(run.runId) })
      this.#finishTrace(run, { status: forced.outcome === 'interrupted' ? 'interrupted' : 'failed', error: forced.outcomeDetail || forced.error })
      return
    }
    const st = run.state
    const record = run.delivery || null
    const pieces = record?.pieces || []
    const uncertain = pieces.some((p) => p.unknown === true && !p.messageId)
    const blocked = pieces.some((p) => p.blocked && !p.messageId)
    let outcome
    if (st.status === 'aborted') outcome = 'cancelled'
    else if (st.status === 'failed') outcome = 'failed'
    else if (!run.task) outcome = 'delivered'
    else if (!pieces.length) outcome = record?.awaitingEmptyAnswer ? 'delivered' : 'pass'
    else if (uncertain) outcome = 'uncertain'
    else if (blocked) outcome = 'failed'
    else outcome = 'delivered'
    const outcomeDetail =
      outcome === 'uncertain' ? '有片段送达结果不明' : outcome === 'failed' && blocked && st.status !== 'failed' ? '答复没能送达' : null
    const confirmedAt = pieces.length && pieces.every((p) => p.messageId) ? new Date(st.endedAt || Date.now()).toISOString() : null
    // 终态这一行带上最后的步数与 token：进度是节流写的，最后一段可能还没落
    this.runLog.update(run.runId, this._runPatch(run))
    this.runLog.end(run.runId, {
      outcome,
      outcomeDetail,
      error: st.error?.message || null,
      delivery: run.task ? { segments: pieces.length, confirmedAt, uncertain } : null,
    })
    this._dropApprovalsOfSession(st.sessionId)
    this.emitEvent('run.ended', { id: this.memberId(), channel: run.channel, run: this.runLog.summary(run.runId) })
    this.#finishTrace(run, { status: st.status === 'done' ? 'succeeded' : st.status === 'aborted' ? 'cancelled' : st.status, endedAt: new Date(st.endedAt || run.terminalAt || Date.now()).toISOString(), error: st.error?.message || null })
    if (outcome === 'uncertain') this._notifyInbox()
  }

  #finishTrace(run, { status, endedAt = null, error = null }) {
    if (!run?.trace) return
    try { run.trace.finish({ status, endedAt, error }) } catch (err) { this.log.warn?.(`保存执行轨迹失败（${run.runId}）：${err.message}`) }
    run.trace = null
  }

  _notifyInbox() {
    this.emitEvent('inbox.updated', {})
  }

  _dropApproval(requestId) {
    const entry = this.approvals.get(requestId)
    if (!entry) return null
    this.approvals.delete(requestId)
    this._notifyInbox()
    return entry
  }

  /** 会话结束：这个会话里还挂着的授权申请不会再有人作答，一并摘掉 */
  _dropApprovalsOfSession(sessionId) {
    let changed = false
    for (const [requestId, entry] of [...this.approvals]) {
      if (entry.sessionId !== sessionId) continue
      this.approvals.delete(requestId)
      changed = true
    }
    if (changed) this._notifyInbox()
  }

  /**
   * 管理页作答一条授权申请（规格 §10.5）：允许 = 这次申请的「允许一次」，
   * 拒绝 = 拒绝选项（智能体没给拒绝选项时按取消处理，由后端决定）。
   * 登记先摘掉再回传智能体：同一个 requestId 的第二个请求必须拿到「已处理」，
   * 绝不能第二次执行。
   */
  async answerApproval(requestId, decision) {
    const entry = this.approvals.get(requestId)
    if (!entry) return 'gone'
    this.approvals.delete(requestId)
    const allow = decision === 'allow'
    try {
      await this.oc.replyPermission(entry.sessionId, requestId, allow ? 'once' : 'reject')
    } catch (err) {
      this.log.warn?.(`管理页作答回传智能体失败 ${requestId}: ${err.message}`)
    }
    // 卡片还在就改成「已在管理页处理」：群里的人也看得见这条申请已经有人答了
    if (entry.cardId) {
      const text = allow ? '已在管理页处理：允许一次' : '已在管理页处理：已拒绝'
      this.t
        .patchCard(entry.cardId, this.cards.textCard('🔐 已在管理页处理', text, allow ? 'green' : 'red'))
        .catch((e) => this.log.warn?.(`权限卡片更新为已处理失败: ${e.message}`))
    }
    this._notifyInbox()
    return 'handled'
  }

  /** 管理页的「中止」（规格 §10.6）：与飞书 /stop 同一个动作 */
  async cancelRun(runId) {
    const hit = [...this.runs.entries()].find(([, r]) => r.runId === runId)
    if (!hit) return false
    const [sid, run] = hit
    if (run.state.status !== 'running') return false
    // 收尾交给智能体回来的终态事件；它不回应时驱动层会在宽限期后结束进程，终态照样会来
    return Boolean(await this.oc.interrupt(sid))
  }

  /** 运行详情的时间线：还在跑就从内存取；已结束由调用方读会话消息 */
  liveRunEvents(runId) {
    const run = [...this.runs.values()].find((r) => r.runId === runId)
    if (!run || typeof this.oc.runEvents !== 'function') return null
    return this.oc.runEvents(run.state.sessionId, runId)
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
    const previous = binding?.sessionId
    this.store.set(ctx.key, {
      sessionId: session.id,
      directory: session.location?.directory || dir,
      chatId: ctx.chatId,
      replyTo: ctx.replyTo,
    })
    if (previous && previous !== session.id) this._clearMemberFollowupState(previous)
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
    const previous = this.store.get(ctx.key)?.sessionId
    this.store.set(ctx.key, { directory: resolved, sessionId: undefined, chatId: ctx.chatId, replyTo: ctx.replyTo })
    if (previous) this._clearMemberFollowupState(previous)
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
    this._clearMemberFollowupState(targetId)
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
          const previous = this.store.get(key)?.sessionId
          this.store.set(key, {
            sessionId: session.id,
            directory: session.location?.directory,
            chatId,
            replyTo,
          })
          if (previous && previous !== session.id) this._clearMemberFollowupState(previous)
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
          // 登记里已经没有这条：在管理页答过了，或这次申请已经随会话结束。不再回传第二次
          if (!this._dropApproval(a.r)) return { toast: { type: 'info', content: '这条授权已经处理过了' } }
          await this.oc.replyPermission(a.s, a.r, a.d)
          const label = a.d === 'reject' ? '已拒绝' : a.d === 'always' ? '已允许（永久）' : '已允许一次'
          return replyNew({ type: 'success', content: label }, this.cards.textCard('🔐 授权已处理', label, a.d === 'reject' ? 'red' : 'green'))
        }
        case 'steer': {
          // 中止当前改发：ACP 不能往正在跑的回合里注入消息，所以把这条提到队首、
          // 取消当前回合，收尾时 drainQueue 把它发出去。按 qid 找，找不到说明它
          // 已经发出去（或被取消了），按钮点不动
          const p = this.store.promoteQueued(key, a.q)
          if (!p) return { toast: { type: 'error', content: '这条消息已经不在队列里了（可能已经发出或取消）' } }
          // 和取消一样，卡片 ID 可能还没来得及记到队列项上；先补上，drainQueue
          // 出队翻新时才能找到这张卡
          if (!p.cardId && messageId) this.store.setQueuedCard(key, p.qid, messageId)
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
          if (!p) return { toast: { type: 'error', content: '这条消息已经不在队列里了（可能已经发出或取消）' } }
          await this.delivery.cancel(this.store.data.deliveries?.[p.taskId])
          // 翻新那张「已加入队列」：消息已经取消，按钮也该撤掉。
          // messageId 是这次点击的卡片，队列项还没记上 cardId 时用它兜底
          await this.refreshQueuedCard(p, this.cards.queuedDroppedCard, messageId)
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
    const previous = this.store.get(ctx.key)?.sessionId
    const session = await this.oc.createSession({ title, directory, kind: ctx.routineId ? 'routine' : 'chat', routineId: ctx.routineId })
    this.store.set(ctx.key, {
      sessionId: session.id,
      directory,
      chatId: ctx.chatId,
      replyTo: ctx.replyTo,
      kind: ctx.routineId ? 'routine' : 'chat',
      routineId: ctx.routineId || null,
    })
    if (previous && previous !== session.id) this._clearMemberFollowupState(previous)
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
  const home = homedir()
  return home && dir.startsWith(home) ? '~' + dir.slice(home.length) : dir
}

/** 会话模型 {providerID,id} → 显示文本；providerID 为空时只显示 id */
export function modelLabel(model) {
  if (!model || !model.id) return ''
  return model.providerID ? `${model.providerID}/${model.id}` : String(model.id)
}
