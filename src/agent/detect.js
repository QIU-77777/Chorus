/**
 * 本机探测的静态部分：判断一个注册表条目在本机是否可启动，以及怎样启动、怎样安装。
 * 只在 PATH 与 Platform 给出的常见安装目录里找可执行文件；不读取任何其他产品的数据目录。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchCandidates } from './registry.js'
import { claudeLaunchEnv } from './claude-cli.js'
import { BRAND } from '../brand.js'

const HINTS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'agent-hints.json')

/**
 * npx / uvx 型启动的初始化超时（毫秒）。首次要现下载并解包适配器（冷装可达分钟级），
 * 30 秒的默认值会把冷装杀在半路、留下残缺的 _npx 目录；探测（catalog.probeTimeoutOf）
 * 与成员启动（driver）共用这一个值，避免两边漂移。
 */
export const RUNNER_LAUNCH_TIMEOUT_MS = 3 * 60_000

export function loadHints() {
  try {
    const raw = JSON.parse(readFileSync(HINTS_PATH, 'utf8'))
    return Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')))
  } catch {
    return {}
  }
}

/**
 * @typedef {object} LaunchSpec
 * @property {string} command 可执行文件的绝对路径
 * @property {string[]} args
 * @property {Record<string,string>} env 注册表为该启动方式声明的附加环境变量
 * @property {'direct'|'npx'|'uvx'} via
 *
 * @typedef {object} Detection
 * @property {boolean} installed
 * @property {LaunchSpec|null} launch
 * @property {string|null} binPath 命中的可执行文件
 * @property {string|null} productBin 底层产品的命令行（通过 npx/uvx 跑适配器时才有），用于读产品自己的版本
 * @property {{command:string, packageCommand:string|null, url:string|null, steps:string[]}} installGuide
 */

/**
 * @param {any} entry 注册表条目
 * @param {{which:(bin:string)=>string, hints?:Record<string,any>, platformId?:string, arch?:string,
 *   env?:Record<string,string|undefined>, homeDir?:string, exists?:(p:string)=>boolean}} o
 * @returns {Detection}
 */
export function detectAgent(entry, { which, hints = loadHints(), platformId = process.platform, arch = process.arch, env = process.env, homeDir, exists }) {
  const cands = launchCandidates(entry, { platformId, arch })
  const hint = hints[entry.id] || {}
  const guide = installGuideOf(entry, cands)
  // 底层产品是本机 Claude Code 时，把适配器指向用户自己那份 CLI，并让 npx 跳过 SDK 平台包
  // （那份自带 CLI 解包 363 MB）。见 src/agent/claude-cli.js。
  const productEnv = (hint.product || []).includes('claude') ? claudeLaunchEnv({ which, env, platformId, homeDir, ...(exists ? { exists } : {}) }) : {}

  // 1. 直接启动：适配器或产品本身已装在本机
  const directBins = new Set([...(hint.bins || [])])
  for (const c of cands) directBins.add(c.bin)
  for (const bin of directBins) {
    if (!bin) continue
    const path = which(bin)
    if (!path) continue
    // 参数与环境取与该 bin 对应的候选；hint 给出的别名沿用第一个候选的参数
    const c = cands.find((x) => x.bin === bin) || cands.find((x) => x.kind !== 'binary') || cands[0]
    // 装了独立适配器时，底层产品的版本仍然比适配器版本更能代表用户装的是什么
    const productBin = (hint.product || []).map((p) => which(p)).find(Boolean) || null
    return { installed: true, launch: { command: path, args: [...(c?.args || [])], env: { ...(c?.env || {}), ...productEnv }, via: 'direct' }, binPath: path, productBin, installGuide: guide }
  }

  // 2. 通过运行器启动：底层产品已装，适配器由 npx / uvx 取回
  const products = hint.product || []
  const productPath = products.map((p) => which(p)).find(Boolean) || ''
  if (productPath) {
    for (const c of cands) {
      if (c.kind !== 'npx' && c.kind !== 'uvx') continue
      const runner = which(c.kind)
      if (!runner) continue
      const args = c.kind === 'npx' ? ['-y', c.package, ...c.args] : [c.package, ...c.args]
      return { installed: true, launch: { command: runner, args, env: { ...c.env, ...productEnv }, via: c.kind }, binPath: productPath, productBin: productPath, installGuide: guide }
    }
  }
  return { installed: false, launch: null, binPath: null, productBin: null, installGuide: guide }
}

/**
 * 安装指引。命令一律是我们自己的 `chorus agent install <id>`：
 * 三种分发方式（npx / uvx / 二进制压缩包）在页面上只呈现成一种操作，
 * 用户不需要知道这个智能体是 npm 包还是压缩包。具体怎么做在 src/agent/install.js。
 */
export function installGuideOf(entry, cands, command = BRAND.command) {
  const url = entry.website || entry.repository || null
  const npx = cands.find((c) => c.kind === 'npx')
  const uvx = cands.find((c) => c.kind === 'uvx')
  const steps = [`在终端运行：${command} agent install ${entry.id}`]
  if (npx) steps.push(`会通过 npm 全局安装 ${npx.package}`)
  else if (uvx) steps.push(`会通过 uv 安装 ${uvx.package}`)
  else steps.push('会下载官方发布包并放到本机的可执行目录')
  steps.push('装好后回到这里点「重新扫描」')
  return { command: `${command} agent install ${entry.id}`, packageCommand: npx ? `npm install -g ${npx.package}` : uvx ? `uv tool install ${uvx.package}` : null, url, steps }
}

/**
 * 底层产品自己的版本：`pi --version` → 1.6.1。
 *
 * 为什么要它：通过 npx 跑的适配器（pi-acp、claude-agent-acp、codex-acp）握手报的是
 * 适配器包的版本（0.0.35 这种），跟用户本机装的软件版本对不上，读起来像装错了。
 * 只在 productBin 存在时调用，结果按路径缓存；失败返回 null，不影响目录。
 */
const versionCache = new Map()

export async function productVersionOf(binPath, { execFile, timeoutMs = 4000 } = {}) {
  if (!binPath) return null
  if (versionCache.has(binPath)) return versionCache.get(binPath)
  if (typeof execFile !== 'function') return null
  let version = null
  try {
    const { stdout, stderr } = await execFile(binPath, ['--version'], { timeout: timeoutMs })
    const text = `${stdout || ''}\n${stderr || ''}`
    // 取第一个像版本号的片段：1.6.1 / v2.8.0 / 0.29.1-beta.2
    const m = text.match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
    version = m ? m[1] : null
  } catch {
    version = null
  }
  versionCache.set(binPath, version)
  return version
}
