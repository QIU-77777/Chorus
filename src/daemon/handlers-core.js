/**
 * T0 拥有的路由处理函数。键与 src/daemon/routes.js 中 owner=T0 的端点一一对应。
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, fstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { deriveStatus } from '../../admin/public/core/status.js'
import { BRAND } from '../brand.js'
import { SECRET_KEY_RE } from '../layout.js'
import { GROUP_RULE_MAX_CHARS, listGroupRules, writeGroupRule } from '../group-rules.js'
import { atomicWriteJson } from '../platform/common.js'
import { ApiError, RawResponse, badRequest, redirect, reply, html } from './api-error.js'
import { clearCookie, parseCookies, sessionCookie } from './auth.js'
import { makeMemberId } from './member-schema.js'
import { makeEnvironmentId } from './environments.js'
import { needsRestartForPaths, normalizeProfile } from './profiles.js'

const need = (cond, code, msg, extra) => {
  if (!cond) throw badRequest(code, msg, extra)
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * 服务端兜底补齐 GitHub App 身份字段：手填校验的旧客户端可能只带 appId/privateKeyRef，
 * 漏了 slug/gitName/gitEmail。校验前用暂存私钥向 GitHub 拉真实身份补齐缺失项（不覆盖已有值）；
 * 拉取失败原样返回，由成员 schema 的校验给出原本的明确报错。
 */
async function completeGithubAppIdentity(body, ctx, memberId) {
  const g = body?.github
  if (!isObj(g) || g.mode !== 'app' || !isObj(g.app)) return body
  const ga = g.app
  if ((ga.slug && ga.botLogin && g.gitName && g.gitEmail) || !ga.appId || !ga.privateKeyRef) return body
  const ref = String(ga.privateKeyRef)
  // 只允许读取向导暂存或该成员自身作用域的私钥，不越界读别的成员密钥
  if (!ref.startsWith('secret://_flow-') && !ref.startsWith(`secret://${memberId}/`)) return body
  const svc = ctx.modules?.identity?.githubService
  if (!svc?.resolveAppIdentity) return body
  try {
    const privateKey = await ctx.platform.secrets.get(ref)
    if (!privateKey) return body
    const info = await svc.resolveAppIdentity({ appId: ga.appId, privateKey })
    return {
      ...body,
      github: {
        ...g,
        gitName: g.gitName || info.gitName,
        gitEmail: g.gitEmail || info.gitEmail,
        app: { ...ga, slug: ga.slug || info.slug, botLogin: ga.botLogin || info.botLogin },
      },
    }
  } catch (err) {
    ctx.logger?.warn?.(`补齐 GitHub App 身份失败：${err.message}`)
    return body
  }
}
/** 飞书群 id：oc_ + 字母数字。只校验格式，不校验存在性（群清单只有成员在跑时才能取） */
const CHAT_ID_RE = /^oc_[A-Za-z0-9]+$/

/** 只允许站内相对路径，防止开放重定向 */
export function safeNext(next) {
  return typeof next === 'string' && /^\/(?![/\\])/.test(next) ? next : '/'
}

/** 读文件末尾 N 行（最多读 512KB），日志接口用 */
export function tailFile(path, lines = 200) {
  if (!existsSync(path)) return []
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, 512 * 1024)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const all = buf.toString('utf8').split('\n')
    if (len < size) all.shift() // 首行可能被截断
    if (all.at(-1) === '') all.pop()
    return all.slice(-lines)
  } finally {
    closeSync(fd)
  }
}

function linesParam(q) {
  const n = Number(q.get('lines') || 200)
  return Number.isInteger(n) && n >= 1 && n <= 2000 ? n : 200
}

/**
 * 目录项是不是可进入的目录。Windows 上 junction 与目录符号链接在 readdir 的 Dirent
 * 里是 isSymbolicLink()，isDirectory() 为 false；只用 isDirectory() 会把用户链到
 * 别的盘的目录整片藏掉，所以链接再 stat 复核一次。
 */
function isDirectoryEntry(fullPath, dirent) {
  if (dirent.isDirectory()) return true
  if (!dirent.isSymbolicLink()) return false
  try {
    return statSync(fullPath).isDirectory()
  } catch {
    return false
  }
}

/**
 * 盘符列表缓存。探测要逐个 stat A:..Z:，断开的网络盘或没介质的可移动盘会挂很久；
 * 平台层已经异步 + 逐个超时，这里再加一层缓存与单飞，避免每次请求都重探一遍。
 */
