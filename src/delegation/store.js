import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteJson } from '../platform/common.js'

const EMPTY = { version: 1, tasks: {}, mentions: {}, events: [] }

/** 轻量主从回传的持久化任务板。所有修改经过串行队列并原子写盘。 */
export class DelegationStore {
  constructor({ file, now = () => Date.now(), logger = console, retentionMs = 7 * 86400000, maxTasks = 1000, maxMentions = 2000 } = {}) {
    if (!file) throw new Error('DelegationStore 需要 file')
    this.file = file
    this.now = now
    this.logger = logger
    this.retentionMs = Math.max(0, Number(retentionMs) || 0)
    this.maxTasks = Math.max(1, Number(maxTasks) || 1000)
    this.maxMentions = Math.max(1, Number(maxMentions) || 2000)
    this.data = structuredClone(EMPTY)
    this.chain = Promise.resolve()
  }

  async start() {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      if (parsed?.version !== 1 || !parsed.tasks || !parsed.mentions || !Array.isArray(parsed.events)) {
        throw new Error('主从回传任务板格式无效')
      }
      this.data = parsed
    } catch (error) {
      const corrupt = `${this.file}.corrupt-${this.now()}`
      try { renameSync(this.file, corrupt) } catch (renameError) { this.logger.warn?.(`主从回传任务板改名失败: ${renameError.message}`) }
      this.logger.warn?.(`主从回传任务板损坏，已使用空任务板启动: ${error.message}`)
      this.data = structuredClone(EMPTY)
    }
  }

  async stop() {
    await this.chain
  }

  mutate(mutator) {
    const run = this.chain.then(async () => {
      const draft = structuredClone(this.data)
      const result = await mutator(draft)
      // mutator 用 xxx_ignored / xxx_skipped 表示「什么都没改」（重复事件、过期任务、
      // 状态已经变过）。这类调用如果照样追加事件并全量落盘，调度器空转时就会变成
      // 每秒几次的写盘。真正需要清理的任务板由 tick 里的 cleanup 定期处理
      const noop = typeof result?.type === 'string' && /(_ignored|_skipped)$/.test(result.type)
      if (noop) return result?.value
      this.#cleanupData(draft, { now: this.now(), retentionMs: this.retentionMs, maxTasks: this.maxTasks, maxMentions: this.maxMentions })
      draft.events.push({ id: `delegation_event_${this.now()}_${draft.events.length}`, at: this.now(), type: result?.type || 'updated', taskId: result?.taskId || null })
      if (draft.events.length > 1000) draft.events.splice(0, draft.events.length - 1000)
      mkdirSync(dirname(this.file), { recursive: true })
      atomicWriteJson(this.file, draft, { mode: 0o600 })
      this.data = draft
      return result?.value
    })
    this.chain = run.catch(() => {})
    return run
  }

  async cleanup(options = {}) {
    return this.mutate((draft) => {
      const changed = this.#cleanupData(draft, {
        now: options.now ?? this.now(),
        retentionMs: options.retentionMs ?? this.retentionMs,
        maxTasks: options.maxTasks ?? this.maxTasks,
        maxMentions: options.maxMentions ?? this.maxMentions,
      })
      return { type: changed ? 'store.cleaned' : 'cleanup_skipped' }
    })
  }

  #cleanupData(draft, { now, retentionMs, maxTasks, maxMentions }) {
    let changed = false
    const cutoff = now - retentionMs
    const referenced = new Set()
    for (const task of Object.values(draft.tasks)) {
      for (const messageId of task.returnMessageIds || []) referenced.add(messageId)
      if (task.groupMessageId) referenced.add(task.groupMessageId)
    }
    for (const [id, task] of Object.entries(draft.tasks)) {
      if (['completed', 'failed', 'cancelled'].includes(task.executionState) && task.returnState === 'acknowledged' && (task.completedAt || task.updatedAt || 0) < cutoff) {
        delete draft.tasks[id]
        changed = true
      }
    }
    for (const [id, mention] of Object.entries(draft.mentions)) {
      if (!referenced.has(id) && (mention.at || 0) < cutoff) {
        delete draft.mentions[id]
        changed = true
      }
    }
    const byAge = (a, b) => (a.updatedAt || a.createdAt || 0) - (b.updatedAt || b.createdAt || 0)
    const tasks = Object.values(draft.tasks).sort(byAge)
    let taskCount = tasks.length
    for (const task of tasks) {
      if (taskCount <= maxTasks) break
      if (['completed', 'failed', 'cancelled'].includes(task.executionState) && task.returnState === 'acknowledged') {
        delete draft.tasks[task.id]
        taskCount--
        changed = true
      }
    }
    const mentions = Object.entries(draft.mentions).sort(([, a], [, b]) => (a.at || 0) - (b.at || 0))
    let mentionCount = mentions.length
    for (const [id] of mentions) {
      if (mentionCount <= maxMentions) break
      if (!referenced.has(id)) {
        delete draft.mentions[id]
        mentionCount--
        changed = true
      }
    }
    for (const [id] of mentions) {
      if (mentionCount <= maxMentions) break
      if (id in draft.mentions) {
        delete draft.mentions[id]
        mentionCount--
        changed = true
      }
    }
    return changed
  }

  async getTask(id) {
    return this.data.tasks[id] || null
  }

  async listTasks(query = {}) {
    return Object.values(this.data.tasks).filter((task) => {
      if (query.fromMemberId && task.fromMemberId !== query.fromMemberId) return false
      if (query.toMemberId && task.toMemberId !== query.toMemberId) return false
      if (query.returnTo && task.returnTo !== query.returnTo) return false
      if (query.executionState && task.executionState !== query.executionState) return false
      if (query.returnState && task.returnState !== query.returnState) return false
      return true
    })
  }

  async findByBusinessKey(businessKey) {
    return Object.values(this.data.tasks).find((task) => task.businessKey === businessKey) || null
  }

  async findByReturnMessageId(messageId) {
    return Object.values(this.data.tasks).find((task) => (task.returnMessageIds || []).includes(messageId)) || null
  }
}
