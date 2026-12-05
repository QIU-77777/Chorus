/**
 * lark-cli 的查找与安装。成员的智能体在沙盒里用它以机器人身份操作飞书，
 * 所以守护进程负责保证机器上有一份可用的 lark-cli。
 *
 * 查找顺序：设置里的 larkCliPath > 守护进程自己装的一份（<CHORUS_HOME>/tools/lark-cli）> PATH。
 * 都没有时用 npm 装进 <CHORUS_HOME>/tools/lark-cli，不动全局目录。
 * 所有子进程调用都带硬超时，避免 lark-cli 的交互式命令挂住守护进程。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { defaultExec } from '../platform/common.js'

const NPM_PACKAGE = '@larksuite/cli'

export function createLarkCli(ctx, deps = {}) {
  const rawExec = deps.exec || defaultExec
  // Windows 上 npm 生成的 .cmd 垫片不能被 spawn 直接执行，经 cmd.exe 转一道
  const exec = (file, args, o) => (/\.(cmd|bat)$/i.test(file) ? rawExec('cmd.exe', ['/c', file, ...args], o) : rawExec(file, args, o))
  const toolsDir = () => join(ctx.layout.home, 'tools', 'lark-cli')
  const managedBin = () => join(toolsDir(), 'node_modules', '.bin', ctx.platform.id === 'win32' ? 'lark-cli.cmd' : 'lark-cli')

  async function version(path) {
    const r = await exec(path, ['--version'], { timeoutMs: 15_000 })
    if (r.code !== 0) return null
    return /(\d+\.\d+\.\d+)/.exec(`${r.stdout}\n${r.stderr}`)?.[1] || null
  }

  async function locate() {
    const custom = ctx.settings.get().larkCliPath
    if (custom) return existsSync(custom) ? { path: custom, managed: false } : null
    if (existsSync(managedBin())) return { path: managedBin(), managed: true }
    const found = ctx.platform.process.which('lark-cli')
    return found ? { path: found, managed: false } : null
  }

  /** @returns {Promise<{path:string, version:string, managed:boolean}>} */
  async function ensure({ onStep, signal } = {}) {
    let loc = await locate()
    let ver = loc ? await version(loc.path) : null
    if (loc && ver) return { path: loc.path, version: ver, managed: loc.managed }

    if (ctx.settings.get().larkCliPath) {
      throw Object.assign(new Error('设置里指定的 lark-cli 路径不可用，请检查路径或清空后让系统自动安装'), { code: 'lark_cli_unavailable' })
    }
    const npm = ctx.platform.process.which('npm')
    if (!npm) {
      throw Object.assign(new Error('没有找到 npm，无法自动安装 lark-cli。请先安装 Node.js，或在设置里指定 lark-cli 路径'), { code: 'lark_cli_install_failed' })
    }
    onStep?.('install')
    signal?.throwIfAborted?.()
    const r = await exec(npm, ['install', '--prefix', toolsDir(), '--no-audit', '--no-fund', NPM_PACKAGE], { timeoutMs: 5 * 60_000 })
    if (r.code !== 0) {
      throw Object.assign(new Error(`安装 lark-cli 失败：${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ')}`), { code: 'lark_cli_install_failed' })
    }
    loc = await locate()
    ver = loc ? await version(loc.path) : null
    if (!loc || !ver) {
      throw Object.assign(new Error('lark-cli 安装完成但无法运行，请查看守护进程日志'), { code: 'lark_cli_install_failed' })
    }
    return { path: loc.path, version: ver, managed: loc.managed }
  }

  return { ensure, locate, version }
}
