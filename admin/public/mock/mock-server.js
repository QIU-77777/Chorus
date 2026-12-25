/**
 * 守护进程 API 的浏览器内模拟层（按 docs/product/contract.md 与 docs/product/bot-admin.md §11 的字段形状）。
 * 用途：后端模块尚未就绪时开发界面、生成截图、跑端到端测试。
 *
 * 打开 /?mock=1（有 Bot）或 /?mock=empty（空白）启用；另有：
 *   ?mock=busy   一个在跑的任务（带 run.updated 推送）、一条待批准、一条送达不明、一次被接力上限拦下
 *   ?mock=chat   一个没有飞书连接的 Bot、本地对话历史与一条权限卡片
 *   ?mock=dirfail  目录读取总是失败（原目录在已断开的网络盘上），盘符仍可用：验证选择器的自救路径
 *   &legacy=1    一个还没有选择本地智能体的 Bot
 *   &delay=毫秒  向导、登录等流程的推进速度
 *   &latency=毫秒  每个请求的模拟延迟
 * 测试可用 window.__chorusMock 直接改状态、推事件、推进在跑的任务。
 */
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString()
// structuredClone 对纯数据不需要 JSON 往返，也不会因解析失败抛错
const clone = (v) => structuredClone(v)

export function createMock({ scenario = '1', params = new URLSearchParams() } = {}) {
  const delay = Number(params.get('delay')) || 1200
  const latency = Number(params.get('latency') ?? 40)
  const busy = scenario === 'busy'
  const chat = scenario === 'chat'
  const empty = scenario === 'empty'
  // 目录读取永远失败：验证「原目录在已断开的网络盘上」时选择器还能输入路径/切盘
  const dirFail = scenario === 'dirfail'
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
    [`${HOME}/projects/docs-site`]: ['docs'],
    [`${HOME}/Desktop`]: [],
    [`${HOME}/notes`]: [],
    '/tmp': [],
  }

  const agents = [
    { registryId: 'claude-acp', name: 'Claude Code', description: 'Anthropic 的编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '1.4.2', binPath: '/usr/local/bin/claude', authMethods: [], loginCapability: 'acp', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'kimi-code', name: 'Kimi Code', description: '月之暗面的编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '2.6.3', binPath: '/usr/local/bin/kimi-code', authMethods: [], loginCapability: 'acp', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'opencode', name: 'OpenCode', description: '开源终端编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '1.0.0', binPath: '/usr/local/bin/opencode', authMethods: [], loginCapability: 'acp', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'antigravity-acp', name: 'Antigravity', description: 'Google 的编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '1.0.0', binPath: '/usr/local/bin/antigravity', authMethods: [], loginCapability: 'acp', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'pi-acp', name: 'pi', description: '轻量的终端编程智能体', icon: null, state: 'ready', installed: true, loggedIn: true, version: '0.9.0', binPath: '/usr/local/bin/pi', authMethods: [], loginCapability: 'none', distribution: ['npx'], installGuide: { command: null, url: null }, group: 'available' },
    { registryId: 'codex-acp', name: 'Codex', description: 'OpenAI 的编程智能体', icon: null, state: 'needs_login', installed: true, loggedIn: false, version: '0.40.0', binPath: '/usr/local/bin/codex', authMethods: [{ id: 'chatgpt', name: '使用 ChatGPT 账号登录', type: 'agent' }], loginCapability: 'acp', distribution: ['npx'], installGuide: { url: null, steps: [] }, group: 'login' },
    { registryId: 'gemini', name: 'Gemini CLI', description: 'Google 的命令行智能体', icon: null, state: 'not_installed', installed: false, loggedIn: null, version: null, binPath: null, authMethods: [], loginCapability: 'none', distribution: ['npx'], installGuide: { url: 'https://github.com/google-gemini/gemini-cli', steps: ['打开官方安装说明，按官方指引安装并登录', '装好后回到这里点「重新扫描」，Chorus 会自动发现它'] }, group: 'more' },
    { registryId: 'goose', name: 'Goose', description: '开源的本地智能体', icon: null, state: 'not_installed', installed: false, loggedIn: null, version: null, binPath: null, authMethods: [], loginCapability: 'none', distribution: ['binary'], installGuide: { url: 'https://block.github.io/goose/', steps: ['打开官方安装说明，按官方指引安装并登录', '装好后回到这里点「重新扫描」，Chorus 会自动发现它'] }, group: 'more' },
  ]
  /** 各本地智能体上报的可选项与能力（契约：GET /api/agents/:registryId/models） */
  const agentModels = {
    'claude-acp': {
      models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-sonnet-5', name: 'Sonnet 5' }, { id: 'claude-haiku-4-5', name: 'Haiku 4.5' }],
      thoughtLevel: { configId: 'thought_level', options: [{ id: 'low', name: '低' }, { id: 'medium', name: '中' }, { id: 'high', name: '高' }], current: 'high' },
      mcp: { http: true },
    },
    'kimi-code': { models: [{ id: 'deepseek-v4.1', name: 'DeepSeek V4.1' }], thoughtLevel: null, mcp: { http: true } },
    'opencode': { models: [{ id: 'glm-5.4', name: 'GLM 5.4' }], thoughtLevel: null, mcp: { http: true } },
    'antigravity-acp': { models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }], thoughtLevel: { configId: 'thought_level', options: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], current: 'high' }, mcp: { http: true } },
    'pi-acp': { models: [{ id: 'step-5', name: 'Step 5' }], thoughtLevel: null, mcp: { http: false } },
    'codex-acp': { models: [{ id: 'gpt-5', name: 'GPT-5' }], thoughtLevel: null, mcp: { http: true } },
  }

  const settings = { port: null, autostart: false, openBrowserOnStart: true, logLevel: 'info', registryUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', larkCliPath: null, favoriteDirs: [] }
  const system = { name: 'chorus', command: 'chorus', version: '0.2.2', platform: 'darwin', node: 'v22.11.0', pid: 40213, startedAt: iso(-3 * 3600e3), port: 18733, home: '/Users/demo/.chorus', autostart: { installed: false, loaded: false, path: '/Users/demo/Library/LaunchAgents/ai.qiguang.chorus.plist' } }

  // 数据 ------------------------------------------------------------------
  const members = new Map()
  const statuses = new Map()
  const profiles = new Map()
  const runs = new Map()
  const routines = new Map()
  const traces = new Map()
  const stats = { traceRequests: 0 }
  const approvals = []
  const adminMessages = new Map()
  const adminCards = new Map()
  const acked = new Set()
  const environments = new Map()

  const homePath = (id) => `${HOME}/projects/${id}`

  function addEnvironment(env) {
    const full = {
      id: env.id,
      name: env.name,
      createdAt: iso(-86400e3 * 7),
      updatedAt: iso(-7200e3),
      dirs: env.dirs,
      env: (env.env || []).map((x) => ({ key: x.key, configured: true })),
    }
    environments.set(full.id, full)
    return full
  }
  /** 引用这个环境的 Bot id */
  const usedBy = (envId) => [...members.values()].filter((m) => m.environmentId === envId).map((m) => m.id)

  const baseProfile = (over = {}) => ({
    agent: { registryId: 'claude-acp', model: 'claude-opus-5-5', thoughtLevel: 'high', extraArgs: [], role: '', instructions: '', ...(over.agent || {}) },
    permissions: { kinds: {} },
    mcpServers: [],
    ...over,
  })

  function addMember(m, { state = 'stopped', error = null, profile = null } = {}) {
    const full = {
      schemaVersion: 3,
      createdAt: iso(-86400e3 * 3),
      updatedAt: iso(-3600e3),
      enabled: state === 'running',
      env: [],
      ...m,
    }
    members.set(full.id, full)
    statuses.set(full.id, { id: full.id, state, since: iso(-1800e3), error, feishu: state === 'running' && full.feishu ? { connected: true, state: 'connected', error: null } : null })
    const p = baseProfile(profile || {})
    if (!profile?.agent?.registryId) p.agent.registryId = full.agent?.registryId || 'claude-acp'
    if (profile?.agent?.role == null) p.agent.role = full.agent?.role || ''
    // MemberView 的便捷字段 agent 跟着档案走
    full.agent = { registryId: p.agent.registryId, model: p.agent.model ?? null, role: p.agent.role || '' }
    full.avatar = full.avatar || null
    full.channels = { admin: true, feishu: !!full.feishu?.appId }
    profiles.set(full.id, { profile: clone(p), updatedAt: iso(), current: 1, versions: new Map([[1, { version: 1, profile: clone(p) }]]) })
    adminMessages.set(full.id, [])
    adminCards.set(full.id, [])
    if (scenario === 'routines' && full.feishu) {
      routines.set(full.id, [
        { id: 'nightly-audit', name: '每晚审计', enabled: true, pausedBy: null, schedule: { type: 'cron', cron: '0 21 * * *', tz: 'Asia/Shanghai', catchUp: 'skip' }, instruction: '检查昨天的提交', delivery: { kind: 'topic', chatId: 'oc_demo', delegate: full.feishu.ownerOpenId || 'ou_owner' }, approval: 'inherit', limits: { maxTokens: null }, trigger: null, failures: 0, nextRunAt: iso(3600e3), createdAt: iso(-86400e3), updatedAt: iso() },
        { id: 'weekly-check', name: '每周巡检', enabled: false, pausedBy: 'failures', schedule: { type: 'cron', cron: '30 9 * * 1-5', tz: 'Asia/Shanghai', catchUp: 'skip' }, instruction: '检查服务', delivery: { kind: 'dm', delegate: full.feishu.ownerOpenId || 'ou_owner' }, approval: 'ask-all', limits: { maxTokens: 10000 }, trigger: { tokenRef: `secret://${full.id}/routine.weekly-check.token` }, failures: 3, nextRunAt: null, createdAt: iso(-86400e3), updatedAt: iso() },
      ])
      addRun({ runId: `r_${full.id}_routine_skipped`, memberId: full.id, routineId: 'nightly-audit', routineName: '每晚审计', startedAt: iso(-3600e3), endedAt: iso(-3600e3), outcome: 'skipped', skippedReason: '上一次仍在运行', trigger: { type: 'schedule' } })
      addRun({ runId: `r_${full.id}_routine_failed`, memberId: full.id, routineId: 'weekly-check', routineName: '每周巡检', startedAt: iso(-7200e3), endedAt: iso(-7200e3), outcome: 'failed', outcomeDetail: '答复没能送达', trigger: { type: 'schedule' } })
    }
    return full
  }

  const setProfile = (memberId, profile) => {
    const updatedAt = iso()
    const entry = profiles.get(memberId) || { current: 1, versions: new Map() }
    entry.profile = clone(profile)
    entry.updatedAt = updatedAt
    entry.current = 1
    entry.versions = new Map([[1, { version: 1, profile: clone(profile) }]])
    profiles.set(memberId, entry)
    const member = members.get(memberId)
    if (member) member.agent = { registryId: profile.agent.registryId, model: profile.agent.model ?? null, role: profile.agent.role || '' }
    return { updatedAt }
  }
  /** 相对上一版的字段路径；只比较档案里登记过的几处 */
  function profileChanges(before, after) {
    const changed = []
    const b = before || {}
    const a = after || {}
    for (const k of ['registryId', 'model', 'thoughtLevel', 'extraArgs', 'role', 'instructions']) {
      if (JSON.stringify(b.agent?.[k] ?? null) !== JSON.stringify(a.agent?.[k] ?? null)) changed.push(`agent.${k}`)
    }
    const bk = b.permissions?.kinds || {}
    const ak = a.permissions?.kinds || {}
    for (const kind of new Set([...Object.keys(bk), ...Object.keys(ak)])) {
      if ((bk[kind] || 'allow') !== (ak[kind] || 'allow')) changed.push(`permissions.kinds.${kind}`)
    }
    if (JSON.stringify(b.mcpServers || []) !== JSON.stringify(a.mcpServers || [])) changed.push('mcpServers')
    return changed
  }

  function addRun(spec) {
    const run = {
      runId: spec.runId,
      memberId: spec.memberId,
      sessionKey: spec.sessionKey || null,
      chatId: spec.chatId || null,
      chatName: spec.chatName || null,
      threadRootId: spec.threadRootId || null,
      trigger: spec.trigger,
      routineId: spec.routineId || null,
      routineName: spec.routineName || null,
      skippedReason: spec.skippedReason || null,
      channel: spec.channel || 'feishu',
      profileHash: spec.profileHash || 'profile-current',
      profileUpdatedAt: spec.profileUpdatedAt || profiles.get(spec.memberId)?.updatedAt || iso(),
      model: spec.model || null,
      thoughtLevel: spec.thoughtLevel || null,
      startedAt: spec.startedAt,
      endedAt: spec.endedAt ?? null,
      steps: spec.steps || 0,
      tokens: spec.tokens || undefined,
      outcome: spec.outcome ?? null,
      outcomeDetail: spec.outcomeDetail ?? null,
      delivery: spec.delivery || { segments: 0, confirmedAt: null, uncertain: false },
    }
    runs.set(run.runId, { run, events: spec.events || [] })
    return run
  }
  const memberRuns = (id) => [...runs.values()].map((x) => x.run).filter((r) => r.memberId === id).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const activeRunsOf = (id) => memberRuns(id).filter((r) => !r.outcome)
  const lastRunOf = (id) => memberRuns(id).find((r) => r.outcome) || null
  const pendingOf = (id) => approvals.filter((a) => !a.handled && a.memberId === id).length

  function view(id) {
    const m = members.get(id)
    if (!m) return null
    const env = m.environmentId ? environments.get(m.environmentId) : null
    const last = lastRunOf(id)
    const entry = profiles.get(id)
    const profile = entry?.profile || null
    return {
      id: m.id,
      name: m.name,
      avatar: clone(m.avatar || null),
      channels: { admin: true, feishu: !!m.feishu?.appId },
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      enabled: !!m.enabled,
      environmentId: m.environmentId || null,
      environmentName: env?.name || null,
      feishu: clone(m.feishu),
      github: clone(m.github),
      env: (m.env || []).map((x) => ({ key: x.key, configured: true })),
      activeRuns: activeRunsOf(id).length,
      queuedRuns: m.queuedRuns || 0,
      pendingApprovals: pendingOf(id),
      lastRun: last ? { at: last.startedAt, outcome: last.outcome } : null,
      agent: { registryId: profile?.agent.registryId || 'claude-acp', model: profile?.agent.model ?? null, role: profile?.agent.role || '' },
      status: clone(statuses.get(id)),
    }
  }

  // 种子数据 --------------------------------------------------------------
  addEnvironment({ id: 'pay', name: '工程组', dirs: [{ path: `${HOME}/projects/web-app`, primary: true }, { path: `${HOME}/projects/api-server` }], env: [{ key: 'NPM_TOKEN' }, { key: 'ANTHROPIC_BASE_URL' }] })
  addEnvironment({ id: 'design', name: '设计组', dirs: [{ path: `${HOME}/projects/docs-site`, primary: true }], env: [{ key: 'FIGMA_TOKEN' }] })

  const feishuOf = (id, name, extra = {}) => ({
    appId: `cli_${id.replace(/[^a-z0-9]/g, '')}`,
    domain: 'feishu',
    appSecretRef: `secret://${id}/feishu.appSecret`,
    botOpenId: `ou_bot_${id}`,
    botName: name,
    ownerOpenId: 'ou_me',
    access: { mode: 'owner', allowFrom: [] },
    bots: { maxChain: 5 },
    ...extra,
  })
  const GH_OFF = { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }

  if (!empty) {
    addMember(
      {
        id: 'atlas',
        name: '小C',
        avatar: null,
        environmentId: 'pay',
        feishu: feishuOf('atlas', '小C', { access: { mode: 'custom', allowFrom: ['ou_me', 'ou_lin'] } }),
        github: { mode: 'app', gitName: 'atlas', gitEmail: null, app: { appId: '98123', slug: 'atlas-bot', botLogin: 'atlas-bot[bot]', installationId: '5512', privateKeyRef: 'secret://atlas/github.privateKey', clientSecretRef: null, webhookSecretRef: null }, pat: null },
        env: [{ key: 'PYPI_TOKEN' }],
        agent: { registryId: 'claude-acp', role: '前端审查员' },
      },
      {
        state: 'running',
        profile: {
          agent: { registryId: 'claude-acp', model: 'claude-opus-5-5', thoughtLevel: 'high', role: '前端审查员', instructions: '只评审前端改动，指出问题但不动手改代码。' },
          permissions: { kinds: { execute: 'ask', delete: 'deny' } },
          mcpServers: [
            { name: 'sentry', type: 'http', url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer {{env.SENTRY_TOKEN}}' } },
            { name: 'gh', type: 'stdio', command: 'gh-mcp', args: ['--readonly'], env: { GH_TOKEN: '{{env.GH_READ_TOKEN}}' } },
          ],
        },
      },
    )
    addMember(
      {
        id: 'nova',
        name: '小K',
        avatar: null,
        environmentId: 'pay',
        feishu: feishuOf('nova', '小K'),
        github: { mode: 'pat', gitName: null, gitEmail: null, app: null, pat: { tokenRef: 'secret://nova/github.pat', login: 'demo-user' } },
        agent: { registryId: 'kimi-code', role: '发布值班' },
      },
      busy ? { state: 'running', profile: { agent: { registryId: 'kimi-code', model: 'deepseek-v4.1', role: '发布值班', instructions: '' } } } : { state: 'error', error: { code: 'auth_required', message: '本地智能体尚未登录，请先完成登录' }, profile: { agent: { registryId: 'kimi-code', model: null, role: '发布值班' } } },
    )
    addMember(
      {
        id: 'pixel',
        name: '小O',
        avatar: null,
        environmentId: 'design',
        feishu: feishuOf('pixel', '小O'),
        github: GH_OFF,
        agent: { registryId: 'opencode', role: '文档整理' },
      },
      { state: busy ? 'running' : 'stopped', profile: { agent: { registryId: 'opencode', model: 'glm-5.4', role: '文档整理', instructions: '' } } },
    )
    addMember(
      {
        id: 'pico',
        name: '小P',
        avatar: null,
        environmentId: 'design',
        feishu: feishuOf('pico', '小P'),
        github: GH_OFF,
        agent: { registryId: 'pi-acp', role: '数据分析' },
      },
      { state: 'stopped', profile: { agent: { registryId: 'pi-acp', model: 'step-5', role: '数据分析', instructions: '整理数据并生成简明报告。' } } },
    )
    addMember(
      {
        id: 'anti',
        name: '小A',
        avatar: null,
        environmentId: 'pay',
        feishu: feishuOf('anti', '小A'),
        github: GH_OFF,
        agent: { registryId: 'antigravity-acp', role: '架构评审' },
      },
      { state: busy ? 'running' : 'stopped', profile: { agent: { registryId: 'antigravity-acp', model: 'gemini-4-neon', thoughtLevel: 'high', role: '架构评审', instructions: '检查架构风险，给出可执行建议。' } } },
    )
  }
  if (!empty && (busy || params.get('legacy') === '1')) {
    addMember(
      {
        id: 'orbit',
        name: '小U',
        environmentId: null,
        feishu: feishuOf('orbit', '小U'),
        github: GH_OFF,
        agent: { registryId: 'unmapped', role: '' },
      },
      { state: 'stopped', profile: { agent: { registryId: 'unmapped', model: null, role: '' } } },
    )
  }

  if (chat) {
    addMember(
      {
        id: 'echo',
        name: '小E',
        avatar: null,
        environmentId: 'pay',
        feishu: null,
        github: GH_OFF,
        agent: { registryId: 'claude-acp', role: '本地助手' },
      },
      { state: 'running', profile: { agent: { registryId: 'claude-acp', model: 'claude-opus-5-5', thoughtLevel: 'high', role: '本地助手', instructions: '在管理页里帮助我完成本地工作。' } } },
    )
    adminMessages.set('echo', [
      { id: 'admin_msg_1', memberId: 'echo', chatId: 'admin:echo', role: 'user', text: '请检查这个项目的测试覆盖。', at: iso(-120e3) },
      { id: 'admin_msg_2', memberId: 'echo', chatId: 'admin:echo', role: 'assistant', text: '我会先运行测试，再整理未覆盖的分支。', at: iso(-110e3) },
    ])
    adminCards.set('echo', [
      {
        id: 'admin_card_1',
        memberId: 'echo',
        chatId: 'admin:echo',
        type: 'permission',
        requestId: 'apr_admin_1',
        title: '要执行 npm test -- --coverage',
        command: 'npm test -- --coverage',
        detail: '这个命令会运行测试并生成覆盖率报告。',
        at: iso(-100e3),
        status: 'pending',
        actions: [{ action: 'allow', label: '允许一次' }, { action: 'deny', label: '拒绝' }],
      },
    ])
    approvals.push({ requestId: 'apr_admin_1', memberId: 'echo', chatId: 'admin:echo', chatName: '管理页', threadTitle: null, tool: 'npm test -- --coverage', toolKind: 'execute', at: iso(-100e3), handled: false })
  }

  // 运行记录：busy 场景有一个在跑的任务、一条待批准、一条送达不明、一次被接力上限拦下；
  // 默认场景只有几条跑完的记录，够活动页的「最近运行」用
  const ev = (minAgo, type, rest) => ({ at: iso(-minAgo * 60e3), type, ...rest })
  const sampleEvents = (count = 4) =>
    [
      ev(180, 'thought', { text: '先看支付回调的入口，确认异常是从哪一层冒出来的。' }),
      ev(179, 'tool_call', { name: 'read_file', kind: 'read', input: { path: 'src/payments/callback.ts' } }),
      ev(178, 'tool_update', { name: 'read_file', kind: 'read', status: 'completed', output: '142 行' }),
      ev(176, 'text', { text: '回调里没有校验签名，失败时把上游原文直接透传了。' }),
      ev(174, 'tool_call', { name: 'edit_file', kind: 'edit', input: { path: 'src/payments/callback.ts' } }),
      ev(172, 'permission', { toolKind: 'edit', decision: 'allow' }),
      ev(170, 'tool_update', { name: 'edit_file', kind: 'edit', status: 'completed', output: '写入 3 处' }),
      ev(168, 'text', { text: '已补上签名校验，并把上游错误换成 400。' }),
    ].slice(0, count)

  const traceCopy = (run) => {
    if (run.runId === 'r_done_2') {
      return {
        userText: '好的，改完跑一下测试。',
        thought: '样式已经修改，运行测试确认没有影响其他页面。',
        tool: { name: 'Bash', kind: 'execute', input: { command: 'npm test' }, output: '32 项通过', status: 'completed' },
        answer: '测试全部通过，深色模式下的按钮文字已经清晰可见。',
      }
    }
    if (run.sessionKey === 'root:om_pay') {
      return {
        userText: '支付回调报错了，请检查签名校验并修复。',
        thought: '先定位支付回调入口，再检查签名与错误处理。',
        tool: { name: 'Read', kind: 'read', input: { path: 'src/payments/callback.ts' }, output: '142 行', status: 'completed' },
        answer: '已补上签名校验，并把上游错误统一换成 400。',
      }
    }
    if (run.sessionKey === 'chat:oc_3') {
      return {
        userText: '请整理这次产品评审的结论。',
        thought: '读取评审记录，按决定、待办和风险整理。',
        tool: { name: 'Read', kind: 'read', input: { path: 'docs/review.md' }, output: '18 行', status: 'completed' },
        answer: '已整理评审结论和待办事项。',
      }
    }
    return {
      userText: '登录页在深色模式下按钮看不清，能看看吗？',
      thought: '先看登录页的样式，确认按钮文字颜色是怎么写的。',
      tool: { name: 'Read', kind: 'read', input: { path: 'src/login.css' }, output: '142 行', status: 'completed' },
      answer: '按钮的文字颜色写死了，我改成使用主题变量。',
    }
  }

  function makeTrace(run) {
    const copy = traceCopy(run)
    const memberName = members.get(run.memberId)?.name || run.memberId
    const start = Date.parse(run.startedAt)
    const at = (offset) => new Date(start + offset).toISOString()
    let seq = 0
    const event = (type, from, to, patch = {}) => ({
      id: `${run.runId}_trace_${++seq}`,
      runId: run.runId,
      type,
      role: type === 'user' ? 'user' : type === 'context' ? 'system' : 'assistant',
      startAt: at(from),
      endAt: at(to),
      title: '',
      summary: '',
      content: '',
      tool: null,
      tokens: null,
      metadata: {},
      ...patch,
    })
    const prompt = `你是${memberName}，一个本地编程智能体。\n\n【身份】\n在管理页与飞书群中协助用户完成工作。\n\n【最近消息】\n陈琳：${copy.userText}\n\n【用户任务】\n${copy.userText}`
    return {
      runId: run.runId,
      index: 0,
      sessionKey: run.sessionKey,
      userMessage: {
        text: copy.userText,
        senderName: run.trigger?.name || '用户',
        at: run.startedAt,
      },
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      status: run.outcome === 'delivered' || run.outcome === 'pass' ? 'completed' : run.outcome || 'running',
      events: [
        event('user', 0, 0, { title: '用户消息', summary: copy.userText, content: copy.userText }),
        event('context', 1, 90, { title: '完整提示词', summary: '身份、最近消息与用户任务', content: prompt, metadata: { kind: 'prompt' } }),
        event('thought', 90, 900, { title: '分析任务', summary: copy.thought, content: copy.thought }),
        event('tool_call', 900, 1400, {
          title: copy.tool.name,
          summary: copy.tool.input.path || copy.tool.input.command,
          content: JSON.stringify(copy.tool.input, null, 2),
          tool: { ...copy.tool, input: copy.tool.input, output: copy.tool.output },
        }),
        event('permission', 1450, 1450, { title: '允许工具调用', summary: `${copy.tool.kind} · allow`, content: 'allow', metadata: { decision: 'allow' } }),
        event('message', 1500, 2200, { title: '助手回复', summary: copy.answer, content: copy.answer }),
        event('usage', 2200, 2200, { title: '用量', summary: 'Token 与费用', tokens: clone(run.tokens || { input: 0, output: 0, cacheRead: 0 }) }),
      ],
    }
  }

  if (!empty && busy) {
    addRun({
      runId: 'r_live',
      memberId: 'atlas',
      sessionKey: 'root:om_pay',
      chatId: 'oc_2',
      chatName: '工程群',
      threadRootId: 'om_pay',
      trigger: { type: 'user', name: '陈琳', openId: 'ou_lin', appId: null },
      model: 'claude-opus-5-5',
      thoughtLevel: 'high',
      startedAt: iso(-192e3),
      steps: 6,
      tokens: { input: 18200, output: 3400, cacheRead: 21000 },
      delivery: { segments: 0, confirmedAt: null, uncertain: false },
      events: sampleEvents(6),
    })
    // 一条待批准
    approvals.push({ requestId: 'apr_1', memberId: 'nova', chatId: 'oc_1', chatName: '工程群', threadTitle: '修 500 报错', tool: 'rm -rf dist', toolKind: 'execute', at: iso(-60e3), handled: false })
    // 一条送达不明
    addRun({
      runId: 'r_uncertain',
      memberId: 'atlas',
      sessionKey: 'root:om_style',
      chatId: 'oc_1',
      chatName: '工程群',
      threadRootId: 'om_style',
      trigger: { type: 'user', name: '陈琳', openId: 'ou_lin', appId: null },
      model: 'claude-opus-5-5',
      thoughtLevel: 'high',
      startedAt: iso(-2 * 3600e3),
      endedAt: iso(-2 * 3600e3 + 96e3),
      steps: 7,
      tokens: { input: 8800, output: 1500, cacheRead: 4200 },
      outcome: 'uncertain',
      delivery: { segments: 2, confirmedAt: iso(-2 * 3600e3 + 92e3), uncertain: true },
      events: sampleEvents(7),
    })
    // 一次被接力上限拦下
    addRun({
      runId: 'r_chain',
      memberId: 'nova',
      sessionKey: 'root:om_release',
      chatId: 'oc_2',
      chatName: '发布协调',
      threadRootId: 'om_release',
      trigger: { type: 'bot', name: '小C', openId: 'ou_bot_atlas', appId: 'cli_atlas' },
      model: 'gpt-5',
      startedAt: iso(-4 * 3600e3),
      endedAt: iso(-4 * 3600e3 + 1200),
      steps: 0,
      outcome: 'chain_stopped',
      delivery: { segments: 0, confirmedAt: null, uncertain: false },
      events: [],
    })
    // 已经跑完的几条，供活动页的「最近运行」
    addRun({
      runId: 'r_done_1',
      memberId: 'atlas',
      sessionKey: 'root:om_pay',
      chatId: 'oc_2',
      chatName: '工程群',
      threadRootId: 'om_pay',
      trigger: { type: 'bot', name: '小K', openId: 'ou_bot_nova', appId: 'cli_nova' },
      model: 'claude-opus-5-5',
      thoughtLevel: 'high',
      startedAt: iso(-26 * 3600e3),
      endedAt: iso(-26 * 3600e3 + 192e3),
      steps: 24,
      tokens: { input: 96000, output: 22000, cacheRead: 10000 },
      outcome: 'delivered',
      delivery: { segments: 2, confirmedAt: iso(-26 * 3600e3 + 190e3), uncertain: false },
      events: sampleEvents(8),
    })
    addRun({
      runId: 'r_pixel',
      memberId: 'pixel',
      sessionKey: 'chat:oc_3',
      chatId: 'oc_3',
      chatName: '产品评审',
      trigger: { type: 'user', name: '张工', openId: 'ou_zhang', appId: null },
      startedAt: iso(-24 * 3600e3),
      endedAt: iso(-24 * 3600e3 + 8000),
      steps: 2,
      tokens: { input: 5200, output: 800, cacheRead: 0 },
      outcome: 'pass',
      delivery: { segments: 0, confirmedAt: null, uncertain: false },
      events: sampleEvents(4),
    })
  } else if (!empty) {
    addRun({
      runId: 'r_done_1',
      memberId: 'atlas',
      sessionKey: 'root:om_style',
      chatId: 'oc_1',
      chatName: '工程群',
      threadRootId: 'om_style',
      trigger: { type: 'user', name: '陈琳', openId: 'ou_lin', appId: null },
      model: 'claude-opus-5-5',
      thoughtLevel: 'high',
      startedAt: iso(-26 * 3600e3),
      endedAt: iso(-26 * 3600e3 + 192e3),
      steps: 24,
      tokens: { input: 96000, output: 22000, cacheRead: 10000 },
      outcome: 'delivered',
      delivery: { segments: 2, confirmedAt: iso(-26 * 3600e3 + 190e3), uncertain: false },
      events: sampleEvents(8),
    })
    addRun({
      runId: 'r_done_2',
      memberId: 'atlas',
      sessionKey: 'root:om_style',
      chatId: 'oc_1',
      chatName: '工程群',
      threadRootId: 'om_style',
      trigger: { type: 'user', name: '张工', openId: 'ou_zhang', appId: null },
      model: 'claude-opus-5-5',
      thoughtLevel: 'high',
      startedAt: iso(-25 * 3600e3),
      endedAt: iso(-25 * 3600e3 + 8000),
      steps: 2,
      tokens: { input: 6100, output: 900, cacheRead: 1200 },
      outcome: 'pass',
      delivery: { segments: 0, confirmedAt: null, uncertain: false },
      events: sampleEvents(3),
    })
    addRun({
      runId: 'r_failed',
      memberId: 'atlas',
      sessionKey: 'chat:oc_1',
      chatId: 'oc_1',
      chatName: '工程群',
      trigger: { type: 'user', name: '张工', openId: 'ou_zhang', appId: null },
      model: 'claude-opus-5-5',
      thoughtLevel: 'high',
      startedAt: iso(-24 * 3600e3),
      endedAt: iso(-24 * 3600e3 + 41e3),
      steps: 5,
      outcome: 'failed',
      outcomeDetail: '智能体退出',
      delivery: { segments: 0, confirmedAt: null, uncertain: false },
      events: sampleEvents(5),
    })
    addRun({
      runId: 'r_legacy',
      memberId: 'pixel',
      sessionKey: 'chat:oc_3',
      chatId: 'oc_3',
      chatName: '产品评审',
      trigger: { type: 'user', name: '张工', openId: 'ou_zhang', appId: null },
      startedAt: iso(-23 * 3600e3),
      endedAt: iso(-23 * 3600e3 + 8000),
      steps: 2,
      outcome: 'delivered',
      delivery: { segments: 1, confirmedAt: iso(-23 * 3600e3 + 8000), uncertain: false },
      events: sampleEvents(3),
    })
  }

  for (const entry of runs.values()) {
    if (!['r_legacy', 'r_chain'].includes(entry.run.runId)) traces.set(entry.run.runId, makeTrace(entry.run))
  }

  // 在跑的任务：定时器按脚本循环追加事件，模拟 run.updated。运行一直保持「进行中」，
  // 想收尾就调 window.__chorusMock.finishRun；追加上限 60 条，避免开一整天把页面撑大。
  const LIVE_STEPS = () => [
    { type: 'thought', text: '再看看调用方是不是也传了原始错误，一起换掉。' },
    { type: 'tool_call', name: 'search_code', kind: 'search', input: { query: 'callbackError' } },
    { type: 'tool_update', name: 'search_code', kind: 'search', status: 'completed', output: '4 处引用' },
    { type: 'text', text: '调用方已经统一从中间件取错误，这一处不用改。' },
    { type: 'tool_call', name: 'run_tests', kind: 'execute', input: { command: 'npm test -- payments' } },
    { type: 'tool_update', name: 'run_tests', kind: 'execute', status: 'completed', output: '32 项通过' },
  ]
  let liveStep = 0
  let liveCount = 0
  const emitTraceUpdated = (run) => emit('trace.updated', { memberId: run.memberId, sessionKey: run.sessionKey, runId: run.runId, at: iso() })
  const appendLiveTrace = (entry, step, at) => {
    const turn = traces.get(entry.run.runId)
    if (!turn) return
    if (step.type === 'tool_update') {
      const call = [...turn.events].reverse().find((event) => event.type === 'tool_call' && event.tool?.name === step.name && event.tool?.status !== 'completed')
      if (call) {
        call.endAt = at
        call.tool.output = step.output
        call.tool.status = step.status
        call.summary = step.output
        return
      }
    }
    const type = step.type === 'text' ? 'message' : step.type
    turn.events.push({
      id: `${entry.run.runId}_live_${turn.events.length + 1}`,
      runId: entry.run.runId,
      type,
      role: 'assistant',
      startAt: at,
      endAt: at,
      title: step.name || (type === 'thought' ? '思考' : '助手回复'),
      summary: step.text || step.input?.command || step.input?.query || step.output || '',
      content: step.text || JSON.stringify(step.input || step.output || {}, null, 2),
      tool: step.name ? { name: step.name, kind: step.kind, input: step.input || null, output: step.output || null, status: step.status || 'running' } : null,
      tokens: null,
      metadata: {},
    })
  }
  const finishTrace = (entry, outcome) => {
    const turn = traces.get(entry.run.runId)
    if (!turn) return
    turn.status = outcome === 'delivered' || outcome === 'pass' ? 'completed' : outcome
    turn.endedAt = entry.run.endedAt
  }
  function advanceRun(runId = 'r_live', n = 1) {
    const entry = runs.get(runId)
    if (!entry || entry.run.outcome) return entry?.run || null
    for (let i = 0; i < n; i++) {
      if (liveCount >= 60) return entry.run
      const step = LIVE_STEPS()[liveStep % 6]
      const at = iso()
      liveStep += 1
      liveCount += 1
      entry.events.push({ ...step, at })
      appendLiveTrace(entry, step, at)
      entry.run.steps += 1
      emit('run.updated', { id: entry.run.memberId, run: entry.run })
    }
    emitTraceUpdated(entry.run)
    return entry.run
  }
  function finishRun(runId = 'r_live', outcome = 'delivered') {
    const entry = runs.get(runId)
    if (!entry || entry.run.outcome) return entry?.run || null
    entry.run.outcome = outcome
    entry.run.endedAt = iso()
    if (outcome === 'delivered') entry.run.delivery = { segments: 1, confirmedAt: iso(), uncertain: false }
    finishTrace(entry, outcome)
    emit('run.ended', { id: entry.run.memberId, run: entry.run })
    emitTraceUpdated(entry.run)
    emit('member.updated', { id: entry.run.memberId })
    return entry.run
  }
  if (busy) {
    // 演示用：每 2.4 秒推进一步，让活动页与运行详情有东西在动
    const timer = setInterval(() => advanceRun('r_live'), 2400)
    window.addEventListener('pagehide', () => clearInterval(timer))
  }

  // 群与人员
  const chatsOf = (memberId) => [
    { chatId: 'oc_1', name: '工程群', avatar: null, memberCount: 8, joinedAt: iso(-86400e3 * 2), defaultHandoff: memberId === 'atlas' ? { appId: 'cli_atlas', name: '小C', local: true } : { appId: 'cli_ext_ops', name: '小M', local: false } },
    { chatId: 'oc_2', name: '发布协调', avatar: null, memberCount: 14, joinedAt: iso(-86400e3 * 6), defaultHandoff: null },
    { chatId: 'oc_3', name: '产品评审', avatar: null, memberCount: 5, joinedAt: iso(-86400e3), defaultHandoff: { appId: 'cli_nova', name: '小K', local: true } },
  ]
  const people = [
    { openId: 'ou_me', name: '林夕', avatar: null },
    { openId: 'ou_lin', name: '陈琳', avatar: null },
    { openId: 'ou_wang', name: '王越', avatar: null },
    { openId: 'ou_zhou', name: '周宁', avatar: null },
  ]
  const chatBots = [{ openId: 'ou_bot_nova', name: '小K', avatar: null, appId: null }]
  const externalBots = [{ appId: 'cli_ext_ops', name: '值班助手', at: iso(-3600e3) }]
  const groupRules = new Map()
  const sessions = [
    { key: 'root:om_style', kind: 'thread', chatId: 'oc_1', chatName: '工程群', threadId: 'om_style', title: '修复登录页的样式回归', updatedAt: iso(-900e3), messageCount: 14 },
    { key: 'root:om_pay', kind: 'thread', chatId: 'oc_2', chatName: '发布协调', threadId: 'om_pay', title: '支付回调报错', updatedAt: iso(-7200e3), messageCount: 6 },
    { key: 'chat:oc_3', kind: 'chat', chatId: 'oc_3', chatName: '产品评审', threadId: null, title: null, updatedAt: iso(-86400e3 * 9), messageCount: 22 },
  ]
  const messages = (key) => [
    { id: 'm1', role: 'user', text: '登录页在深色模式下按钮看不清，能看看吗？', senderName: '陈琳', at: iso(-3600e3), toolSummary: null },
    { id: 'm2', role: 'assistant', text: '我先查看了登录页的样式文件。按钮的文字颜色写死了，我改成使用主题变量。', senderName: null, at: iso(-3500e3), toolSummary: '读取 src/login.css · 修改 1 个文件',
      events: [
        { at: iso(-3590e3), type: 'thought', text: '先看登录页的样式，确认按钮文字颜色是怎么写的。', messageId: null },
        { at: iso(-3585e3), type: 'tool_call', id: 'c1', name: 'Read', title: '读取 src/login.css', kind: 'read', input: 'src/login.css' },
        { at: iso(-3570e3), type: 'tool_update', id: 'c1', status: 'completed', output: '142 行' },
        { at: iso(-3560e3), type: 'tool_call', id: 'c2', name: 'Edit', title: '修改 src/login.css', kind: 'edit', input: 'color: var(--ink)' },
        { at: iso(-3540e3), type: 'tool_update', id: 'c2', status: 'completed', output: '已替换 1 处' },
        { at: iso(-3520e3), type: 'tool_call', id: 'c3', name: 'Bash', title: '运行 npm test', kind: 'execute', input: 'npm test' },
        { at: iso(-3505e3), type: 'tool_update', id: 'c3', status: 'failed', output: '1 项失败：断言颜色值' },
      ] },
    { id: 'm3', role: 'user', text: '好的，改完跑一下测试。', senderName: '陈琳', at: iso(-3400e3), toolSummary: null },
    { id: 'm4', role: 'assistant', text: `测试全部通过（会话 ${key}）。`, senderName: null, at: iso(-3300e3), toolSummary: '运行 npm test · 32 项通过' },
  ]
  const logLines = (n) => Array.from({ length: n }, (_, i) => `${iso(-(n - i) * 60e3)} INFO  第 ${i + 1} 条日志：连接正常，等待消息`)

  // 待处理：四类由现有数据算出（docs/product/bot-admin.md §8）
  const ATTENTION = new Set(['needsLogin', 'needsConfig', 'error'])
  function statusKeyOf(id) {
    const st = statuses.get(id)
    const m = members.get(id)
    if (!st) return 'error'
    if (st.state === 'error') {
      const code = st.error?.code
      if (code === 'auth_required') return 'needsLogin'
      if (['secret_missing', 'bot_identity_unknown', 'bot_disabled', 'invalid_credentials', 'agent_unmapped', 'agent_not_installed', 'github_error', 'mcp_env_missing', 'env_not_found'].includes(code)) return 'needsConfig'
      return 'error'
    }
    if (st.state === 'running') return 'running'
    if (m?.agent?.registryId === 'unmapped') return 'needsConfig'
    return 'stopped'
  }
  const FIX_OF = { auth_required: 'login', secret_missing: 'account', bot_identity_unknown: 'account', bot_disabled: 'account', invalid_credentials: 'account', github_error: 'account', agent_unmapped: 'profile', agent_not_installed: 'profile', mcp_env_missing: 'profile', env_not_found: 'environment', start_failed: null }

  function inboxItems() {
    const items = []
    for (const a of approvals) {
      if (a.handled || acked.has(`approval:${a.requestId}`)) continue
      items.push({
        id: `approval:${a.requestId}`,
        type: 'approval',
        memberId: a.memberId,
        memberName: members.get(a.memberId)?.name || a.memberId,
        chatId: a.chatId,
        chatName: a.chatName,
        at: a.at,
        title: a.tool,
        detail: a.threadTitle || null,
        requestId: a.requestId,
        toolKind: a.toolKind,
      })
    }
    for (const id of members.keys()) {
      const key = statusKeyOf(id)
      if (!ATTENTION.has(key)) continue
      const st = statuses.get(id)
      const code = st.error?.code || (key === 'needsLogin' ? 'auth_required' : key === 'needsConfig' ? 'agent_unmapped' : 'start_failed')
      const LABEL = { needsLogin: '需登录', needsConfig: '需配置', error: '出错' }
      if (acked.has(`attention:${id}:${code}`)) continue
      items.push({
        id: `attention:${id}:${code}`,
        type: 'attention',
        memberId: id,
        memberName: members.get(id).name,
        at: st.since || iso(-60e3),
        title: LABEL[key],
        detail: st.error?.message || (code === 'agent_unmapped' ? '还没有选择本地智能体' : null),
        fix: FIX_OF[code] ?? null,
      })
    }
    for (const { run } of runs.values()) {
      if (run.outcome === 'uncertain' && !acked.has(`uncertain:${run.runId}`)) {
        items.push({
          id: `uncertain:${run.runId}`,
          type: 'uncertain',
          memberId: run.memberId,
          memberName: members.get(run.memberId)?.name || run.memberId,
          chatId: run.chatId,
          chatName: run.chatName,
          at: run.endedAt || run.startedAt,
          title: '答复第 2 段发送结果不明',
          detail: '支付回调已补上签名校验，上游错误统一换成 400。测试 32 项通过。',
          runId: run.runId,
        })
      }
      if (run.outcome === 'chain_stopped' && !acked.has(`chain:${run.runId}`)) {
        items.push({
          id: `chain:${run.runId}`,
          type: 'chain',
          memberId: run.memberId,
          memberName: members.get(run.memberId)?.name || run.memberId,
          chatId: run.chatId,
          chatName: run.chatName,
          at: run.endedAt || run.startedAt,
          title: '连续接力 5 次，已停',
          detail: null,
          runId: run.runId,
        })
      }
    }
    const order = { approval: 0, attention: 1, uncertain: 2, chain: 3 }
    return items.sort((a, b) => order[a.type] - order[b.type] || Date.parse(b.at) - Date.parse(a.at))
  }
  function inboxCounts() {
    const counts = { approval: 0, attention: 0, uncertain: 0, chain: 0 }
    for (const i of inboxItems()) counts[i.type] += 1
    return counts
  }
  const pushInbox = () => emit('inbox.updated', { counts: inboxCounts() })

  // 流程 --------------------------------------------------------------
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
      const timer = setTimeout(() => {
        if (['done', 'failed', 'cancelled'].includes(f.state)) return
        setFlow(f, typeof patch === 'function' ? patch() : patch)
        run(i + 1)
      }, delay * mult)
      timers.set(f.id, timer)
    }
    run(0)
  }
  const fail = (code, message) => ({ state: 'failed', error: { code, message } })

  const REQ = {
    scopes: [
      { scope: 'im:message', reason: '接收与发送消息' },
      { scope: 'im:message.group_at_msg', reason: '接收群里 @ 机器人的消息' },
      { scope: 'im:message.group_msg', reason: '补充话题近况、未 @ 时接手', required: false },
      { scope: 'im:chat:readonly', reason: '读取机器人所在的群' },
      { scope: 'contact:user.base:readonly', reason: '显示群成员的名字' },
    ],
    events: [{ event: 'im.message.receive_v1', reason: '收到新消息时通知机器人' }],
    callbacks: [{ callback: 'card.action.trigger', reason: '处理卡片上的按钮' }],
    copyText: '权限：im:message, im:message.group_at_msg, im:chat:readonly, contact:user.base:readonly\n事件：im.message.receive_v1\n回调：card.action.trigger',
  }
  const feishuResult = (appId = 'cli_new123', botName = '新 Bot') => ({ appId, domain: 'feishu', appSecretRef: `secret://_flow-s${rid().slice(0, 6)}/feishu.appSecret`, botOpenId: 'ou_bot_new', botName, ownerOpenId: 'ou_me' })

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
      if (m.agent.registryId === 'unmapped') Object.assign(st, { state: 'error', since: iso(), error: { code: 'agent_unmapped', message: '这个 Bot 还没有选择本地智能体' }, feishu: null })
      else if (a && a.state === 'needs_login') Object.assign(st, { state: 'error', since: iso(), error: { code: 'auth_required', message: '本地智能体尚未登录，请先完成登录' }, feishu: null })
      else Object.assign(st, { state: 'running', since: iso(), error: null, feishu: m.feishu ? { connected: true, state: 'connected', error: null } : null })
      emit('member.status', { id, status: st })
      pushInbox()
    }, delay * 0.6)
    return st
  }
  function memberStop(id) {
    members.get(id).enabled = false
    const st = statuses.get(id)
    Object.assign(st, { state: 'stopped', since: iso(), error: null, feishu: null })
    emit('member.status', { id, status: st })
    pushInbox()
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

  const merge = (target, patch) => {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch
    const out = { ...(target && typeof target === 'object' ? target : {}) }
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete out[k]
      else out[k] = merge(out[k], v)
    }
    return out
  }

  // 与 src/daemon/member-schema.js 的 normalizeAvatar 同一套规则：
  // 旧预设 { preset, background }；品牌头像 { preset: 'brand', brand }；null 跟随当前本地智能体。
  const AVATAR_PRESET_RE = /^[a-z0-9-]{1,32}$/
  const AVATAR_BG_RE = /^#[0-9a-fA-F]{6}$/
  function normalizeAvatar(input) {
    if (input === undefined || input === null) return { ok: true, value: null }
    if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, message: 'avatar 必须是对象或 null', field: 'avatar' }
    const { preset, background, brand } = input
    if (typeof preset !== 'string' || !AVATAR_PRESET_RE.test(preset)) return { ok: false, message: '头像预设必须是 1-32 位小写字母、数字和连字符', field: 'avatar' }
    if (preset === 'brand') {
      if (typeof brand !== 'string' || !AVATAR_PRESET_RE.test(brand)) return { ok: false, message: '品牌头像必须指定 1-32 位小写字母、数字和连字符的本地智能体 id', field: 'avatar.brand' }
      return { ok: true, value: { preset, brand } }
    }
    if (typeof background !== 'string' || !AVATAR_BG_RE.test(background)) return { ok: false, message: '头像背景必须是 # 开头的六位十六进制颜色', field: 'avatar' }
    return { ok: true, value: { preset, background } }
  }

  const restarting = (ids) => ids.filter((id) => statuses.get(id)?.state === 'running')

  // 路由 --------------------------------------------------------------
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
      if (dirFail) return err(400, 'cannot_read_directory', `无法读取目录：${query.get('path') || HOME}`)
      const r = dirList(query.get('path'), query.get('hidden') === '1')
      return r ? ok(r) : err(400, 'invalid_path', '目录不存在')
    }
    // 模拟层默认跟随 macOS（所有卷都在 / 下面，没有盘符可切）；dirfail 场景模拟 Windows，
    // 盘符必须照常可用，否则选择器在目录读不到时就真的出不来了
    if (path === '/api/fs/drives') return ok({ drives: dirFail ? ['C:\\', 'D:\\'] : [] })
    if (path === '/api/secrets/stage') return ok({ ref: stagedFor(body.key), expiresAt: iso(1800e3) }, 200)

    // 流程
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

    // 待处理
    if (path === '/api/inbox') return ok({ counts: inboxCounts(), items: inboxItems() })
    if (path === '/api/inbox/ack' && method === 'POST') {
      if (!body?.itemId) return err(400, 'invalid_request', '需要 itemId')
      acked.add(body.itemId)
      pushInbox()
      return ok({ ok: true })
    }
    if ((m = path.match(/^\/api\/inbox\/approvals\/([^/]+)$/)) && method === 'POST') {
      const id = decodeURIComponent(m[1])
      const a = approvals.find((x) => x.requestId === id)
      if (!a || a.handled) return err(409, 'approval_gone', '这一项已经处理过了')
      if (!['allow', 'deny'].includes(body?.decision)) return err(400, 'invalid_request', 'decision 只能是 allow 或 deny')
      a.handled = true
      a.decision = body.decision
      const vid = a.memberId
      pushInbox()
      emit('member.updated', { id: vid })
      return ok({ handled: true })
    }

    // 环境
    if (path === '/api/environments') {
      if (method === 'GET') {
        return ok({ environments: [...environments.values()].map((e) => ({ ...clone(e), usedBy: usedBy(e.id) })) })
      }
      const name = String(body?.name || '').trim()
      if (!name) return err(400, 'invalid_request', '需要名称', { field: 'name' })
      const id = body?.id || name.replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-|-$/g, '') || `e${rid().slice(0, 6)}`
      if (environments.has(id)) return err(409, 'env_exists', '环境 id 已存在', { field: 'id' })
      if (!/^[a-z0-9][a-z0-9-]{0,26}$/.test(id)) return err(400, 'invalid_request', '环境标识只能用 1 到 27 个小写字母、数字与连字符', { field: 'id' })
      const dirs = (body?.dirs || []).map((d, i) => ({ path: d.path, primary: !!d.primary || i === 0 }))
      if (!dirs.length) return err(400, 'invalid_request', '至少要有一个工作目录', { field: 'dirs' })
      const env = addEnvironment({ id, name, dirs, env: (body?.env || []).map((x) => ({ key: x.key })) })
      return ok({ ...clone(env), usedBy: [] }, 201)
    }
    if ((m = path.match(/^\/api\/environments\/([^/]+)(?:\/env(?:\/([^/]+))?)?$/))) {
      const envId = decodeURIComponent(m[1])
      const key = m[2] ? decodeURIComponent(m[2]) : null
      const env = environments.get(envId)
      if (!env) return err(404, 'env_not_found', '环境不存在')
      if (method === 'POST' && path.endsWith('/env') && !key) {
        if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(body?.key || '')) return err(400, 'invalid_member', '变量名只能用大写字母、数字与下划线', { field: 'key' })
        if (env.env.some((x) => x.key === body.key)) return err(409, 'env_key_exists', '这个变量名已经存在')
        env.env.push({ key: body.key, configured: true })
        env.updatedAt = iso()
        return ok({ ...clone(env), usedBy: usedBy(envId) }, 201)
      }
      if (key) {
        const hit = env.env.find((x) => x.key === key)
        if (!hit) return err(404, 'env_not_found', '变量不存在')
        if (method === 'PUT') return ok({ ...clone(env), usedBy: usedBy(envId) })
        env.env = env.env.filter((x) => x.key !== key)
        env.updatedAt = iso()
        return ok({ ...clone(env), usedBy: usedBy(envId) })
      }
      if (method === 'DELETE') {
        const users = usedBy(envId)
        if (users.length) return err(409, 'env_in_use', '还有 Bot 在引用这个环境', { usedBy: users })
        environments.delete(envId)
        return { status: 204, json: undefined }
      }
      if (method === 'PATCH') {
        if (body?.name != null) env.name = String(body.name).trim() || env.name
        if (body?.dirs) {
          const dirs = body.dirs.map((d, i) => ({ path: d.path, primary: !!d.primary || i === 0 }))
          if (!dirs.length) return err(400, 'invalid_request', '至少要有一个工作目录', { field: 'dirs' })
          env.dirs = dirs
          env.updatedAt = iso()
          return ok({ environment: { ...clone(env), usedBy: usedBy(envId) }, restartRequired: restarting(usedBy(envId)) })
        }
        env.updatedAt = iso()
        return ok({ environment: { ...clone(env), usedBy: usedBy(envId) }, restartRequired: restarting(usedBy(envId)) })
      }
      return ok({ ...clone(env), usedBy: usedBy(envId) })
    }

    // 例行任务：?mock=routines 提供列表、编辑、令牌与历史场景
    if (scenario === 'routines' && (m = path.match(/^\/api\/members\/([^/]+)\/routines(?:\/([^/]+))?(?:\/(run|token|runs))?$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      const routineId = m[2] ? decodeURIComponent(m[2]) : null
      const list = routines.get(id) || []
      const routine = list.find((r) => r.id === routineId)
      if (m[3] === 'runs') {
        const items = [...runs.values()].map((entry) => entry.run).filter((r) => r.memberId === id && r.routineId === routineId)
        return ok({ runs: clone(items), nextCursor: null })
      }
      if (m[3] === 'run') {
        if (!routine) return err(404, 'not_found', '例行任务不存在')
        addRun({ runId: rid(), memberId: id, routineId, routineName: routine.name, startedAt: iso(), endedAt: iso(), outcome: 'delivered', trigger: { type: 'manual' } })
        return ok({ queued: false })
      }
      if (m[3] === 'token') {
        if (!routine) return err(404, 'not_found', '例行任务不存在')
        routine.trigger = { tokenRef: `secret://${id}/routine.${routineId}.token`, createdAt: iso() }
        return ok({ token: 'routine-demo-token', tokenRef: routine.trigger.tokenRef })
      }
      if (method === 'GET') return ok(routine ? { ...clone(routine), tokenGenerated: Boolean(routine.trigger) } : { routines: clone(list).map((item) => ({ ...item, tokenGenerated: Boolean(item.trigger) })) })
      if (method === 'POST') {
        const created = { ...clone(body), enabled: false, pausedBy: null, failures: 0, trigger: null, nextRunAt: null, createdAt: iso(), updatedAt: iso() }
        list.push(created); routines.set(id, list); return ok(created)
      }
      if (method === 'PATCH' && routine) {
        Object.assign(routine, clone(body), { updatedAt: iso() })
        return ok({ ...clone(routine), restartRequired: false })
      }
      if (method === 'DELETE' && routine) {
        routines.set(id, list.filter((r) => r.id !== routineId)); return ok({ ok: true })
      }
    }

    // Bot 列表与创建
    if (path === '/api/members') {
      if (method === 'GET') return ok({ members: [...members.keys()].map(view) })
      const name = String(body?.name || '').trim()
      if (!name) return err(400, 'invalid_member', '名称必填', { field: 'name' })
      const id = (body.id || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `member-${rid().slice(0, 4)}`
      if (members.has(id)) return err(409, 'member_exists', '这个 id 已经有了')
      const avatar = normalizeAvatar(body.avatar ?? null)
      if (!avatar.ok) return err(400, 'invalid_member', avatar.message, { field: avatar.field })
      let environmentId = body.environmentId || null
      if (!environmentId && body.environment) {
        const e = body.environment
        const eid = e.id || String(e.name || '').replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-|-$/g, '') || `e${rid().slice(0, 6)}`
        addEnvironment({ id: eid, name: e.name || eid, dirs: (e.dirs || []).map((d, i) => ({ path: d.path, primary: !!d.primary || i === 0 })), env: (e.env || []).map((x) => ({ key: x.key })) })
        environmentId = eid
      }
      const profile = body.profile || baseProfile()
      const f = body.feishu
      addMember(
        {
          id,
          name,
          avatar: avatar.value,
          environmentId,
          feishu: f ? { appId: f.appId, domain: f.domain || 'feishu', appSecretRef: f.appSecretRef || `secret://${id}/feishu.appSecret`, botOpenId: f.botOpenId || null, botName: f.botName || null, ownerOpenId: f.ownerOpenId ?? null, access: { mode: 'owner', allowFrom: [] }, bots: { maxChain: 5 }, ...f } : null,
          github: body.github || GH_OFF,
          env: (body.env || []).map((x) => ({ key: x.key })),
          agent: { registryId: body.profile?.agent?.registryId || f?.registryId || 'claude-acp' },
        },
        { state: 'stopped', profile },
      )
      emit('member.created', { id })
      if (body.start !== false) memberStart(id)
      pushInbox()
      return ok(view(id), 201)
    }

    // Bot 详情
    if ((m = path.match(/^\/api\/members\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      const cur = members.get(id)
      if (method === 'DELETE') {
        members.delete(id)
        statuses.delete(id)
        profiles.delete(id)
        for (const [k, v] of runs) if (v.run.memberId === id) {
          runs.delete(k)
          traces.delete(k)
        }
        emit('member.removed', { id })
        pushInbox()
        return ok({ ok: true })
      }
      if (method === 'PATCH') {
        if (body.agent || body.permissions || body.mcpServers) {
          return err(400, 'field_moved', '档案字段改用 PUT /api/members/:id/profile', { field: body.agent ? 'agent' : body.permissions ? 'permissions' : 'mcpServers' })
        }
        if (body.environmentId != null && !environments.has(body.environmentId)) return err(400, 'invalid_member', '环境不存在', { field: 'environmentId' })
        let avatarPatch
        if (body.avatar !== undefined) {
          const avatar = normalizeAvatar(body.avatar)
          if (!avatar.ok) return err(400, 'invalid_member', avatar.message, { field: avatar.field })
          avatarPatch = avatar.value
        }
        members.set(id, { ...merge(cur, body), id, updatedAt: iso() })
        const updated = members.get(id)
        if (body.feishu === null) updated.feishu = null
        updated.avatar = body.avatar === undefined ? updated.avatar || null : avatarPatch
        updated.channels = { admin: true, feishu: !!updated.feishu?.appId }
        emit('member.updated', { id })
        const hot = Object.keys(body).every((key) => key === 'name' || key === 'avatar' || key === 'enabled' || (key === 'feishu' && body.feishu && Object.keys(body.feishu).every((item) => ['access', 'bots'].includes(item))) || key === 'github')
        pushInbox()
        return ok({ ...view(id), restartRequired: !hot && statuses.get(id).state === 'running' })
      }
      return ok(view(id))
    }

    // 当前档案
    if ((m = path.match(/^\/api\/members\/([^/]+)\/profile$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      const entry = profiles.get(id)
      if (method === 'GET') return ok({ profile: clone(entry.profile), updatedAt: entry.updatedAt })
      if (method === 'PUT') {
        const profile = body?.profile
        if (!profile?.agent) return err(400, 'invalid_member', '档案缺少 agent', { field: 'profile.agent' })
        if (JSON.stringify(profile).length > 64 * 1024) return err(400, 'invalid_member', '档案超过 64 KB', { field: 'profile' })
        if ((profile.mcpServers || []).length > 12) return err(400, 'invalid_member', 'MCP 服务器最多 12 个', { field: 'mcpServers' })
        const changed = profileChanges(entry.profile, profile)
        const { updatedAt } = setProfile(id, profile)
        emit('member.updated', { id })
        const restart = changed.includes('agent.registryId') && statuses.get(id).state === 'running'
        return ok({ updatedAt, changed, restartRequired: restart })
      }
    }

    // 本地对话
    if ((m = path.match(/^\/api\/members\/([^/]+)\/admin\/messages$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      if (method === 'GET') return ok({ messages: clone(adminMessages.get(id) || []), cards: clone(adminCards.get(id) || []) })
      const text = String(body?.text || '').trim()
      if (!text) return err(400, 'invalid_request', '消息不能为空', { field: 'text' })
      if (text.length > 4000) return err(400, 'invalid_request', '消息最长 4000 个字', { field: 'text' })
      const messageId = `admin_msg_${rid().slice(0, 8)}`
      const message = { id: messageId, memberId: id, chatId: `admin:${id}`, role: 'user', text, at: iso() }
      adminMessages.get(id).push(message)
      emit('admin.message', message)
      setTimeout(() => {
        const reply = { id: `admin_msg_${rid().slice(0, 8)}`, memberId: id, chatId: `admin:${id}`, role: 'assistant', text: `收到：${text}`, at: iso() }
        adminMessages.get(id).push(reply)
        emit('admin.message', reply)
      }, Math.max(120, delay * 0.4))
      return ok({ messageId }, 202)
    }
    if ((m = path.match(/^\/api\/members\/([^/]+)\/admin\/cards\/([^/]+)\/actions$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      const card = (adminCards.get(id) || []).find((item) => item.id === decodeURIComponent(m[2]))
      if (!card) return err(404, 'not_found', '卡片不存在')
      if (card.status && card.status !== 'pending') return err(409, 'card_handled', '卡片已经处理过了')
      if (!['allow', 'deny'].includes(body?.action)) return err(400, 'invalid_request', '卡片动作无效')
      card.status = 'done'
      card.result = body.action
      card.at = iso()
      const approval = approvals.find((item) => item.requestId === (body?.value?.requestId || card.requestId))
      if (approval && !approval.handled) {
        approval.handled = true
        approval.decision = body.action
      }
      emit('admin.card', card)
      pushInbox()
      emit('member.updated', { id })
      return ok({ ok: true })
    }

    // 统一执行轨迹
    if ((m = path.match(/^\/api\/members\/([^/]+)\/runs\/([^/]+)\/trace$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      stats.traceRequests += 1
      const entry = runs.get(decodeURIComponent(m[2]))
      if (!entry || entry.run.memberId !== id) return err(404, 'not_found', '没有这次运行')
      return ok({ turn: clone(traces.get(entry.run.runId) || null), truncated: false })
    }
    if ((m = path.match(/^\/api\/members\/([^/]+)\/sessions\/([^/]+)\/trace$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      stats.traceRequests += 1
      const key = decodeURIComponent(m[2])
      const before = query.get('before')
      const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 20))
      const all = memberRuns(id)
        .filter((run) => run.sessionKey === key && traces.has(run.runId))
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      const anchor = before ? all.findIndex((run) => run.runId === before) : -1
      const start = anchor >= 0 ? anchor + 1 : 0
      const page = all.slice(start, start + limit)
      const nextCursor = start + limit < all.length ? page.at(-1)?.runId || null : null
      const turns = page
        .slice()
        .reverse()
        .map((run, index) => ({ ...clone(traces.get(run.runId)), index: all.length - start - page.length + index }))
      return ok({ turns, nextCursor })
    }

    // 运行记录
    if ((m = path.match(/^\/api\/members\/([^/]+)\/runs(?:\/([^/]+)(?:\/(cancel))?)?$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      if (!m[2]) {
        const all = memberRuns(id)
        const limit = Math.min(30, Math.max(1, Number(query.get('limit')) || 30))
        const start = Number(query.get('cursor')) || 0
        const page = all.slice(start, start + limit)
        const next = start + limit < all.length ? String(start + limit) : null
        return ok({ runs: clone(page), nextCursor: next })
      }
      const entry = runs.get(decodeURIComponent(m[2]))
      if (!entry || entry.run.memberId !== id) return err(404, 'not_found', '没有这次运行')
      if (m[3] === 'cancel') {
        if (entry.run.outcome) return err(409, 'run_finished', '这次运行已经结束了')
        entry.run.outcome = 'cancelled'
        entry.run.endedAt = iso()
        finishTrace(entry, 'cancelled')
        emit('run.ended', { id, run: entry.run })
        emitTraceUpdated(entry.run)
        emit('member.updated', { id })
        return ok({ ok: true })
      }
      return ok({ run: clone(entry.run), events: clone(entry.events) })
    }

    // 用量
    if ((m = path.match(/^\/api\/members\/([^/]+)\/usage$/))) {
      const id = decodeURIComponent(m[1])
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
      const days = Math.min(30, Math.max(1, Number(query.get('days')) || 7))
      const list = []
      for (let i = days - 1; i >= 0; i--) {
        const day = new Date(Date.now() - i * 86400e3)
        const date = day.toISOString().slice(0, 10)
        const dayRuns = memberRuns(id).filter((r) => r.startedAt.slice(0, 10) === date)
        const tokens = dayRuns.reduce((n, r) => n + (r.tokens ? r.tokens.input + r.tokens.output + r.tokens.cacheRead : 0), 0)
        const outcomes = {}
        for (const r of dayRuns) if (r.outcome) outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1
        list.push({ date, runs: dayRuns.length, tokens, outcomes })
      }
      return ok({ days: list })
    }

    // Bot 的运行状态与子资源
    if ((m = path.match(/^\/api\/members\/([^/]+)\/(start|stop|restart|status|logs|sessions|identity|github|invite|chats|env|bot-candidates|group-rules)(?:\/(.*))?$/))) {
      const [, rawId, op, rest] = m
      const id = decodeURIComponent(rawId)
      if (!members.has(id)) return err(404, 'member_not_found', 'Bot 不存在')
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
        const list = mem.feishu ? sessions : [{ key: `admin:${id}`, kind: 'admin', chatId: `admin:${id}`, chatName: '管理页', threadId: null, title: null, updatedAt: adminMessages.get(id)?.at(-1)?.at || iso(), messageCount: adminMessages.get(id)?.length || 0 }]
        if (!rest) return ok({ sessions: clone(list), nextCursor: null })
        const mm = rest.match(/^([^/]+)\/messages$/)
        if (mm) {
          const key = decodeURIComponent(mm[1])
          return ok({ messages: key === `admin:${id}` ? clone(adminMessages.get(id) || []) : messages(key), nextBefore: null })
        }
      }
      if (op === 'identity') {
        const env = mem.environmentId ? environments.get(mem.environmentId) : null
        return ok({
          home: `${system.home}/members/${id}/home`,
          env: [...(env?.env || []).map((x) => ({ key: x.key, from: 'environment' })), ...(mem.env || []).map((x) => ({ key: x.key, from: 'member' }))],
          passthrough: [],
          github: { mode: mem.github.mode, botLogin: mem.github.app?.botLogin || null },
        })
      }
      if (op === 'github') {
        if (rest === 'installations') {
          return ok({
            installations:
              mem.github.mode === 'app' ? [{ id: '5512', account: 'demo-org', repositorySelection: 'selected', repositories: [{ fullName: 'demo-org/web-app' }, { fullName: 'demo-org/docs-site' }] }] : [],
          })
        }
        return ok({ mode: mem.github.mode, botLogin: mem.github.app?.botLogin || mem.github.pat?.login || null, installationId: mem.github.app?.installationId || null, tokenValid: mem.github.mode === 'off' ? null : true, checkedAt: iso(-60e3), error: null })
      }
      if (op === 'env') {
        if (method === 'POST') {
          if (/^(PATH|HOME)$/.test(body.key)) return err(400, 'invalid_member', `${body.key} 由系统保留，不能使用`, { field: 'env[0].key' })
          if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(body.key || '')) return err(400, 'invalid_member', '变量名只能用大写字母、数字与下划线', { field: 'env[0].key' })
          if ((mem.env || []).some((x) => x.key === body.key)) return err(409, 'env_key_exists', `环境变量已存在：${body.key}`)
          mem.env = [...(mem.env || []), { key: body.key }]
          emit('member.updated', { id })
          return ok({ key: body.key, configured: true }, 201)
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
      if (op === 'invite') {
        if (!mem.feishu) return ok({ botName: mem.name, appId: null, steps: [], deepLink: null, qr: null })
        return ok({
          botName: mem.feishu.botName || mem.name,
          appId: mem.feishu.appId,
          steps: ['在飞书里打开要邀请的群聊', '点击右上角「设置」，选择「群机器人」', `点击「添加机器人」，搜索「${mem.feishu.botName || mem.name}」并添加`],
          deepLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=mock',
          qr: null,
        })
      }
      if (op === 'chats') {
        if (!mem.feishu) return ok({ chats: [] })
        if (st.state !== 'running') return err(409, 'member_not_running', 'Bot 未运行')
        if (!rest) return ok({ chats: chatsOf(id) })
        const mm = rest.match(/^([^/]+)\/members$/)
        if (mm) return chatsOf(id).some((c) => c.chatId === decodeURIComponent(mm[1])) ? ok({ users: people, bots: chatBots }) : err(404, 'chat_not_found', 'Bot 不在该群')
      }
      if (op === 'bot-candidates') {
        const cands = [...members.values()]
          .filter((x) => x.id !== id && x.feishu?.appId)
          .map((x) => ({ appId: x.feishu.appId, name: x.feishu.botName || x.name, source: 'member', memberId: x.id }))
        const known = new Set(cands.map((c) => c.appId))
        for (const b of externalBots) if (!known.has(b.appId)) cands.push({ appId: b.appId, name: b.name, source: 'external' })
        return ok({ bots: cands })
      }
      if (op === 'group-rules') {
        const table = groupRules.get(id) || {}
        const chatId = rest ? decodeURIComponent(rest) : null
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
    }

    // 本地智能体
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
      if (m[2] === 'models') {
        const hit = agentModels[a.registryId]
        return ok(hit ? clone(hit) : { models: [], thoughtLevel: null, mcp: { http: false } })
      }
      if (m[2] === 'login') {
        if (a.loginCapability === 'none') return err(400, 'login_unsupported', '这个本地智能体需要在终端里登录')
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

    // 飞书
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
      play(f, [[1, { state: 'awaiting_user', step: 'permissions', data: { missingScopes: ['im:message.group_msg'], missingEvents: [], copyText: REQ.copyText, consoleUrl: 'https://open.feishu.cn/app/auth' } }]])
      return ok(f, 202)
    }

    // GitHub
    if (path === '/api/github/app-flows') {
      const f = newFlow('github.app', 'open_manifest')
      const slug = (body.appName || 'chorus-bot').toLowerCase().replace(/[^a-z0-9]+/g, '-')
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
  window.__chorusMock = {
    delay,
    emit,
    settings,
    members,
    statuses,
    profiles,
    environments,
    runs,
    traces,
    stats,
    approvals,
    agents,
    flows,
    inbox: () => ({ counts: inboxCounts(), items: inboxItems() }),
    groupRules: (id) => clone(groupRules.get(id) || {}),
    advanceRun,
    setStatus(id, state, error = null) {
      const st = statuses.get(id)
      Object.assign(st, { state, since: iso(), error, feishu: state === 'running' && members.get(id).feishu ? { connected: true, state: 'connected', error: null } : null })
      emit('member.status', { id, status: st })
      pushInbox()
    },
    setAgent(rid2, patch) {
      Object.assign(agents.find((a) => a.registryId === rid2), patch)
      emit('agents.updated', { registryId: rid2, state: patch.state || '' })
    },
    setProfile(id, profile) {
      const { updatedAt } = setProfile(id, profile)
      emit('member.updated', { id })
      return updatedAt
    },
  }
  return api
}
