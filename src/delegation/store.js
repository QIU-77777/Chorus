import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteJson } from '../platform/common.js'

const EMPTY = { version: 1, tasks: {}, mentions: {}, events: [] }

/** 轻量主从回传的持久化任务板。所有修改经过串行队列并原子写盘。 */
export class DelegationStore {
  constructor({ file, now = () => Date.now() }) {
    if (!file) throw new Error('DelegationStore 需要 file')
    this.file = file
    this.now = now
    this.data = structuredClone(EMPTY)
    this.chain = Promise.resolve()
  }

  async start() {
    if (!existsSync(this.file)) return
    const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
    if (parsed?.version !== 1 || !parsed.tasks || !parsed.mentions || !Array.isArray(parsed.events)) {
      throw new Error('主从回传任务板格式无效')
    }
    this.data = parsed
  }

  async stop() {
    await this.chain
  }

  mutate(mutator) {
    const run = this.chain.then(async () => {
      const draft = structuredClone(this.data)
      const result = await mutator(draft)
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
