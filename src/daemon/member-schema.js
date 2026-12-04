/**
 * Member 数据模型的校验、默认值与合并补丁。契约见 docs/product/contract.md §3。
 * 只校验结构与引用格式；不访问网络，不读取密钥。
 *
 * v2：工作目录与共享变量移到环境（src/daemon/environments.js），本地智能体、权限策略、
 * MCP 服务器移到档案（src/daemon/profiles.js）。member.json 只剩身份与启停，另加两个引用：
 * environmentId（在哪跑）与 profileVersion（按哪一版档案跑）。
 */
import { MEMBER_ID_RE, ENV_ID_RE, ENV_SCOPE_PREFIX, envScopeOf } from '../layout.js'
import { ApiError } from './api-error.js'
import { isSecretRef, parseSecretRef, isInternalScope } from '../platform/common.js'

export const MEMBER_SCHEMA_VERSION = 2

/** 「还没有选择本地智能体」的占位 registryId：启动时 409 agent_unmapped，提示先选 */
export const UNMAPPED_AGENT = 'unmapped'

/** 由身份层统一控制的环境变量：智体环境变量不得覆盖，否则可绕过沙盒隔离 */
export const RESERVED_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP',
  'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GIT_CONFIG_COUNT',
  'LARKSUITE_CLI_CONFIG_DIR', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_DOMAIN',
])
const RESERVED_ENV_PREFIXES = ['XDG_', 'GIT_AUTHOR_', 'GIT_COMMITTER_', 'GIT_CONFIG_', 'OCB_']

/**
 * 权限策略：本地 agent 经 ACP session/request_permission 申请操作时，桥接如何处理。
 * 每个类别三态：放行（allow）、确认（ask）、拒绝（deny），未出现的类别按放行。
 * 类别直接用 ACP 的 ToolKind 取值，不另起一套中文名，界面上照原样显示。策略存在档案里。
 */
export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']
export const PERMISSION_STATES = ['allow', 'ask', 'deny']

export const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/
const bad = (field, message) => new ApiError(400, 'invalid_member', message, { field })

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v) => (typeof v === 'string' ? v.trim() : '')

export function isReservedEnvKey(key) {
  return RESERVED_ENV_KEYS.has(key) || RESERVED_ENV_PREFIXES.some((p) => key.startsWith(p))
}

/** 从名字生成 id；中文等非 ASCII 名字得不到可用 slug 时用随机后缀 */
export function makeMemberId(name, exists) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const stem = base || 'member'
  if (base && !exists(base) && MEMBER_ID_RE.test(base)) return base
  for (let i = 0; i < 1000; i++) {
    const cand = `${stem}-${Math.random().toString(36).slice(2, 6)}`
    if (!exists(cand)) return cand
  }
  throw new ApiError(500, 'id_exhausted', '无法生成成员 id')
}

function checkRef(field, ref, memberId, { envScope = null } = {}) {
  if (!isSecretRef(ref)) throw bad(field, `${field} 必须是密钥引用（secret://…）`)
  const { scope } = parseSecretRef(ref)
  // 引用只能指向本成员、本成员所引用环境的作用域，或向导暂存区：
  // 否则成员 A 的配置能偷读成员 B 或另一个环境的密钥
  const own = scope === memberId
  const staging = isInternalScope(scope) && scope.startsWith('_flow-')
  const sameEnvironment = envScope !== null && scope === envScope
  if (!own && !staging && !sameEnvironment) throw bad(field, `${field} 引用了其他成员或环境的密钥`)
}

/**
 * 校验并规范化完整的 Member 对象（创建与补丁合并后都走这里）。
 * @param {object} input
 * @param {{id:string, checkCwd?:boolean, now?:string}} o
 * @returns {import('./member-schema.js').Member}
 */
/**
 * 谁能派活给这个成员（只针对用户；机器人由 bots 单独判）。
 *
 * mode 四档，allowFrom 只在 custom 档有意义。旧配置只有 allowFrom 与 visibleToMembers，
 * 换算规则：allowFrom 非空视为「自定义」，否则「仅创建者」。
 *
 * @returns {{mode:'owner'|'custom'|'chat'|'all', allowFrom:string[]}}
 */
export function normalizeAccess(f, ownerOpenId) {
  const raw = f.access ?? null
  if (raw !== null && !isPlainObject(raw)) throw bad('feishu.access', 'feishu.access 必须是对象')
  let mode = raw?.mode
  if (mode === undefined) {
    const legacy = f.allowFrom ?? (ownerOpenId ? [ownerOpenId] : [])
    mode = legacy.length > 1 ? 'custom' : 'owner'
  }
  if (!['owner', 'custom', 'chat', 'all'].includes(mode)) throw bad('feishu.access.mode', "mode 只能是 'owner' | 'custom' | 'chat' | 'all'")
  const allowFrom = raw?.allowFrom ?? f.allowFrom ?? []
  if (!Array.isArray(allowFrom) || allowFrom.some((x) => typeof x !== 'string' || !x)) throw bad('feishu.access.allowFrom', 'allowFrom 必须是 open_id 字符串数组')
  return { mode, allowFrom: mode === 'custom' ? [...new Set(allowFrom)] : [] }
}

