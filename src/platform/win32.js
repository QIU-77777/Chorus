/**
 * Windows 实现：DPAPI（PowerShell）、任务计划程序（schtasks）、taskkill、rundll32 打开浏览器。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { BRAND, envValue } from '../brand.js'
import {
  defaultExec,
  parseSecretRef,
  isInternalScope,
  atomicWriteFile,
  findInPath,
  isPidAlive,
  spawnDetachedProcess,
  sleep,
} from './common.js'
import { createLayout } from '../layout.js'

/** 统一的 PowerShell 启动参数：不加载 profile、不交互 */
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']

/**
 * 给 Windows PowerShell 5.1（powershell.exe）准备干净的环境。
 *
 * 从 PowerShell 7（pwsh）启动的进程会继承一份混入 PS7 模块目录的 PSModulePath。
 * 5.1 自动加载 Microsoft.PowerShell.Security 等核心模块时若命中 7 的版本会加载失败，
 * 表现为 ConvertTo-SecureString 等命令「找到但无法加载模块」。这里只保留
 * WindowsPowerShell 自己的模块路径，避免版本串味。
 *
 * @param {NodeJS.ProcessEnv} base
 * @returns {NodeJS.ProcessEnv}
 */
function windowsPowerShellEnv(base) {
  const raw = base.PSModulePath
  if (!raw) return base
  const kept = raw
    .split(';')
    .filter(Boolean)
    // 非 WindowsPowerShell 的 PowerShell 目录都属于 7+，5.1 不能加载
    .filter((p) => !(/[\\/]PowerShell[\\/]/i.test(p) && !/[\\/]WindowsPowerShell[\\/]/i.test(p)))
  // 全被剥掉时兜底到 5.1 的系统模块目录，保证核心 cmdlet 仍可自动加载
  if (kept.length === 0) {
    const root = base.SystemRoot || 'C:\\Windows'
    kept.push(join(root, 'system32', 'WindowsPowerShell', 'v1.0', 'Modules'))
  }
  return { ...base, PSModulePath: kept.join(';') }
}

// 加密：明文从 stdin 读入（不进命令行），输出 DPAPI 密文（当前 Windows 用户可解）。
// 显式指定 UTF-8 输入编码，否则中文等非 ASCII 内容会按系统代码页被解乱（解密端已按 UTF-8 输出）。
const PS_ENCRYPT =
  "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);$p=[Console]::In.ReadToEnd();$s=ConvertTo-SecureString -String $p -AsPlainText -Force;[Console]::Out.Write((ConvertFrom-SecureString -SecureString $s))"
// 解密：密文从 stdin 读入，输出明文。统一 UTF-8 以免中文与私钥被代码页破坏。
const PS_DECRYPT =
  "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$c=[Console]::In.ReadToEnd().Trim();$s=ConvertTo-SecureString -String $c;$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);try{[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b))}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)}"

/**
 * @param {import('./index.js').PlatformOptions} [opts]
 * @returns {import('./index.js').Platform}
 */
