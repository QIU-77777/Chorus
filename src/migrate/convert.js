/**
 * 旧配置 → 新成员的转换（纯计算，只读文件，不写任何东西）。
 * 产出：成员载荷（密钥以引用出现）、待写入密钥表、警告与需要用户补充的项。
 * 预览与导入共用同一个函数，所以预览看到的就是导入会创建的内容。
 */
import { homedir } from 'node:os'
import { isReservedEnvKey } from '../daemon/member-schema.js'
import { makeSecretRef } from '../platform/common.js'
import { BACKEND_MAP, bindingsOf, countBindings, mapBackend, pickCwd } from './legacy.js'
import { DEFAULT_INSTANCE, SECRET_MARK, expandPath, isDir, isObj, readTextSafe, str } from './common.js'

const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/

/** 旧行为参数的默认值：只有与默认值不同的项才需要提醒用户 */
const BEHAVIOR_DEFAULTS = {
  streamIntervalMs: 1800, showReasoning: false, showTools: false, maxBodyChars: 6000,
  idleTimeoutMs: 300000, toolIdleTimeoutMs: 1800000, maxParallel: 2,
  topicContext: true, topicContextMessages: 20, topicContextChars: 2500, promptLayout: 'xml',
}

/** 从署名邮箱推出 GitHub 账号名：`12345+name[bot]@users.noreply.github.com` → `name[bot]` */
function loginFromEmail(email) {
  const m = /^(?:\d+\+)?(.+)@users\.noreply\.github\.com$/.exec(email || '')
  return m ? m[1] : null
}