/**
 * 其他智体能不能派活给这个智体。
 *
 * 默认同群互通：同一个群里被 @ 到就响应。一个总开关负责全面关闭，一份黑名单
 * 负责按 app_id 挡住具体几个。智体按 app_id 识别——同一台机器上的智体在成员表里
 * 能直接对出来，其他机器上的只能从群消息里认出来，白名单无法事先登记。
 *
 * maxChain 是同一话题里连续由智体触发的轮次上限：两个智体礼貌互谢就能把额度
 * 烧完，人不在场时无人止血。超过上限的那一轮不受理（见 src/handler.js）。
 *
 * @param {object} f  member.feishu
 * @returns {{enabled:boolean, blockedAppIds:string[], maxChain:number}}
 */
export function normalizeBots(f) {
  const raw = f?.bots ?? null
  if (raw !== null && !isPlainObject(raw)) throw bad('feishu.bots', 'feishu.bots 必须是对象')
  const blocked = raw?.blockedAppIds ?? []
  if (!Array.isArray(blocked) || blocked.some((x) => typeof x !== 'string' || !x.startsWith('cli_'))) {
    throw bad('feishu.bots.blockedAppIds', 'blockedAppIds 必须是 cli_ 开头的 app_id 数组')
  }
  const maxChain = raw?.maxChain ?? 5
  if (!Number.isInteger(maxChain) || maxChain < 1 || maxChain > 20) {
    throw bad('feishu.bots.maxChain', 'maxChain 必须是 1 到 20 之间的整数')
  }
  const out = {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : legacyEnabled(raw),
    blockedAppIds: [...new Set(blocked)],
    maxChain,
  }
  return out
}

/** 旧配置该不该互通：只有确实表达过「允许」的才为 true */
function legacyEnabled(raw) {
  if (!raw) return true
  const scope = raw.scope
  if (scope === 'same-chat' || scope === 'same-machine') return true
  if (scope === 'block' || scope === 'listed') return false
  return raw.external === 'allow' || raw.members === 'allow'
}

