/**
 * 成员沙盒目录：建立 <CHORUS_HOME>/members/<id>/home 的骨架，并把智能体登录目录白名单透传进来。
 * 全部操作幂等：每次成员启动都会调用，已正确的链接保持不动。
 */
import * as nodeFs from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

/**
 * 沙盒内固定存在的目录（相对 home）。win32 另有 AppData；Windows 上很多工具认 APPDATA/LOCALAPPDATA。
 */
export function sandboxDirs(platformId) {
  const dirs = ['.config', '.config/gh', '.config/lark-cli', '.local/share', '.local/state', '.cache', '.chorus-bin']
  if (platformId === 'win32') dirs.push('AppData/Roaming', 'AppData/Local')
  return dirs
}

const isFallbackError = (e) => ['EPERM', 'EACCES', 'ENOTSUP', 'EXDEV', 'UNKNOWN'].includes(e?.code)

const samePath = (a, b) => resolve(a) === resolve(b)
const inside = (child, parent) => {
  const c = resolve(child)
  const p = resolve(parent)
  return c === p || c.startsWith(p + sep)
}

/**
 * 建立一个透传链接。
 * @returns {{path:string, kind:string, state:'linked'|'missing'|'conflict'|'skipped', strategy:string|null, created:boolean}}
 */
export function linkOne({ link, realHome, sandboxHome, platformId, protectedDir, fs = nodeFs }) {
  const src = join(realHome, ...link.path.split('/'))
  const dst = join(sandboxHome, ...link.path.split('/'))
  const res = { path: link.path, kind: link.kind, state: 'linked', strategy: null, created: false }
  // 真实 HOME 就是沙盒自己，或源路径落在产品数据目录里：链接会指回自己，跳过
  if (samePath(realHome, sandboxHome) || inside(src, protectedDir)) return { ...res, state: 'skipped' }
  let srcStat
  try {
    srcStat = fs.statSync(src)
  } catch {
    return { ...res, state: 'missing' }
  }
  if (link.kind === 'dir' ? !srcStat.isDirectory() : !srcStat.isFile()) return { ...res, state: 'missing' }

  fs.mkdirSync(dirname(dst), { recursive: true })
  let cur = null
  try {
    cur = fs.lstatSync(dst)
  } catch {
    /* 目标尚不存在 */
  }
  if (cur) {
    if (cur.isSymbolicLink()) {
      let target = ''
      try {
        target = fs.readlinkSync(dst)
      } catch {
        /* 读不到按失效链接处理 */
      }
      if (target && samePath(target, src)) return { ...res, strategy: platformId === 'win32' && link.kind === 'dir' ? 'junction' : 'symlink' }
      // 指向别处（例如真实 HOME 变了）：只删除链接本身，不碰目标内容
      fs.unlinkSync(dst)
    } else if (link.kind === 'file' && cur.isFile()) {
      // 回退为复制时留下的副本：重新复制以跟上源文件。硬链接副本与源同一 inode，复制是空操作
      try {
        if (fs.statSync(src).ino !== cur.ino || fs.statSync(src).dev !== cur.dev) fs.copyFileSync(src, dst)
        return { ...res, strategy: fs.statSync(src).ino === cur.ino ? 'hardlink' : 'copy' }
      } catch {
        return { ...res, state: 'conflict' }
      }
    } else {
      // 沙盒内已有同名真实目录或文件（智能体自己创建的数据）：不覆盖
      return { ...res, state: 'conflict' }
    }
  }

  if (link.kind === 'dir') {
    // Windows 的目录联接不需要管理员权限，符号链接需要
    fs.symlinkSync(src, dst, platformId === 'win32' ? 'junction' : 'dir')
    return { ...res, strategy: platformId === 'win32' ? 'junction' : 'symlink', created: true }
  }
  try {
    fs.symlinkSync(src, dst, 'file')
    return { ...res, strategy: 'symlink', created: true }
  } catch (e) {
    if (!isFallbackError(e)) throw e
  }
  try {
    fs.linkSync(src, dst)
    return { ...res, strategy: 'hardlink', created: true }
  } catch (e) {
    if (!isFallbackError(e)) throw e
  }
  fs.copyFileSync(src, dst)
  return { ...res, strategy: 'copy', created: true }
}

/**
 * @param {{home:string, platformId:'darwin'|'win32', realHome:string, links:object[], protectedDir:string, fs?:typeof nodeFs}} o
 * @returns {{home:string, created:string[], links:ReturnType<typeof linkOne>[]}}
 */
export function prepareSandboxDirs({ home, platformId, realHome, links, protectedDir, fs = nodeFs }) {
  const created = []
  if (!fs.existsSync(home)) created.push('home')
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  for (const d of sandboxDirs(platformId)) {
    const p = join(home, ...d.split('/'))
    if (!fs.existsSync(p)) created.push(d)
    fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  }
  const results = links.map((link) => linkOne({ link, realHome, sandboxHome: home, platformId, protectedDir, fs }))
  for (const r of results) if (r.created) created.push(`link:${r.path}`)
  return { home, created, links: results }
}

/**
 * 删除沙盒里的透传链接，只摘链接本身。成员目录整体删除前调用：
 * 递归删除遇到目录联接时，旧版 Node 可能跟进到真实目录内部，所以先摘掉。
 */
export function removeSandboxLinks({ home, links, fs = nodeFs }) {
  const removed = []
  for (const link of links) {
    const dst = join(home, ...link.path.split('/'))
    let st
    try {
      st = fs.lstatSync(dst)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) {
      try {
        fs.unlinkSync(dst)
      } catch {
        fs.rmdirSync(dst)
      }
      removed.push(link.path)
    }
  }
  return removed
}
