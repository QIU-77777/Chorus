/**
 * 本机 Claude Code 可执行文件的定位。
 *
 * 为什么需要：`claude-agent-acp` 适配器默认不用用户装好的 Claude Code，而是用
 * `@anthropic-ai/claude-agent-sdk` 自带的那份 CLI —— 它是按平台发布的 optional 依赖，
 * 解包 363 MB。首次探测要现下这个包，页面只能看到「初始化超时」。
 *
 * 适配器自己支持用 `CLAUDE_CODE_EXECUTABLE` 指定 CLI（见适配器 dist/claude-cli.js），
 * 而且要求那个 CLI ≥ 2.1.326（MCP over stdin）、≥ 2.1.328（settings）。用户通过 npm /
 * WinGet / 官方安装器装的 Claude Code 都远高于这个门槛，所以只要找到它并告诉适配器，
 * 就能完全跳过那份 363 MB。
 *
 * 注意：Windows 上 npm 装的 `claude` 是 `.cmd` 批处理（Node 20.12+ 不允许无 shell 执行），
 * 不能直接交给适配器 —— 必须穿透到包里真正的 `bin/claude.exe`。T3 Code 也是这么做的。
 */
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Windows 上不能直接当可执行文件启动的启动器脚本 */
const SHIM_RE = /\.(cmd|bat|ps1)$/i
/** Windows 上可直接交给 CreateProcess 的原生可执行文件 */
const WINDOWS_NATIVE_RE = /\.(exe|com)$/i

/**
 * @param {string} path
 * @param {string} [platformId]
 * @returns {boolean} 是不是一个可以直接交给适配器的原生可执行文件
 */
export function isNativeExecutable(path, platformId = process.platform) {
  if (!path || SHIM_RE.test(path)) return false
  if (platformId === 'win32' && !WINDOWS_NATIVE_RE.test(path)) return false
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 可能的本机 Claude Code 位置。
 *
 * 只列「能直接 spawn」的原生可执行文件，启动器脚本一律排除：
 * - npm 全局安装：`<npm bin 目录>/node_modules/@anthropic-ai/claude-code/bin/claude.exe`
 *   （近几个版本开始随包发布原生二进制；老的只有 cli.js，那种交给适配器也没用）
 * - 官方安装器：Windows 在 `~/.local/bin/claude.exe`，macOS/Linux 在 `~/.local/bin/claude`
 * - PATH 里直接命中的原生二进制（Windows 只接受 .exe/.com）
 *
 * @param {{which:(bin:string)=>string, env?:Record<string,string|undefined>, platformId?:string, homeDir?:string, exists?:(p:string)=>boolean}} o
 * @returns {{path:string, source:string}|null}
 */
export function resolveClaudeCli({ which, env = process.env, platformId = process.platform, homeDir, exists = isNativeExecutable }) {
  const win = platformId === 'win32'
  const exeName = win ? 'claude.exe' : 'claude'
  const pick = (path, source) => {
    if (!path || (win && !WINDOWS_NATIVE_RE.test(path))) return null
    return exists(path) ? { path, source } : null
  }

  // 1. 用户已经显式指定：尊重它，但只接受原生可执行文件
  const named = env.CLAUDE_CODE_EXECUTABLE
  if (named) {
    const hit = pick(named, 'env')
    if (hit) return hit
  }

  // 2. PATH 上直接命中的原生二进制（npm 的 .cmd 会被排除）
  const onPath = which?.('claude') || ''
  if (onPath) {
    const hit = pick(onPath, 'path')
    if (hit) return hit
    // 3. npm 全局：从 bin 目录旁的 node_modules 里找随包发布的原生二进制
    if (win) {
      const npmHit = pick(join(dirname(onPath), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), 'npm')
      if (npmHit) return npmHit
    }
  }

  // 4. 官方安装器的用户级目录
  if (homeDir) {
    const localHit = pick(join(homeDir, '.local', 'bin', exeName), 'local')
    if (localHit) return localHit
  }
  return null
}

/**
 * 适配器启动环境：有本机 CLI 时指向它，并让 npx 装适配器时跳过 SDK 平台包
 * （`npm_config_omit=optional`）。没有本机 CLI 时原样返回 —— 适配器会去下它自带的 CLI，
 * 这条老路仍然可用，只是慢。
 *
 * @param {{which:(bin:string)=>string, env?:Record<string,string|undefined>, platformId?:string, homeDir?:string, exists?:(p:string)=>boolean}} o
 * @returns {Record<string,string>} 要合并进 launch.env 的项
 */
export function claudeLaunchEnv(o) {
  const hit = resolveClaudeCli(o)
  if (!hit) return {}
  return {
    CLAUDE_CODE_EXECUTABLE: hit.path,
    // 没有这一项，npx 仍会把 SDK 的平台包（363 MB）装上，因为它只是 optional 依赖
    npm_config_omit: 'optional',
  }
}
