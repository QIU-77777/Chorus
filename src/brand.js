/**
 * 品牌与命令名的唯一出处。其他模块从这里取名字。
 */
export const BRAND = Object.freeze({
  /** 页面与日志里显示的产品名 */
  displayName: 'Chorus',
  /** npm 包名 */
  npmName: '@qiu77777/chorus',
  /** 命令名（package.json 的 bin 键） */
  command: 'chorus',
  /** 环境变量主前缀：CHORUS_HOME / CHORUS_PORT ... */
  envPrefix: 'CHORUS',
  /** 旧环境变量前缀，仅用于兼容已有部署 */
  legacyEnvPrefix: 'OCB',
  /** macOS 新安装默认数据目录名 */
  homeDirName: '.chorus',
  /** macOS 旧数据目录名，新目录不存在时继续使用 */
  legacyHomeDirName: '.ocb',
  /** Windows 新安装默认数据目录名 */
  appDataDirName: 'chorus',
  /** Windows 旧数据目录名，新目录不存在时继续使用 */
  legacyAppDataDirName: 'ocb',
  /** launchd LaunchAgent 标签 */
  launchdLabel: 'ai.qiguang.chorus',
  /** Windows 任务计划程序任务名 */
  windowsTaskName: 'Chorus Daemon',
  /** macOS Keychain 的主 service 名 */
  keychainService: 'chorus',
  /** macOS Keychain 旧 service 名，仅用于读取与清理 */
  legacyKeychainService: 'ocb',
  /** 会话 Cookie 名 */
  cookieName: 'chorus_sid',
  /** 旧 npm 包名与 healthz 名称，仅用于识别旧守护进程 */
  legacyNpmName: 'ocb',
  /** 守护进程默认端口 */
  defaultPort: 18733,
})

/** 带品牌前缀的环境变量名，如 envName('HOME') === 'CHORUS_HOME' */
export function envName(suffix) {
  return `${BRAND.envPrefix}_${suffix}`
}

/** 读取环境变量：优先 CHORUS_*，回退到旧 OCB_*。 */
export function envValue(suffix, env = process.env) {
  return env[envName(suffix)] || env[`${BRAND.legacyEnvPrefix}_${suffix}`]
}
