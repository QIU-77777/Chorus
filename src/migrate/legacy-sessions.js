/**
 * 旧会话 → 只读历史。
 * ACP 下旧会话无法恢复，所以只写元数据（群/话题、标题、时间），
 * 旧 pi 与 OAR 会话的标题与消息在旧配置目录里能便宜读到时一并带上；
 * opencode 的会话存在 opencode 自己的数据库里，不读取，只存元数据。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { bindingsOf } from './legacy.js'
import { isDir, isObj, readJsonSafe, str } from './common.js'

/** 单个 jsonl 超过这个大小就不读消息（只存元数据），避免导入时一次读入几十 MB */
export const MAX_JSONL_BYTES = 20 * 1024 * 1024
/** 每个会话最多保留最近多少条消息 */
export const MAX_MESSAGES = 200
export const MAX_TEXT_CHARS = 20_000

const iso = (ms) => new Date(Number(ms) || 0).toISOString()

/** 绑定键 → 文件名安全的名字（[A-Za-z0-9._-]）。同一成员内重名时加序号 */
export function importedFileName(key, taken) {
  const base = String(key).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._-]+/, '').slice(0, 80) || 'session'
  let name = base
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`
  taken.add(name)
  return name
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text || '' : '')).join('')
}

function toolNames(content) {
  if (!Array.isArray(content)) return null
  const names = content.filter((c) => c && (c.type === 'toolCall' || c.type === 'tool_use') && c.name).map((c) => c.name)
  return names.length ? [...new Set(names)].join('、') : null
}

/** 解析 pi 的 jsonl：type=message 的行取 role 与文本，其余行忽略 */
export function parsePiJsonl(text) {
  const out = []
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('{')) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev?.type !== 'message' || !isObj(ev.message)) continue
    const role = ev.message.role
    if (role !== 'user' && role !== 'assistant') continue
    const body = textOf(ev.message.content).trim()
    const tool = role === 'assistant' ? toolNames(ev.message.content) : null
    if (!body && !tool) continue
    const ts = ev.timestamp ? Date.parse(ev.timestamp) : Number(ev.message.timestamp)
    out.push({
      role,
      text: body.slice(0, MAX_TEXT_CHARS),
      senderName: null,
      at: Number.isFinite(ts) && ts > 0 ? iso(ts) : null,
      toolSummary: tool,
    })
  }
  return out.slice(-MAX_MESSAGES).map((m, i) => ({ id: String(i + 1), ...m }))
}

/** 读取旧配置目录下某类会话的索引与消息来源 */
export function createSessionReader(configDir) {
  const indexOf = (dir) => {
    const r = readJsonSafe(join(configDir, dir, 'index.json'))
    return isObj(r.value) ? r.value : {}
  }
  const pi = indexOf('pi-sessions')
  const oar = indexOf('oar-sessions')
  const piDir = join(configDir, 'pi-sessions')
  const piFiles = isDir(piDir) ? readdirSync(piDir) : []

  return {
    /** @returns {{title:string|null, messages:object[], source:string}} */
    read(sessionId) {
      const id = str(sessionId)
      if (id.startsWith('pi-')) {
        const meta = pi[id]
        const file = piFiles.find((f) => f.endsWith(`_${id}.jsonl`))
        let messages = []
        if (file) {
          const full = join(piDir, file)
          try {
            if (statSync(full).size <= MAX_JSONL_BYTES) messages = parsePiJsonl(readFileSync(full, 'utf8'))
          } catch {
            /* 读不到就只存元数据 */
          }
        }
        const title = str(meta?.title) || (messages.find((m) => m.role === 'user')?.text || '').slice(0, 40) || null
        return { title, messages, source: 'pi' }
      }
      if (id.startsWith('oar-')) return { title: str(oar[id]?.title) || null, messages: [], source: 'oar' }
      return { title: null, messages: [], source: id ? 'opencode' : 'none' }
    },
  }
}

/**
 * 把旧 state.json 的绑定转成两份数据：
 *  - chats：写进新成员 state.json 的绑定（去掉 sessionId，群里下一条消息由新会话接手）
 *  - imported：写进 sessions/imported/<名字>.json 的只读历史（只含曾经有过会话的绑定）
 */
export function convertBindings(state, configDir, { exists = isDir } = {}) {
  const reader = createSessionReader(configDir)
  const taken = new Set()
  const chats = {}
  const imported = []
  for (const b of bindingsOf(state)) {
    if (!b.key) continue
    const chatId = str(b.chatId) || b.key
    const isThread = b.key.startsWith('root:')
    const dir = str(b.directory)
    chats[b.key] = {
      key: b.key,
      chatId,
      replyTo: str(b.replyTo) || null,
      ...(dir && exists(dir) ? { directory: dir } : {}),
      ...(str(b.chatName) ? { chatName: str(b.chatName) } : {}),
      updatedAt: Number(b.updatedAt) || Date.now(),
    }
    if (!str(b.sessionId)) continue
    const s = reader.read(b.sessionId)
    imported.push({
      fileName: importedFileName(b.key, taken),
      record: {
        key: b.key,
        kind: isThread ? 'thread' : 'chat',
        chatId,
        chatName: str(b.chatName) || null,
        threadId: isThread ? str(b.replyTo) || b.key.slice('root:'.length) : null,
        title: s.title,
        updatedAt: iso(b.updatedAt),
        messages: s.messages,
      },
      source: s.source,
    })
  }
  return { chats, imported }
}
