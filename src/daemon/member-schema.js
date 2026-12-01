/**
 * Member 数据模型的校验、默认值与合并补丁。契约见 docs/product/contract.md §3。
 * 只校验结构与引用格式；不访问网络，不读取密钥。
 */
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { MEMBER_ID_RE } from '../layout.js'
import { ApiError } from './api-error.js'
import { isSecretRef, parseSecretRef, isInternalScope } from '../platform/common.js'

export const MEMBER_SCHEMA_VERSION = 1

/** 由身份层统一控制的环境变量：工具账号不得覆盖，否则可绕过沙盒隔离 */
export const RESERVED_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP',
  'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'GIT_CONFIG_COUNT',
  'LARKSUITE_CLI_CONFIG_DIR', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_DOMAIN',
])
const RESERVED_ENV_PREFIXES = ['XDG_', 'GIT_AUTHOR_', 'GIT_COMMITTER_', 'GIT_CONFIG_', 'OCB_']

/**
 * 权限模式：本地 agent 经 ACP session/request_permission 申请操作时，桥接如何处理。
 *   auto（默认）除 askKinds 里勾中的类别外一律自动选「允许一次」，不发卡片
 *   ask  每次操作都发卡片，等人点
 * 界面上反过来给用户选：默认全部放行，只把高风险类别报到人面前。
 * 类别取自 ACP 的 ToolKind；read / search / think 这类没有破坏性，不出现在可勾清单里。
 */
export const PERMISSION_MODES = ['auto', 'ask']
export const ASKABLE_KINDS = ['execute', 'edit', 'delete', 'move', 'fetch', 'other']
/** 默认要人确认的类别：跑命令的影响面不受项目目录约束，其余都能用 git 回滚 */
export const DEFAULT_ASK_KINDS = ['execute']

const TOOL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/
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

