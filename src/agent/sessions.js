/**
 * 成员的会话索引与消息历史（members/<id>/sessions/，格式见 docs/product/contract.md §6.1）。
 *
 * index.json  { version:1, sessions:{ <桥接会话 id>: SessionEntry } }
 * <id>.jsonl  每行一条消息 {id, role, text, senderName, at, toolSummary}
 * imported/<name>.json  迁移而来的只读历史（由 T5 写入，这里只读取）
 *
 * 桥接会话 id 是桥接自己的稳定标识；ACP 会话 id（acpId）可能因智能体重启而无法恢复，
 * 所以两者分开存。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteJson } from '../platform/common.js'

const INDEX_VERSION = 1

/** 'provider/id' 或 'id' → {providerID,id}；空值给 null */
export function modelRefOf(model) {
  if (!model) return null
  if (typeof model === 'object') return { providerID: model.providerID || '', id: model.id || '' }
  const [providerID, ...rest] = String(model).split('/')
  return rest.length ? { providerID, id: rest.join('/') } : { providerID: '', id: String(model) }
}

export class SessionIndex {
  /** @param {string} dir members/<id>/sessions */
  constructor(dir) {
    this.dir = dir
    this.indexPath = join(dir, 'index.json')
    this.data = null
  }

  #load() {
    if (this.data) return this.data
    this.data = { version: INDEX_VERSION, sessions: {} }
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, 'utf8'))
      if (raw && raw.version === INDEX_VERSION && raw.sessions && typeof raw.sessions === 'object') this.data = raw
    } catch {
      /* 不存在或损坏：从空索引开始 */
    }
    return this.data
  }
  #save() {
    mkdirSync(this.dir, { recursive: true })
    atomicWriteJson(this.indexPath, this.#load())
  }
  #msgPath(id) {
    return join(this.dir, `${id}.jsonl`)
  }

  create({ title, directory, model, registryId } = {}) {
    const id = `acp-${randomBytes(4).toString('hex')}`
    const now = Date.now()
    const entry = {
      id,
      title: title || id,
      location: { directory },
      model: modelRefOf(model),
      registryId: registryId || null,
      acpId: null,
      messageCount: 0,
      time: { created: now, updated: now },
    }
    this.#load().sessions[id] = entry
    this.#save()
    return entry
  }

  get(id) {
    return this.#load().sessions[id] || null
  }

  list() {
    return Object.values(this.#load().sessions).sort((a, b) => b.time.updated - a.time.updated)
  }

  /** @param {string} id @param {object} patch 浅合并；time.updated 自动刷新 */
  update(id, patch) {
    const cur = this.get(id)
    if (!cur) return null
    Object.assign(cur, patch)
    cur.time = { ...cur.time, updated: Date.now() }
    this.#save()
    return cur
  }

  remove(id) {
    const idx = this.#load()
    if (!idx.sessions[id]) return false
    delete idx.sessions[id]
    this.#save()
    rmSync(this.#msgPath(id), { force: true })
    return true
  }

  /** @param {{role:'user'|'assistant'|'system', text:string, senderName?:string|null, toolSummary?:string|null, at?:number}} m */
  appendMessage(id, m) {
    const entry = this.get(id)
    if (!entry || !m.text) return null
    const msg = {
      id: `${id}:${entry.messageCount + 1}`,
      role: m.role,
      text: m.text,
      senderName: m.senderName || null,
      at: new Date(m.at || Date.now()).toISOString(),
      toolSummary: m.toolSummary || null,
    }
    mkdirSync(this.dir, { recursive: true })
    appendFileSync(this.#msgPath(id), JSON.stringify(msg) + '\n')
    entry.messageCount += 1
    entry.time = { ...entry.time, updated: Date.now() }
    this.#save()
    return msg
  }

  /** 读全部消息。损坏的行跳过 */
  messages(id) {
    try {
      return readFileSync(this.#msgPath(id), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    } catch {
      return []
    }
  }

  /** 迁移而来的只读历史记录 */
  importedList() {
    const dir = join(this.dir, 'imported')
    if (!existsSync(dir)) return []
    const out = []
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      try {
        const raw = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        out.push({ ...raw, importId: f.slice(0, -'.json'.length) })
      } catch {
        /* 跳过损坏文件 */
      }
    }
    return out
  }
}