export function normalizeMember(input, { id, now = new Date().toISOString() } = {}) {
  if (!isPlainObject(input)) throw bad('', '成员必须是 JSON 对象')
  const mid = id || input.id
  if (!MEMBER_ID_RE.test(mid || '')) throw bad('id', 'id 只能包含小写字母、数字和连字符，最长 32 位')

  const name = str(input.name)
  if (!name || name.length > 40) throw bad('name', '名称必填，最长 40 个字符')

  // 环境 id 只校验格式；存在性由 MemberRegistry 查环境存储（schema 不访问磁盘以外的状态）
  const rawEnvironmentId = input.environmentId ?? null
  let environmentId = null
  if (rawEnvironmentId !== null) {
    if (typeof rawEnvironmentId !== 'string' || !ENV_ID_RE.test(rawEnvironmentId)) {
      throw bad('environmentId', '环境 id 只能包含小写字母、数字和连字符，最长 27 位')
    }
    if (rawEnvironmentId.startsWith(ENV_SCOPE_PREFIX)) throw bad('environmentId', `环境 id 不能以 ${ENV_SCOPE_PREFIX} 开头`)
    environmentId = rawEnvironmentId
  }
  // 档案版本：内容在 profile.json 里，member.json 只记当前用哪一版
  const profileVersion = Number.isInteger(input.profileVersion) && input.profileVersion >= 1 ? input.profileVersion : 1

  const f = input.feishu
  if (!isPlainObject(f)) throw bad('feishu', '缺少飞书身份')
  const appId = str(f.appId)
  if (!appId || /\s/.test(appId)) throw bad('feishu.appId', '飞书 appId 必填')
  const domain = f.domain ?? 'feishu'
  if (domain !== 'feishu' && domain !== 'lark') throw bad('feishu.domain', "domain 只能是 'feishu' 或 'lark'")
  checkRef('feishu.appSecretRef', f.appSecretRef, mid)
  const ownerOpenId = str(f.ownerOpenId) || null
  const access = normalizeAccess(f, ownerOpenId)
  const bots = normalizeBots(f)
  const feishu = {
    appId,
    domain,
    appSecretRef: f.appSecretRef,
    botOpenId: str(f.botOpenId) || null,
    botName: str(f.botName) || null,
    ownerOpenId,
    access,
    bots,
  }

  const g = input.github ?? { mode: 'off' }
  if (!isPlainObject(g)) throw bad('github', 'github 必须是对象')
  const mode = g.mode ?? 'off'
  if (!['off', 'app', 'pat'].includes(mode)) throw bad('github.mode', "mode 只能是 'off' | 'app' | 'pat'")
  const github = { mode, gitName: str(g.gitName) || null, gitEmail: str(g.gitEmail) || null, app: null, pat: null }
  if (mode === 'app') {
    const ga = g.app
    if (!isPlainObject(ga) || !str(ga.appId)) throw bad('github.app', 'GitHub App 缺少 appId')
    checkRef('github.app.privateKeyRef', ga.privateKeyRef, mid)
    for (const k of ['clientSecretRef', 'webhookSecretRef']) if (ga[k] != null) checkRef(`github.app.${k}`, ga[k], mid)
    github.app = {
      appId: str(ga.appId),
      slug: str(ga.slug) || null,
      botLogin: str(ga.botLogin) || null,
      installationId: str(ga.installationId) || null,
      privateKeyRef: ga.privateKeyRef,
      clientSecretRef: ga.clientSecretRef ?? null,
      webhookSecretRef: ga.webhookSecretRef ?? null,
    }
  } else if (mode === 'pat') {
    const gp = g.pat
    if (!isPlainObject(gp)) throw bad('github.pat', 'PAT 缺少 tokenRef')
    checkRef('github.pat.tokenRef', gp.tokenRef, mid)
    github.pat = { tokenRef: gp.tokenRef, login: str(gp.login) || null }
  }

  // 旧版的 toolAccounts [{name, envKey, valueRef}] 读入时换成 env [{key, valueRef}]
  const rawEnv = input.env ?? (Array.isArray(input.toolAccounts) ? input.toolAccounts.map((t) => ({ key: t?.envKey, valueRef: t?.valueRef })) : [])
  if (!Array.isArray(rawEnv)) throw bad('env', 'env 必须是数组')
  const envScope = environmentId ? envScopeOf(environmentId) : null
  const seen = new Set()
  const env = rawEnv.map((v, i) => {
    const f2 = `env[${i}]`
    if (!isPlainObject(v)) throw bad(f2, '环境变量必须是对象')
    const key = str(v.key)
    if (!ENV_KEY_RE.test(key)) throw bad(`${f2}.key`, '变量名须为大写字母、数字、下划线，且不以数字开头')
    if (isReservedEnvKey(key)) throw bad(`${f2}.key`, `${key} 由身份层保留，不能使用`)
    if (seen.has(key)) throw bad(`${f2}.key`, `变量名重复：${key}`)
    seen.add(key)
    checkRef(`${f2}.valueRef`, v.valueRef, mid, { envScope })
    return { key, valueRef: v.valueRef }
  })

  return {
    schemaVersion: MEMBER_SCHEMA_VERSION,
    id: mid,
    name,
    createdAt: input.createdAt || now,
    updatedAt: now,
    enabled: input.enabled !== false,
    profileVersion,
    environmentId,
    feishu,
    github,
    env,
  }
}

/** RFC 7386 JSON Merge Patch：对象递归合并，null 删除键，数组与标量整体替换 */
export function mergePatch(target, patch) {
  if (!isPlainObject(patch)) return patch
  const out = isPlainObject(target) ? { ...target } : {}
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k]
    else out[k] = mergePatch(out[k], v)
  }
  return out
}

/** 收集对象里所有 secret:// 引用 */
export function collectSecretRefs(obj, out = new Set()) {
  if (typeof obj === 'string') {
    if (isSecretRef(obj)) out.add(obj)
  } else if (Array.isArray(obj)) obj.forEach((x) => collectSecretRefs(x, out))
  else if (isPlainObject(obj)) Object.values(obj).forEach((x) => collectSecretRefs(x, out))
  return out
}

/**
 * @typedef {object} Member
 * @property {2} schemaVersion
 * @property {string} id
 * @property {string} name
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {boolean} enabled
 * @property {number} profileVersion 当前使用的档案版本，内容见 members/<id>/profile.json
 * @property {string|null} environmentId 环境 id；null 表示没有可用环境（迁移前的残缺数据）
 * @property {{appId:string, domain:'feishu'|'lark', appSecretRef:string, botOpenId:string|null, botName:string|null, ownerOpenId:string|null,
 *   access:{mode:'owner'|'custom'|'chat'|'all', allowFrom:string[]},
 *   bots:{enabled:boolean, blockedAppIds:string[]}}} feishu
 * @property {{mode:'off'|'app'|'pat', gitName:string|null, gitEmail:string|null, app:null|{appId:string, slug:string|null, botLogin:string|null, installationId:string|null, privateKeyRef:string, clientSecretRef:string|null, webhookSecretRef:string|null}, pat:null|{tokenRef:string, login:string|null}}} github
 * @property {{key:string, valueRef:string}[]} env 本成员专属变量，同名时覆盖环境的
 */
