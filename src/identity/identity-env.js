/**
 * IdentityEnv：成员的身份隔离与子进程环境构造。契约见 docs/product/contract.md §6.2。
 *
 * 隔离做法（决策 8）：每个成员有独立沙盒 HOME，子进程的 HOME/USERPROFILE、XDG_*、GH_CONFIG_DIR、
 * lark-cli 配置目录都指向它；各智能体自己的登录目录按 passthrough.json 白名单透传。
 * 子进程环境只由本模块构造并返回，不读取也不修改守护进程自己的 process.env。
 *
 * @typedef {object} IdentityEnv
 * @property {(member:import('../daemon/member-schema.js').Member) => Promise<{env:Record<string,string>, redactions:string[], warnings:string[], vars:Record<string,string>}>} buildEnv
 *   返回子进程完整环境（不含守护进程自身环境里的凭证）；redactions 是需要从日志里抹掉的明文值；
 *   vars 是成员专属与环境共享的变量（档案里 MCP 的 {{env.KEY}} 只能引用它们）。
 *   密钥读取失败抛出带 code 的错误（如 secret_missing），不降级；引用的环境不存在抛 env_not_found。
 * @property {(member:import('../daemon/member-schema.js').Member) => Promise<{home:string, created:string[], links:object[]}>} prepareSandbox
 *   幂等地建立 <CHORUS_HOME>/members/<id>/home、lark-cli 配置、gh 包装脚本与白名单链接。
 * @property {(member:import('../daemon/member-schema.js').Member) => Promise<object>} describe
 *   供 GET /api/members/:id/identity：只含环境变量名、路径与状态，不含值。
 * @property {(member:import('../daemon/member-schema.js').Member) => string[]} teardownSandbox
 *   摘除沙盒里的透传链接（只删链接本身）。删除成员目录之前调用。
 * @property {ReturnType<typeof import('./secrets.js').createSecretsApi>} secrets
 */
import * as nodeFs from 'node:fs'
import { join, dirname, win32 } from 'node:path'
import { BRAND } from '../brand.js'
import { loadPassthrough, passthroughFor } from './passthrough.js'
import { prepareSandboxDirs, removeSandboxLinks } from './sandbox.js'
import { createGithubApi } from './github/api.js'
import { resolveMemberToken, clearMemberTokenCache, secretMissing } from './github/token.js'
import { credentialHelperValue, writeGhShim } from './github/shims.js'

/**
 * 子进程基线环境的白名单：只放让命令行工具正常工作的最小变量，不含任何凭证。
 * 不带 SSH_AUTH_SOCK：它会让成员的 git 使用用户本机 ssh 代理里的全部密钥。
 */
const BASE_COMMON = ['LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_TIME', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']
const BASE_DARWIN = ['SHELL', 'USER', 'LOGNAME', 'TMPDIR']
const BASE_WIN32 = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'ALLUSERSPROFILE', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'PUBLIC', 'TEMP', 'TMP']

/** 环境变量值与令牌短于此长度时不进入日志抹除名单：避免把正文里的常见短词误抹 */
const MIN_REDACTION_LENGTH = 4

/**
 * @param {object} deps
 * @param {import('../platform/index.js').Platform} deps.platform
 * @param {ReturnType<typeof import('../layout.js').createLayout>} deps.layout
 * @param {ReturnType<typeof import('./secrets.js').createSecretsApi>} deps.secrets
 * @param {{warn?:Function}} [deps.logger]
 * @param {Record<string,string|undefined>} [deps.realEnv] 守护进程环境，只读
 * @param {Map<string, any>} [deps.passthrough]
 * @param {{apiBase?:string, fetchImpl?:typeof fetch}} [deps.github]
 * @param {typeof nodeFs} [deps.fs]
 * @param {string} [deps.nodePath]
 * @param {()=>string|null} [deps.getLarkCliPath] 当前设置中的自定义 CLI 路径
 * @param {(envId:string)=>object|null} [deps.getEnvironment] 读环境（工作目录与共享变量），见 src/daemon/environments.js
 * @returns {IdentityEnv}
 */
