/**
 * OCB_HOME 目录布局的唯一出处。所有模块通过它拿路径，不自己拼字符串，
 * 这样 docs/product/contract.md 的布局表与代码只有一处需要同步。
 */
import { join } from 'node:path'

/** 成员 id：小写字母数字与连字符，首字符为字母数字，最长 32。下划线开头保留给内部作用域 */
export const MEMBER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
/** 密钥名：成员内唯一，可含点号，如 feishu.appSecret */
export const SECRET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * @param {string} home OCB_HOME 绝对路径
 */
export function createLayout(home) {
  const members = join(home, 'members')
  const memberDir = (id) => join(members, id)
  return {
    home,
    daemonJson: join(home, 'daemon.json'),
    /** 用户覆盖的提示词块（内置默认在仓库根的 prompts.json） */
    promptsJson: join(home, 'prompts.json'),
    settingsJson: join(home, 'settings.json'),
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
    memberHome: (id) => join(memberDir(id), 'home'),
    memberSessionsDir: (id) => join(memberDir(id), 'sessions'),
    memberStateJson: (id) => join(memberDir(id), 'state.json'),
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
    memberBinDir: (id) => join(memberDir(id), 'home', '.ocb-bin'),
  }
}
