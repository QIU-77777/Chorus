/**
 * macOS 实现：Keychain（security 命令）、launchd LaunchAgent、open。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { BRAND, envValue } from '../brand.js'
import {
  defaultExec,
  parseSecretRef,
  atomicWriteFile,
  findInPath,
  isPidAlive,
  spawnDetachedProcess,
  sleep,
  xmlEscape,
} from './common.js'

/** @typedef {import('./index.js').Platform} Platform */

/**
 * @param {import('./index.js').PlatformOptions} [opts]
 * @returns {Platform}
 */
export function createDarwinPlatform(opts = {}) {
  const env = opts.env || process.env
  const exec = opts.exec || defaultExec
  const userHome = opts.homeDir || homedir()
  const keychainService = opts.keychainService || BRAND.keychainService
  const legacyKeychainService = opts.keychainService ? null : BRAND.legacyKeychainService
  const launchAgentsDir = opts.launchAgentsDir || join(userHome, 'Library', 'LaunchAgents')
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501)
  const label = opts.launchdLabel || BRAND.launchdLabel
  const plistPath = join(launchAgentsDir, `${label}.plist`)

  const chorusHome = () => {
    const explicit = envValue('HOME', env)
    if (explicit) return explicit
    const current = join(userHome, BRAND.homeDirName)
    const legacy = join(userHome, BRAND.legacyHomeDirName)
    return !existsSync(current) && existsSync(legacy) ? legacy : current
  }

  // 值统一 base64 后存入：多行私钥（GitHub App 的 PEM）与引号、反斜杠都不会破坏 security -i 的行语法
  const encode = (v) => Buffer.from(String(v), 'utf8').toString('base64')
  const decode = (v) => Buffer.from(v.trim(), 'base64').toString('utf8')
  const account = (ref) => {
    const { scope, key } = parseSecretRef(ref)
    return `${scope}/${key}`
  }

  const secrets = {
    async set(ref, value) {
      const acct = account(ref)
      // 走 security -i 的 stdin：密钥不出现在 ps 看得到的命令行参数里
      const line = `add-generic-password -U -s "${keychainService}" -a "${acct}" -w "${encode(value)}"\n`
      const r = await exec('/usr/bin/security', ['-i'], { input: line })
      // security -i 对子命令失败也可能返回 0，把 stderr 里的错误当失败
      if (r.code !== 0 || /security:|error/i.test(r.stderr)) {
        throw new Error(`写入 Keychain 失败: ${r.stderr.trim() || `退出码 ${r.code}`}`)
      }
    },
    async get(ref) {
      const read = async (service) => exec('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account(ref), '-w'])
      let r = await read(keychainService)
      if (r.code === 44 && legacyKeychainService) r = await read(legacyKeychainService)
      if (r.code === 44) return null // errSecItemNotFound
      if (r.code !== 0) throw new Error(`读取 Keychain 失败: ${r.stderr.trim() || `退出码 ${r.code}`}`)
      return decode(r.stdout)
    },
    async has(ref) {
      return (await secrets.get(ref)) !== null
    },
    async delete(ref) {
      const services = legacyKeychainService ? [keychainService, legacyKeychainService] : [keychainService]
      let deleted = false
      for (const service of services) {
        const r = await exec('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account(ref)])
        if (r.code === 0) deleted = true
        else if (r.code !== 44) throw new Error(`删除 Keychain 条目失败: ${r.stderr.trim() || `退出码 ${r.code}`}`)
      }
      return deleted
    },
  }

  const processApi = {
    spawnDetached: (command, args, o) => spawnDetachedProcess(command, args, o),
    isAlive: isPidAlive,
    /**
     * 先 SIGTERM 整个进程组（spawnDetached 让子进程成为组长），超时再 SIGKILL。
     * @returns {Promise<boolean>} 进程在返回时已退出
     */
    async terminate(pid, { graceMs = 3000 } = {}) {
      if (!isPidAlive(pid)) return true
      const signal = (sig) => {
        try {
          process.kill(-pid, sig)
        } catch {
          try {
            process.kill(pid, sig)
          } catch {
            /* 已退出 */
          }
        }
      }
      signal('SIGTERM')
      const deadline = Date.now() + graceMs
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true
        await sleep(50)
      }
      signal('SIGKILL')
      await sleep(100)
      return !isPidAlive(pid)
    },
    which: (bin, o = {}) => findInPath(bin, { env: o.env || env, extraDirs: userBinDirs() }),
  }

  function userBinDirs() {
    return [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(userHome, '.local', 'bin'),
      join(userHome, '.npm-global', 'bin'),
      join(userHome, '.bun', 'bin'),
      join(userHome, '.volta', 'bin'),
      join(userHome, '.cargo', 'bin'),
      join(userHome, 'go', 'bin'),
      join(userHome, '.claude', 'local'),
    ]
  }

  /** 生成 plist 与注册命令（不执行） */
  function plan({ nodePath, scriptPath, home, logFile }) {
    const args = [nodePath, scriptPath, 'daemon', '--home', home]
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <!-- 只在异常退出时重启：chorus stop 正常退出后不会被拉起 -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEscape([...userBinDirs(), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'))}</string>
  </dict>
</dict>
</plist>
`
    return {
      kind: 'launchd',
      label,
      files: [{ path: plistPath, content: plist }],
      installCommands: [
        // 先卸载同名旧注册，保证重复安装是幂等的；失败（未注册）可忽略
        { cmd: 'launchctl', args: ['bootout', `gui/${uid}/${label}`], ignoreFailure: true },
        { cmd: 'launchctl', args: ['bootstrap', `gui/${uid}`, plistPath] },
      ],
      uninstallCommands: [{ cmd: 'launchctl', args: ['bootout', `gui/${uid}/${label}`], ignoreFailure: true }],
      removeFiles: [plistPath],
    }
  }

  /**
   * 当前进程是否就是这个 LaunchAgent 拉起的守护进程。launchd 给它管理的作业设置
   * XPC_SERVICE_NAME=<label>。此时对自己执行 bootout 会杀掉正在响应请求的守护进程。
   */
  const managedByLaunchd = () => env.XPC_SERVICE_NAME === label

  const autostart = {
    plan,
    /**
     * @param {{nodePath:string, scriptPath:string, home:string, logFile:string}} o
     * @param {{dryRun?:boolean}} [flags]
     */
    async install(o, { dryRun = false } = {}) {
      const p = plan(o)
      if (dryRun) return { dryRun: true, ...p }
      // launchd 不会替 StandardOutPath 建父目录，目录缺失时作业直接启动失败
      mkdirSync(dirname(o.logFile), { recursive: true })
      mkdirSync(launchAgentsDir, { recursive: true })
      // 幂等：plist 内容未变且已加载就什么都不做。重复开启时 bootout 会杀掉由它拉起的守护进程自身
      const same = existsSync(plistPath) && readFileSync(plistPath, 'utf8') === p.files[0].content
      if (same && (await exec('launchctl', ['print', `gui/${uid}/${label}`])).code === 0) return { dryRun: false, unchanged: true, ...p }
      if (managedByLaunchd()) {
        // 自己就是该作业：只更新 plist，新内容在下次登录时生效
        for (const f of p.files) atomicWriteFile(f.path, f.content, { mode: 0o644 })
        return { dryRun: false, ...p }
      }
      for (const f of p.files) atomicWriteFile(f.path, f.content, { mode: 0o644 })
      for (const c of p.installCommands) {
        let r = await exec(c.cmd, c.args)
        // bootout 之后立刻 bootstrap 偶发 I/O error，稍等一次再试
        if (r.code !== 0 && !c.ignoreFailure && c.args[0] === 'bootstrap') {
          await sleep(800)
          r = await exec(c.cmd, c.args)
        }
        if (r.code !== 0 && !c.ignoreFailure) throw new Error(`launchctl 注册失败: ${r.stderr.trim()}`)
      }
      return { dryRun: false, ...p }
    },
    async uninstall({ dryRun = false } = {}) {
      const p = plan({ nodePath: '', scriptPath: '', home: '', logFile: '' })
      if (dryRun) return { dryRun: true, commands: p.uninstallCommands, removeFiles: p.removeFiles }
      // 自己就是该作业时不能 bootout（会终止当前进程）：删除 plist，作业在本次登录期间继续运行，下次登录起不再启动
      if (!managedByLaunchd()) for (const c of p.uninstallCommands) await exec(c.cmd, c.args)
      for (const f of p.removeFiles) {
        if (existsSync(f)) unlinkSync(f)
      }
      return { dryRun: false, commands: p.uninstallCommands, removeFiles: p.removeFiles }
    },
    async status() {
      const installed = existsSync(plistPath)
      let loaded = false
      if (installed) loaded = (await exec('launchctl', ['print', `gui/${uid}/${label}`])).code === 0
      return { installed, loaded, path: plistPath }
    },
  }

  return {
    id: 'darwin',
    homeDir: userHome,
    chorusHome,
    userBinDirs,
    secrets,
    process: processApi,
    autostart,
    async openBrowser(url) {
      const r = await exec('open', [url])
      if (r.code !== 0) throw new Error(`打开浏览器失败: ${r.stderr.trim()}`)
    },
    openBrowserCommand: (url) => ({ cmd: 'open', args: [url] }),
  }
}
