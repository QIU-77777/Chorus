/**
 * Platform：隔离全部操作系统差异（路径、进程、密钥存储、开机自启、打开浏览器）。
 * 其他模块只依赖这里的接口，不直接判断 process.platform。
 *
 * @typedef {import('./common.js').Exec} Exec
 *
 * @typedef {object} PlatformOptions
 * @property {'darwin'|'win32'} [platform]  默认取 process.platform；测试可强制指定
 * @property {Record<string,string|undefined>} [env]  默认 process.env
 * @property {Exec} [exec]  命令执行器；测试注入 mock
 * @property {string} [homeDir]  用户主目录；测试用临时目录
 * @property {string} [chorusHome]  Windows 实现用来定位密文文件的数据目录（默认由 chorusHome() 得出）
 * @property {string} [keychainService]  macOS：Keychain service 名（测试用临时名）
 * @property {string} [launchAgentsDir]  macOS：LaunchAgents 目录（测试用临时目录）
 * @property {number} [uid]  macOS：用户 uid
 *
 * @typedef {object} AutostartPlan
 * @property {'launchd'|'schtasks'} kind
 * @property {{path:string, content:string}[]} files
 * @property {{cmd:string, args:string[], ignoreFailure?:boolean}[]} installCommands
 * @property {{cmd:string, args:string[], ignoreFailure?:boolean}[]} uninstallCommands
 * @property {string[]} removeFiles
 *
 * @typedef {object} Platform
 * @property {'darwin'|'win32'} id
 * @property {string} homeDir  用户主目录
 * @property {() => string} chorusHome  数据目录：CHORUS_HOME > 平台默认
 * @property {() => string[]} userBinDirs  扫描本地 agent 时附加的常见安装目录
 * @property {() => Promise<string[]>} volumes  可切换的盘符根（Windows 是 `C:\\` 这种；macOS 返回空数组，
 *   因为所有卷都挂在 `/` 下面）。异步实现：断开的网络盘不能让守护进程阻塞
 * @property {{
 *   set(ref:string, value:string): Promise<void>,
 *   get(ref:string): Promise<string|null>,
 *   has(ref:string): Promise<boolean>,
 *   delete(ref:string): Promise<boolean>
 * }} secrets  引用格式 secret://<scope>/<key>
 * @property {{
 *   spawnDetached(command:string, args:string[], o?:{cwd?:string, env?:Record<string,string>, logFile?:string}): {pid:number},
 *   spawnRestartHelper(command:string, args:string[], o?:{cwd?:string, env?:Record<string,string>, logFile?:string}): Promise<{pid:number}>,
 *   isAlive(pid:number): boolean,
 *   terminate(pid:number, o?:{graceMs?:number}): Promise<boolean>,
 *   which(bin:string, o?:{env?:Record<string,string|undefined>}): string
 * }} process
 * @property {{
 *   plan(o:{nodePath:string, scriptPath:string, home:string, logFile:string}): AutostartPlan,
 *   install(o:{nodePath:string, scriptPath:string, home:string, logFile:string}, f?:{dryRun?:boolean}): Promise<object>,
 *   uninstall(f?:{dryRun?:boolean}): Promise<object>,
 *   status(): Promise<{installed:boolean, loaded:boolean, path:string}>
 * }} autostart
 * @property {(url:string) => Promise<void>} openBrowser
 * @property {(url:string) => {cmd:string, args:string[]}} openBrowserCommand  只构造命令，测试用
 */
import { createDarwinPlatform } from './darwin.js'
import { createWin32Platform } from './win32.js'

/** @param {PlatformOptions} [opts] @returns {Platform} */
export function createPlatform(opts = {}) {
  const id = opts.platform || process.platform
  if (id === 'darwin') return createDarwinPlatform(opts)
  if (id === 'win32') return createWin32Platform(opts)
  const err = new Error(`不支持的操作系统: ${id}（支持 macOS 与 Windows）`)
  err.code = 'unsupported_platform'
  throw err
}

export { createDarwinPlatform, createWin32Platform }
