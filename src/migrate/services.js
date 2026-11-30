/**
 * 旧 launchd 服务（Windows 为任务计划程序）的只读查询、卸载与恢复。
 * 查询只调用 `launchctl list` / `schtasks /Query`。卸载与恢复只由用户在页面点击后触发，
 * 命令执行器可注入（测试里用 mock，不会碰真实服务）。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ApiError } from '../daemon/api-error.js'
import { atomicWriteJson, defaultExec } from '../platform/common.js'
import { DEFAULT_INSTANCE, LEGACY_LABEL_PREFIX, sameDir } from './common.js'

const plistString = (xml, key) => {
  const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(xml)
  return m ? m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : null
}

/** 标签 `ai.qiguang.ocbridge[.<实例>].<app|serve>` → 实例名 */
function hintFromRest(rest) {
  const parts = rest.split('.').filter(Boolean)
  if (parts.length <= 1) return { instance: DEFAULT_INSTANCE, part: parts[0] || '' }
  return { instance: parts.slice(0, -1).join('.'), part: parts[parts.length - 1] }
}

/**
 * @param {object} o
 * @param {'darwin'|'win32'} o.platformId
 * @param {string} o.launchAgentsDir
 * @param {number} o.uid
 * @param {import('../platform/common.js').Exec} [o.exec]
 * @param {string} o.backupRoot  OCB_HOME/imports/backup
 */
