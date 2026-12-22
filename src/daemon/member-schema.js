/**
 * Member 数据模型的校验、默认值与合并补丁。契约见 docs/product/contract.md §3。
 * 只校验结构与引用格式；不访问网络，不读取密钥。
 *
 * v3：工作目录与共享变量在环境里，本地智能体、权限策略与 MCP 服务器在当前档案里。
 * member.json 保存身份、头像、启停与环境引用；飞书连接可以为空。
 */
import { MEMBER_ID_RE, ENV_ID_RE, ENV_SCOPE_PREFIX, envScopeOf } from '../layout.js'
import { ApiError } from './api-error.js'
import { isSecretRef, parseSecretRef, isInternalScope } from '../platform/common.js'

export const MEMBER_SCHEMA_VERSION = 3
const AVATAR_PRESET_RE = /^[a-z0-9-]{1,32}$/
const AVATAR_BACKGROUND_RE = /^#[0-9a-fA-F]{6}$/
/** 保留预设：品牌头像，用 brand 字段指向本地智能体注册表 id */
const AVATAR_BRAND_PRESET = 'brand'

function normalizeAvatar(input) {
  if (input === undefined || input === null) return null
  if (!isPlainObject(input)) throw bad('avatar', 'avatar 必须是对象或 null')
  const preset = input.preset
  const background = input.background
  if (typeof preset !== 'string' || !AVATAR_PRESET_RE.test(preset)) throw bad('avatar', '头像预设必须是 1-32 位小写字母、数字和连字符')
  // 品牌头像不存背景色，只记住要显示哪个本地智能体的品牌图标；
  // 旧预设的结构保持 { preset, background } 不变，保证已有数据原样读写。
  if (preset === AVATAR_BRAND_PRESET) {
    const brand = input.brand
    if (typeof brand !== 'string' || !AVATAR_PRESET_RE.test(brand)) {
      throw bad('avatar.brand', '品牌头像必须指定 1-32 位小写字母、数字和连字符的本地智能体 id')
    }
    return { preset, brand }
  }
  if (typeof background !== 'string' || !AVATAR_BACKGROUND_RE.test(background)) throw bad('avatar', '头像背景必须是 # 开头的六位十六进制颜色')
  return { preset, background }
}

/** 「还没有选择本地智能体」的占位 registryId：启动时 409 agent_unmapped，提示先选 */
export const UNMAPPED_AGENT = 'unmapped'

/** 由身份层统一控制的环境变量：智体环境变量不得覆盖，否则可绕过沙盒隔离 */
export const RESERVED_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP',
  'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GIT_CONFIG_COUNT',
  'LARKSUITE_CLI_CONFIG_DIR', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_DOMAIN',
])
const RESERVED_ENV_PREFIXES = ['XDG_', 'GIT_AUTHOR_', 'GIT_COMMITTER_', 'GIT_CONFIG_', 'CHORUS_']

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
 * 群内 Bot mention 始终允许，私聊拒绝；这里只配置连续接力上限。
 *
 * maxChain 是同一话题里连续由 Bot 触发的轮次上限：两个 Bot 礼貌互谢就能把额度
 * 烧完，人不在场时无人止血。超过上限的那一轮不受理（见 src/handler.js）。
 * 取 0 表示不设上限；旧数据中的 enabled、blockedAppIds 等字段静默忽略。
 *
 * @param {object} f  member.feishu
 * @returns {{maxChain:number}}
 */
export function normalizeBots(f) {
  const raw = f?.bots ?? null
  if (raw !== null && !isPlainObject(raw)) throw bad('feishu.bots', 'feishu.bots 必须是对象')
  const maxChain = raw?.maxChain ?? 5
  if (!Number.isInteger(maxChain) || maxChain < 0 || maxChain > 20) {
    throw bad('feishu.bots.maxChain', 'maxChain 必须是 0 到 20 之间的整数，0 表示不设上限')
  }
  return { maxChain }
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
  const avatar = normalizeAvatar(input.avatar)

  const f = input.feishu
  if (f !== null && !isPlainObject(f)) throw bad('feishu', '飞书连接必须是对象或 null')
  let feishu = null
  if (f !== null) {
    const appId = str(f.appId)
    if (!appId || /\s/.test(appId)) throw bad('feishu.appId', '飞书 appId 必填')
    const domain = f.domain ?? 'feishu'
    if (domain !== 'feishu' && domain !== 'lark') throw bad('feishu.domain', "domain 只能是 'feishu' 或 'lark'")
    checkRef('feishu.appSecretRef', f.appSecretRef, mid)
    const ownerOpenId = str(f.ownerOpenId) || null
    const access = normalizeAccess(f, ownerOpenId)
    const bots = normalizeBots(f)
    feishu = {
      appId,
      domain,
      appSecretRef: f.appSecretRef,
      botOpenId: str(f.botOpenId) || null,
      botName: str(f.botName) || null,
      ownerOpenId,
      access,
      bots,
    }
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
    // App 模式必须携带完整的 bot 账号与提交署名，缺项拒绝保存
    if (!str(ga.slug)) throw bad('github.app.slug', 'GitHub App 身份不完整：缺少 slug，请重新校验凭据')
    if (!str(ga.botLogin)) throw bad('github.app.botLogin', 'GitHub App 身份不完整：缺少 botLogin，请重新校验凭据')
    if (!github.gitName) throw bad('github.gitName', 'GitHub App 身份不完整：缺少提交署名名称，请重新校验凭据')
    if (!/^\d+\+[^@\s]+@users\.noreply\.github\.com$/.test(String(github.gitEmail || ''))) {
      throw bad('github.gitEmail', 'GitHub App 身份不完整：提交署名邮箱缺失或无效，请重新校验凭据')
    }
    github.app = {
      appId: str(ga.appId),
      slug: str(ga.slug) || null,
      botLogin: str(ga.botLogin) || null,
      // GitHub API 的 id 是数字，表单与配置统一存字符串；数字也接受，避免校验通过后保存成 null
      installationId: (typeof ga.installationId === 'number' && Number.isFinite(ga.installationId) ? String(ga.installationId) : str(ga.installationId)) || null,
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
    avatar,
    createdAt: input.createdAt || now,
    updatedAt: now,
    enabled: input.enabled !== false,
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
 * @property {3} schemaVersion
 * @property {string} id
 * @property {string} name
 * @property {{preset:string, background:string}|{preset:'brand', brand:string}|null} avatar 头像：内置预设、本地智能体品牌头像，或 null（跟随当前本地智能体）
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {boolean} enabled
 * @property {string|null} environmentId 环境 id；null 表示没有可用环境（迁移前的残缺数据）
 * @property {{appId:string, domain:'feishu'|'lark', appSecretRef:string, botOpenId:string|null, botName:string|null, ownerOpenId:string|null,
 *   access:{mode:'owner'|'custom'|'chat'|'all', allowFrom:string[]},
 *   bots:{maxChain:number}}|null} feishu
 * @property {{mode:'off'|'app'|'pat', gitName:string|null, gitEmail:string|null, app:null|{appId:string, slug:string|null, botLogin:string|null, installationId:string|null, privateKeyRef:string, clientSecretRef:string|null, webhookSecretRef:string|null}, pat:null|{tokenRef:string, login:string|null}}} github
 * @property {{key:string, valueRef:string}[]} env 本成员专属变量，同名时覆盖环境的
 */