export function createIdentityEnv({ platform, layout, secrets, logger, realEnv = process.env, passthrough = loadPassthrough(), github = {}, fs = nodeFs, nodePath = process.execPath, getLarkCliPath = () => null, getEnvironment = null }) {
  const platformId = platform.id
  const win = platformId === 'win32'
  const delim = win ? ';' : ':'
  const api = createGithubApi({ apiBase: github.apiBase, fetchImpl: github.fetchImpl })
  const chorusHome = layout.home
  const realHome = platform.homeDir

  const paths = (id) => {
    const home = layout.memberHome(id)
    return {
      home,
      config: join(home, '.config'),
      data: join(home, '.local', 'share'),
      state: join(home, '.local', 'state'),
      cache: join(home, '.cache'),
      gh: layout.memberGhDir(id),
      lark: layout.memberLarkCliDir(id),
      bin: layout.memberBinDir(id),
      tokenCache: join(home, '.config', 'chorus', 'github-token.json'),
    }
  }

  const envGet = (name) => {
    if (!win) return realEnv[name]
    const k = Object.keys(realEnv).find((x) => x.toLowerCase() === name.toLowerCase())
    return k ? realEnv[k] : undefined
  }

  function baseEnv() {
    const env = {}
    for (const k of [...BASE_COMMON, ...(win ? BASE_WIN32 : BASE_DARWIN)]) {
      const v = envGet(k)
      if (v !== undefined && v !== '') env[k] = v
    }
    const parts = String(envGet('PATH') || '').split(delim).filter(Boolean)
    // 守护进程由 launchd 或任务计划程序启动时 PATH 很短：补上常见安装目录，成员才找得到 node、npm、gh 等
    for (const d of platform.userBinDirs()) if (!parts.includes(d) && fs.existsSync(d)) parts.push(d)
    const custom = getLarkCliPath()
    const managed = join(chorusHome, 'tools', 'lark-cli', 'node_modules', '.bin', win ? 'lark-cli.cmd' : 'lark-cli')
    const cliDirs = [custom, managed].filter((file) => file && fs.existsSync(file)).map((file) => (win ? win32.dirname(file) : dirname(file)))
    // 自定义 CLI 优先于托管安装；保留既有目录，避免重复。
    env.PATH = [...new Set([...cliDirs, ...parts])].join(delim)
    return env
  }

  /**
   * GitHub 身份的提交署名是绑定校验后写入成员配置的确定性事实；
   * 缺失或非法属于无效配置，直接拒绝构造环境。
   */
  const gitDefaults = (member) => {
    const g = member.github
    if (g.mode === 'app') {
      if (!g.gitName || !g.gitEmail) {
        throw Object.assign(new Error(`成员 ${member.id} 的 GitHub App 提交署名不完整，请重新校验并绑定 GitHub 身份`), { code: 'github_signature_missing' })
      }
      return { name: g.gitName, email: g.gitEmail }
    }
    if (g.mode === 'pat') {
      const name = g.gitName || g.pat?.login
      const email = g.gitEmail
      if (!name || !email) {
        throw Object.assign(new Error(`成员 ${member.id} 的 GitHub PAT 提交署名不完整，请重新校验并绑定 GitHub 身份`), { code: 'github_signature_missing' })
      }
      return { name, email }
    }
    return { name: member.name, email: `${member.id}@${BRAND.command}.local` }
  }

  /** 成员引用的环境；环境不存在时 buildEnv 给 env_not_found（页面引导去环境标签页），describe 只是少列几项 */
  function environmentOf(member, strict) {
    if (!member.environmentId || !getEnvironment) return null
    const env = getEnvironment(member.environmentId)
    if (!env && strict) throw Object.assign(new Error(`成员引用的环境不存在：${member.environmentId}`), { code: 'env_not_found' })
    return env
  }

  /** GH_TOKEN：网络不通时不阻止成员启动（包装脚本与凭证助手会在使用时重试），其余错误向上抛 */
  async function ghToken(member, warnings) {
    try {
      const r = await resolveMemberToken({ member, secrets, cachePath: paths(member.id).tokenCache, api })
      if (r?.cacheWarning) {
        // 缓存是运行时 shim 的唯一令牌来源；写失败要可见，不能当成功静默过去
        warnings.push(r.cacheWarning)
        logger?.warn?.(`成员 ${member.id}：${r.cacheWarning}`)
      }
      return r?.token
    } catch (err) {
      if (err.code === 'github_unreachable' || err.code === 'github_error') {
        warnings.push(`启动时无法取得 GitHub 令牌（${err.message}），使用时会重新尝试`)
        return undefined
      }
      throw err
    }
  }

  /**
   * 环境变量计划：每项带来源与取值函数。buildEnv 逐项取值，describe 只看键与来源。
   * @returns {{key:string, source:string, secret:boolean, get:(ctx:{warnings:string[]})=>Promise<string|undefined>|string|undefined}[]}
   */
  function plan(member, { strict = true } = {}) {
    const p = paths(member.id)
    const out = []
    const add = (key, source, secret, get) => out.push({ key, source, secret, get })
    const lit = (key, source, value) => add(key, source, false, () => value)

    // 沙盒：Windows 的工具多认 APPDATA/LOCALAPPDATA，一并指向沙盒
    lit('HOME', 'sandbox', p.home)
    lit('USERPROFILE', 'sandbox', p.home)
    lit('XDG_CONFIG_HOME', 'sandbox', p.config)
    lit('XDG_DATA_HOME', 'sandbox', p.data)
    lit('XDG_STATE_HOME', 'sandbox', p.state)
    lit('XDG_CACHE_HOME', 'sandbox', p.cache)
    lit('GH_CONFIG_DIR', 'sandbox', p.gh)
    lit('LARKSUITE_CLI_CONFIG_DIR', 'sandbox', p.lark)
    if (win) {
      lit('APPDATA', 'sandbox', join(p.home, 'AppData', 'Roaming'))
      lit('LOCALAPPDATA', 'sandbox', join(p.home, 'AppData', 'Local'))
      const m = /^([A-Za-z]:)(.*)$/.exec(p.home)
      if (m) {
        lit('HOMEDRIVE', 'sandbox', m[1])
        lit('HOMEPATH', 'sandbox', m[2])
      }
    }

    // 飞书：未连接时不注入飞书变量
    if (member.feishu) {
      lit('FEISHU_APP_ID', 'feishu', member.feishu.appId)
      lit('FEISHU_DOMAIN', 'feishu', member.feishu.domain)
      add('FEISHU_APP_SECRET', 'feishu', true, async () => {
        const v = await secrets.get(member.feishu.appSecretRef)
        if (!v) throw secretMissing(member.feishu.appSecretRef)
        return v
      })
    }

    // GitHub 四路：GH_TOKEN / 提交署名 / git 凭证助手 / gh 包装脚本
    const g = member.github
    const sig = gitDefaults(member)
    lit('GIT_AUTHOR_NAME', g.mode === 'off' ? 'sandbox' : 'github', sig.name)
    lit('GIT_COMMITTER_NAME', g.mode === 'off' ? 'sandbox' : 'github', sig.name)
    lit('GIT_AUTHOR_EMAIL', g.mode === 'off' ? 'sandbox' : 'github', sig.email)
    lit('GIT_COMMITTER_EMAIL', g.mode === 'off' ? 'sandbox' : 'github', sig.email)
    if (g.mode !== 'off') {
      add('GH_TOKEN', 'github', true, ({ warnings }) => ghToken(member, warnings))
      // git 凭证助手列表按「系统 → 全局 → 本地 → 环境变量」累积，第一个同时给出用户名和密码的助手生效。
      // 机器级配置里常有 osxkeychain 或 gh 助手，排在环境变量前面，我们的助手永远不会被调用。
      // 所以第一条先用空值清掉 github.com 上累积的助手（空值重置是 git 的既有语义），第二条装真助手。
      // 两条都用 URL 作用域的键：只清 github.com 一个主机，不影响成员访问其他主机时机器上原有的凭证来源。
      lit('GIT_CONFIG_COUNT', 'github', '2')
      lit('GIT_CONFIG_KEY_0', 'github', 'credential.https://github.com.helper')
      lit('GIT_CONFIG_VALUE_0', 'github', '')
      lit('GIT_CONFIG_KEY_1', 'github', 'credential.https://github.com.helper')
      lit('GIT_CONFIG_VALUE_1', 'github', credentialHelperValue({ platformId, nodePath, chorusHome, memberId: member.id, realHome, apiBase: github.apiBase }))
    }

    // 环境（共享变量）与本成员专属变量：密钥现取现注入，同名时成员专属变量覆盖环境的。
    // 顺序体现在 buildEnv 的分层里：环境在前，成员在后
    for (const t of environmentOf(member, strict)?.env || []) {
      add(t.key, 'environment', true, async () => {
        const v = await secrets.get(t.valueRef)
        if (v == null) throw secretMissing(t.valueRef)
        return v
      })
    }
    for (const t of member.env) {
      add(t.key, 'env', true, async () => {
        const v = await secrets.get(t.valueRef)
        if (v == null) throw secretMissing(t.valueRef)
        return v
      })
    }

    // 智能体登录用的环境变量：守护进程环境里存在才透传
    const pt = passthroughFor(passthrough, member.agent?.registryId, platformId)
    for (const k of pt.env) {
      if (envGet(k) !== undefined) add(k, 'passthrough', true, () => envGet(k))
    }
    return out
  }

  /** 写 lark-cli 的成员配置：lark-cli 只认配置文件里的应用密钥，环境变量模式拿不到机器人令牌 */
  async function writeLarkConfig(member) {
    const secret = await secrets.get(member.feishu.appSecretRef)
    if (!secret) throw secretMissing(member.feishu.appSecretRef)
    const dir = paths(member.id).lark
    const file = join(dir, 'config.json')
    const want = JSON.stringify({ strictMode: 'bot', apps: [{ appId: member.feishu.appId, appSecret: secret, brand: member.feishu.domain }] })
    let same = false
    try {
      same = fs.readFileSync(file, 'utf8') === want
    } catch {
      /* 首次写入 */
    }
    if (!same) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, want, { mode: 0o600 })
    }
    try {
      fs.chmodSync(file, 0o600)
    } catch {
      /* Windows 上 chmod 只影响只读位 */
    }
  }

  function installGhShim(member) {
    if (member.github.mode === 'off') return ''
    const p = paths(member.id)
    const realGh = platform.process.which('gh', { env: realEnv })
    return writeGhShim({ binDir: p.bin, realGh, platformId, nodePath, chorusHome, memberId: member.id, realHome, apiBase: github.apiBase })
  }

  const linksFor = (member) => passthroughFor(passthrough, member.agent?.registryId, platformId).links

  async function prepareSandbox(member) {
    const r = prepareSandboxDirs({ home: layout.memberHome(member.id), platformId, realHome, links: linksFor(member), protectedDir: chorusHome, fs })
    if (member.feishu) await writeLarkConfig(member)
    installGhShim(member)
    return r
  }

  async function buildEnv(member) {
    const p = paths(member.id)
    if (!member.github || member.github.mode === 'off') clearMemberTokenCache(p.tokenCache)
    if (!fs.existsSync(p.home)) await prepareSandbox(member)
    const warnings = []
    const redactions = new Set()
    const env = baseEnv()
    const resolved = []
    for (const e of plan(member)) {
      const v = await e.get({ warnings })
      if (v === undefined) continue
      resolved.push({ ...e, value: String(v) })
    }
    // 优先级：基线 < 智能体登录变量 < 环境共享变量 < 成员专属变量 < 身份层控制的变量。
    // 成员专属变量覆盖同名共享变量；两者都不能使用保留变量名（schema 已拦截），
    // 身份层变量最后写入，进一步保证隔离不被覆盖
    for (const tier of ['passthrough', 'environment', 'env', 'identity']) {
      for (const e of resolved) {
        const t = e.source === 'passthrough' ? 'passthrough' : e.source === 'environment' ? 'environment' : e.source === 'env' ? 'env' : 'identity'
        if (t === tier) env[e.key] = e.value
      }
    }
    for (const e of resolved) if (e.secret && e.value.length >= MIN_REDACTION_LENGTH) redactions.add(e.value)
    // 档案里 MCP 的 {{env.KEY}} 只能引用成员专属与环境共享的变量，身份层变量不对档案开放
    const vars = {}
    for (const e of resolved) if (e.source === 'environment') vars[e.key] = e.value
    for (const e of resolved) if (e.source === 'env') vars[e.key] = e.value
    // gh 包装脚本目录前置：gh 的每次调用现取令牌
    if (member.github.mode !== 'off') {
      const shimDir = fs.existsSync(p.bin) ? p.bin : ''
      if (shimDir && fs.readdirSync(shimDir).some((f) => f === 'gh' || f === 'gh.cmd')) env.PATH = `${shimDir}${delim}${env.PATH}`
    }
    return { env, redactions: [...redactions], warnings, vars }
  }

  async function describe(member) {
    const p = paths(member.id)
    const entries = plan(member, { strict: false }).map(({ key, source, secret }) => ({ key, source, secret }))
    const shimExists = member.github.mode !== 'off' && fs.existsSync(join(p.bin, win ? 'gh.cmd' : 'gh'))
    entries.push({ key: 'PATH', source: shimExists ? 'github' : 'sandbox', secret: false })
    const pt = passthroughFor(passthrough, member.agent?.registryId, platformId)
    const links = pt.links.map((l) => {
      let state = 'pending'
      try {
        const st = fs.lstatSync(join(p.home, ...l.path.split('/')))
        state = st.isSymbolicLink() ? 'linked' : 'present'
      } catch {
        state = fs.existsSync(join(realHome, ...l.path.split('/'))) ? 'pending' : 'missing'
      }
      return { path: l.path, kind: l.kind, state }
    })
    return {
      home: p.home,
      env: entries,
      passthrough: links,
      // 白名单里没有这个智能体：它的登录状态在沙盒里不可见，页面据此提示
      passthroughKnown: pt.known,
      github: { mode: member.github.mode, botLogin: member.github.app?.botLogin || member.github.pat?.login || null },
    }
  }

  function teardownSandbox(member) {
    return removeSandboxLinks({ home: layout.memberHome(member.id), links: linksFor(member), fs })
  }

  return { buildEnv, prepareSandbox, describe, teardownSandbox, secrets }
}