function checkRef(field, ref, memberId) {
  if (!isSecretRef(ref)) throw bad(field, `${field} 必须是密钥引用（secret://…）`)
  const { scope } = parseSecretRef(ref)
  // 引用只能指向本成员或向导暂存区，防止成员 A 的配置偷读成员 B 的密钥
  if (scope !== memberId && !(isInternalScope(scope) && scope.startsWith('_flow-')))
    throw bad(field, `${field} 引用了其他成员的密钥`)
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
 * @param {object} f                 member.feishu
 * @param {{patchHasBots?:boolean}} [o] 本次提交是否真的带了 bots，决定 legacyScope 去留
 * @returns {{enabled:boolean, blockedAppIds:string[], legacyScope?:string}}
 */
export function normalizeBots(f, { patchHasBots = false } = {}) {
  const raw = f?.bots ?? null
  if (raw !== null && !isPlainObject(raw)) throw bad('feishu.bots', 'feishu.bots 必须是对象')
  const blocked = raw?.blockedAppIds ?? []
  if (!Array.isArray(blocked) || blocked.some((x) => typeof x !== 'string' || !x.startsWith('cli_'))) {
    throw bad('feishu.bots.blockedAppIds', 'blockedAppIds 必须是 cli_ 开头的 app_id 数组')
  }
  const out = {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : legacyEnabled(raw),
    blockedAppIds: [...new Set(blocked)],
  }
  // 旧值换算成新值后，行为可能变了，要在页面说一次。用户真正动过 bots 就丢掉这个标记
  const legacy = legacyScopeOf(raw) || raw?.legacyScope || null
  if (legacy && !patchHasBots) out.legacyScope = legacy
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

/** 行为与默认值不同的旧档位，需要在页面说明一次 */
function legacyScopeOf(raw) {
  const scope = raw?.scope
  if (scope === 'same-machine' || scope === 'listed') return scope
  if (scope === undefined && raw?.external !== undefined) {
    if (raw.external === 'listed') return 'listed'
    if (raw.external !== 'allow' && raw.members === 'allow') return 'same-machine'
  }
  return null
}

export function normalizeMember(input, { id, checkCwd = true, now = new Date().toISOString(), patchHasBots = false } = {}) {
  if (!isPlainObject(input)) throw bad('', '成员必须是 JSON 对象')
  const mid = id || input.id
  if (!MEMBER_ID_RE.test(mid || '')) throw bad('id', 'id 只能包含小写字母、数字和连字符，最长 32 位')

  const name = str(input.name)
  if (!name || name.length > 40) throw bad('name', '名称必填，最长 40 个字符')

  const a = input.agent
  if (!isPlainObject(a)) throw bad('agent', '缺少本地智能体')
  const registryId = str(a.registryId)
  if (!registryId) throw bad('agent.registryId', '缺少本地智能体类型')
  const cwd = str(a.cwd)
  if (!cwd || !isAbsolute(cwd)) throw bad('agent.cwd', '工作目录必须是绝对路径')
  if (checkCwd) {
    try {
      if (!statSync(cwd).isDirectory()) throw new Error()
    } catch {
      throw bad('agent.cwd', `工作目录不存在：${cwd}`)
    }
  }
  const extraArgs = a.extraArgs ?? []
  if (!Array.isArray(extraArgs) || extraArgs.some((x) => typeof x !== 'string')) throw bad('agent.extraArgs', 'extraArgs 必须是字符串数组')
  const agent = { registryId, model: str(a.model) || null, cwd, extraArgs }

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

  const ta = input.toolAccounts ?? []
  if (!Array.isArray(ta)) throw bad('toolAccounts', 'toolAccounts 必须是数组')
  const seen = new Set()
  const toolAccounts = ta.map((t, i) => {
    const f2 = `toolAccounts[${i}]`
    if (!isPlainObject(t)) throw bad(f2, '工具账号必须是对象')
    const tn = str(t.name)
    if (!TOOL_NAME_RE.test(tn)) throw bad(`${f2}.name`, '工具账号名只能包含小写字母、数字和连字符')
    if (seen.has(tn)) throw bad(`${f2}.name`, `工具账号名重复：${tn}`)
    seen.add(tn)
    const ek = str(t.envKey)
    if (!ENV_KEY_RE.test(ek)) throw bad(`${f2}.envKey`, '环境变量名须为大写字母、数字、下划线')
    if (isReservedEnvKey(ek)) throw bad(`${f2}.envKey`, `${ek} 由身份层保留，不能作为工具账号`)
    checkRef(`${f2}.valueRef`, t.valueRef, mid)
    return { name: tn, envKey: ek, valueRef: t.valueRef }
  })

  const pm = input.permissions ?? {}
  if (!isPlainObject(pm)) throw bad('permissions', 'permissions 必须是对象')
  const pmode = pm.mode ?? 'auto'
  if (!PERMISSION_MODES.includes(pmode)) throw bad('permissions.mode', "mode 只能是 'auto' | 'ask'")
  let kinds
  if (pm.askKinds !== undefined) kinds = pm.askKinds
  else if (pm.autoAllowKinds !== undefined) {
    // 旧模型记的是「自动放行了哪些」，换过来就是「剩下的高风险类别需要确认」；
    // other 跟着旧语义走，旧版一律放行，不在这里凭空收紧
    kinds = ASKABLE_KINDS.filter((k) => k !== 'other' && !pm.autoAllowKinds.includes(k))
  } else kinds = pmode === 'auto' ? DEFAULT_ASK_KINDS : []
  if (!Array.isArray(kinds) || kinds.some((k) => !ASKABLE_KINDS.includes(k))) {
    throw bad('permissions.askKinds', `askKinds 只能包含：${ASKABLE_KINDS.join('、')}`)
  }
  const permissions = { mode: pmode, askKinds: [...new Set(kinds)] }

  const imp = input.importedFrom
  const importedFrom = isPlainObject(imp)
    ? { name: str(imp.name), configDir: str(imp.configDir), at: str(imp.at) || now }
    : null

  return {
    schemaVersion: MEMBER_SCHEMA_VERSION,
    id: mid,
    name,
    createdAt: input.createdAt || now,
    updatedAt: now,
    enabled: input.enabled !== false,
    agent,
    feishu,
    github,
    toolAccounts,
    permissions,
    importedFrom,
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
 * @property {1} schemaVersion
 * @property {string} id
 * @property {string} name
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {boolean} enabled
 * @property {{registryId:string, model:string|null, cwd:string, extraArgs:string[]}} agent
 * @property {{appId:string, domain:'feishu'|'lark', appSecretRef:string, botOpenId:string|null, botName:string|null, ownerOpenId:string|null,
 *   access:{mode:'owner'|'custom'|'chat'|'all', allowFrom:string[]},
 *   bots:{scope:'same-chat'|'same-machine'|'listed'|'block', allowAppIds:string[]}}} feishu
 * @property {{mode:'off'|'app'|'pat', gitName:string|null, gitEmail:string|null, app:null|{appId:string, slug:string|null, botLogin:string|null, installationId:string|null, privateKeyRef:string, clientSecretRef:string|null, webhookSecretRef:string|null}, pat:null|{tokenRef:string, login:string|null}}} github
 * @property {{name:string, envKey:string, valueRef:string}[]} toolAccounts
 * @property {{mode:'auto'|'ask', askKinds:string[]}} permissions
 * @property {null|{name:string, configDir:string, at:string}} importedFrom
 */
