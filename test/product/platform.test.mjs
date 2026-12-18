import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createPlatform } from '../../src/platform/index.js'
import { POWERSHELL_SCRIPTS } from '../../src/platform/win32.js'
import { makeSecretRef, parseSecretRef, isSecretRef, findInPath, atomicWriteJson, defaultExec } from '../../src/platform/common.js'
import { BRAND } from '../../src/brand.js'
import { createLayout } from '../../src/layout.js'
import { tempHome } from './helpers.mjs'

const isDarwin = process.platform === 'darwin'

test('品牌常量：package.json 的 name 与 bin 取自 src/brand.js', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, '@qiu77777/chorus')
  assert.deepEqual(Object.keys(pkg.bin), ['chorus'])
  assert.equal(pkg.bin.chorus, 'bin/chorus.js')
  assert.equal(BRAND.displayName, 'Chorus')
  assert.equal(BRAND.launchdLabel, 'ai.qiguang.chorus')
  assert.equal(BRAND.windowsTaskName, 'Chorus Daemon')
  assert.equal(BRAND.cookieName, 'chorus_sid')
})

test('密钥引用：格式、作用域、非法输入', () => {
  assert.equal(makeSecretRef('alice', 'feishu.appSecret'), 'secret://alice/feishu.appSecret')
  assert.deepEqual(parseSecretRef('secret://_flow-abc/k'), { scope: '_flow-abc', key: 'k' })
  for (const bad of ['', 'secret://', 'secret://a', 'secret://A/b', 'secret://a/b/c', 'secret://a/../x', 'plain', 'secret://-x/y'])
    assert.equal(isSecretRef(bad), false, bad)
  assert.throws(() => makeSecretRef('Bad Scope', 'k'))
})

test('createPlatform 在不支持的系统上抛错', () => {
  assert.throws(() => createPlatform({ platform: 'linux' }), (e) => e.code === 'unsupported_platform')
})

test('CHORUS_HOME 覆盖平台默认数据目录', () => {
  assert.equal(createPlatform({ platform: 'darwin', env: { CHORUS_HOME: '/chorus' }, homeDir: '/Users/u' }).chorusHome(), '/chorus')
  assert.equal(createPlatform({ platform: 'win32', env: { CHORUS_HOME: 'D:\\data' }, homeDir: 'C:\\Users\\u' }).chorusHome(), 'D:\\data')
})

test('平台默认只使用 Chorus 数据目录', () => {
  const t = tempHome()
  try {
    const mac = createPlatform({ platform: 'darwin', env: {}, homeDir: t.dir })
    assert.equal(mac.chorusHome(), join(t.dir, '.chorus'))

    const appData = join(t.dir, 'AppData', 'Roaming')
    mkdirSync(appData, { recursive: true })
    const win = createPlatform({ platform: 'win32', env: { APPDATA: appData }, homeDir: t.dir })
    assert.equal(win.chorusHome(), join(appData, 'chorus'))
  } finally { t.cleanup() }
})

// Windows 没有可执行权限位：findInPath 在 Windows 上只看是否为文件，用例里的 chmod 断言不适用
test('路径与 which：在 PATH 与常见安装目录里找可执行文件', { skip: process.platform === 'win32' ? 'Windows 没有可执行权限位' : false }, () => {
  const t = tempHome()
  try {
    const bin = join(t.dir, 'bin')
    mkdirSync(bin)
    const exe = join(bin, 'fake-agent')
    writeFileSync(exe, '#!/bin/sh\necho hi\n')
    chmodSync(exe, 0o755)
    writeFileSync(join(bin, 'not-exec'), 'x')
    chmodSync(join(bin, 'not-exec'), 0o644)
    assert.equal(findInPath('fake-agent', { env: { PATH: bin } }), exe)
    assert.equal(findInPath('not-exec', { env: { PATH: bin } }), '')
    assert.equal(findInPath('fake-agent', { env: { PATH: '/nonexistent' }, extraDirs: [bin] }), exe)
    if (isDarwin) {
      const p = createPlatform({ platform: 'darwin', env: { PATH: bin }, homeDir: t.dir })
      assert.equal(p.process.which('fake-agent'), exe)
      assert.ok(p.userBinDirs().some((d) => d.endsWith('/.npm-global/bin')))
    }
  } finally { t.cleanup() }
})

