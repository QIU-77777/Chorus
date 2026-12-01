/**
 * 本机探测的静态部分：判断一个注册表条目在本机是否可启动，以及怎样启动、怎样安装。
 * 只在 PATH 与 Platform 给出的常见安装目录里找可执行文件；不读取任何其他产品的数据目录。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchCandidates } from './registry.js'

const HINTS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'agent-hints.json')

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
 * @property {{command:string|null, url:string|null, steps:string[]}} installGuide
 */

/**
 * @param {any} entry 注册表条目
 * @param {{which:(bin:string)=>string, hints?:Record<string,any>, platformId?:string, arch?:string}} o
 * @returns {Detection}
 */
export function detectAgent(entry, { which, hints = loadHints(), platformId = process.platform, arch = process.arch }) {
  const cands = launchCandidates(entry, { platformId, arch })
  const hint = hints[entry.id] || {}
  const guide = installGuideOf(entry, cands)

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
    return { installed: true, launch: { command: path, args: [...(c?.args || [])], env: { ...(c?.env || {}) }, via: 'direct' }, binPath: path, productBin, installGuide: guide }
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
      return { installed: true, launch: { command: runner, args, env: { ...c.env }, via: c.kind }, binPath: productPath, productBin: productPath, installGuide: guide }
    }
  }
  return { installed: false, launch: null, binPath: null, productBin: null, installGuide: guide }
}

/** 安装指引：npm / uv 包给出一条全局安装命令，二进制分发给出项目主页 */
export function installGuideOf(entry, cands) {
  const url = entry.website || entry.repository || null
  const npx = cands.find((c) => c.kind === 'npx')
  const uvx = cands.find((c) => c.kind === 'uvx')
  let command = null
  if (npx) command = `npm install -g ${npx.package}`
  else if (uvx) command = `uv tool install ${uvx.package}`
  const steps = []
  if (command) {
    steps.push(npx ? '确认本机已安装 Node.js 20 或更高版本' : '确认本机已安装 uv')
    steps.push(`在终端运行：${command}`)
  } else if (url) {
    steps.push(`打开 ${url}，按页面说明安装`)
  }
  steps.push('安装完成后回到这里点「重新扫描」')
  return { command, url, steps }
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