const DRIVES_TTL_MS = 30_000
let drivesCache = { at: 0, list: [] }
let drivesInflight = null

async function listDrives(platform, now = Date.now()) {
  if (now - drivesCache.at < DRIVES_TTL_MS) return drivesCache.list
  drivesInflight ??= platform
    .volumes()
    .then((list) => {
      drivesCache = { at: Date.now(), list }
      return list
    })
    .catch(() => drivesCache.list) // 探测失败不清空，继续用上一次的结果
    .finally(() => {
      drivesInflight = null
    })
  return drivesInflight
}

/**
 * 成员对外视图：member.json 的 v3 内容 + 运行状态 + 频道、档案与环境的摘要。
 *
 * 变量只回变量名与「已配置」，不回引用：值只写不读，引用属于实现细节。
 * agent 是只读便利副本（左栏与状态判断要用），档案本身从 GET /profile 取。
 * activeRuns / queuedRuns / pendingApprovals / lastRun 由运行记录与待批准登记补上（见契约 §5.3）。
 */
export function memberView(ctx, m) {
  const profile = ctx.profiles.get(m.id)
  const environment = m.environmentId ? ctx.environments.get(m.environmentId) : null
  return {
    ...m,
    avatar: m.avatar,
    channels: { admin: true, feishu: m.feishu !== null },
    env: m.env.map((v) => ({ key: v.key, configured: true })),
    environmentName: environment?.name || null,
    agent: {
      registryId: profile?.agent?.registryId || 'unmapped',
      model: profile?.agent?.model ?? null,
      role: profile?.agent?.role || '',
    },
    status: ctx.supervisor.status(m.id),
    // 活动摘要由运行记录与待批准登记现算，见契约 §5.3
    ...activityOf(ctx, m.id),
  }
}

/** 环境对外视图：变量同样只回变量名；usedBy 是引用它的成员 id */
export function environmentView(ctx, env) {
  return {
    id: env.id,
    name: env.name,
    dirs: env.dirs,
    env: env.env.map((v) => ({ key: v.key, configured: true })),
    usedBy: ctx.members.list().filter((m) => m.environmentId === env.id).map((m) => m.id),
    createdAt: env.createdAt,
    updatedAt: env.updatedAt,
  }
}

// ---------- 运行表与待办的内存取用 ----------

const agentService = (ctx) => ctx.modules.agent?.service || null

/** 成员在跑的桥接；没跑时返回 null，调用方退回去读盘 */
function liveBridge(ctx, id) {
  try {
    return agentService(ctx)?.liveOf?.(id)?.bridge || null
  } catch {
    return null
  }
}

/** 成员的运行表。成员从没启动过也能拿到一份空的，接口不用区分这两种情况 */
function runStoreOf(ctx, id) {
  try {
    return agentService(ctx)?.runsOf?.(id) || null
  } catch (err) {
    ctx.logger?.warn?.(`读取成员 ${id} 的运行记录失败：${err.message}`)
    return null
  }
}

/** 落盘的 state.json；损坏当作没有，不能因为读不了运行态就让待处理页整个报错 */
function readStateJson(ctx, id) {
  try {
    return JSON.parse(readFileSync(ctx.layout.memberStateJson(id), 'utf8'))
  } catch {
    return null
  }
}

/** 运行态：成员在跑时用内存那一份，否则读盘 */
function stateOf(ctx, id) {
  const bridge = liveBridge(ctx, id)
  if (bridge?.store?.data) return bridge.store.data
  return readStateJson(ctx, id) || {}
}

/**
 * 活动摘要（规格 §11）：正在跑几次、排队几条、等着批准几条、最近一次运行的结果。
 * 全部从现成数据算出来，不另建状态表。
 */
export function activityOf(ctx, id) {
  const runs = runStoreOf(ctx, id)
  const queue = stateOf(ctx, id).queue || {}
  const queuedRuns = Object.values(queue).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0)
  const last = runs ? runs.last() : null
  return {
    activeRuns: runs ? runs.active().length : 0,
    queuedRuns,
    pendingApprovals: liveBridge(ctx, id)?.approvals?.size || 0,
    lastRun: last ? { at: last.endedAt || last.startedAt || null, outcome: last.outcome || 'interrupted' } : null,
  }
}

// ---------- 待办（规格 §8） ----------

/** 页面状态里只有这三种算「需要处理」，与 admin/public/core/status.js 是同一套归类 */
const ATTENTION_STATES = new Set(['needsLogin', 'needsConfig', 'error'])
const ATTENTION_TITLE = { needsLogin: '需要登录', needsConfig: '需要配置', error: '出错' }