test('进程：spawnDetached 写日志、isAlive、terminate 终止整个进程组', { skip: !isDarwin ? '进程组启停按 macOS 接口验证，Windows 由 taskkill /T 用例覆盖' : false }, async () => {
  const t = tempHome()
  try {
    const p = createPlatform({ platform: 'darwin', homeDir: t.dir })
    const logFile = join(t.dir, 'logs', 'p.log')
    const { pid } = p.process.spawnDetached(process.execPath, ['-e', "console.log('hello-log');setInterval(()=>{},1000)"], { logFile })
    assert.ok(pid > 0)
    assert.equal(p.process.isAlive(pid), true)
    await new Promise((r) => setTimeout(r, 300))
    assert.match(readFileSync(logFile, 'utf8'), /hello-log/)
    assert.equal(await p.process.terminate(pid, { graceMs: 2000 }), true)
    assert.equal(p.process.isAlive(pid), false)
    assert.equal(p.process.isAlive(999999999), false)
  } finally { t.cleanup() }
})

test('macOS Keychain：真实往返（隔离的临时钥匙串，结束后清理）', { skip: !isDarwin ? '真实钥匙串与 /usr/bin/security 仅 macOS 可用' : false }, async () => {
  const t = tempHome()
  const service = `chorus-test-${randomBytes(6).toString('hex')}`
  const keychain = join(t.dir, 'test.keychain-db')
  const password = 'chorus-test'
  // 不碰登录钥匙串：无 GUI 的会话里写登录钥匙串会弹出授权框，等不到人就一直挂着
  await defaultExec('/usr/bin/security', ['create-keychain', '-p', password, keychain])
  await defaultExec('/usr/bin/security', ['unlock-keychain', '-p', password, keychain])
  /**
   * 生产代码不认钥匙串路径（一直用默认钥匙串），这里只把路径补成 security 的
   * 位置参数：`-i` 批处理行补在行尾，其余命令补在参数末尾。真实二进制、真实往返，
   * 只是落在一个临时钥匙串里。
   */
  const exec = (file, args, o = {}) => {
    if (file !== '/usr/bin/security') return defaultExec(file, args, o)
    if (args[0] === '-i') {
      const input = String(o.input || '')
      const withPath = input.endsWith('\n')
        ? `${input.slice(0, -1)} "${keychain}"\n`
        : `${input} "${keychain}"`
      return defaultExec(file, args, { ...o, input: withPath })
    }
    return defaultExec(file, [...args, keychain], o)
  }
  const p = createPlatform({ platform: 'darwin', keychainService: service, exec })
  const ref = makeSecretRef('alice', 'feishu.appSecret')
  const multi = '-----BEGIN KEY-----\nline "2" \\ \'q\' 中文 $HOME `x`\n-----END KEY-----\n'
  try {
    assert.equal(await p.secrets.get(ref), null)
    assert.equal(await p.secrets.has(ref), false)
    await p.secrets.set(ref, 's3cret value')
    assert.equal(await p.secrets.get(ref), 's3cret value')
    await p.secrets.set(ref, 'rotated')
    assert.equal(await p.secrets.get(ref), 'rotated', '覆盖写入')
    const ref2 = makeSecretRef('alice', 'github.privateKey')
    await p.secrets.set(ref2, multi)
    assert.equal(await p.secrets.get(ref2), multi, '多行与特殊字符完整往返')
    assert.equal(await p.secrets.has(ref2), true)
    assert.equal(await p.secrets.delete(ref), true)
    assert.equal(await p.secrets.delete(ref), false)
    assert.equal(await p.secrets.get(ref), null)
    await p.secrets.delete(ref2)
  } finally {
    for (const k of ['feishu.appSecret', 'github.privateKey']) await p.secrets.delete(makeSecretRef('alice', k)).catch(() => {})
    await defaultExec('/usr/bin/security', ['delete-keychain', keychain]).catch(() => {})
    t.cleanup()
  }
})

