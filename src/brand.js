/**
 * 品牌与命令名的唯一出处。更名时只改这个文件（与 package.json 的 name / bin，
 * 后者由 test/product/brand.test.mjs 校验与这里一致）。
 *
 * 其他模块一律从这里取名字，不在代码里写死 "ocb"、"OCB"、".ocb"。
 */
export const BRAND = Object.freeze({
  /** 页面与日志里显示的产品名 */
  displayName: 'OCB',
  /** npm 包名 */
  npmName: 'ocb',
  /** 命令名（package.json 的 bin 键） */
  command: 'ocb',
  /** 环境变量前缀：OCB_HOME / OCB_PORT ... */
  envPrefix: 'OCB',
  /** macOS 默认数据目录名（位于用户主目录下） */
  homeDirName: '.ocb',
  /** Windows 默认数据目录名（位于 %APPDATA% 下） */
  appDataDirName: 'ocb',
  /** launchd LaunchAgent 标签。刻意不用旧桥接的 ai.qiguang.ocbridge.* 前缀，避免与旧服务冲突 */
  launchdLabel: 'ai.ocb.daemon',
  /** Windows 任务计划程序任务名 */
  windowsTaskName: 'OCB Daemon',
  /** macOS Keychain 的 service 名 */
  keychainService: 'ocb',
  /** 会话 Cookie 名 */
  cookieName: 'ocb_sid',
  /** 守护进程默认端口 */
  defaultPort: 18733,
})

/** 带品牌前缀的环境变量名，如 envName('HOME') === 'OCB_HOME' */
export function envName(suffix) {
  return `${BRAND.envPrefix}_${suffix}`
}
