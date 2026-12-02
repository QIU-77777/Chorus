/**
 * T0 拥有的路由处理函数。键与 src/daemon/routes.js 中 owner=T0 的端点一一对应。
 */
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync, fstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { BRAND } from '../brand.js'
import { SECRET_KEY_RE } from '../layout.js'
import { GROUP_RULE_MAX_CHARS, listGroupRules, writeGroupRule } from '../group-rules.js'
import { ApiError, RawResponse, badRequest, redirect, reply, html } from './api-error.js'
import { clearCookie, parseCookies, sessionCookie } from './auth.js'
import { makeMemberId } from './member-schema.js'

const need = (cond, code, msg, extra) => {
  if (!cond) throw badRequest(code, msg, extra)
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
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

/** 成员对外视图：配置 + 运行状态。密钥引用本身不是机密，原样返回 */
export function memberView(ctx, m) {
  return { ...m, status: ctx.supervisor.status(m.id) }
}

/**
 * 哪些字段变化需要重启成员才能生效（feishu.access / feishu.bots 由 hub 每条消息现读、
 * permissions 由后端每次申请时读取、agent.role / agent.instructions 由 Bridge 每回合现读，均热生效）
 */
function needsRestart(before, after) {
  const j = JSON.stringify
  // 分工只进提示词，不影响启动参数：拆出去再比，否则改两个字就要重启一个智体
  const { role: _role0, instructions: _instr0, ...agentBefore } = before.agent || {}
  const { role: _role1, instructions: _instr1, ...agentAfter } = after.agent || {}
  return (
    j(agentBefore) !== j(agentAfter) ||
    j(before.github) !== j(after.github) ||
    j(before.env) !== j(after.env) ||
    before.feishu.appId !== after.feishu.appId ||
    before.feishu.domain !== after.feishu.domain ||
    before.feishu.appSecretRef !== after.feishu.appSecretRef
  )
}

/** @type {Record<string, import('./context.js').RouteHandler>} */
export const coreHandlers = {
  'GET /healthz': (_req, ctx) => ({ ok: true, name: BRAND.npmName, version: ctx.version }),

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
        .filter((d) => d.isDirectory() && (showHidden || !d.name.startsWith('.')))
        .map((d) => ({ name: d.name, path: join(path, d.name) }))
        .sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw badRequest('cannot_read_directory', `无法读取目录：${path}`)
    }
    const parent = dirname(path)
    return { path, parent: parent === path ? null : parent, home: ctx.platform.homeDir, entries }
  },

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
    const id = req.body.id || makeMemberId(req.body.name, (x) => ctx.members.has(x))
    if (ctx.members.has(id)) throw new ApiError(409, 'member_exists', `成员已存在：${id}`)
    // 先校验结构（不触碰密钥），通过后才过户向导暂存的密钥，失败不留孤儿
    ctx.members.validate({ ...req.body, id })
    const adopted = await ctx.flows.adoptSecrets({ ...req.body, id }, id)
    let m
    try {
      m = ctx.members.create(adopted)
    } catch (err) {
      for (const ref of ctx.members.refsOf(adopted)) await ctx.platform.secrets.delete(ref).catch(() => {})
      throw err
    }
    if (req.body.start !== false && m.enabled) ctx.supervisor.start(m.id).catch(() => {})
    return reply(201, memberView(ctx, m))
  },

  'GET /api/members/:id': (req, ctx) => memberView(ctx, ctx.members.require(req.params.id)),

  'PATCH /api/members/:id': async (req, ctx) => {
    need(isObj(req.body), 'invalid_request', '请求体必须是 JSON 对象')
    const before = ctx.members.require(req.params.id)
    const patch = await ctx.flows.adoptSecrets(req.body, before.id)
    const after = ctx.members.update(before.id, patch)
    const running = ctx.supervisor.isRunning(before.id)
    return { ...memberView(ctx, after), restartRequired: running && needsRestart(before, after) }
  },

  'DELETE /api/members/:id': async (req, ctx) => {
    const member = ctx.members.require(req.params.id)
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
}

