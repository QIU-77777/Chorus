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
  /** 环境变量前缀：CHORUS_HOME / CHORUS_PORT ... */
  envPrefix: 'CHORUS',
  /** macOS 默认数据目录名 */
  homeDirName: '.chorus',
  /** Windows 默认数据目录名 */
  appDataDirName: 'chorus',
  /** launchd LaunchAgent 标签 */
  launchdLabel: 'ai.qiguang.chorus',
  /** Windows 任务计划程序任务名 */
  windowsTaskName: 'Chorus Daemon',
  /** macOS Keychain 的 service 名 */
  keychainService: 'chorus',
  /** 会话 Cookie 名 */
  cookieName: 'chorus_sid',
  /** 守护进程默认端口 */
  defaultPort: 18733,
})

/** 带品牌前缀的环境变量名，如 envName('HOME') === 'CHORUS_HOME' */
export function envName(suffix) {
  return `${BRAND.envPrefix}_${suffix}`
}

/** 读取 CHORUS_* 环境变量。 */
export function envValue(suffix, env = process.env) {
  return env[envName(suffix)]
}