const clip = (s, n) => {
  const t = String(s || '')
  return t.length > n ? t.slice(0, n) + '…' : t
}

function agentEntryOf(ctx, member) {
  const runtime = member?.agent ? member : ctx.members.runtime?.(member?.id, { strict: false })
  const registryId = runtime?.agent?.registryId
  if (!registryId) return null
  try {
    return agentService(ctx)?.catalog?.get?.(registryId) || null
  } catch {
    return null
  }
}

function approvalItem(m, a) {
  return {
    id: `approval:${a.requestId}`,
    type: 'approval',
    memberId: m.id,
    memberName: m.name,
    chatId: a.chatId || null,
    chatName: a.chatName || null,
    at: new Date(a.at || Date.now()).toISOString(),
    title: a.title || '等待批准的权限申请',
    detail: a.detail || null,
    requestId: a.requestId,
    toolKind: a.toolKind || null,
    fingerprint: a.requestId,
  }
}

function attentionItem(m, status, derived) {
  return {
    id: `attention:${m.id}`,
    type: 'attention',
    memberId: m.id,
    memberName: m.name,
    at: status?.since || null,
    title: ATTENTION_TITLE[derived.key] || '需要处理',
    detail: derived.error?.message || null,
    fix: derived.fix || null,
    fingerprint: `${derived.key}:${status?.since || ''}:${derived.error?.message || ''}`,
  }
}

/**
 * 答复送达不明：有片段被标成结果不明，这条交付眼下没有在重发，并且还没有被「已读」。
 * 正在发送的片段也先标成不明（请求发出前就落盘），所以要排除交付进行中的记录，
 * 否则每条正常答复都会在待处理里闪一下。
 */
function uncertainItem(m, record, state, now, sending) {
  if (!record || record.acknowledgedAt || sending) return null
  const stuck = (record.pieces || [])
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => (p.unknown === true || (record.routineId && p.blocked)) && !p.messageId)
  if (!stuck.length) return null
  const segments = stuck.map(({ index }) => index + 1)
  return {
    id: `uncertain:${m.id}:${record.taskId}`,
    type: 'uncertain',
    memberId: m.id,
    memberName: m.name,
    chatId: record.chatId || null,
    chatName: state?.chats?.[record.key]?.chatName || null,
    at: new Date(record.endedAt || stuck[0].p.attemptedAt || now).toISOString(),
    title: record.routineId && stuck[0].p.blocked ? '例行任务答复没能送达' : `答复第 ${segments.join('、')} 段的发送结果不明`,
    detail: stuck[0].p.error || (stuck[0].p.text ? clip(stuck[0].p.text, 200) : null),
    taskId: record.taskId,
  }
}

function chainItem(m, run) {
  return {
    id: `chain:${m.id}:${run.runId}`,
    type: 'chain',
    memberId: m.id,
    memberName: m.name,
    chatId: run.chatId || null,
    chatName: run.chatName || null,
    at: run.endedAt || run.startedAt || null,
    title: '连续接力达到上限，已停止',
    detail: run.outcomeDetail || null,
    runId: run.runId,
    fix: 'collaborate',
  }
}

function readInboxAcks(ctx) {
  try {
    const raw = JSON.parse(readFileSync(ctx.layout.inboxAcksJson, 'utf8'))
    if (raw?.version === 1 && raw.items && typeof raw.items === 'object') return raw
  } catch { /* 首次启动或文件损坏：按没有已读记录处理 */ }
  return { version: 1, items: {} }
}

function inboxItemAcked(acks, id, fingerprint) {
  const record = acks.items[id]
  return Boolean(record && (!fingerprint || record.fingerprint === fingerprint))
}

function writeInboxAck(ctx, itemId, fingerprint) {
  const acks = readInboxAcks(ctx)
  const prior = acks.items[itemId]
  if (prior && (!fingerprint || prior.fingerprint === fingerprint)) return false
  acks.items[itemId] = { at: new Date().toISOString(), fingerprint: fingerprint || null }
  atomicWriteJson(ctx.layout.inboxAcksJson, acks, { mode: 0o600 })
  return true
}

/**
 * 四类待办与各类计数。批准来自本进程内的登记，需要处理来自成员状态，
 * 送达不明来自交付记录，被接力上限拦下来自运行记录；管理页已读记录单独持久化。
 */
