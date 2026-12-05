#!/usr/bin/env node
/**
 * 成员沙盒里 git 与 gh 调用的令牌入口（独立短命进程）。
 *   cli.mjs token      --home <CHORUS_HOME> --member <id> --real-home <真实 HOME> [--api-base <url>]
 *   cli.mjs credential --home ... --member ... --real-home ... [--api-base <url>] <get|store|erase>
 *
 * 为什么要 --real-home：本进程运行在沙盒 HOME 下，macOS 的 security 命令按 HOME 查找登录钥匙串，
 * 找不到成员密钥。读取密钥时把 HOME 还原成真实值，其余环境保持沙盒。
 */
import { readFileSync } from 'node:fs'
import { createLayout } from '../../layout.js'
import { createPlatform } from '../../platform/index.js'
import { defaultExec } from '../../platform/common.js'
import { createGithubApi, GITHUB_API } from './api.js'
import { resolveMemberToken } from './token.js'
import { join } from 'node:path'
import { envValue } from '../../brand.js'

const argv = process.argv.slice(2)
const cmd = argv[0]
const opt = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : ''
}

async function loadToken() {
  const home = opt('--home')
  const memberId = opt('--member')
  const realHome = opt('--real-home')
  if (!home || !memberId) throw new Error('缺少 --home 或 --member')
  const layout = createLayout(home)
  let member
  try {
    member = JSON.parse(readFileSync(layout.memberJson(memberId), 'utf8'))
  } catch (err) {
    throw new Error(`无法读取成员配置 ${layout.memberJson(memberId)}：${err.message}`)
  }
  const platform = createPlatform({
    env: { ...process.env, CHORUS_HOME: home },
    chorusHome: home,
    // 测试钩子：离线测试用临时 service 名读写真实 Keychain，不碰正式条目
    ...(envValue('KEYCHAIN_SERVICE') ? { keychainService: envValue('KEYCHAIN_SERVICE') } : {}),
    ...(realHome ? { homeDir: realHome } : {}),
    exec: (file, args, o = {}) => defaultExec(file, args, { ...o, env: { ...(o.env || process.env), ...(realHome ? { HOME: realHome, USERPROFILE: realHome } : {}) } }),
  })
  const api = createGithubApi({ apiBase: opt('--api-base') || GITHUB_API })
  return resolveMemberToken({ member, secrets: platform.secrets, cachePath: join(layout.memberHome(memberId), '.config', 'chorus', 'github-token.json'), api })
}

async function main() {
  if (cmd === 'token') {
    const r = await loadToken()
    if (r) process.stdout.write(r.token + '\n')
    return
  }
  if (cmd === 'credential') {
    const op = argv[argv.length - 1]
    if (op !== 'get') return // store / erase：令牌不落地，无需处理
    const input = readFileSync(0, 'utf8')
    if (!/\bhost=github\.com\b/.test(input)) return // 不是 GitHub，交给其他助手
    const r = await loadToken()
    if (!r) return
    // GitHub 的令牌认证：用户名固定 x-access-token，密码是令牌
    process.stdout.write(`username=x-access-token\npassword=${r.token}\n\n`)
    return
  }
  throw new Error(`未知子命令：${cmd || '(空)'}`)
}

main().catch((err) => {
  process.stderr.write(`chorus github ${cmd || ''} 失败：${err.message}\n`)
  process.exit(1)
})
