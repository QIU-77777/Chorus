/** 迁移测试公共件：把脱敏 fixture 拷进临时「用户主目录」，并提供 mock 命令执行器与目录哈希。 */
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempHome } from './helpers.mjs'

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'legacy')

function walk(dir, out = []) {
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

/** 目录内容哈希：路径、内容、修改时间都计入，任何写入都会让它变化 */
export function hashDir(dir) {
  const h = createHash('sha256')
  for (const f of walk(dir)) {
    const st = statSync(f)
    h.update(`${f}\0${st.mtimeMs}\0${st.size}\0`)
    h.update(readFileSync(f))
  }
  return h.digest('hex')
}

/**
 * @param {{instances?:string[], asDefault?:string}} [o]
 * 建出临时主目录：<home>/.config/opencode-feishu-bridge-<名>、<home>/Library/LaunchAgents/*.plist、<home>/work
 */
export function makeLegacyHome({ instances = ['lil-k', 'lil-o', 'lil-p', 'lil-x'], asDefault } = {}) {
  const t = tempHome('ocb-legacy-')
  const home = join(t.dir, 'home')
  const work = join(home, 'work')
  mkdirSync(work, { recursive: true })
  const sub = (s) => s.replaceAll('{{WORK}}', work).replaceAll('{{HOME}}', home)
  const copy = (from, to) => {
    for (const f of walk(from)) {
      const dest = join(to, f.slice(from.length + 1))
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, sub(readFileSync(f, 'utf8')))
    }
  }
  const configRoot = join(home, '.config')
  for (const n of instances) copy(join(FIXTURES, n), join(configRoot, `opencode-feishu-bridge-${n}`))
  if (asDefault) copy(join(FIXTURES, asDefault), join(configRoot, 'opencode-feishu-bridge'))
  const agents = join(home, 'Library', 'LaunchAgents')
  mkdirSync(agents, { recursive: true })
  for (const f of readdirSync(join(FIXTURES, 'launchagents'))) writeFileSync(join(agents, f), sub(readFileSync(join(FIXTURES, 'launchagents', f), 'utf8')))
  return { ...t, home, work, configRoot, launchAgentsDir: agents }
}

/** launchctl list 的输出：lil-k 与 lil-o 在运行，lil-p 已加载未运行 */
export const LAUNCHCTL_LIST = [
  'PID\tStatus\tLabel',
  '100\t0\tai.qiguang.ocbridge.lil-k.app',
  '200\t0\tai.qiguang.ocbridge.lil-o.app',
  '201\t0\tai.qiguang.ocbridge.lil-o.serve',
  '-\t0\tai.qiguang.ocbridge.lil-p.app',
  '300\t0\tcom.apple.something',
].join('\n')

/** mock 执行器：只认识 launchctl，任何其他命令都会让测试失败，保证不会碰真实服务 */
export function mockExec({ list = LAUNCHCTL_LIST, failBootout = false } = {}) {
  const calls = []
  const exec = async (file, args) => {
    calls.push([file, ...args])
    if (file === 'launchctl' && args[0] === 'list') return { code: 0, stdout: list, stderr: '' }
    if (file === 'launchctl' && args[0] === 'bootout') return failBootout ? { code: 5, stdout: '', stderr: 'boom' } : { code: 0, stdout: '', stderr: '' }
    if (file === 'launchctl' && args[0] === 'bootstrap') return { code: 0, stdout: '', stderr: '' }
    throw new Error(`mock 执行器收到未预期的命令: ${file} ${args.join(' ')}`)
  }
  return { exec, calls, mutating: () => calls.filter((c) => c[0] !== 'launchctl' || c[1] !== 'list') }
}