export function inboxSnapshot(ctx) {
  const groups = { approval: [], attention: [], uncertain: [], chain: [] }
  const acks = readInboxAcks(ctx)
  const now = Date.now()
  for (const m of ctx.members.list()) {
    const bridge = liveBridge(ctx, m.id)
    for (const a of bridge?.approvals?.values() || []) {
      const item = approvalItem(m, a)
      if (!inboxItemAcked(acks, item.id, item.fingerprint)) groups.approval.push(item)
    }
    const status = ctx.supervisor.status(m.id)
    const runtime = ctx.members.runtime?.(m.id, { strict: false }) || m
    const derived = deriveStatus(runtime, status, agentEntryOf(ctx, runtime))
    if (ATTENTION_STATES.has(derived.key)) {
      const item = attentionItem(m, status, derived)
      if (!inboxItemAcked(acks, item.id, item.fingerprint)) groups.attention.push(item)
    }
    const state = stateOf(ctx, m.id)
    for (const record of Object.values(state.deliveries || {})) {
      const item = uncertainItem(m, record, state, now, Boolean(bridge?.delivery?.active?.has(record.taskId)))
      if (item) groups.uncertain.push(item)
    }
    const runs = runStoreOf(ctx, m.id)
    for (const run of runs ? runs.list({ limit: 200, outcome: 'chain_stopped' }).runs : []) {
      if (!run.acknowledgedAt) groups.chain.push(chainItem(m, run))
    }
    const skippedRoutine = new Map()
    for (const run of runs ? runs.list({ limit: 200, outcome: 'skipped' }).runs : []) {
      if (run.routineId && !skippedRoutine.has(run.routineId)) skippedRoutine.set(run.routineId, run)
    }
    const routineIds = new Set(ctx.modules?.agent?.service?.routines?.list?.(m.id).map((r) => r.id) || [])
    for (const run of skippedRoutine.values()) {
      const exists = routineIds.has(run.routineId)
      const item = {
        id: `routine:${m.id}:${run.routineId}`,
        type: 'attention',
        memberId: m.id,
        memberName: m.name,
        chatId: null,
        chatName: null,
        at: run.endedAt || run.startedAt,
        title: `例行任务「${run.routineName || run.routineId}」已跳过`,
        detail: exists ? run.skippedReason : `例行任务已删除；${run.skippedReason || '原因未知'}`,
        fix: exists ? 'routines' : null,
        fingerprint: run.runId,
      }
      if (!inboxItemAcked(acks, item.id, item.fingerprint)) groups.attention.push(item)
    }
  }
  const newest = (a, b) => String(b.at || '').localeCompare(String(a.at || ''))
  for (const list of Object.values(groups)) list.sort(newest)
  const counts = {
    approval: groups.approval.length,
    attention: groups.attention.length,
    uncertain: groups.uncertain.length,
    chain: groups.chain.length,
  }
  // 严重程度：批准 → 需要处理 → 送达不明 → 被接力上限拦下
  return { counts, items: [...groups.approval, ...groups.attention, ...groups.uncertain, ...groups.chain] }
}

/**
 * 写入交付记录的 acknowledgedAt（规格 §8「已读」）。成员在跑时改内存并落盘；
 * 已经停止时只改盘上那一条，不整份重写别人的运行态。
 */
function ackDelivery(ctx, id, taskId) {
  const bridge = liveBridge(ctx, id)
  const record = bridge?.store?.data?.deliveries?.[taskId]
  if (record) {
    if (record.acknowledgedAt) return true
    record.acknowledgedAt = new Date().toISOString()
    bridge.store.saveDelivery(record)
    return true
  }
  // 成员在跑但内存里没有这条记录：写盘会被内存副本覆盖，宁可不写
  if (bridge?.store) return false
  const state = readStateJson(ctx, id)
  const diskRecord = state?.deliveries?.[taskId]
  if (!diskRecord) return false
  if (diskRecord.acknowledgedAt) return true
  diskRecord.acknowledgedAt = new Date().toISOString()
  atomicWriteJson(ctx.layout.memberStateJson(id), state, { mode: 0o600 })
  return true
}

/**
 * 哪些字段变化需要重启成员才能生效。
 * feishu.access / feishu.bots 由 hub 每条消息现读；name 只是显示名；
 * 档案里的改动由 PUT /profile 自己算（只有换智能体、启动参数、MCP 列表要重启）。
 */
function needsRestart(before, after) {
  const j = JSON.stringify
  return (
    before.environmentId !== after.environmentId ||
    j(before.github) !== j(after.github) ||
    j(before.env) !== j(after.env) ||
    before.feishu?.appId !== after.feishu?.appId ||
    before.feishu?.domain !== after.feishu?.domain ||
    before.feishu?.appSecretRef !== after.feishu?.appSecretRef
  )
}

