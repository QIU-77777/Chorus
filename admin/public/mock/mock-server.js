/**
 * 守护进程 API 的浏览器内模拟层（按 docs/product/contract.md 的字段形状）。
 * 用途：后端模块尚未就绪时开发界面、生成截图、跑向导全流程的端到端测试。
 * 打开 /?mock=1（有成员）或 /?mock=empty（空白）启用；&delay=毫秒 控制向导步骤推进速度。
 * 测试可用 window.__ocbMock 直接改状态、推事件。
 */
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString()
// structuredClone 对纯数据不需要 JSON 往返，也不会因解析失败抛错
const clone = (v) => structuredClone(v)

export function createMock({ scenario = '1', params = new URLSearchParams() } = {}) {
  const delay = Number(params.get('delay')) || 1200
  const latency = Number(params.get('latency') ?? 40)
  const subs = new Set()
  const emit = (type, data) => {
    for (const fn of subs) fn(type, clone(data))
  }
  let seq = 100
  const rid = () => Math.random().toString(16).slice(2, 20).padEnd(18, '0')

  const HOME = '/Users/demo'
  const fsTree = {
    '/': ['Users', 'tmp'],
    '/Users': ['demo'],
    [HOME]: ['Desktop', 'notes', 'projects', '.config'],
    [`${HOME}/projects`]: ['web-app', 'api-server', 'docs-site'],
    [`${HOME}/projects/web-app`]: ['src', 'public'],
    [`${HOME}/projects/api-server`]: ['src', 'test'],
    [`${HOME}/Desktop`]: [],
    [`${HOME}/notes`]: [],
    '/tmp': [],
  }

  const agents = [
    { registryId: 'claude-acp', name: 'Claude Code', description: 'Anthropic 的编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '1.4.2', binPath: '/usr/local/bin/claude', authMethods: [], loginCapability: 'acp', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'pi-acp', name: 'pi', description: '轻量的终端编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '0.9.0', binPath: '/usr/local/bin/pi', authMethods: [], loginCapability: 'none', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'codex-acp', name: 'Codex', description: 'OpenAI 的编程智能体', icon: null, state: 'needs_login', installed: true, loggedIn: false, version: '0.40.0', binPath: '/usr/local/bin/codex', authMethods: [{ id: 'chatgpt', name: '使用 ChatGPT 账号登录', type: 'agent' }], loginCapability: 'acp', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'login' },
    { registryId: 'gemini', name: 'Gemini CLI', description: 'Google 的命令行智能体', icon: null, state: 'not_installed', installed: false, loggedIn: null, version: null, binPath: null, authMethods: [], loginCapability: 'none', distribution: ['npx'], installGuide: { command: 'npm i -g @google/gemini-cli', url: 'https://github.com/google-gemini/gemini-cli' }, group: 'more' },
    { registryId: 'goose', name: 'Goose', description: '开源的本地智能体', icon: null, state: 'not_installed', installed: false, loggedIn: null, version: null, binPath: null, authMethods: [], loginCapability: 'none', distribution: ['binary'], installGuide: { command: 'brew install block-goose-cli', url: 'https://block.github.io/goose/' }, group: 'more' },
  ]

  const settings = { port: null, autostart: false, openBrowserOnStart: true, logLevel: 'info', registryUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', larkCliPath: null, favoriteDirs: [] }
  const system = { name: 'ocb', command: 'ocb', version: '0.1.0', platform: 'darwin', node: 'v22.11.0', pid: 40213, startedAt: iso(-3 * 3600e3), port: 18733, home: '/Users/demo/.ocb', autostart: { installed: false, loaded: false, path: '/Users/demo/Library/LaunchAgents/ai.ocb.daemon.plist' } }

  /** 已卸载（已备份）的旧服务，可恢复 */
  const backedUp = new Set()
  const members = new Map()
  const statuses = new Map()
  function addMember(m, state = 'stopped', error = null) {
    const full = {
      schemaVersion: 1,
      createdAt: iso(-86400e3 * 3),
      updatedAt: iso(-3600e3),
      enabled: state === 'running',
      env: [],
      permissions: { askKinds: [] },
      importedFrom: null,
      ...m,
    }
    members.set(full.id, full)
    statuses.set(full.id, { id: full.id, state, since: iso(-1800e3), error, feishu: state === 'running' ? { connected: true, state: 'connected', error: null } : null })
    return full
  }
  const view = (id) => ({ ...clone(members.get(id)), status: clone(statuses.get(id)) })

  if (scenario !== 'empty') {
    addMember(
      {
        id: 'atlas',
        name: 'Atlas',
        agent: { registryId: 'claude-acp', model: 'claude-sonnet-4', cwd: `${HOME}/projects/web-app`, extraArgs: [] },
        feishu: { appId: 'cli_a1b2c3d4', domain: 'feishu', appSecretRef: 'secret://atlas/feishu.appSecret', botOpenId: 'ou_bot_atlas', botName: 'Atlas', ownerOpenId: 'ou_me', access: { mode: 'custom', allowFrom: ['ou_me', 'ou_lin'] }, bots: { enabled: true, blockedAppIds: [] } },
        github: { mode: 'app', gitName: 'atlas', gitEmail: null, app: { appId: '98123', slug: 'atlas-bot', botLogin: 'atlas-bot[bot]', installationId: '5512', privateKeyRef: 'secret://atlas/github.privateKey', clientSecretRef: null, webhookSecretRef: null }, pat: null },
        env: [{ key: 'NPM_TOKEN', valueRef: 'secret://atlas/env.NPM_TOKEN' }],
      },
      'running',
    )
    addMember(
      {
        id: 'nova',
        name: 'Nova',
        agent: { registryId: 'codex-acp', model: null, cwd: `${HOME}/projects/api-server`, extraArgs: [] },
        feishu: { appId: 'cli_e5f6a7b8', domain: 'feishu', appSecretRef: 'secret://nova/feishu.appSecret', botOpenId: 'ou_bot_nova', botName: 'Nova', ownerOpenId: 'ou_me', access: { mode: 'owner', allowFrom: [] }, bots: { enabled: true, blockedAppIds: [] } },
        github: { mode: 'pat', gitName: null, gitEmail: null, app: null, pat: { tokenRef: 'secret://nova/github.pat', login: 'demo-user' } },
      },
      'error',
      { code: 'auth_required', message: '本地智能体尚未登录，请先完成登录' },
    )
    addMember({
      id: 'pixel',
      name: 'Pixel',
      agent: { registryId: 'pi-acp', model: null, cwd: `${HOME}/notes`, extraArgs: [] },
      feishu: { appId: 'cli_c9d0e1f2', domain: 'feishu', appSecretRef: 'secret://pixel/feishu.appSecret', botOpenId: 'ou_bot_pixel', botName: 'Pixel', ownerOpenId: 'ou_me', access: { mode: 'owner', allowFrom: [] }, bots: { enabled: true, blockedAppIds: [] } },
      github: { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null },
    })
  }

  // ?legacy=1：迁移导入后还没有选择本地智能体的成员（registryId 为 unmapped、已停止）
  if (scenario !== 'empty' && params.get('legacy') === '1') {
    addMember({
      id: 'legacy',
      name: 'Legacy',
      enabled: false,
      agent: { registryId: 'unmapped', model: null, cwd: HOME, extraArgs: [] },
      feishu: { appId: 'cli_legacy', domain: 'feishu', appSecretRef: 'secret://legacy/feishu.appSecret', botOpenId: null, botName: 'Legacy', ownerOpenId: 'ou_me', access: { mode: 'owner', allowFrom: [] }, bots: { enabled: true, blockedAppIds: [] } },
      github: { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null },
    })
  }

  const chats = [
    { chatId: 'oc_1', name: '前端小组', avatar: null, memberCount: 8, joinedAt: iso(-86400e3 * 2) },
    { chatId: 'oc_2', name: '发布协调', avatar: null, memberCount: 14, joinedAt: iso(-86400e3 * 6) },
    { chatId: 'oc_3', name: '产品评审', avatar: null, memberCount: 5, joinedAt: iso(-86400e3) },
  ]
  const people = [
    { openId: 'ou_me', name: '林夕', avatar: null },
    { openId: 'ou_lin', name: '陈琳', avatar: null },
    { openId: 'ou_wang', name: '王越', avatar: null },
    { openId: 'ou_zhou', name: '周宁', avatar: null },
  ]
  /** 群里的机器人：飞书只给该应用视角下的 open_id 与名字，app_id 要等对方发过言 */
  const chatBots = [{ openId: 'ou_bot_nova', name: 'Nova', avatar: null, appId: null }]
  /** 已经从这个群的消息里认出来的外部机器人 */
  const externalBots = [{ appId: 'cli_ext_ops', name: '值班助手', at: iso(-3600e3) }]
  /** memberId -> { chatId: text }：群规则，与真实接口同形状（见 src/group-rules.js） */
  const groupRules = new Map()
  const sessions = [
    { key: 'chat:oc_1', kind: 'chat', chatId: 'oc_1', chatName: '前端小组', threadId: null, title: '修复登录页的样式回归', updatedAt: iso(-900e3), messageCount: 14, readonly: false, imported: false },
    { key: 'thread:oc_1:t9', kind: 'thread', chatId: 'oc_1', chatName: '前端小组', threadId: 't9', title: '性能优化讨论', updatedAt: iso(-7200e3), messageCount: 6, readonly: false, imported: false },
    { key: 'chat:oc_2', kind: 'chat', chatId: 'oc_2', chatName: '发布协调', threadId: null, title: null, updatedAt: iso(-86400e3 * 9), messageCount: 22, readonly: true, imported: true },
  ]
  const messages = (key) => [
    { id: 'm1', role: 'user', text: '登录页在深色模式下按钮看不清，能看看吗？', senderName: '陈琳', at: iso(-3600e3), toolSummary: null },
    { id: 'm2', role: 'assistant', text: '我先查看了登录页的样式文件。按钮的文字颜色写死了，我改成使用主题变量。', senderName: null, at: iso(-3500e3), toolSummary: '读取 src/login.css · 修改 1 个文件' },
    { id: 'm3', role: 'user', text: '好的，改完跑一下测试。', senderName: '陈琳', at: iso(-3400e3), toolSummary: null },
    { id: 'm4', role: 'assistant', text: `测试全部通过（会话 ${key}）。`, senderName: null, at: iso(-3300e3), toolSummary: '运行 npm test · 32 项通过' },
  ]
  const logLines = (n) =>
    Array.from({ length: n }, (_, i) => `${iso(-(n - i) * 60e3)} INFO  第 ${i + 1} 条日志：连接正常，等待消息`)

  // 流程 ----------------------------------------------------------------
  const flows = new Map()
  const timers = new Map()
  function newFlow(kind, step, extra = {}) {
    const f = { id: `fl${rid()}`, kind, state: 'pending', step, data: {}, result: null, error: null, createdAt: iso(), updatedAt: iso(), expiresAt: iso(3600e3), ...extra }
    flows.set(f.id, f)
    return f
  }
  function setFlow(f, patch) {
    Object.assign(f, patch, { updatedAt: iso(++seq) })
    emit('flow.updated', { flow: f })
  }
  /** 按步骤脚本推进；steps: [[延迟倍数, 补丁], ...] */
  function play(f, steps) {
    const run = (i) => {
      if (i >= steps.length || ['done', 'failed', 'cancelled'].includes(f.state)) return
      const [mult, patch] = steps[i]
      const t = setTimeout(() => {
        if (['done', 'failed', 'cancelled'].includes(f.state)) return
        setFlow(f, typeof patch === 'function' ? patch() : patch)
        run(i + 1)
      }, delay * mult)
      timers.set(f.id, t)
    }
    run(0)
  }
  const fail = (code, message) => ({ state: 'failed', error: { code, message } })

  const REQ = {
    scopes: [
      { scope: 'im:message', reason: '接收与发送消息' },
      { scope: 'im:message.group_at_msg', reason: '接收群里 @ 机器人的消息' },
      { scope: 'im:chat:readonly', reason: '读取机器人所在的群' },
      { scope: 'contact:user.base:readonly', reason: '显示群成员的名字' },
    ],
    events: [{ event: 'im.message.receive_v1', reason: '收到新消息时通知机器人' }],
    callbacks: [{ callback: 'card.action.trigger', reason: '处理卡片上的按钮' }],
    copyText: '权限：im:message, im:message.group_at_msg, im:chat:readonly, contact:user.base:readonly\n事件：im.message.receive_v1\n回调：card.action.trigger',
  }
  const feishuResult = (appId = 'cli_new123') => ({ appId, domain: 'feishu', appSecretRef: `secret://_flow-s${rid().slice(0, 6)}/feishu.appSecret`, botOpenId: 'ou_bot_new', botName: '新机器人', ownerOpenId: 'ou_me' })

  function feishuPermissionSteps(withScan, appId) {
    const missing = { missingScopes: ['im:chat:readonly', 'contact:user.base:readonly'], missingEvents: ['im.message.receive_v1'], copyText: REQ.copyText, consoleUrl: `https://open.feishu.cn/app/${appId || 'cli_new123'}/auth` }
    const steps = []
    if (withScan) {
      steps.push([0.3, { state: 'running', step: 'cli' }])
      steps.push([1, { state: 'awaiting_user', step: 'scan', data: { verificationUrl: 'https://open.feishu.cn/page/cli?user_code=QXK7-2M9P', qrText: 'https://open.feishu.cn/page/cli?user_code=QXK7-2M9P', userCode: 'QXK7-2M9P', expiresAt: iso(600e3) } }])
      steps.push([3, { state: 'running', step: 'permissions', data: {} }])
    } else {
      steps.push([0.5, { state: 'running', step: 'credentials', data: {} }])
      steps.push([1, { state: 'running', step: 'permissions', data: {} }])
    }
    steps.push([1, { state: 'awaiting_user', step: 'permissions', data: missing }])
    // 等待用户点击「重新检测」，由 recheck 推进；兜底很久之后自动通过
    steps.push([60, { state: 'running', step: 'verify', data: {} }])
    steps.push([1, () => ({ state: 'done', step: 'done', data: {}, result: feishuResult(appId) })])
    return steps
  }

  function recheck(f) {
    if (f.step === 'permissions' && f.state === 'awaiting_user') {
      clearTimeout(timers.get(f.id))
      setFlow(f, { state: 'running', step: 'verify', data: {} })
      play(f, [[1, () => ({ state: 'done', step: 'done', data: {}, result: f.kind === 'feishu.permissions' ? { ok: true, missingScopes: [], missingEvents: [] } : feishuResult(f._appId) })]])
    }
    return f
  }

  const ok = (json, status = 200) => ({ status, json: json === undefined ? { ok: true } : clone(json) })
  const err = (status, error, message, extra = {}) => ({ status, json: { error, message, ...extra } })

  function memberStart(id) {
    const m = members.get(id)
    m.enabled = true
    const st = statuses.get(id)
    Object.assign(st, { state: 'starting', since: iso(), error: null })
    emit('member.status', { id, status: st })
    setTimeout(() => {
      const a = agents.find((x) => x.registryId === m.agent.registryId)
      if (m.agent.registryId === 'unmapped') Object.assign(st, { state: 'error', since: iso(), error: { code: 'agent_unmapped', message: '这个成员还没有选择本地智能体' }, feishu: null })
      else if (a && a.state === 'needs_login') Object.assign(st, { state: 'error', since: iso(), error: { code: 'auth_required', message: '本地智能体尚未登录，请先完成登录' }, feishu: null })
      else Object.assign(st, { state: 'running', since: iso(), error: null, feishu: { connected: true, state: 'connected', error: null } })
      emit('member.status', { id, status: st })
    }, delay * 0.6)
    return st
  }
  function memberStop(id) {
    members.get(id).enabled = false
    const st = statuses.get(id)
    Object.assign(st, { state: 'stopped', since: iso(), error: null, feishu: null })
    emit('member.status', { id, status: st })
    return st
  }

  const dirList = (p, hidden) => {
    const path = p || HOME
    if (!fsTree[path]) return null
    const parent = path === '/' ? null : path.replace(/\/[^/]+$/, '') || '/'
    const names = fsTree[path].filter((n) => hidden || !n.startsWith('.'))
    return { path, parent, home: HOME, entries: names.map((name) => ({ name, path: path === '/' ? `/${name}` : `${path}/${name}` })) }
  }

  const stagedFor = (key) => `secret://_flow-s${rid().slice(0, 8)}/${key}`

  async function route(method, path, query, body) {
    let m
    if (path === '/api/session') return ok({ authenticated: true, expiresAt: iso(86400e3) })
    if (path === '/api/auth/logout') return ok({ ok: true })
    if (path === '/api/system') return ok({ ...system, memberCount: members.size })
    if (path === '/api/system/autostart' && method === 'POST') {
      if (!body?.dryRun) system.autostart = { ...system.autostart, installed: !!body.enabled, loaded: !!body.enabled }
      settings.autostart = system.autostart.installed
      return ok({ enabled: !!body.enabled, dryRun: !!body.dryRun, autostart: system.autostart })
    }
    if (path === '/api/settings') {
      if (method === 'PATCH') Object.assign(settings, body)
      return ok(settings)
    }
    if (path === '/api/logs') return ok({ lines: logLines(Number(query.get('lines')) || 20).slice(-30) })
    if (path === '/api/fs/dirs') {
      const r = dirList(query.get('path'), query.get('hidden') === '1')
      return r ? ok(r) : err(400, 'invalid_path', '目录不存在')
    }
    if (path === '/api/secrets/stage') return ok({ ref: stagedFor(body.key), expiresAt: iso(1800e3) }, 200)

    if ((m = path.match(/^\/api\/flows\/([^/]+)(?:\/(recheck|input))?$/))) {
      const f = flows.get(m[1])
      if (!f) return err(404, 'flow_not_found', '流程不存在或已过期')
      if (method === 'DELETE') {
        clearTimeout(timers.get(f.id))
        if (!['done', 'failed', 'cancelled'].includes(f.state)) setFlow(f, { state: 'cancelled' })
        return ok(f)
      }
      if (m[2] === 'recheck') return ok(recheck(f))
      if (m[2] === 'input') return ok(f)
      return ok(f)
    }

    if (path === '/api/members') {
      if (method === 'GET') return ok({ members: [...members.keys()].map(view) })
      const id = (body.id || body.name || 'member').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `member-${rid().slice(0, 4)}`
      if (members.has(id)) return err(409, 'member_exists', '成员 id 已存在')
      if (!body.name) return err(400, 'invalid_member', '名称必填', { field: 'name' })
      addMember({ id, name: body.name, agent: { model: null, extraArgs: [], ...body.agent }, feishu: { ownerOpenId: body.feishu?.ownerOpenId ?? null, access: { mode: 'owner', allowFrom: [] }, bots: { enabled: true, blockedAppIds: [] }, ...body.feishu }, github: body.github || { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }, env: body.env || [] })
      emit('member.created', { id })
      if (body.start !== false) memberStart(id)
      return ok(view(id), 201)
    }
    if ((m = path.match(/^\/api\/members\/([^/]+)$/))) {
      const id = m[1]
      if (!members.has(id)) return err(404, 'member_not_found', '成员不存在')
      if (method === 'DELETE') {
        members.delete(id)
        statuses.delete(id)
        emit('member.removed', { id })
        return ok({ ok: true })
      }
      if (method === 'PATCH') {
        const cur = members.get(id)
        const merge = (t, p) => {
          if (p === null || typeof p !== 'object' || Array.isArray(p)) return p
          const o = { ...(t && typeof t === 'object' ? t : {}) }
          for (const [k, v] of Object.entries(p)) {
            if (v === null) delete o[k]
            else o[k] = merge(o[k], v)
          }
          return o
        }
        members.set(id, { ...merge(cur, body), id, updatedAt: iso() })
        emit('member.updated', { id })
        const agentHot = (a) => Object.keys(a || {}).every((x) => x === 'role' || x === 'instructions')
        const hot = Object.keys(body).every((k) => k === 'name' || (k === 'feishu' && Object.keys(body.feishu).every((x) => ['access', 'bots'].includes(x))) || k === 'permissions' || (k === 'agent' && agentHot(body.agent)))
        return ok({ ...view(id), restartRequired: !hot && statuses.get(id).state === 'running' })
      }
      return ok(view(id))
    }
    if ((m = path.match(/^\/api\/members\/([^/]+)\/(start|stop|restart|status|logs|sessions|identity|github|invite|chats|env)(?:\/(.*))?$/))) {
      const [, id, op, rest] = m
      if (!members.has(id)) return err(404, 'member_not_found', '成员不存在')
      const mem = members.get(id)
      const st = statuses.get(id)
      if (op === 'start') return ok(memberStart(id))
      if (op === 'stop') return ok(memberStop(id))
      if (op === 'restart') {
        memberStop(id)
        return ok(memberStart(id))
      }
      if (op === 'status') return ok(st)
      if (op === 'logs') return ok({ lines: logLines(Number(query.get('lines')) || 20).slice(-60) })
      if (op === 'sessions') {
        if (!rest) return ok({ sessions, nextCursor: null })
        const mm = rest.match(/^([^/]+)\/messages$/)
        if (mm) return ok({ messages: messages(decodeURIComponent(mm[1])), nextBefore: null })
      }
      if (op === 'identity') return ok({ home: `${system.home}/members/${id}/home`, env: [], passthrough: [], github: { mode: mem.github.mode, botLogin: mem.github.app?.botLogin || null } })
      if (op === 'github') {
        if (rest === 'installations') return ok({ installations: mem.github.mode === 'app' ? [{ id: '5512', account: 'demo-org', repositorySelection: 'selected', repositories: [{ fullName: 'demo-org/web-app' }, { fullName: 'demo-org/docs-site' }] }] : [] })
        return ok({ mode: mem.github.mode, botLogin: mem.github.app?.botLogin || mem.github.pat?.login || null, installationId: mem.github.app?.installationId || null, tokenValid: mem.github.mode === 'off' ? null : true, checkedAt: iso(-60e3), error: null })
      }
      if (op === 'env') {
        if (method === 'POST') {
          if (/^(PATH|HOME)$/.test(body.key)) return err(400, 'invalid_member', `${body.key} 由系统保留，不能使用`, { field: 'env[0].key' })
          if ((mem.env || []).some((x) => x.key === body.key)) return err(409, 'env_key_exists', `环境变量已存在：${body.key}`)
          const item = { key: body.key, valueRef: `secret://${id}/env.${body.key}` }
          mem.env = [...(mem.env || []), item]
          emit('member.updated', { id })
          return ok(item, 201)
        }
        const key = decodeURIComponent(rest || '')
        if (method === 'PUT') {
          emit('member.updated', { id })
          return ok((mem.env || []).find((x) => x.key === key))
        }
        mem.env = (mem.env || []).filter((x) => x.key !== key)
        emit('member.updated', { id })
        return ok({ ok: true })
      }
      if (op === 'invite') return ok({ botName: mem.feishu.botName || mem.name, appId: mem.feishu.appId, steps: ['在飞书里打开要邀请的群聊', '点击右上角「设置」，选择「群机器人」', `点击「添加机器人」，搜索「${mem.feishu.botName || mem.name}」并添加`], deepLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=mock', qr: null })
      if (op === 'chats') {
        if (st.state !== 'running') return err(409, 'member_not_running', '成员未运行')
        if (!rest) return ok({ chats })
        const mm = rest.match(/^([^/]+)\/members$/)
        if (mm) return chats.some((c) => c.chatId === mm[1]) ? ok({ users: people, bots: chatBots }) : err(404, 'chat_not_found', '机器人不在该群')
      }
    }

    if ((m = path.match(/^\/api\/members\/([^/]+)\/group-rules(?:\/([^/]+))?$/))) {
      const [, id, chatId] = m
      if (!members.has(id)) return err(404, 'member_not_found', '成员不存在')
      const table = groupRules.get(id) || {}
      if (!chatId) return ok({ rules: clone(table) })
      if (method !== 'PUT') return err(405, 'method_not_allowed', '方法不允许')
      if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) return err(400, 'invalid_request', '群 id 格式不对', { field: 'chatId' })
      const text = typeof body?.text === 'string' ? body.text.trim() : null
      if (text == null) return err(400, 'invalid_request', '需要 text 字段')
      if (text.length > 4000) return err(400, 'invalid_request', '群规则最长 4000 个字', { field: 'text' })
      const next = { ...table }
      if (text) next[chatId] = text
      else delete next[chatId]
      groupRules.set(id, next)
      return ok({ rules: clone(next) })
    }
    if ((m = path.match(/^\/api\/members\/([^/]+)\/bot-candidates$/))) {
      const me = members.get(m[1])
      if (!me) return err(404, 'member_not_found', '智体不存在')
      const cands = [...members.values()]
        .filter((x) => x.id !== me.id && x.feishu?.appId)
        .map((x) => ({ appId: x.feishu.appId, name: x.feishu.botName || x.name, source: 'member', memberId: x.id }))
      const known = new Set(cands.map((c) => c.appId))
      for (const b of externalBots) if (!known.has(b.appId)) cands.push({ appId: b.appId, name: b.name, source: 'external' })
      return ok({ bots: cands })
    }
    if (path === '/api/agents') return ok({ agents, scannedAt: iso(-30e3), registryFetchedAt: iso(-3600e3) })
    if (path === '/api/agents/scan') {
      setTimeout(() => emit('agents.updated', { registryId: '*', state: 'scanned' }), delay * 0.5)
      return ok({ scanId: rid() }, 202)
    }
    if ((m = path.match(/^\/api\/agents\/([^/]+)(?:\/(install-guide|models|login))?$/))) {
      const a = agents.find((x) => x.registryId === m[1])
      if (!a) return err(404, 'not_found', '没有这个本地智能体')
      if (!m[2]) return ok(a)
      if (m[2] === 'install-guide') return ok({ ...a.installGuide, steps: ['在终端运行上面的安装命令', '安装完成后回到此页面，点击「重新扫描」'] })
      if (m[2] === 'models') return ok(a.registryId === 'claude-acp' ? { models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }, { id: 'claude-opus-4', name: 'Claude Opus 4' }], default: 'claude-sonnet-4' } : { models: [], default: null })
      if (m[2] === 'login') {
        if (a.loginCapability === 'none') return err(400, 'login_unsupported', '该智能体需要在终端里登录')
        const f = newFlow('agent.login', 'starting')
        play(f, [
          [0.3, { state: 'running', step: 'starting' }],
          [1, { state: 'awaiting_user', step: 'awaiting_user', data: { url: 'https://auth.example.com/device', code: 'WXYZ-4821', message: '在浏览器里打开链接并输入验证码' } }],
          [3, () => {
            a.state = 'ready'
            a.loggedIn = true
            a.group = 'available'
            emit('agents.updated', { registryId: a.registryId, state: 'ready' })
            return { state: 'done', step: 'done', data: {}, result: { loggedIn: true } }
          }],
        ])
        return ok(f, 202)
      }
    }

    if (path === '/api/feishu/requirements') return ok(REQ)
    if (path === '/api/feishu/lark-cli/ensure') return ok(newFlow('feishu.cli', 'cli'), 202)
    if (path === '/api/feishu/setup-flows') {
      const f = newFlow('feishu.setup', 'cli')
      play(f, feishuPermissionSteps(true))
      return ok(f, 202)
    }
    if (path === '/api/feishu/existing-app/verify') {
      if (!body.appId || !(body.appSecret || body.appSecretRef)) return err(400, 'invalid_request', '请填写 App ID 与 App Secret')
      const f = newFlow('feishu.verify', 'credentials')
      f._appId = body.appId
      if (body.appId === 'cli_bad') play(f, [[0.5, fail('invalid_credentials', 'App ID 或 App Secret 不正确')]])
      else play(f, feishuPermissionSteps(false, body.appId))
      return ok(f, 202)
    }
    if (path === '/api/feishu/permission-checks') {
      const f = newFlow('feishu.permissions', 'permissions')
      play(f, [[1, { state: 'awaiting_user', step: 'permissions', data: { missingScopes: ['im:chat:readonly'], missingEvents: [], copyText: REQ.copyText, consoleUrl: 'https://open.feishu.cn/app/auth' } }]])
      return ok(f, 202)
    }

    if (path === '/api/github/app-flows') {
      const f = newFlow('github.app', 'open_manifest')
      const slug = (body.appName || 'ocb-bot').toLowerCase().replace(/[^a-z0-9]+/g, '-')
      play(f, [
        [0.4, { state: 'awaiting_user', step: 'open_manifest', data: { openUrl: `/github/manifest/${f.id}` } }],
        [3, { state: 'awaiting_user', step: 'install', data: { installUrl: `https://github.com/apps/${slug}/installations/new`, appSlug: slug, botLogin: `${slug}[bot]` } }],
        [3, { state: 'running', step: 'verify', data: {} }],
        [1, () => ({ state: 'done', step: 'done', data: {}, result: { github: { mode: 'app', app: { appId: '99001', slug, botLogin: `${slug}[bot]`, installationId: '7001', privateKeyRef: stagedFor('github.privateKey'), clientSecretRef: stagedFor('github.clientSecret'), webhookSecretRef: stagedFor('github.webhookSecret') }, gitName: slug, gitEmail: null }, repositories: [{ fullName: 'demo-org/web-app' }, { fullName: 'demo-org/api-server' }] } })],
      ])
      return ok(f, 202)
    }
    if (path === '/api/github/credentials/verify') {
      if (body.mode === 'pat') {
        if (!body.token || body.token === 'bad') return ok({ ok: false, error: { code: 'bad_credentials', message: 'Token 无效或已过期' }, stagedRefs: {} })
        return ok({ ok: true, login: 'demo-user', stagedRefs: { token: stagedFor('github.pat') } })
      }
      if (!body.appId || !body.privateKey) return ok({ ok: false, error: { code: 'invalid_request', message: '请填写 App ID 与私钥' }, stagedRefs: {} })
      return ok({ ok: true, botLogin: 'my-app[bot]', installations: [{ id: '7002', account: 'demo-org' }], stagedRefs: { privateKey: stagedFor('github.privateKey') } })
    }

    if (path === '/api/migrate/instances') {
      return ok({ instances: scenario === 'empty' ? [] : [
        { name: 'opencode-feishu-bridge', configDir: '~/.config/opencode-feishu-bridge', hasFeishu: true, hasGithub: true, allowlistCount: 2, sessionCount: 31, service: backedUp.has('opencode-feishu-bridge') ? { label: null, loaded: false, running: false, backup: { restorable: true } } : { label: 'ai.qiguang.ocbridge.main', loaded: true, running: true, backup: null }, imported: false },
        { name: 'opencode-feishu-bridge-lil-k', configDir: '~/.config/opencode-feishu-bridge-lil-k', hasFeishu: true, hasGithub: false, allowlistCount: 1, sessionCount: 4, service: null, imported: false },
      ] })
    }
    if (path === '/api/migrate/preview') return ok({ items: (body.names || []).map((name) => ({ name, member: { name, agent: { registryId: 'claude-acp' }, feishu: { appId: 'cli_legacy', appSecretRef: '将导入' } }, warnings: ['旧会话无法继续，导入后只读'], sessions: { chats: 3, threads: 7 } })) })
    if (path === '/api/migrate/import') {
      const f = newFlow('migrate.import', 'import')
      play(f, [[0.5, { state: 'running', step: 'import' }], [1.5, () => ({ state: 'done', step: 'done', result: { members: (body.names || []).map((n, i) => ({ id: n.replace(/^opencode-feishu-bridge-?/, '') || 'main', name: n, started: false, ...(i === 0 ? { startSkipped: 'legacy_running' } : { startSkipped: 'needs_config' }) })), skipped: [] } })]])
      return ok(f, 202)
    }
    if (path === '/api/migrate/imports') return ok({ imports: [] })
    if ((m = path.match(/^\/api\/migrate\/instances\/([^/]+)\/uninstall-service$/))) {
      backedUp.add(m[1])
      return ok({ ok: true, removed: [`~/Library/LaunchAgents/${m[1]}.plist`], backup: { dir: '~/.ocb/imports/backup', restorable: true } })
    }
    if ((m = path.match(/^\/api\/migrate\/instances\/([^/]+)\/restore-service$/))) {
      if (!backedUp.delete(m[1])) return err(404, 'no_backup', '没有可恢复的旧服务备份')
      return ok({ ok: true, restored: [`~/Library/LaunchAgents/${m[1]}.plist`] })
    }

    return err(404, 'not_found', '接口不存在')
  }

  const api = {
    async request(method, fullPath, body) {
      if (latency) await new Promise((r) => setTimeout(r, latency))
      const u = new URL(fullPath, 'http://mock.local')
      return route(method, u.pathname, u.searchParams, body)
    },
    subscribe(fn) {
      subs.add(fn)
      return () => subs.delete(fn)
    },
  }
  // 测试与演示入口
  window.__ocbMock = {
    delay,
    emit,
    settings,
    backedUp,
    members,
    statuses,
    agents,
    flows,
    groupRules: (id) => clone(groupRules.get(id) || {}),
    setStatus(id, state, error = null) {
      const st = statuses.get(id)
      Object.assign(st, { state, since: iso(), error, feishu: state === 'running' ? { connected: true, state: 'connected', error: null } : null })
      emit('member.status', { id, status: st })
    },
    setAgent(rid2, patch) {
      Object.assign(agents.find((a) => a.registryId === rid2), patch)
      emit('agents.updated', { registryId: rid2, state: patch.state || '' })
    },
  }
  return api
}
