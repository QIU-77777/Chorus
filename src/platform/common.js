/**
 * Platform 各实现共用的小工具。只放与操作系统无关的逻辑；
 * 凡是命令行参数、路径分隔符、系统命令不同的地方留在各平台文件里。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, renameSync, openSync, closeSync, statSync, chmodSync } from 'node:fs'
import { dirname, join, delimiter } from 'node:path'
import { randomBytes } from 'node:crypto'
import { MEMBER_ID_RE, SECRET_KEY_RE } from '../layout.js'

/**
 * @typedef {{code:number, stdout:string, stderr:string, error?:Error}} ExecResult
 * @typedef {(file:string, args:string[], opts?:{input?:string, env?:Record<string,string>, cwd?:string, timeoutMs?:number}) => Promise<ExecResult>} Exec
 */

/**
 * Windows 上 .cmd / .bat 不是可执行文件，CreateProcess 打不开，必须交给 shell 解释，
 * 参数自行加引号（路径里常有空格）。npm 全局安装的命令行都是 .cmd（例如 npx.cmd）。
 * @param {string} command
 * @param {string[]} args
 * @param {{platformId?:string}} [o]
 * @returns {{command:string, args:string[], shell:boolean}}
 */
export function spawnSpec(command, args, { platformId = process.platform } = {}) {
  if (platformId === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const q = (s) => (/[\s"]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s))
    return { command: q(command), args: args.map(q), shell: true }
  }
  return { command, args, shell: false }
}

/**
 * 默认命令执行器：不经过 shell，不因非零退出码 reject（调用方按 code 判断）。
 * input 通过 stdin 写入——密钥只走 stdin，避免出现在进程列表里。
 * Windows 的 .cmd / .bat 需要 shell，交给 spawnSpec 处理。
 * @type {Exec}
 */
export function defaultExec(file, args, { input, env, cwd, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      const spec = spawnSpec(file, args)
      child = spawn(spec.command, spec.args, {
        env: env || process.env,
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: spec.shell,
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error.message), error })
      return
    }
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ code: -2, stdout, stderr: stderr || `超时（${timeoutMs}ms）` })
    }, timeoutMs)
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (error) => finish({ code: -1, stdout, stderr: String(error.message), error }))
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr }))
    // 子进程可能不读 stdin 就退出，写入端的 EPIPE 不能变成未捕获异常
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

// ---------- 密钥引用 ----------
// 引用形如 secret://<scope>/<key>。scope 是成员 id，或以下划线开头的内部作用域
// （_global；向导进行中暂存的 _flow-<flowId>）。引用本身不是机密，可以写进 member.json。

const SCOPE_RE = /^(?:[a-z0-9][a-z0-9-]{0,31}|_[a-z0-9-]{1,48})$/

export function makeSecretRef(scope, key) {
  if (!SCOPE_RE.test(scope)) throw new Error(`非法的密钥作用域: ${scope}`)
  if (!SECRET_KEY_RE.test(key)) throw new Error(`非法的密钥名: ${key}`)
  return `secret://${scope}/${key}`
}

/** @returns {{scope:string, key:string}} */
export function parseSecretRef(ref) {
  const m = /^secret:\/\/([^/]+)\/([^/]+)$/.exec(String(ref || ''))
  if (!m || !SCOPE_RE.test(m[1]) || !SECRET_KEY_RE.test(m[2])) throw new Error(`非法的密钥引用: ${ref}`)
  return { scope: m[1], key: m[2] }
}

export function isSecretRef(v) {
  try {
    parseSecretRef(v)
    return true
  } catch {
    return false
  }
}

/** 作用域是否为内部作用域（非成员） */
export const isInternalScope = (scope) => scope.startsWith('_')
export const isMemberId = (id) => MEMBER_ID_RE.test(id)

// ---------- 文件 ----------

/** 先写临时文件再改名：断电或崩溃时不会留下半截 JSON */
export function atomicWriteFile(path, data, { mode = 0o600 } = {}) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, data, { mode })
  try {
    chmodSync(tmp, mode)
  } catch {
    /* Windows 上 chmod 只影响只读位，忽略 */
  }
  renameSync(tmp, path)
}

export function atomicWriteJson(path, obj, opts) {
  atomicWriteFile(path, JSON.stringify(obj, null, 2) + '\n', opts)
}

// ---------- 进程 ----------

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM：进程存在但无权发信号，仍算存活
    return err.code === 'EPERM'
  }
}

/**
 * 在 PATH 与附加目录里找可执行文件。
 * @param {string} bin
 * @param {{env?:Record<string,string|undefined>, extraDirs?:string[], exts?:string[], isFile?:(p:string)=>boolean}} [o]
 * @returns {string} 找不到返回空串
 */
export function findInPath(bin, { env = process.env, extraDirs = [], exts = [''], isFile = defaultIsFile } = {}) {
  const dirs = [...String(env.PATH || env.Path || '').split(delimiter), ...extraDirs].filter(Boolean)
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, bin + ext)
      if (isFile(candidate)) return candidate
    }
  }
  return ''
}

function defaultIsFile(p) {
  try {
    const st = statSync(p)
    return st.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)
  } catch {
    return false
  }
}

/**
 * 启动脱离守护进程的子进程（成员退出、守护进程重启都不应牵连它）。
 * 输出追加到 logFile。返回 pid。
 */
export function spawnDetachedProcess(command, args, { cwd, env, logFile, detached = true } = {}) {
  let fd = 'ignore'
  if (logFile) {
    mkdirSync(dirname(logFile), { recursive: true })
    fd = openSync(logFile, 'a')
  }
  try {
    const child = spawn(command, args, {
      cwd,
      env: env || process.env,
      detached,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    })
    child.on('error', () => {})
    child.unref()
    return { pid: child.pid }
  } finally {
    if (typeof fd === 'number') closeSync(fd)
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** XML 文本转义（plist 用） */
export function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
