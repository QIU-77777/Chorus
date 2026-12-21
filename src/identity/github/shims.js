/**
 * gh 包装脚本与 git 凭证助手命令行。
 * 路径全部写死在脚本里，脚本自包含：智能体改了 PATH 或工作目录也能工作。
 */
import { writeFileSync, mkdirSync, chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const GITHUB_CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))

/** POSIX 单引号转义 */
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
/** cmd 双引号转义（路径里不会出现双引号，出现则拒绝） */
const cmdq = (s) => {
  if (/["%\r\n]/.test(s)) throw new Error(`路径含有 cmd 脚本不支持的字符：${s}`)
  return `"${s}"`
}
/** git 在 Windows 上也通过 sh 执行 ! 助手，路径用正斜杠更稳 */
const fwd = (p) => String(p).replace(/\\/g, '/')

/**
 * @param {{platformId:'darwin'|'win32', nodePath:string, chorusHome:string, memberId:string, realHome:string, apiBase?:string}} o
 * 令牌子命令的公共参数
 */
function cliArgs({ chorusHome, memberId, realHome, apiBase }) {
  return ['--home', chorusHome, '--member', memberId, '--real-home', realHome, ...(apiBase ? ['--api-base', apiBase] : [])]
}

/** git 凭证助手配置值：以 ! 开头表示执行命令；git 会在末尾追加 get/store/erase */
export function credentialHelperValue(o) {
  const q = (s) => `"${fwd(s)}"`
  return `!${q(o.nodePath)} ${q(GITHUB_CLI)} credential ${cliArgs(o).map(q).join(' ')}`
}

/**
 * 写 gh 包装脚本，返回脚本所在目录；找不到真实 gh 时返回 ''。
 * 每次调用读取宿主守护进程维护的令牌缓存再转交真实 gh；取不到时不设置 GH_TOKEN，让 gh 自己报认证错误。
 */
export function writeGhShim({ binDir, realGh, platformId, nodePath, ...rest }) {
  if (!realGh) return ''
  mkdirSync(binDir, { recursive: true })
  const args = cliArgs({ ...rest })
  let file
  let content
  if (platformId === 'win32') {
    file = join(binDir, 'gh.cmd')
    // cmd 执行 for /f 反引号里的命令时，若命令以引号开头会剥掉首尾引号；
    // 整条命令外再包一层引号，含空格的 node 路径才不会被拆成 D:\Software。
    const command = `${cmdq(nodePath)} ${cmdq(GITHUB_CLI)} token ${args.map(cmdq).join(' ')}`
    content = [
      '@echo off',
      'rem 成员的 gh：每次调用读取最新令牌；读取失败时清掉启动时继承的旧 GH_TOKEN，避免沿用旧身份。',
      'set "CHORUS_GH_TOKEN_NEXT="',
      `for /f "usebackq delims=" %%T in (\`"${command}"\`) do set "CHORUS_GH_TOKEN_NEXT=%%T"`,
      'set "GH_TOKEN="',
      'if defined CHORUS_GH_TOKEN_NEXT set "GH_TOKEN=%CHORUS_GH_TOKEN_NEXT%"',
      'set "CHORUS_GH_TOKEN_NEXT="',
      `${cmdq(realGh)} %*`,
      'exit /b %errorlevel%',
      '',
    ].join('\r\n')
  } else {
    file = join(binDir, 'gh')
    content = [
      '#!/bin/sh',
      '# 成员的 gh：每次调用读取最新令牌；读取失败时清掉启动时继承的旧 GH_TOKEN，避免沿用旧身份。',
      '# 取令牌失败时错误信息写到 stderr，gh 随后会自己报认证错误。',
      `tok="$(${shq(nodePath)} ${shq(GITHUB_CLI)} token ${args.map(shq).join(' ')})"`,
      'if [ -n "$tok" ]; then',
      '  export GH_TOKEN="$tok"',
      'else',
      '  unset GH_TOKEN',
      'fi',
      `exec ${shq(realGh)} "$@"`,
      '',
    ].join('\n')
  }
  // 内容没变就不重写，避免每次启动都改动文件时间
  let same = false
  try {
    same = readFileSync(file, 'utf8') === content
  } catch {
    /* 首次写入 */
  }
  if (!same) writeFileSync(file, content)
  if (platformId !== 'win32') chmodSync(file, 0o755)
  return binDir
}