export function createWin32Platform(opts = {}) {
  const env = opts.env || process.env
  // powershell.exe 是 5.1，必须用剥离了 PS7 模块路径的环境，见 windowsPowerShellEnv
  const psEnv = windowsPowerShellEnv(env)
  const exec = opts.exec || defaultExec
  const userHome = opts.homeDir || env.USERPROFILE || homedir()
  const taskName = opts.windowsTaskName || BRAND.windowsTaskName
  const psExe = opts.powershell || 'powershell.exe'

  const chorusHome = () => {
    const explicit = envValue('HOME', env)
    if (explicit) return explicit
    const appData = env.APPDATA || join(userHome, 'AppData', 'Roaming')
    return join(appData, BRAND.appDataDirName)
  }

  /** 密文文件位置：成员在成员目录下，内部作用域在 <home>/secrets/<scope>/ */
  const secretFile = (ref) => {
    const { scope, key } = parseSecretRef(ref)
    const layout = createLayout(opts.chorusHome || chorusHome())
    const dir = isInternalScope(scope) ? layout.scopedSecretsDir(scope) : layout.memberSecretsDir(scope)
    return join(dir, `${key}.dpapi`)
  }

  const secrets = {
    async set(ref, value) {
      const file = secretFile(ref)
      const r = await exec(psExe, [...PS_ARGS, '-Command', PS_ENCRYPT], { input: String(value), env: psEnv })
      if (r.code !== 0 || !r.stdout.trim()) throw new Error(`DPAPI 加密失败: ${r.stderr.trim() || `退出码 ${r.code}`}`)
      atomicWriteFile(file, r.stdout.trim() + '\n', { mode: 0o600 })
    },
    async get(ref) {
      const file = secretFile(ref)
      if (!existsSync(file)) return null
      const cipher = readFileSync(file, 'utf8')
      const r = await exec(psExe, [...PS_ARGS, '-Command', PS_DECRYPT], { input: cipher, env: psEnv })
      if (r.code !== 0) throw new Error(`DPAPI 解密失败（密文只能由加密它的 Windows 用户解开）: ${r.stderr.trim()}`)
      return r.stdout
    },
    async has(ref) {
      return existsSync(secretFile(ref))
    },
    async delete(ref) {
      const file = secretFile(ref)
      if (!existsSync(file)) return false
      unlinkSync(file)
      return true
    },
  }

  function userBinDirs() {
    const appData = env.APPDATA || join(userHome, 'AppData', 'Roaming')
    const local = env.LOCALAPPDATA || join(userHome, 'AppData', 'Local')
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    return [
      join(appData, 'npm'),
      // 一键安装的智能体二进制落在 <数据目录>/bin（见 install.js 的 binDir）：
      // 探测的 which 与成员沙盒的 PATH 都要扫得到，装完即被发现
      join(chorusHome(), 'bin'),
      join(userHome, '.local', 'bin'),
      join(userHome, '.bun', 'bin'),
      join(userHome, '.cargo', 'bin'),
      join(userHome, 'scoop', 'shims'),
      join(local, 'Microsoft', 'WinGet', 'Links'),
      join(local, 'Programs'),
      join(programFiles, 'nodejs'),
    ]
  }

  // npm 全局目录里每个命令行都有三份：无扩展名的 POSIX shim、.cmd、.ps1。
  // Windows 打不开无扩展名的那份（它只是 shell 脚本，不是可执行文件），所以
  // 必须按 PATHEXT 先找可执行的，再用 '' 兜底；顺序反了会让 which 返回
  // ...\npm\opencode 这种路径，spawn 直接 ENOENT。
  const exts = () => [...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean), '']
  /**
   * Windows 上「可执行」只看文件本身，没有 POSIX 权限位。
   * 这里显式传 isFile，而不是用 host 的 process.platform 判断——同一份 win32 实现
   * 也会在 mac/Linux 上被测试跑，跟着 host 走就会把 .cmd 判成不可执行。
   */
  const isWindowsFile = (p) => {
    try {
      return statSync(p).isFile()
    } catch {
      return false
    }
  }

  /**
   * 盘符根目录。Windows 没有统一的根：`dirname('C:\\')` 还是 `C:\\`，目录浏览器的
   * 「上一级」到盘根就没了出口，所以必须单独给出可切换的盘符。
   *
   * 异步 + 逐个超时：断开的网络盘、没有介质的可移动盘会让 stat 挂住很久，
   * 同步调用会把守护进程的事件循环一起拖死。这里用 fs/promises（走线程池），
   * 每个盘最多等 timeoutMs，没答的当不存在；调用方另有缓存，不必每次请求都探。
   *
   * @param {{isDir?:(p:string)=>boolean|Promise<boolean>, timeoutMs?:number}} [o] 测试注入
   * @returns {Promise<string[]>}
   */
  const volumes = async ({ isDir = (p) => stat(p).then((s) => s.isDirectory(), () => false), timeoutMs = 500 } = {}) => {
    const roots = []
    for (let c = 65; c <= 90; c++) roots.push(`${String.fromCharCode(c)}:\\`)
    const checked = await Promise.all(
      roots.map(async (root) => {
        let timer
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs)
          timer.unref?.()
        })
        try {
          const ok = await Promise.race([Promise.resolve(isDir(root)).catch(() => false), timeout])
          return ok ? root : null
        } finally {
          clearTimeout(timer)
        }
      }),
    )
    return checked.filter(Boolean)
  }

  function quoteWindowsArg(value) {
    const text = String(value)
    return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  }

  const processApi = {
    // Windows 没有进程组信号；detached 让子进程脱离控制台，终止时用 taskkill /T 带上子树
    spawnDetached: (command, args, o) => spawnDetachedProcess(command, args, o),
    /**
     * 重启助手不能是当前进程的子进程，否则 taskkill /T 会把它一起杀掉。
     * 通过 WMI Win32_Process.Create 启动，进程树挂在 WMI 提供程序下。
     */
    async spawnRestartHelper(command, args) {
      const commandLine = [command, ...args].map(quoteWindowsArg).join(' ')
      const literal = commandLine.replace(/'/g, "''")
      const script = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${literal}'}; if ($r.ReturnValue -ne 0) { exit $r.ReturnValue }; [Console]::Out.Write($r.ProcessId)`
      const r = await exec(psExe, [...PS_ARGS, '-Command', script], { env: psEnv })
      const pid = Number(r.stdout.trim())
      if (r.code !== 0 || !Number.isInteger(pid) || pid <= 0) throw new Error(`启动重启助手失败: ${r.stderr.trim() || r.stdout.trim() || `退出码 ${r.code}`}`)
      return { pid }
    },
    isAlive: isPidAlive,
    async terminate(pid, { graceMs = 3000 } = {}) {
      if (!isPidAlive(pid)) return true
      // 不带 /F：先请求正常结束（对无窗口进程通常无效，所以超时后强杀）
      await exec('taskkill', ['/PID', String(pid), '/T'])
      const deadline = Date.now() + graceMs
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true
        await sleep(100)
      }
      await exec('taskkill', ['/PID', String(pid), '/T', '/F'])
      await sleep(200)
      return !isPidAlive(pid)
    },
    which: (bin, o = {}) => findInPath(bin, { env: o.env || env, extraDirs: userBinDirs(), exts: exts(), isFile: isWindowsFile }),
  }

  /**
   * 计划任务：用 PowerShell 的 Register-ScheduledTask 注册，而不是 schtasks /Create /SC ONLOGON。
   * 后者不指定用户时是「任意用户登录」触发器，普通用户没有管理员权限会得到「拒绝访问」；
   * 触发器与主体限定为当前用户、RunLevel Limited 后无需提权。
   * 动作是隐藏窗口的 PowerShell 调 `chorus start --no-open`（start 本身幂等）。
   * 守护进程是该任务拉起的子进程，任务在它存活期间一直处于「正在运行」，
   * 所以 ExecutionTimeLimit 必须设为 0（不限时），否则默认 72 小时后任务计划程序会连带结束守护进程。
   */
  function plan({ nodePath, scriptPath, home }) {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`
    const inner = `& ${q(nodePath)} ${q(scriptPath)} start --no-open --home ${q(home)}`
    const actionArgs = `-NoProfile -WindowStyle Hidden -Command "${inner.replace(/"/g, '\\"')}"`
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
      `$action = New-ScheduledTaskAction -Execute ${q(psExe)} -Argument ${q(actionArgs)}`,
      '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me',
      '$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
      '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0)',
      `Register-ScheduledTask -TaskName ${q(taskName)} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`,
    ].join('\n')
    // -EncodedCommand（UTF-16LE base64）避开命令行层的引号转义；script 字段给 dry-run 展示用
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    return {
      kind: 'schtasks',
      taskName,
      files: [],
      script,
      installCommands: [{ cmd: psExe, args: [...PS_ARGS, '-EncodedCommand', encoded] }],
      uninstallCommands: [{ cmd: 'schtasks', args: ['/Delete', '/TN', taskName, '/F'], ignoreFailure: true }],
      removeFiles: [],
    }
  }

  const autostart = {
    plan,
    async install(o, { dryRun = false } = {}) {
      const p = plan(o)
      if (dryRun) return { dryRun: true, ...p }
      for (const c of p.installCommands) {
        const r = await exec(c.cmd, c.args, c.cmd === psExe ? { env: psEnv } : {})
        if (r.code !== 0 && !c.ignoreFailure) throw new Error(`任务计划程序注册失败: ${r.stderr.trim() || r.stdout.trim() || `退出码 ${r.code}`}`)
      }
      return { dryRun: false, ...p }
    },
    async uninstall({ dryRun = false } = {}) {
      const p = plan({ nodePath: '', scriptPath: '', home: '' })
      if (dryRun) return { dryRun: true, commands: p.uninstallCommands, removeFiles: [] }
      for (const c of p.uninstallCommands) await exec(c.cmd, c.args)
      return { dryRun: false, commands: p.uninstallCommands, removeFiles: [] }
    },
    async status() {
      const r = await exec('schtasks', ['/Query', '/TN', taskName])
      const installed = r.code === 0
      return { installed, loaded: installed, path: taskName }
    },
  }

  return {
    id: 'win32',
    homeDir: userHome,
    chorusHome,
    userBinDirs,
    // 注入 opts.volumes / opts.isDir 便于测试固定结果；否则异步探测真实盘符
    volumes: () => (Array.isArray(opts.volumes) ? Promise.resolve([...opts.volumes]) : volumes({ isDir: opts.isDir, timeoutMs: opts.volumeTimeoutMs })),
    secrets,
    process: processApi,
    autostart,
    // rundll32 不经过 cmd 解析，URL 里的 & 不会被截断
    openBrowserCommand: (url) => ({ cmd: 'rundll32', args: ['url.dll,FileProtocolHandler', url] }),
    async openBrowser(url) {
      const r = await exec('rundll32', ['url.dll,FileProtocolHandler', url])
      if (r.code !== 0) throw new Error(`打开浏览器失败: ${r.stderr.trim()}`)
    },
  }
}

// 供测试读取：避免重复定义 PowerShell 脚本
export const POWERSHELL_SCRIPTS = Object.freeze({ encrypt: PS_ENCRYPT, decrypt: PS_DECRYPT })
