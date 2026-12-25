/**
 * 一键安装本地智能体：`chorus agent install <注册表 id>`。
 *
 * 为什么要有这条命令：注册表里有的条目是 npm 包（一条 npm 命令就能装），有的是各厂商的
 * 二进制压缩包（没有统一的安装方式）。页面上如果只对前者给安装命令，用户看到的就是
 * 「有的有按钮、有的没有」。统一成一条我们自己的命令后，页面只呈现一种操作，
 * 三种分发方式（npx / uvx / binary）的差异收在这里。
 *
 * 二进制按注册表给出的平台包下载、校验 sha256、解压（下载物本身就是可执行文件时
 * 直接安装，不再经过解压）、把 cmd 指向的可执行文件
 * 放到用户目录的 bin 里（macOS/Linux 是 ~/.local/bin，Windows 是数据目录下的 bin），
 * 这个目录本来就在探测的扫描范围里，装完重新扫描即可识别。
 */
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

/** 平台键：与注册表 distribution.binary 的键一致 */
export function platformKey(platformId, arch) {
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch
  const os = platformId === 'win32' ? 'windows' : platformId === 'darwin' ? 'darwin' : 'linux'
  return `${os}-${cpu}`
}

/** 安装到哪个目录：探测会扫的目录，装完即被发现 */
export function binDir(platform) {
  if (platform.id === 'win32') return join(platform.chorusHome(), 'bin')
  return join(platform.homeDir, '.local', 'bin')
}

/**
 * 计划一次安装。只做纯计算，不碰磁盘，测试与 --dry-run 都用它。
 * @returns {{kind:'npx'|'uvx'|'binary', steps:string[][], target:string|null, note:string}}
 */
export function planInstall(entry, { platformId, arch }) {
  const dist = entry?.distribution || {}
  const npx = dist.npx
  const uvx = dist.uvx
  if (npx?.package) {
    return { kind: 'npx', steps: [['npm', ['install', '-g', fixedPackage(npx)]], ['npm', ['install', '-g', npx.package]]], target: null, note: `通过 npm 安装 ${npx.package}` }
  }
  if (uvx?.package) {
    return { kind: 'uvx', steps: [['uv', ['tool', 'install', uvx.package]]], target: null, note: `通过 uv 安装 ${uvx.package}` }
  }
  const key = platformKey(platformId, arch)
  const bin = dist.binary?.[key]
  if (!bin?.archive) {
    const platforms = Object.keys(dist.binary || {})
    throw new Error(`这个智能体没有提供 ${key} 的安装包（提供：${platforms.join('、') || '无'}）`)
  }
  return {
    kind: 'binary',
    steps: [],
    target: basename(String(bin.cmd || '').replace(/^\.\//, '')) || entry.id,
    archive: bin.archive,
    cmd: String(bin.cmd || '').replace(/^\.\//, ''),
    sha256: bin.sha256 || null,
    note: `下载 ${bin.archive}`,
  }
}

/** 包里可能写成 pkg@1.2.3；全局安装时固定版本，避免装出跟注册表不同的东西 */
function fixedPackage(npx) {
  return npx.package
}

/** 解压与放置：二进制分发包的格式各家用得不一样，统一交给系统 tar（bsdtar 与 GNU tar 都能自动识别压缩） */
async function installBinary(plan, { platform, exec, log }) {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-agent-'))
  try {
    const file = join(dir, basename(plan.archive) || 'archive')
    log(`下载 ${plan.archive}`)
    const res = await fetch(plan.archive, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) })
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) throw new Error('下载到的文件是空的')
    if (plan.sha256) {
      const got = createHash('sha256').update(buf).digest('hex')
      if (got !== plan.sha256) throw new Error(`校验失败：期望 ${plan.sha256}，实际 ${got}`)
      log('校验通过')
    }
    writeFileSync(file, buf)

    // 分发包就是单个可执行文件（如 Antigravity 的 Windows 裸 exe）：下载物与 cmd 同名
    // 时不再经过解压，直接作为安装源。压缩包的包名与包内 cmd 名不会相同，不会误判。
    let found
    if (basename(file) === basename(plan.cmd)) {
      found = file
      log('分发包是单个可执行文件，直接安装')
    } else {
      const out = join(dir, 'unpacked')
      mkdirSync(out, { recursive: true })
      const tar = await exec('tar', ['-xf', file, '-C', out])
      if (tar.code !== 0) throw new Error(`解压失败：${tar.stderr.trim() || `tar 退出码 ${tar.code}`}`)
      found = findExecutable(out, plan.cmd)
      if (!found) throw new Error(`压缩包里找不到 ${plan.cmd}`)
    }
    const target = join(binDir(platform), plan.target)
    mkdirSync(binDir(platform), { recursive: true })
    copyFileSync(found, target)
    if (platform.id !== 'win32') chmodSync(target, 0o755)
    log(`已安装到 ${target}`)
    return target
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 按 cmd 的相对路径找；找不到就按文件名在解压结果里兜底找一次 */
function findExecutable(root, cmd) {
  const direct = join(root, cmd)
  if (existsSync(direct) && statSync(direct).isFile()) return direct
  const want = basename(cmd)
  const walk = (dir, depth) => {
    if (depth > 4) return null
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) {
        const hit = walk(p, depth + 1)
        if (hit) return hit
      } else if (name === want) return p
    }
    return null
  }
  return walk(root, 0)
}

/**
 * 执行安装。
 * @returns {Promise<{kind:string, installed:boolean, target:string|null, binDir:string|null, note:string}>}
 */
export async function installAgent(entry, { platform, exec, log = () => {}, dryRun = false }) {
  const plan = planInstall(entry, { platformId: platform.id, arch: process.arch })
  if (dryRun) return { kind: plan.kind, installed: false, target: plan.target, binDir: plan.target ? binDir(platform) : null, note: plan.note, dryRun: true }
  if (plan.kind === 'binary') {
    const target = await installBinary(plan, { platform, exec, log })
    return { kind: plan.kind, installed: true, target, binDir: binDir(platform), note: plan.note }
  }
  const argv = plan.steps[plan.steps.length - 1]
  const command = platform.process?.which?.(argv[0]) || argv[0]
  log(`运行 ${command} ${argv[1].join(' ')}`)
  const r = await exec(command, argv[1])
  if (r.code !== 0) {
    const hint = r.code === -1 || /ENOENT/.test(r.stderr || '') ? `\n没有找到 ${argv[0]}，请先安装 Node.js 或 uv` : ''
    throw new Error(`安装失败（退出码 ${r.code}）：${(r.stderr || r.stdout || '').trim()}${hint}`)
  }
  return { kind: plan.kind, installed: true, target: null, binDir: null, note: plan.note }
}
