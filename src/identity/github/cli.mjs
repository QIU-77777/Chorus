#!/usr/bin/env node
/**
 * 成员沙盒里 git 与 gh 调用的令牌入口（独立短命进程）。
 *   cli.mjs token      --home <CHORUS_HOME> --member <id> --real-home <真实 HOME> [--api-base <url>]
 *   cli.mjs credential --home ... --member ... --real-home ... [--api-base <url>] <get|store|erase>
 *
 * App 模式只读取宿主守护进程维护的明文令牌缓存，不在沙盒进程里访问 DPAPI / Keychain 或向 GitHub 换令牌：
 * Windows 沙盒用户与宿主用户不同时，DPAPI 密文只能由宿主用户解开；刷新由守护进程负责。
 * PAT 模式不落明文缓存，直接返回进程环境里的 GH_TOKEN（由宿主启动成员时注入，不会过期）。
 * --real-home / --api-base 保留为旧包装脚本兼容参数，本入口不再使用。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLayout } from '../../layout.js'
import { readCachedMemberToken } from './token.js'

const argv = process.argv.slice(2)
const cmd = argv[0]
const opt = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : ''
}

function loadToken() {
  const home = opt('--home')
  const memberId = opt('--member')
  if (!home || !memberId) throw new Error('缺少 --home 或 --member')
  const layout = createLayout(home)
  let member
  try {
    member = JSON.parse(readFileSync(layout.memberJson(memberId), 'utf8'))
  } catch (err) {
    throw new Error(`无法读取成员配置 ${layout.memberJson(memberId)}：${err.message}`)
  }
  if (!member.github || member.github.mode === 'off') return null
  if (member.github.mode === 'pat') {
    // PAT 不过期，不落盘：由启动成员时注入的 GH_TOKEN 传递；shim 在调用本入口时尚未清空旧值
    const token = String(process.env.GH_TOKEN || '').trim()
    if (!token) throw new Error('PAT 模式需要进程环境中的 GH_TOKEN，但当前为空')
    return { token, expiresAt: null }
  }
  const cachePath = join(layout.memberHome(memberId), '.config', 'chorus', 'github-token.json')
  const cached = readCachedMemberToken({ member, cachePath })
  if (!cached) throw new Error(`没有可用的 GitHub 令牌缓存（${cachePath}）；请确认 Chorus 守护进程正在运行并等待其刷新`)
  return cached
}

async function main() {
  if (cmd === 'token') {
    const r = loadToken()
    if (r) process.stdout.write(r.token + '\n')
    return
  }
  if (cmd === 'credential') {
    const op = argv[argv.length - 1]
    if (op !== 'get') return // store / erase：令牌不落地，无需处理
    const input = readFileSync(0, 'utf8')
    if (!/\bhost=github\.com\b/.test(input)) return // 不是 GitHub，交给其他助手
    const r = loadToken()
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
