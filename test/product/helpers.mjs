/** 测试公共件：临时 CHORUS_HOME、内存版 secrets、启动守护进程并带会话 Cookie 的 fetch。 */
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDaemon } from '../../src/daemon/index.js'
import { createPlatform } from '../../src/platform/index.js'

/** 测试里不在守护进程启动时联网拉注册表、也不启动本机真实智能体做探测 */
process.env.CHORUS_AGENT_AUTOSCAN = '0'

export function tempHome(prefix = 'chorus-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 内存版 secrets：测试里不碰真实 Keychain */
export function memorySecrets() {
  const map = new Map()
  return {
    map,
    async set(ref, v) { map.set(ref, v) },
    async get(ref) { return map.has(ref) ? map.get(ref) : null },
    async has(ref) { return map.has(ref) },
    async delete(ref) { return map.delete(ref) },
  }
}

export async function startTestDaemon(extra = {}) {
  const t = tempHome()
  const secrets = memorySecrets()
  const base = createPlatform({ homeDir: t.dir, env: { CHORUS_HOME: join(t.dir, 'chorus-home') }, exec: async () => ({ code: 1, stdout: '', stderr: 'mock' }) })
  const platform = { ...base, secrets }
  const daemon = await createDaemon({ home: join(t.dir, 'chorus-home'), port: 0, platform, publicDir: null, ...extra })
  const url = (p) => daemon.origin + p
  /** 无 Cookie 的请求 */
  const raw = (p, init = {}) => fetch(url(p), { redirect: 'manual', ...init, headers: { ...(init.headers || {}) } })
  let cookie = null
  async function login() {
    const r = await fetch(daemon.loginUrl(), { redirect: 'manual' })
    cookie = r.headers.get('set-cookie').split(';')[0]
    return cookie
  }
  // 启动/登录失败时清理守护进程与临时目录，避免测试进程被残留定时器拖住不退出
  try {
    await daemon.start()
    await login()
  } catch (err) {
    await daemon.stop().catch(() => {})
    t.cleanup()
    throw err
  }
  /** 带会话 Cookie 的 JSON 请求 */
  const api = async (method, p, body) => {
    const r = await fetch(url(p), {
      method,
      redirect: 'manual',
      headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await r.text()
    let json
    try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
    return { status: r.status, json, text, headers: r.headers }
  }
  return {
    daemon, secrets, home: t.dir, raw, api, login, url,
    mkdir: (p) => { const d = join(t.dir, p); mkdirSync(d, { recursive: true }); return d },
    async close() { await daemon.stop(); t.cleanup() },
  }
}

export function memberInput(cwd, over = {}) {
  return {
    name: 'Alice Bot',
    environment: { name: 'Work', dirs: [{ path: cwd, primary: true }] },
    profile: { agent: { registryId: 'claude-acp' }, permissions: { kinds: {} }, mcpServers: [] },
    feishu: { appId: 'cli_test', appSecretRef: 'secret://_flow-x/feishu.appSecret' },
    ...over,
  }
}