/** @type {Record<string, import('./context.js').RouteHandler>} */
export const coreHandlers = {
  'POST /api/members/:id/routines': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return agentService(ctx).routines.save(id, req.body)
  },
  'GET /api/members/:id/routines/:routineId': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return agentService(ctx).routines.get(id, req.params.routineId)
  },
  'PATCH /api/members/:id/routines/:routineId': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    const routine = await agentService(ctx).routines.save(id, req.body, req.params.routineId)
    return { ...routine, restartRequired: false, nextRunAt: routine.nextRunAt }
  },
  'DELETE /api/members/:id/routines/:routineId': async (req, ctx) => {
    const id = ctx.members.require(req.params.id).id
    return agentService(ctx).routines.remove(id, req.params.routineId)
  },
  'GET /healthz': (_req, ctx) => ({ ok: true, name: BRAND.npmName, version: ctx.version }),

  'POST /auth/request': (_req, ctx) => {
    const { token } = ctx.auth.mintToken()
    return { url: `${ctx.origin()}/auth/exchange?token=${token}` }
  },

  'GET /auth/exchange': (req, ctx) => {
    const ok = ctx.auth.consumeToken(req.query.get('token'))
    if (!ok) {
      return html(
        '<!doctype html><meta charset="utf-8"><title>链接已失效</title><body style="font-family:system-ui;padding:3rem"><h1>链接已失效</h1><p>请在终端运行 <code>' +
          BRAND.command +
          ' open</code> 重新打开。</p>',
        403,
        { 'Cache-Control': 'no-store' },
      )
    }
    const { sid, expiresAt } = ctx.auth.createSession()
    return redirect(safeNext(req.query.get('next')), {
      'Set-Cookie': sessionCookie(BRAND.cookieName, sid, expiresAt),
      'Cache-Control': 'no-store',
    })
  },

  'POST /api/auth/logout': (req, ctx) => {
    ctx.auth.revokeSession(parseCookies(req.raw.headers.cookie)[BRAND.cookieName])
    return reply(200, { ok: true }, { 'Set-Cookie': clearCookie(BRAND.cookieName) })
  },

  'GET /api/session': (req, ctx) => {
    const s = ctx.auth.verifySession(parseCookies(req.raw.headers.cookie)[BRAND.cookieName])
    return { authenticated: true, expiresAt: new Date(s.expiresAt).toISOString() }
  },

  'GET /api/events': (req, ctx) => {
    const topics = (req.query.get('topics') || '').split(',').map((s) => s.trim()).filter(Boolean)
    return new RawResponse((rq, res) => ctx.events.attach(rq, res, { topics }))
  },

  'GET /api/system': async (_req, ctx) => ({
    name: BRAND.displayName,
    command: BRAND.command,
    version: ctx.version,
    platform: ctx.platform.id,
    node: process.version,
    pid: process.pid,
    startedAt: new Date(ctx.startedAt).toISOString(),
    port: ctx.port(),
    home: ctx.layout.home,
    autostart: await ctx.platform.autostart.status(),
    memberCount: ctx.members.list().length,
  }),

  'POST /api/system/autostart': async (req, ctx) => {
    need(isObj(req.body) && typeof req.body.enabled === 'boolean', 'invalid_request', '需要 enabled 布尔值')
    const dryRun = req.body.dryRun === true
    const o = {
      nodePath: process.execPath,
      scriptPath: ctx.cliPath || process.argv[1],
      home: ctx.layout.home,
      logFile: ctx.layout.daemonLog,
    }
    const result = req.body.enabled ? await ctx.platform.autostart.install(o, { dryRun }) : await ctx.platform.autostart.uninstall({ dryRun })
    if (!dryRun) ctx.settings.update({ autostart: req.body.enabled })
    return { enabled: req.body.enabled, dryRun, plan: dryRun ? result : undefined, autostart: await ctx.platform.autostart.status() }
  },

  'GET /api/settings': (_req, ctx) => ctx.settings.get(),
  'PATCH /api/settings': (req, ctx) => ctx.settings.update(req.body),

  'GET /api/logs': (req, ctx) => ({ lines: tailFile(ctx.layout.daemonLog, linesParam(req.query)) }),

  'GET /api/fs/dirs': (req, ctx) => {
    const raw = req.query.get('path') || homedir()
    need(isAbsolute(raw), 'invalid_path', '路径必须是绝对路径')
    const path = resolve(raw)
    let entries
    try {
      need(statSync(path).isDirectory(), 'not_a_directory', `不是目录：${path}`)
      const showHidden = req.query.get('hidden') === '1'
      entries = readdirSync(path, { withFileTypes: true })
        .filter((d) => (showHidden || !d.name.startsWith('.')) && isDirectoryEntry(join(path, d.name), d))
        .map((d) => ({ name: d.name, path: join(path, d.name) }))
        .sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw badRequest('cannot_read_directory', `无法读取目录：${path}`)
    }
    const parent = dirname(path)
    return { path, parent: parent === path ? null : parent, home: ctx.platform.homeDir, entries }
  },

  // 盘符列表单开一个接口：目录读取失败（比如原目录在已断开的网络盘上）时，
  // 选择器仍然需要盘符和路径输入才能自救出来，不能跟 entries 绑在同一个响应里。
  'GET /api/fs/drives': async (_req, ctx) => ({ drives: await listDrives(ctx.platform) }),

  'POST /api/secrets/stage': async (req, ctx) => {
    const { key, value } = req.body || {}
    need(typeof key === 'string' && SECRET_KEY_RE.test(key), 'invalid_request', 'key 不合法')
    need(typeof value === 'string' && value.length > 0 && value.length <= 16384, 'invalid_request', 'value 必填且不超过 16KB')
    const { ref, expiresAt } = await ctx.flows.stage(key, value)
    return { ref, expiresAt: new Date(expiresAt).toISOString() }
  },

  'GET /api/flows/:id': (req, ctx) => ctx.flows.get(req.params.id),
  'DELETE /api/flows/:id': (req, ctx) => ctx.flows.cancel(req.params.id),
  'POST /api/flows/:id/recheck': (req, ctx) => ctx.flows.recheck(req.params.id),
  'POST /api/flows/:id/input': (req, ctx) => ctx.flows.input(req.params.id, req.body),

  'GET /api/members': (_req, ctx) => ({ members: ctx.members.list().map((m) => memberView(ctx, m)) }),

  'POST /api/members': async (req, ctx) => {
    need(isObj(req.body), 'invalid_request', '请求体必须是 JSON 对象')
    const body = { ...req.body }
    const id = body.id || makeMemberId(body.name, (x) => ctx.members.has(x))
    if (ctx.members.has(id)) throw new ApiError(409, 'member_exists', `成员已存在：${id}`)

    // 环境二选一：引用已有环境，或就地建一个（向导第 3 步）
    need(Boolean(body.environmentId) !== Boolean(body.environment), 'invalid_request', '需要 environmentId 或 environment 之一', { field: 'environmentId' })
    const inline = body.environment || null
    if (inline !== null && !isObj(inline)) throw badRequest('invalid_request', 'environment 必须是对象', { field: 'environment' })
    const envId = inline ? inline.id || makeEnvironmentId(inline.name, (x) => ctx.environments.has(x)) : body.environmentId
    const inlineEnv = inline ? { ...inline, id: envId } : null

    // 先校验结构（不触碰密钥），通过后才过户向导暂存的密钥，失败不留孤儿。
    // 就地建的环境还没落盘，环境存在性等它建好之后由 create 再查
    const memberBody = await completeGithubAppIdentity({ ...body, id, environmentId: envId }, ctx, id)
    delete memberBody.environment
    ctx.members.validate(memberBody, { checkEnvironment: !inlineEnv })
    if (inlineEnv) ctx.environments.validate(inlineEnv)
    normalizeProfile(body.profile)

    // 先统一预检全部暂存引用，再按作用域过户：任一密钥失效都不会提前消耗掉另一个
    const adoptionInput = inlineEnv ? { environment: inlineEnv, member: memberBody } : { member: memberBody }
    await ctx.flows.assertAdoptable(adoptionInput)
    const adoptedEnv = inlineEnv ? await ctx.flows.adoptSecrets(inlineEnv, `env-${envId}`) : null
    const adopted = await ctx.flows.adoptSecrets(memberBody, id)
    let m
    try {
      if (adoptedEnv) ctx.environments.create(adoptedEnv, { checkDirs: false })
      m = ctx.members.create(adopted)
      ctx.profiles.create(id, body.profile)
    } catch (err) {
      for (const ref of ctx.members.refsOf(adoptedEnv ? { ...adopted, environment: adoptedEnv } : adopted)) await ctx.platform.secrets.delete(ref).catch(() => {})
      if (adoptedEnv && ctx.environments.has(envId)) ctx.environments.remove(envId)
      if (ctx.members.has(id)) await ctx.members.remove(id).catch(() => {})
      throw err
    }
    if (req.body.start !== false && m.enabled) ctx.supervisor.start(m.id).catch(() => {})
    return reply(201, memberView(ctx, m))
  },

  'GET /api/members/:id': (req, ctx) => memberView(ctx, ctx.members.require(req.params.id)),

  'PATCH /api/members/:id': async (req, ctx) => {
    need(isObj(req.body), 'invalid_request', '请求体必须是 JSON 对象')
    const before = ctx.members.require(req.params.id)
    // 本地智能体、模型、权限策略、MCP 都进了档案：改它们走档案接口
    for (const field of ['agent', 'permissions', 'profile']) {
      if (field in req.body) {
        throw new ApiError(400, 'field_moved', '改用 PUT /api/members/:id/profile', { field })
      }
    }
    if ('environmentId' in req.body && !ctx.environments.has(req.body.environmentId)) {
      throw new ApiError(400, 'invalid_member', `环境不存在：${req.body.environmentId}`, { field: 'environmentId' })
    }
    const completedBody = await completeGithubAppIdentity(req.body, ctx, before.id)
    const patch = await ctx.flows.adoptSecrets(completedBody, before.id)
    const after = ctx.members.update(before.id, patch)
    const running = ctx.supervisor.isRunning(before.id)
    return { ...memberView(ctx, after), restartRequired: running && needsRestart(before, after) }
  },

  'DELETE /api/members/:id': async (req, ctx) => {
    ctx.members.require(req.params.id)
    // 透传链接按本地智能体决定，智能体在档案里：用运行时视图取，环境缺失也要能删
    const member = ctx.members.runtime(req.params.id, { strict: false })
    await ctx.supervisor.stop(req.params.id)
    // 先摘除沙盒里指向真实登录目录的透传链接，再递归删除成员目录：
    // Windows 上递归删除会沿目录联接进入真实目录，把用户自己的登录凭据删掉
    try {
      ctx.modules.identity.identity.teardownSandbox?.(member)
    } catch (err) {
      ctx.logger.warn(`摘除成员 ${member.id} 沙盒链接失败：${err.message}`)
      throw new ApiError(500, 'teardown_failed', `无法安全清理成员沙盒，已取消删除：${err.message}`)
    }
    await ctx.members.remove(req.params.id)
    ctx.supervisor.runs.delete(req.params.id)
    return { ok: true }
  },

  'POST /api/members/:id/start': async (req, ctx) => {
    ctx.members.require(req.params.id)
    ctx.members.update(req.params.id, { enabled: true })
    return ctx.supervisor.start(req.params.id)
  },
  'POST /api/members/:id/stop': async (req, ctx) => {
    ctx.members.require(req.params.id)
    ctx.members.update(req.params.id, { enabled: false })
    return ctx.supervisor.stop(req.params.id)
  },
  'POST /api/members/:id/restart': async (req, ctx) => {
    ctx.members.require(req.params.id)
    return ctx.supervisor.restart(req.params.id)
  },
  'GET /api/members/:id/status': (req, ctx) => {
    ctx.members.require(req.params.id)
    return ctx.supervisor.status(req.params.id)
  },
  'GET /api/members/:id/logs': (req, ctx) => {
    ctx.members.require(req.params.id)
    return { lines: tailFile(ctx.layout.memberLog(req.params.id), linesParam(req.query)) }
  },

  // 群规则：这个智体在这个群里的共同约束。空字符串 = 删除该群规则。
  // 每回合由 Bridge 现读（见 src/group-rules.js），保存即生效，不要求重启。
  'GET /api/members/:id/group-rules': (req, ctx) => {
    ctx.members.require(req.params.id)
    return { rules: listGroupRules(ctx.layout, req.params.id) }
  },
  'PUT /api/members/:id/group-rules/:chatId': (req, ctx) => {
    ctx.members.require(req.params.id)
    const text = isObj(req.body) ? req.body.text : undefined
    need(typeof text === 'string', 'invalid_request', '需要 text 字段')
    // 不校验群是否存在：群清单只有成员在跑时才能从飞书取，而群规则应当能在
    // 被拉进群之前先写。只校验 id 的格式，防止拼错的路由参数被当成一条规则存下
    need(CHAT_ID_RE.test(req.params.chatId), 'invalid_request', '群 id 格式不对', { field: 'chatId' })
    need(text.trim().length <= GROUP_RULE_MAX_CHARS, 'invalid_request', `群规则最长 ${GROUP_RULE_MAX_CHARS} 个字`, { field: 'text' })
    return { rules: writeGroupRule(ctx.layout, req.params.id, req.params.chatId, text) }
  },

  // 待处理：批准、需要处理、答复送达不明、被接力上限拦下，四类现算
  'GET /api/inbox': (_req, ctx) => inboxSnapshot(ctx),

  'POST /api/inbox/ack': (req, ctx) => {
    const itemId = isObj(req.body) ? req.body.itemId : null
    need(typeof itemId === 'string' && itemId.length <= 200, 'invalid_request', '需要 itemId')
    const [kind, memberId, ...rest] = itemId.split(':')
    need(['uncertain', 'chain', 'approval', 'attention', 'routine'].includes(kind), 'invalid_request', '这类待办不能用「已读」清掉')
    if (kind === 'chain') {
      ctx.members.require(memberId)
      const runId = rest.join(':')
      const runs = runStoreOf(ctx, memberId)
      need(Boolean(runs?.ack(runId)), 'not_found', `没有这次运行：${runId}`)
    } else if (kind === 'uncertain') {
      ctx.members.require(memberId)
      const taskId = rest.join(':')
      need(ackDelivery(ctx, memberId, taskId), 'not_found', `没有这条交付记录：${taskId}`)
    } else {
      const item = inboxSnapshot(ctx).items.find((entry) => entry.id === itemId)
      if (item) writeInboxAck(ctx, itemId, item.fingerprint)
      else need(Boolean(readInboxAcks(ctx).items[itemId]), 'not_found', '没有这条待办')
    }
    ctx.events.emit('inbox.updated', { counts: inboxSnapshot(ctx).counts })
    return { ok: true }
  },
  // —— 档案：只保存当前内容 ——
  'GET /api/members/:id/profile': (req, ctx) => {
    const m = ctx.members.require(req.params.id)
    return { profile: ctx.profiles.get(m.id), updatedAt: ctx.profiles.updatedAt(m.id) }
  },

  'PUT /api/members/:id/profile': (req, ctx) => saveProfile(req, ctx),

  // —— 环境：目录与共享变量，可被多个成员共用 ——
  'GET /api/environments': (_req, ctx) => ({ environments: ctx.environments.list().map((e) => environmentView(ctx, e)) }),

  'POST /api/environments': (req, ctx) => {
    need(isObj(req.body), 'invalid_request', '请求体必须是 JSON 对象')
    const id = req.body.id || makeEnvironmentId(req.body.name, (x) => ctx.environments.has(x))
    if (ctx.environments.has(id)) throw new ApiError(409, 'env_exists', `环境已存在：${id}`)
    return reply(201, environmentView(ctx, ctx.environments.create({ ...req.body, id })))
  },

  'GET /api/environments/:envId': (req, ctx) => environmentView(ctx, ctx.environments.require(req.params.envId)),

  'PATCH /api/environments/:envId': (req, ctx) => {
    need(isObj(req.body), 'invalid_request', '请求体必须是 JSON 对象')
    const env = ctx.environments.update(req.params.envId, req.body)
    // 改了目录或变量：引用它的成员要重启才拿得到新值，保存时把清单给用户
    const restartRequired = ctx.members.list().filter((m) => m.environmentId === env.id && ctx.supervisor.isRunning(m.id)).map((m) => m.id)
    return { environment: environmentView(ctx, env), restartRequired }
  },

  'DELETE /api/environments/:envId': async (req, ctx) => {
    const env = ctx.environments.require(req.params.envId)
    const usedBy = ctx.members.list().filter((m) => m.environmentId === env.id).map((m) => m.id)
    if (usedBy.length) throw new ApiError(409, 'env_in_use', `环境正在被这些成员使用：${usedBy.join(', ')}`, { usedBy })
    for (const v of env.env) await ctx.platform.secrets.delete(v.valueRef).catch((err) => ctx.logger.warn(`删除环境密钥失败 ${v.valueRef}: ${err.message}`))
    ctx.environments.remove(env.id)
    return reply(204, undefined)
  },
}

/** 保存当前档案；内容相同时保留 updatedAt，changed 为空数组。 */
function saveProfile(req, ctx) {
  const m = ctx.members.require(req.params.id)
  const saved = ctx.profiles.save(m.id, req.body?.profile)
  return {
    updatedAt: saved.updatedAt,
    changed: saved.changed,
    restartRequired: ctx.supervisor.isRunning(m.id) && needsRestartForPaths(saved.changed),
  }
}

