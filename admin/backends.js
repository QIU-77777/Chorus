/**
 * 旧管理页的本地命令行扫描（整体由新管理页替换前的过渡实现）。
 * 只扫 opencode 与 pi 两个命令行是否在本机；执行层改由 ACP 驱动后，
 * 桥接不再与它们直接对话，这里仅供旧页面显示。
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveBin, USER_BIN_DIRS } from './instances.js'

/** 受支持的后端。顺序即页面选项顺序 */
const SCANNERS = {
  opencode: scanOpencode,
  pi: scanPi,
}

const BACKEND_META = {
  opencode: { summary: 'opencode 命令行' },
  pi: { summary: 'pi 命令行' },
}

/** 起一次 `bin --version`，超时或失败返回空串 */
function versionOf(bin, timeoutMs = 5000) {
  return new Promise((res) => {
    let out = ''
    let settled = false
    const done = (v) => {
      if (!settled) {
        settled = true
        res(v)
      }
    }
    try {
      const p = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const timer = setTimeout(() => {
        p.kill()
        done('')
      }, timeoutMs)
      p.stdout?.on('data', (d) => {
        out += d.toString()
      })
      p.on('error', () => {
        clearTimeout(timer)
        done('')
      })
      p.on('close', (code) => {
        clearTimeout(timer)
        if (code !== 0) return done('')
        const m = out.match(/(\d+\.\d+\.\d+[-\w.]*)/)
        done(m ? m[1] : out.trim().split('\n')[0] || '')
      })
    } catch {
      done('')
    }
  })
}

function isExecutable(p) {
  try {
    return existsSync(p) && (statSync(p).mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** PATH 里找可执行文件。resolveBin 只覆盖常见用户 bin 目录，这里补上 PATH */
function whichOnPath(name, env = process.env) {
  for (const dir of String(env.PATH || '').split(':').filter(Boolean)) {
    const full = join(dir, name)
    if (isExecutable(full)) return full
  }
  return null
}

async function scanOpencode() {
  const bin = resolveBin('opencode') || whichOnPath('opencode')
  if (!bin) {
    return { type: 'opencode', available: false, bin: '', version: '', detail: '', reason: '本机没有 opencode：PATH 与常见用户 bin 目录都没有' }
  }
  return { type: 'opencode', available: true, bin, version: await versionOf(bin), detail: 'PATH 或常见用户 bin 目录', reason: '' }
}

async function scanPi() {
  const fromBinDirs = resolveBin('pi')
  const bin = fromBinDirs || whichOnPath('pi')
  if (!bin) {
    return {
      type: 'pi',
      available: false,
      bin: '',
      version: '',
      detail: '',
      reason: `本机没有 pi：PATH 与这些目录都没有（${USER_BIN_DIRS.join('、')}）。装在别处就把绝对路径填进 backend.pi.bin`,
    }
  }
  return {
    type: 'pi',
    available: true,
    bin,
    version: await versionOf(bin),
    detail: fromBinDirs ? '常见用户 bin 目录' : 'PATH 里的 pi',
    reason: '',
  }
}

/**
 * 扫本机受支持的 coding agent。页面打开配置页与新建弹窗时调用。
 * 代价是两次 `--version`（各自 5 秒超时），通常一秒内完成。
 *
 * @returns {Promise<Array<{type:string,summary:string,available:boolean,bin:string,version:string,detail:string,reason:string}>>}
 */
export async function scanBackends() {
  const out = []
  for (const type of Object.keys(SCANNERS)) {
    out.push({ ...BACKEND_META[type], ...(await SCANNERS[type]()) })
  }
  return out
}