test('macOS Keychain：密钥值不出现在命令行参数里（走 stdin）', async () => {
  const calls = []
  const exec = async (file, args, o) => { calls.push({ file, args, input: o?.input }); return { code: 0, stdout: '', stderr: '' } }
  const p = createPlatform({ platform: 'darwin', exec, keychainService: 'svc' })
  await p.secrets.set('secret://alice/k', 'TOPSECRET')
  assert.equal(calls[0].file, '/usr/bin/security')
  assert.deepEqual(calls[0].args, ['-i'])
  assert.ok(!JSON.stringify(calls[0].args).includes('TOPSECRET'))
  assert.match(calls[0].input, /add-generic-password -U -s "svc" -a "alice\/k" -w "/)
  assert.ok(!calls[0].input.includes('TOPSECRET'), '值经 base64 编码')
  // 失败要抛出
  const failing = createPlatform({ platform: 'darwin', exec: async () => ({ code: 0, stdout: '', stderr: 'security: SecKeychainItemCreate failed' }) })
  await assert.rejects(() => failing.secrets.set('secret://alice/k', 'v'), /写入 Keychain 失败/)
})

test('macOS Keychain：读取、写入和删除只使用 Chorus service', async () => {
  const calls = []
  const exec = async (file, args, o) => {
    calls.push({ file, args, input: o?.input })
    if (args[0] === 'find-generic-password') return { code: 44, stdout: '', stderr: 'not found' }
    if (args[0] === 'delete-generic-password') return { code: 0, stdout: '', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const p = createPlatform({ platform: 'darwin', exec })
  assert.equal(await p.secrets.get('secret://alice/k'), null)
  assert.deepEqual(calls.map((c) => c.args[2]), ['chorus'])
  await p.secrets.set('secret://alice/k', 'new-secret')
  assert.match(calls.at(-1).input, /-s "chorus"/)
  assert.equal(await p.secrets.delete('secret://alice/k'), true)
  assert.deepEqual(calls.at(-1).args, ['delete-generic-password', '-s', 'chorus', '-a', 'alice/k'])
  assert.deepEqual(calls.filter((c) => c.args[0] !== '-i').map((c) => c.args[2]), ['chorus', 'chorus'])
})

test('macOS 自启：plist 与 launchctl 命令（dry-run，不真实注册）', async () => {
  const t = tempHome()
  try {
    const calls = []
    const p = createPlatform({ platform: 'darwin', homeDir: t.dir, uid: 501, exec: async (f, a) => { calls.push([f, ...a]); return { code: 0, stdout: '', stderr: '' } } })
    const o = { nodePath: '/usr/local/bin/node', scriptPath: '/opt/chorus/bin/chorus.js', home: '/Users/u/.chorus', logFile: '/Users/u/.chorus/logs/daemon.log' }
    const plan = await p.autostart.install(o, { dryRun: true })
    assert.equal(plan.dryRun, true)
    assert.equal(plan.kind, 'launchd')
    assert.equal(plan.files[0].path, join(t.dir, 'Library', 'LaunchAgents', `${BRAND.launchdLabel}.plist`))
    assert.match(plan.files[0].content, new RegExp(`<key>Label</key><string>${BRAND.launchdLabel}</string>`))
    assert.match(plan.files[0].content, /<string>\/opt\/chorus\/bin\/chorus\.js<\/string>/)
    assert.match(plan.files[0].content, /<key>RunAtLoad<\/key><true\/>/)
    assert.deepEqual(plan.installCommands.map((c) => c.args.slice(0, 2)), [['bootout', `gui/501/${BRAND.launchdLabel}`], ['bootstrap', 'gui/501']])
    assert.ok(plan.files[0].content.includes(`<string>${BRAND.launchdLabel}</string>`), '使用 Chorus LaunchAgent 标签')
    assert.equal(calls.length, 0, 'dry-run 不执行任何命令')
    assert.equal(existsSync(plan.files[0].path), false, 'dry-run 不写文件')
    const un = await p.autostart.uninstall({ dryRun: true })
    assert.deepEqual(un.commands[0].args, ['bootout', `gui/501/${BRAND.launchdLabel}`])
    assert.equal((await p.autostart.status()).installed, false)
    assert.ok(p.openBrowserCommand('http://127.0.0.1:1/x?a=1&b=2').cmd === 'open')
  } finally { t.cleanup() }
})

test('macOS 自启：plist 对特殊字符转义', () => {
  const p = createPlatform({ platform: 'darwin', homeDir: '/tmp/h' })
  const plan = p.autostart.plan({ nodePath: '/n', scriptPath: '/a&b/<x>.js', home: '/h', logFile: '/l' })
  assert.match(plan.files[0].content, /\/a&amp;b\/&lt;x&gt;\.js/)
})

// ---------- Windows（用 mock 执行器验证命令构造） ----------

function winPlatform(t, execImpl) {
  const calls = []
  const exec = async (file, args, o) => { calls.push({ file, args, input: o?.input }); return execImpl ? execImpl(file, args, o) : { code: 0, stdout: '', stderr: '' } }
  const chorusHome = join(t.dir, 'chorus')
  const p = createPlatform({ platform: 'win32', exec, homeDir: t.dir, env: { CHORUS_HOME: chorusHome, APPDATA: join(t.dir, 'AppData', 'Roaming') } })
  return { p, calls, chorusHome }
}

test('Windows DPAPI：加密走 stdin，密文落成员 secrets 目录；解密读回；删除', async () => {
  const t = tempHome()
  try {
    const { p, calls, chorusHome } = winPlatform(t, (file, args, o) => {
      if (args.at(-1) === POWERSHELL_SCRIPTS.encrypt) return { code: 0, stdout: 'CIPHER-' + Buffer.from(o.input).toString('hex'), stderr: '' }
      if (args.at(-1) === POWERSHELL_SCRIPTS.decrypt) return { code: 0, stdout: Buffer.from(o.input.trim().slice(7), 'hex').toString(), stderr: '' }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    })
    const ref = 'secret://alice/feishu.appSecret'
    assert.equal(await p.secrets.get(ref), null)
    await p.secrets.set(ref, 'PLAINTEXT')
    const enc = calls[0]
    assert.equal(enc.file, 'powershell.exe')
    assert.deepEqual(enc.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'])
    assert.ok(enc.args.at(-1).includes('ConvertFrom-SecureString'))
    assert.ok(!JSON.stringify(enc.args).includes('PLAINTEXT'), '明文不在命令行')
    assert.equal(enc.input, 'PLAINTEXT')
    const file = createLayout(chorusHome).memberSecretsDir('alice') + '/feishu.appSecret.dpapi'
    assert.ok(existsSync(file))
    assert.ok(!readFileSync(file, 'utf8').includes('PLAINTEXT'))
    assert.equal(await p.secrets.get(ref), 'PLAINTEXT')
    assert.ok(POWERSHELL_SCRIPTS.decrypt.includes('ConvertTo-SecureString'))
    assert.equal(await p.secrets.has(ref), true)
    assert.equal(await p.secrets.delete(ref), true)
    assert.equal(await p.secrets.delete(ref), false)
    // 内部作用域落 <home>/secrets/<scope>/
    await p.secrets.set('secret://_flow-abc/k', 'v')
    assert.ok(existsSync(join(chorusHome, 'secrets', '_flow-abc', 'k.dpapi')))
  } finally { t.cleanup() }
})

test('Windows DPAPI：加密失败抛错且不落盘', async () => {
  const t = tempHome()
  try {
    const { p, chorusHome } = winPlatform(t, () => ({ code: 1, stdout: '', stderr: 'boom' }))
    await assert.rejects(() => p.secrets.set('secret://alice/k', 'v'), /DPAPI 加密失败/)
    assert.equal(existsSync(join(chorusHome, 'members', 'alice', 'secrets', 'k.dpapi')), false)
  } finally { t.cleanup() }
})

test('Windows 自启：Register-ScheduledTask 命令构造（dry-run）', async () => {
  const t = tempHome()
  try {
    const { p, calls } = winPlatform(t)
    const o = { nodePath: 'C:\\Program Files\\nodejs\\node.exe', scriptPath: "C:\\Users\\o'brien\\chorus.js", home: 'C:\\Users\\u\\AppData\\Roaming\\chorus', logFile: 'x' }
    const plan = await p.autostart.install(o, { dryRun: true })
    assert.equal(plan.kind, 'schtasks')
    const c = plan.installCommands[0]
    assert.equal(c.cmd, 'powershell.exe')
    assert.deepEqual(c.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'])
    assert.equal(c.args.at(-2), '-EncodedCommand')
    const script = Buffer.from(c.args.at(-1), 'base64').toString('utf16le')
    assert.equal(script, plan.script)
    // 触发器与主体限定当前用户、不提权：普通用户无需管理员权限即可注册
    assert.match(script, /New-ScheduledTaskTrigger -AtLogOn -User \$me/)
    assert.match(script, /-LogonType Interactive -RunLevel Limited/)
    assert.match(script, /-ExecutionTimeLimit \(New-TimeSpan -Seconds 0\)/)
    assert.ok(script.includes(`-TaskName '${BRAND.windowsTaskName}'`) && script.includes('-Force'))
    assert.match(script, /-WindowStyle Hidden/)
    assert.ok(script.includes("o''''brien"), '路径里的单引号逐层按 PowerShell 规则转义')
    assert.ok(script.includes('start --no-open'))
    assert.ok(!JSON.stringify(plan).includes('ONLOGON'), '不再使用需要管理员的 schtasks /SC ONLOGON')
    assert.equal(calls.length, 0)
    const un = await p.autostart.uninstall({ dryRun: true })
    assert.deepEqual(un.commands[0].args, ['/Delete', '/TN', BRAND.windowsTaskName, '/F'])
  } finally { t.cleanup() }
})

test('Windows 重启助手：通过 WMI 启动独立进程并转义路径', async () => {
  const t = tempHome()
  try {
    const { p, calls } = winPlatform(t, () => ({ code: 0, stdout: '4321', stderr: '' }))
    const result = await p.process.spawnRestartHelper('C:\\Program Files\\nodejs\\node.exe', [
      "C:\\Users\\o'brien\\chorus.js",
      '__restart-helper',
      '--home',
      'C:\\Users\\u\\AppData\\Roaming\\chorus',
    ])
    assert.deepEqual(result, { pid: 4321 })
    const script = calls[0].args.at(-1)
    assert.match(script, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/)
    assert.ok(script.includes('__restart-helper'))
    assert.ok(script.includes("o''brien"), 'PowerShell 字符串中的单引号被转义')
  } finally { t.cleanup() }
})

test('Windows：打开浏览器用 rundll32（URL 里的 & 不被截断）、terminate 用 taskkill /T', async () => {
  const t = tempHome()
  try {
    const { p, calls } = winPlatform(t)
    const url = 'http://127.0.0.1:1/auth/exchange?token=a&next=/'
    assert.deepEqual(p.openBrowserCommand(url), { cmd: 'rundll32', args: ['url.dll,FileProtocolHandler', url] })
    await p.openBrowser(url)
    assert.deepEqual(calls[0], { file: 'rundll32', args: ['url.dll,FileProtocolHandler', url], input: undefined })
    // 对一个存活进程（自身）：taskkill 被调用，且先不带 /F
    await p.process.terminate(process.pid, { graceMs: 150 })
    const tk = calls.filter((c) => c.file === 'taskkill')
    assert.deepEqual(tk[0].args, ['/PID', String(process.pid), '/T'])
    assert.deepEqual(tk[1].args, ['/PID', String(process.pid), '/T', '/F'])
  } finally { t.cleanup() }
})

test('Windows：which 使用 PATHEXT，userBinDirs 含 npm 全局目录', () => {
  const t = tempHome()
  try {
    const { p } = winPlatform(t)
    assert.ok(p.userBinDirs().some((d) => d.includes(join('AppData', 'Roaming', 'npm'))))

    // npm 全局安装的每个命令行都有三份：无扩展名的 POSIX shim、.cmd、.ps1。
    // Windows 启动不了无扩展名那份（它只是 shell 脚本），which 必须返回 .cmd，
    // 否则 spawn 直接 ENOENT —— 页面上看起来就是「本机一个 agent 都没有」。
    const binDir = join(t.dir, 'AppData', 'Roaming', 'npm')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'fake-agent'), '#!/bin/sh\n')
    writeFileSync(join(binDir, 'fake-agent.cmd'), '@echo off\r\n')
    assert.equal(p.process.which('fake-agent'), join(binDir, 'fake-agent.cmd'))

    // 只装了无扩展名的 POSIX shim 时仍然能命中（'' 兜底，不丢原有能力）
    writeFileSync(join(binDir, 'only-shim'), '#!/bin/sh\n')
    assert.equal(p.process.which('only-shim'), join(binDir, 'only-shim'))
  } finally { t.cleanup() }
})

test('Windows：volumes 异步列出存在的盘符根，挂住的盘不阻塞；macOS 返回空数组', async () => {
  const t = tempHome()
  try {
    // 探测逻辑：只看 A:..Z: 里哪些是目录，不启 PowerShell、不查卷标
    const probed = createPlatform({
      platform: 'win32',
      homeDir: t.dir,
      env: { APPDATA: join(t.dir, 'AppData', 'Roaming') },
      isDir: (p) => p === 'C:\\' || p === 'D:\\' || p === 'Z:\\',
    })
    assert.deepEqual(await probed.volumes(), ['C:\\', 'D:\\', 'Z:\\'])

    // 断开的网络盘 / 没介质的可移动盘：stat 迟迟不回，逐个超时后当不存在，不能把守护进程一起挂住
    const hanging = createPlatform({
      platform: 'win32',
      homeDir: t.dir,
      env: {},
      volumeTimeoutMs: 50,
      // Q: 很慢但最终会回（真实场景里网络盘重连后会回）；超时后不应该等它
      isDir: (p) => (p === 'C:\\' ? true : new Promise((r) => setTimeout(() => r(true), 400))),
    })
    const started = Date.now()
    assert.deepEqual(await hanging.volumes(), ['C:\\'])
    assert.ok(Date.now() - started < 350, '超时的盘不拖住整体结果')

    // 注入固定结果，方便上层测试与手动验证
    const injected = createPlatform({ platform: 'win32', homeDir: t.dir, env: {}, volumes: ['Q:\\'] })
    assert.deepEqual(await injected.volumes(), ['Q:\\'])

    // macOS 所有卷都在 / 下面（外接盘在 /Volumes），不需要盘符列表
    const mac = createPlatform({ platform: 'darwin', homeDir: t.dir })
    assert.deepEqual(await mac.volumes(), [])
  } finally { t.cleanup() }
})

test('defaultExec：参数按字面传递，shell 元字符不会被执行', { skip: process.platform === 'win32' ? 'Windows 上使用 .cmd 专用用例' : false }, async () => {
  const t = tempHome()
  try {
    const script = join(t.dir, 'echo-args')
    writeFileSync(script, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
    chmodSync(script, 0o755)
    const args = ['a&b', 'x|y', '<in>', '^caret', '%PATH%', '!bang', '(paren)', 'quote"inside', 'two words']
    const r = await defaultExec(script, args)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), args)
  } finally { t.cleanup() }
})

test('defaultExec：Windows .cmd 的参数按字面传递', { skip: process.platform === 'win32' ? false : '仅在 Windows 上验证 cmd.exe 转义' }, async () => {
  const t = tempHome()
  try {
    const script = join(t.dir, 'echo-args.cmd')
    writeFileSync(script, '@echo off\r\nnode -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" %*\r\n')
    const args = ['a&b', 'x|y', '<in>', '^caret', '%PATH%', '!bang', '(paren)', 'quote"inside', 'two words']
    const r = await defaultExec(script, args)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), args)
  } finally { t.cleanup() }
})

test('atomicWriteJson：不留临时文件，权限 600', { skip: process.platform === 'win32' ? 'Windows 不使用 POSIX 权限位' : false }, () => {
  const t = tempHome()
  try {
    const f = join(t.dir, 'a', 'b.json')
    atomicWriteJson(f, { a: 1 })
    assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { a: 1 })
    assert.equal(require_stat(f) & 0o777, 0o600)
    assert.deepEqual(require_ls(join(t.dir, 'a')), ['b.json'])
  } finally { t.cleanup() }
})
import { statSync, readdirSync } from 'node:fs'
function require_stat(f) { return statSync(f).mode }
function require_ls(d) { return readdirSync(d) }