function toolAccountName(envKey, taken) {
  const base = envKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'tool'
  let name = base
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`
  taken.add(name)
  return name
}

/**
 * @param {object} o
 * @param {string} o.name 旧实例名
 * @param {string} o.configDir
 * @param {object} o.config 旧 config.json
 * @param {object|null} o.state 旧 state.json
 * @param {string} o.memberId 预期的成员 id（密钥引用的作用域）
 * @param {string} [o.homeDir]
 * @param {(registryId:string)=>boolean} [o.knownAgent]
 * @param {(p:string)=>boolean} [o.exists] 目录是否存在（测试可注入）
 * @param {(p:string)=>string|null} [o.readText] 读私钥文件
 */
export function planMember({ name, configDir, config, state, memberId, homeDir = homedir(), knownAgent, exists = isDir, readText = readTextSafe }) {
  const warnings = []
  const needsInput = []
  const secrets = []
  const ref = (key, value) => {
    const r = makeSecretRef(memberId, key)
    secrets.push({ ref: r, value })
    return r
  }

  const f = isObj(config.feishu) ? config.feishu : {}
  const appId = str(f.appId)
  const appSecret = str(f.appSecret)
  if (!appId || !appSecret) {
    return { importable: false, reason: 'no_feishu_credentials', message: '旧配置里没有完整的飞书 appId 与 appSecret，无法导入' }
  }
  const domainRaw = str(f.domain).toLowerCase()
  const domain = domainRaw.includes('larksuite') || domainRaw === 'lark' ? 'lark' : 'feishu'

  const names = isObj(f.names) ? f.names : {}
  const botOpenId = str(f.botOpenId) || null
  const botName = (botOpenId && str(names[botOpenId])) || null

  // 旧桥接用 allowlist 管「谁能派活」、listen 管白名单没命中时找谁兜底。
  // 新版拆成 access（用户）与 bots（机器人）：旧版白名单为空等于对所有人开放，
  // 对应到「群内所有人」这一档；机器人由独立开关控制，不再参与这份名单
  const strList = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : [])
  const allowlist = strList(f.allowlist)
  const access = allowlist.length
    ? { mode: 'custom', allowFrom: [...new Set(allowlist)] }
    : { mode: 'chat', allowFrom: [] }
  // 智体之间默认同群互通：旧版没有这个概念，导入后保持与旧版接近的松散可达性，
  // 并把旧 listen 名单里认得出来的 app_id 一并收进名单档（多数情况为空）
  // 导入的旧实例一律按默认互通进来：旧版没有这个概念，收紧会让人以为导入坏了
  const bots = { enabled: true, blockedAppIds: [] }
  if (!allowlist.length) warnings.push('旧配置的白名单为空（对所有人开放），导入后按「群内所有人」处理，可在成员详情里收窄')
  if (allowlist.some((x) => !x.startsWith('ou_'))) warnings.push('白名单里有不是 open_id 的条目（如 user_id），可能无法匹配，请在成员详情里重新选择人员')
  if (f.requireMention === false) warnings.push('旧配置允许群里不 @ 机器人也响应，新版群聊需要 @ 机器人')

  // 智能体
  const be = mapBackend(config, { knownAgent })
  const cwdPicked = pickCwd(config, state, exists)
  const cwd = cwdPicked || homeDir
  let registryId = be.registryId
  if (!registryId) {
    registryId = BACKEND_MAP.unmappedRegistryId
    needsInput.push({ field: 'agent.registryId', message: '需要重新选择本地智能体' })
    warnings.push(be.runtime ? `旧配置使用的 ${be.runtime} 没有对应的本地智能体，需要重新选择` : '旧配置使用的执行方式没有对应的本地智能体，需要重新选择')
  }
  if (!cwdPicked) {
    needsInput.push({ field: 'agent.cwd', message: '需要重新选择工作目录' })
    warnings.push('旧配置的工作目录已不存在，已暂用用户主目录，请重新选择工作目录')
  }

  // GitHub
  const g = isObj(config.github) ? config.github : {}
  const gitName = str(g.gitName) || null
  const gitEmail = str(g.gitEmail) || null
  let github = { mode: 'off', gitName, gitEmail, app: null, pat: null }
  const gmode = str(g.mode) || 'off'
  if (gmode === 'app') {
    const keyPath = expandPath(g.privateKeyPath, { homeDir, base: configDir })
    const key = keyPath ? readText(keyPath) : null
    if (!str(g.appId) || !str(g.installationId) || !key || !key.trim()) {
      warnings.push('GitHub App 的信息不完整或私钥文件读取失败，GitHub 身份未导入，请在成员详情里重新配置')
      needsInput.push({ field: 'github', message: '需要重新配置 GitHub 身份' })
    } else {
      github = {
        mode: 'app', gitName, gitEmail, pat: null,
        app: {
          appId: str(g.appId), slug: null, botLogin: loginFromEmail(gitEmail), installationId: str(g.installationId),
          privateKeyRef: ref('github.privateKey', key), clientSecretRef: null, webhookSecretRef: null,
        },
      }
    }
  } else if (gmode === 'pat') {
    if (!str(g.token)) {
      warnings.push('GitHub 个人访问令牌为空，GitHub 身份未导入')
      needsInput.push({ field: 'github', message: '需要重新配置 GitHub 身份' })
    } else {
      github = { mode: 'pat', gitName, gitEmail, app: null, pat: { tokenRef: ref('github.pat', str(g.token)), login: loginFromEmail(gitEmail) } }
    }
  } else if (gmode !== 'off') {
    warnings.push(`GitHub 模式 ${gmode} 无法识别，GitHub 身份未导入`)
  }

  // 旧智能体运行环境里的自定义变量（常见是 API 密钥）→ 工具账号
  const toolAccounts = []
  const taken = new Set()
  const envMap = isObj(config.backend?.oar?.env) ? config.backend.oar.env : {}
  for (const [k, v] of Object.entries(envMap)) {
    const value = typeof v === 'string' ? v : String(v ?? '')
    if (!ENV_KEY_RE.test(k) || isReservedEnvKey(k) || !value) {
      warnings.push(`旧配置的环境变量 ${k} 无法导入为工具账号，已跳过`)
      continue
    }
    const tn = toolAccountName(k, taken)
    toolAccounts.push({ name: tn, envKey: k, valueRef: ref(`tool.${tn}`, value) })
  }

  // 新版不再支持的行为参数：只在用户改过默认值时提醒
  const behavior = isObj(config.behavior) ? config.behavior : {}
  const changed = Object.keys(BEHAVIOR_DEFAULTS).filter((k) => k in behavior && behavior[k] !== BEHAVIOR_DEFAULTS[k])
  if (changed.length) warnings.push(`旧配置里改过的行为参数不会导入：${changed.join('、')}`)

  const displayName = botName || (name === DEFAULT_INSTANCE ? '默认成员' : name)
  const member = {
    id: memberId,
    name: displayName.slice(0, 40),
    enabled: true,
    agent: { registryId, model: null, cwd, extraArgs: [] },
    feishu: {
      appId, domain,
      appSecretRef: ref('feishu.appSecret', appSecret),
      botOpenId, botName, ownerOpenId: null, access, bots,
    },
    github,
    toolAccounts,
  }
  return {
    importable: true,
    member,
    secrets,
    warnings,
    needsInput,
    sessions: countBindings(state),
    legacy: { backend: be.label, names: Object.keys(names).length ? names : undefined, behaviorChanged: changed.length ? changed : undefined },
    bindingCount: bindingsOf(state).length,
  }
}

/** 预览用的成员载荷：所有密钥引用换成「将导入」标记，不含明文也不含真实引用 */
export function toPreviewMember(member) {
  const out = structuredClone(member)
  out.feishu.appSecretRef = SECRET_MARK
  if (out.github.app) out.github.app.privateKeyRef = SECRET_MARK
  if (out.github.pat) out.github.pat.tokenRef = SECRET_MARK
  for (const t of out.toolAccounts) t.valueRef = SECRET_MARK
  return out
}