export function createLegacyServices({ platformId, launchAgentsDir, uid, exec = defaultExec, backupRoot }) {
  const run = (file, args) => exec(file, args, { timeoutMs: 20_000 })
  const manifestPath = (name) => join(backupRoot, name, 'manifest.json')

  /** 当前存在的旧服务清单（只读） */
  async function list() {
    return platformId === 'win32' ? listWin() : listDarwin()
  }

  async function listDarwin() {
    if (!existsSync(launchAgentsDir)) return []
    const files = readdirSync(launchAgentsDir).filter((f) => f.startsWith(`${LEGACY_LABEL_PREFIX}.`) && f.endsWith('.plist'))
    if (!files.length) return []
    const loaded = new Map()
    const r = await run('launchctl', ['list'])
    if (r.code === 0) {
      for (const line of r.stdout.split('\n')) {
        const cols = line.trim().split(/\s+/)
        if (cols.length < 3 || cols[0] === 'PID') continue
        loaded.set(cols[2], /^\d+$/.test(cols[0]) ? Number(cols[0]) : null)
      }
    }
    return files.map((file) => {
      const plistPath = join(launchAgentsDir, file)
      let xml = ''
      try {
        xml = readFileSync(plistPath, 'utf8')
      } catch {
        /* 读不到就只靠文件名关联 */
      }
      const label = plistString(xml, 'Label') || file.slice(0, -'.plist'.length)
      const hint = hintFromRest(label.slice(LEGACY_LABEL_PREFIX.length + 1))
      const pid = loaded.get(label)
      return {
        label, plistPath, part: hint.part, instanceHint: hint.instance,
        configDir: plistString(xml, 'OCB_CONFIG_DIR'),
        loaded: loaded.has(label), running: typeof pid === 'number', pid: typeof pid === 'number' ? pid : null,
      }
    })
  }

  async function listWin() {
    const r = await run('schtasks', ['/Query', '/FO', 'CSV', '/NH'])
    if (r.code !== 0) return []
    const out = []
    for (const line of r.stdout.split('\n')) {
      const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1))
      if (!cols || cols.length < 3) continue
      const task = cols[0].replace(/^\\/, '')
      const at = task.toLowerCase().indexOf('ocbridge')
      if (at < 0) continue
      const rest = task.slice(at + 'ocbridge'.length).replace(/^[.\-_ ]+/, '')
      const hint = hintFromRest(rest)
      out.push({
        label: task, plistPath: null, part: hint.part, instanceHint: hint.instance, configDir: null,
        loaded: cols[2] !== 'Disabled', running: cols[2] === 'Running', pid: null,
      })
    }
    return out
  }

  /** 某个旧实例名下的服务：优先按服务里记录的配置目录关联，其次按标签里的实例名 */
  function belongsTo(svc, inst) {
    return svc.configDir ? sameDir(svc.configDir, inst.configDir) : svc.instanceHint === inst.name
  }

  function readManifest(name) {
    try {
      return JSON.parse(readFileSync(manifestPath(name), 'utf8'))
    } catch {
      return null
    }
  }

  /** 页面用：该实例的服务摘要（含可恢复信息） */
  function summarize(inst, services) {
    const own = services.filter((s) => belongsTo(s, inst))
    const manifest = readManifest(inst.name)
    const backup = manifest && !manifest.restoredAt ? { at: manifest.createdAt, restorable: true } : null
    if (!own.length) return backup ? { label: null, loaded: false, running: false, labels: [], backup } : null
    const primary = own.find((s) => s.part === 'app') || own[0]
    return {
      label: primary.label,
      loaded: own.some((s) => s.loaded),
      running: own.some((s) => s.running),
      labels: own.map((s) => ({ label: s.label, loaded: s.loaded, running: s.running })),
      backup,
    }
  }

  /** 卸载：先备份，再停止并移除。bootout 失败（服务仍加载）时整体中止，不留下半卸载状态 */
  async function uninstall(inst) {
    const own = (await list()).filter((s) => belongsTo(s, inst))
    if (!own.length) throw new ApiError(404, 'service_not_found', `没有找到「${inst.name}」对应的旧版开机自启服务`)
    const dir = join(backupRoot, inst.name)
    mkdirSync(dir, { recursive: true })
    const services = []
    for (const s of own) {
      let backupFile
      if (platformId === 'win32') {
        const x = await run('schtasks', ['/Query', '/TN', s.label, '/XML'])
        if (x.code !== 0) throw new ApiError(500, 'backup_failed', `备份旧服务失败：${s.label}`)
        backupFile = `${s.label.replace(/[^A-Za-z0-9._-]/g, '_')}.xml`
        writeFileSync(join(dir, backupFile), x.stdout, { mode: 0o600 })
      } else {
        backupFile = `${s.label}.plist`
        copyFileSync(s.plistPath, join(dir, backupFile))
      }
      services.push({ label: s.label, plistPath: s.plistPath, backupFile, wasLoaded: s.loaded, wasRunning: s.running })
    }
    atomicWriteJson(manifestPath(inst.name), { version: 1, name: inst.name, platform: platformId, createdAt: new Date().toISOString(), restoredAt: null, services })

    const removed = []
    for (const s of services) {
      if (platformId === 'win32') {
        if (s.wasRunning) await run('schtasks', ['/End', '/TN', s.label])
        const d = await run('schtasks', ['/Delete', '/TN', s.label, '/F'])
        if (d.code !== 0) throw new ApiError(500, 'uninstall_failed', `移除旧服务失败：${s.label}：${d.stderr.trim()}`)
        removed.push(s.label)
        continue
      }
      if (s.wasLoaded) {
        const b = await run('launchctl', ['bootout', `gui/${uid}/${s.label}`])
        if (b.code !== 0) throw new ApiError(500, 'uninstall_failed', `停止旧服务失败：${s.label}：${b.stderr.trim()}`)
      }
      if (existsSync(s.plistPath)) unlinkSync(s.plistPath)
      removed.push(s.plistPath)
    }
    return { ok: true, removed, backup: { dir, restorable: true } }
  }

  /** 恢复：把备份放回原位并重新加载（原本已加载的才加载） */
  async function restore(inst) {
    const manifest = readManifest(inst.name)
    if (!manifest || manifest.restoredAt) throw new ApiError(404, 'no_backup', `「${inst.name}」没有可恢复的旧服务备份`)
    const dir = join(backupRoot, inst.name)
    const restored = []
    for (const s of manifest.services) {
      if (platformId === 'win32') {
        const c = await run('schtasks', ['/Create', '/TN', s.label, '/XML', join(dir, s.backupFile), '/F'])
        if (c.code !== 0) throw new ApiError(500, 'restore_failed', `恢复旧服务失败：${s.label}：${c.stderr.trim()}`)
        if (s.wasRunning) await run('schtasks', ['/Run', '/TN', s.label])
        restored.push(s.label)
        continue
      }
      if (!existsSync(s.plistPath)) {
        mkdirSync(launchAgentsDir, { recursive: true })
        copyFileSync(join(dir, s.backupFile), s.plistPath)
      }
      if (s.wasLoaded) {
        const b = await run('launchctl', ['bootstrap', `gui/${uid}`, s.plistPath])
        if (b.code !== 0) throw new ApiError(500, 'restore_failed', `重新加载旧服务失败：${s.label}：${b.stderr.trim()}`)
      }
      restored.push(s.plistPath)
    }
    atomicWriteJson(manifestPath(inst.name), { ...manifest, restoredAt: new Date().toISOString() })
    return { ok: true, restored }
  }

  return { list, summarize, uninstall, restore }
}
