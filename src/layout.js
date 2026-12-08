/**
 * CHORUS_HOME 目录布局的唯一出处。所有模块通过它拿路径，不自己拼字符串，
 * 这样 docs/product/contract.md 的布局表与代码只有一处需要同步。
 */
import { join } from 'node:path'

/** 成员 id：小写字母数字与连字符，首字符为字母数字，最长 32。下划线开头保留给内部作用域 */
export const MEMBER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
/**
 * 环境 id：同成员 id 的字符集，最长 27 个字符。
 * 上限来自密钥作用域：环境变量存在 `env-<id>` 作用域里，而 SCOPE_RE 总量上限 32（见 src/platform/common.js），
 * 27 + 4 刚好落在界限内。
 */
export const ENV_ID_RE = /^[a-z0-9][a-z0-9-]{0,26}$/
/** 环境密钥的作用域前缀。环境 id 不得以它开头，否则作用域会叠成 env-env-x */
export const ENV_SCOPE_PREFIX = 'env-'
export const envScopeOf = (envId) => `${ENV_SCOPE_PREFIX}${envId}`
/** 密钥名：成员内唯一，可含点号，如 feishu.appSecret */
export const SECRET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * @param {string} home CHORUS_HOME 绝对路径
 */
export function createLayout(home) {
  const members = join(home, 'members')
  const environments = join(home, 'environments')
  const memberDir = (id) => join(members, id)
  const environmentDir = (id) => join(environments, id)
  return {
    home,
    daemonJson: join(home, 'daemon.json'),
    /** 用户覆盖的提示词块（内置默认在仓库根的 prompts.json） */
    promptsJson: join(home, 'prompts.json'),
    settingsJson: join(home, 'settings.json'),
    /** 轻量主从委托与回传任务板 */
    delegationsJson: join(home, 'delegations.json'),
    /** 管理页「已读」的待办记录：{version:1, items:{<itemId>:{at,fingerprint}}} */
    inboxAcksJson: join(home, 'inbox-acks.json'),
    logsDir: join(home, 'logs'),
    daemonLog: join(home, 'logs', 'daemon.log'),
    authDir: join(home, 'auth'),
    pendingTokensDir: join(home, 'auth', 'pending'),
    sessionsJson: join(home, 'auth', 'sessions.json'),
    registryDir: join(home, 'registry'),
    registryCache: join(home, 'registry', 'registry.json'),
    probeCache: join(home, 'registry', 'probe.json'),
    importsDir: join(home, 'imports'),
    flowsDir: join(home, 'flows'),
    /** 向导暂存密钥的引用清单，崩溃后启动时据此清扫 */
    flowSecretsJson: join(home, 'flows', 'secrets.json'),
    /** 以下划线开头的作用域（_global、_flow-<id>）在 Windows 上的密文目录 */
    scopedSecretsDir: (scope) => join(home, 'secrets', scope),
    membersDir: members,
    memberDir,
    memberJson: (id) => join(memberDir(id), 'member.json'),
    /** 迁移 v1→v2 前原样保留的旧成员文件，便于手工排查；v2 是唯一读取来源 */
    memberV1Backup: (id) => join(memberDir(id), 'member.v1.json'),
    /** 档案版本（当前内容 + 全部历史版本），见 src/daemon/profiles.js */
    memberProfileJson: (id) => join(memberDir(id), 'profile.json'),
    memberHome: (id) => join(memberDir(id), 'home'),
    memberSessionsDir: (id) => join(memberDir(id), 'sessions'),
    memberStateJson: (id) => join(memberDir(id), 'state.json'),
    memberRoutinesJson: (id) => join(memberDir(id), 'routines.json'),
    /** 这个智体在各个群里的规则（见 src/group-rules.js） */
    memberGroupRules: (id) => join(memberDir(id), 'group-rules.json'),
    memberSecretsDir: (id) => join(memberDir(id), 'secrets'),
    memberLogsDir: (id) => join(memberDir(id), 'logs'),
    memberLog: (id) => join(memberDir(id), 'logs', 'member.log'),
    /** 沙盒内 lark-cli 配置目录（LARKSUITE_CLI_CONFIG_DIR 指向这里） */
    memberLarkCliDir: (id) => join(memberDir(id), 'home', '.config', 'lark-cli'),
    /** 沙盒内 gh 配置目录（GH_CONFIG_DIR） */
    memberGhDir: (id) => join(memberDir(id), 'home', '.config', 'gh'),
    /** gh 包装脚本目录（PATH 前置） */
    memberBinDir: (id) => join(memberDir(id), 'home', '.chorus-bin'),
    /** 运行记录（规格 §9.4）：每次运行一行，按日期分成 <yyyy-mm-dd>.jsonl */
    memberRunsDir: (id) => join(memberDir(id), 'runs'),
    /** 统一执行轨迹：每次运行一个 <runId>.json */
    memberTracesDir: (id) => join(memberDir(id), 'traces'),
    /** 用量汇总（永久保留）：明细删除之前把每一天并进这里 */
    memberUsageJson: (id) => join(memberDir(id), 'usage.json'),
    /** 环境：工作目录与共享变量，可被多个成员共用 */
    environmentsDir: environments,
    environmentDir,
    environmentJson: (id) => join(environmentDir(id), 'environment.json'),
  }
}
