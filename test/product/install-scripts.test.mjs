/**
 * T6：安装与卸载脚本（离线）。
 * 只做语法检查与 dry-run：不下载、不安装、不注册开机自启、不触碰真实 HOME。
 * 每次执行都把 HOME / APPDATA / CHORUS_HOME 指向临时目录，并加硬超时。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../../src/brand.js'
import { tempHome } from './helpers.mjs'

const INSTALL_DIR = fileURLToPath(new URL('../../install/', import.meta.url))
const read = (f) => readFileSync(join(INSTALL_DIR, f), 'utf8')
/**
 * 找可执行文件的绝对路径；找不到返回空串。
 *
 * 为什么不用 `have()` 之后直接写命令名：下面几条 pwsh 用例会把子进程的 PATH
 * 收紧成 /usr/bin:/bin（模拟用户机器上只有系统目录，避免安装脚本顺手找到 node），
 * 收紧之后按名字找 pwsh 就 ENOENT 了 —— spawnSync 返回 status=null，断言
 * `null !== 0` 在 macOS 运行器上一直红。这里一次解析成绝对路径，后面都用它。
 */
const whichPath = (cmd) => {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' })
  if (r.status !== 0) return ''
  const first = String(r.stdout || '').split('\n').map((x) => x.trim()).filter(Boolean)[0]
  return first || ''
}
const have = (cmd) => whichPath(cmd) !== ''
const skipSh = process.platform === 'win32' ? '脚本是 POSIX sh，Windows 运行器上没有 sh' : false

function sh(script, args, { home, path = process.env.PATH, extra = {} }) {
  return spawnSync('sh', [join(INSTALL_DIR, script), ...args], {
    env: { PATH: path, HOME: home, TMPDIR: home, SHELL: '/bin/zsh', ...extra },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

test('POSIX 脚本：sh -n 语法检查；有 shellcheck 时再跑 shellcheck', { skip: skipSh }, () => {
  for (const f of ['install.sh', 'uninstall.sh']) {
    const r = spawnSync('sh', ['-n', join(INSTALL_DIR, f)], { encoding: 'utf8', timeout: 15_000 })
    assert.equal(r.status, 0, `${f}: ${r.stderr}`)
  }
  if (have('shellcheck')) {
    for (const f of ['install.sh', 'uninstall.sh']) {
      const r = spawnSync('shellcheck', ['-s', 'sh', '-S', 'warning', join(INSTALL_DIR, f)], { encoding: 'utf8', timeout: 30_000 })
      assert.equal(r.status, 0, `${f}\n${r.stdout}`)
    }
  }
})

test('POSIX 脚本：$VAR 后紧跟非 ASCII 字符时必须写成 ${VAR}', () => {
  // macOS 自带的 bash 3.2 在非 UTF-8 locale 下会把紧跟变量的多字节字符当成变量名的
  // 一部分，`set -u` 于是报 `CHORUS_SHIM<乱码>: unbound variable`。Linux 与 UTF-8 locale
  // 不触发，所以只有 macOS 运行器会红。写成 ${VAR} 则任何 bash 与 locale 都安全。
  for (const f of ['install.sh', 'uninstall.sh']) {
    const bad = []
    read(f).split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/\$[A-Za-z_][A-Za-z0-9_]*/g)) {
        const after = line[m.index + m[0].length]
        if (after && after.charCodeAt(0) > 127) bad.push(`${f}:${i + 1}: ${m[0]} 后紧跟 ${JSON.stringify(after)} → 写成 \${${m[0].slice(1)}}`)
      }
    })
    assert.deepEqual(bad, [], bad.join('\n'))
  }
})

test('install.sh --dry-run：列出全部步骤，不修改 HOME', { skip: skipSh }, () => {
  const t = tempHome()
  try {
    const r = sh('install.sh', ['--dry-run'], { home: t.dir, extra: { CHORUS_INSTALL_UNAME: 'Darwin' } })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    for (const re of [/dry-run 模式/, /检查 Node/, /\[dry-run\] npm install -g /, /\[dry-run\] chorus start --no-open/, /\[dry-run\] chorus autostart enable/, /\[dry-run\] chorus open/]) assert.match(r.stdout, re)
    assert.deepEqual(readdirSync(t.dir), [], 'dry-run 不创建任何文件')
    const opt = sh('install.sh', ['--dry-run', '--no-open', '--no-autostart', '--package', '/tmp/x.tgz'], { home: t.dir, extra: { CHORUS_INSTALL_UNAME: 'Darwin' } })
    assert.match(opt.stdout, /npm install -g \/tmp\/x\.tgz/)
    assert.ok(!/autostart enable/.test(opt.stdout) && !/\[dry-run\] chorus open/.test(opt.stdout))
  } finally { t.cleanup() }
})

test('install.sh：创建稳定的用户级 chorus 命令入口，不依赖 npm 全局 bin 在 PATH 中', { skip: skipSh }, () => {
  const t = tempHome()
  try {
    const bin = join(t.dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'node'), '#!/bin/sh\nif [ "$1" = "-v" ]; then echo v22.0.0; exit 0; fi\nif [ "$1" = "-p" ]; then echo 22; exit 0; fi\ncase "$1" in\n  */chorus) shift; case "$1" in --version) echo 0.0.0 ;; status) exit 3 ;; *) exit 0 ;; esac ;;\n  *) exit 1 ;;\nesac\n')
    chmodSync(join(bin, 'node'), 0o755)
    writeFileSync(join(bin, 'npm'), `#!/bin/sh
if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then
  echo "$HOME/npm-prefix"
  exit 0
fi
if [ "$1" = "install" ]; then
  prefix="$HOME/npm-prefix"
  while [ $# -gt 0 ]; do
    if [ "$1" = "--prefix" ]; then prefix="$2"; shift 2; else shift; fi
  done
  mkdir -p "$prefix/bin"
  cat > "$prefix/bin/chorus" <<'EOF'
#!/bin/sh
case "$1" in
  --version) echo 0.0.0 ;;
  status) exit 3 ;;
  start|autostart|open) exit 0 ;;
esac
EOF
  chmod +x "$prefix/bin/chorus"
  exit 0
fi
exit 1
`)
    chmodSync(join(bin, 'npm'), 0o755)
    const r = sh('install.sh', ['--no-open', '--no-autostart', '--package', '/tmp/fake.tgz'], {
      home: t.dir,
      path: `${bin}:/usr/bin:/bin`,
      extra: { CHORUS_INSTALL_UNAME: 'Darwin' },
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const shim = join(t.dir, '.chorus', 'bin', 'chorus')
    assert.ok(readFileSync(shim, 'utf8').includes(join(t.dir, 'npm-prefix', 'bin', 'chorus')), 'shim 应指向真实安装位置')
    const version = spawnSync(shim, ['--version'], { encoding: 'utf8' })
    assert.equal(version.status, 0, version.stderr)
    assert.match(version.stdout, /0\.0\.0/)
    assert.match(readFileSync(join(t.dir, '.zprofile'), 'utf8'), /\.chorus\/bin/)
  } finally { t.cleanup() }
})

test('install.sh：Node 版本过低时选择下载内置 Node（dry-run，不联网）', { skip: skipSh }, () => {
  const t = tempHome()
  try {
    const bin = join(t.dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'node'), '#!/bin/sh\necho 18\n')
    chmodSync(join(bin, 'node'), 0o755)
    // PATH 里没有 brew，HOME 里没有 nvm：只剩下载这一条路径
    const r = sh('install.sh', ['--dry-run'], { home: t.dir, path: `${bin}:/usr/bin:/bin`, extra: { CHORUS_INSTALL_UNAME: 'Darwin' } })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /没有找到可用的 Node/)
    assert.match(r.stdout, /下载官方 Node 二进制到 .*\/\.chorus\/runtime/)
    assert.match(r.stdout, /校验 SHA256/)
    assert.match(r.stdout, /加入 PATH/)
  } finally { t.cleanup() }
})

test('install.sh：不支持的系统与错误选项给出中文提示并以 1 退出', { skip: skipSh }, () => {
  const t = tempHome()
  try {
    const linux = sh('install.sh', ['--dry-run'], { home: t.dir, extra: { CHORUS_INSTALL_UNAME: 'Linux' } })
    assert.equal(linux.status, 1)
    assert.match(linux.stderr, /安装失败：这个脚本只支持 macOS（当前系统：Linux）/)
    const bad = sh('install.sh', ['--bogus'], { home: t.dir })
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /不认识的选项：--bogus/)
    assert.equal(sh('install.sh', ['--help'], { home: t.dir }).status, 0)
  } finally { t.cleanup() }
})

test('uninstall.sh --dry-run：保留或删除数据目录都只显示步骤', { skip: skipSh }, () => {
  const t = tempHome()
  try {
    mkdirSync(join(t.dir, '.chorus', 'bin'), { recursive: true })
    writeFileSync(join(t.dir, '.chorus', 'bin', 'chorus'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(t.dir, '.chorus', 'bin', 'chorus'), 0o755)
    const keep = sh('uninstall.sh', ['--dry-run', '--yes'], { home: t.dir, extra: { CHORUS_INSTALL_UNAME: 'Darwin' } })
    if (process.platform === 'darwin') {
      assert.equal(keep.status, 0, keep.stdout + keep.stderr)
      assert.match(keep.stdout, /已保留数据目录/)
      assert.match(keep.stdout, /\[dry-run\] rm -f .*\/\.chorus\/bin\/chorus/)
      const rm = sh('uninstall.sh', ['--dry-run', '--remove-data'], { home: t.dir })
      assert.match(rm.stdout, /\[dry-run\] 清除钥匙串里 service=chorus/)
      assert.match(rm.stdout, /\[dry-run\] rm -rf .*\/\.chorus/)
      // npm 自己会在 HOME 下写缓存目录；dry-run 只要求数据目录与自启登记原样不动
      assert.ok(readdirSync(t.dir).includes('.chorus'), '数据目录原样保留')
      assert.ok(!readdirSync(t.dir).includes('Library'), '没有创建 LaunchAgents')
    }
  } finally { t.cleanup() }
})

test('PowerShell 脚本：UTF-8 带 BOM（Windows PowerShell 5.1 才能显示中文），不使用 Invoke-Expression', () => {
  for (const f of ['install.ps1', 'uninstall.ps1']) {
    const buf = readFileSync(join(INSTALL_DIR, f))
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${f} 缺少 BOM`)
    const text = buf.toString('utf8')
    assert.ok(!/Invoke-Expression|\biex\b/i.test(text), `${f} 不得执行动态字符串`)
    assert.match(text, /\$ErrorActionPreference = 'Stop'/)
  }
})

const pwsh = process.env.CHORUS_TEST_PWSH || whichPath('pwsh')
test('PowerShell 脚本：解析器无语法错误（有 pwsh 时运行）', { skip: pwsh ? false : '本机没有 pwsh（可用 CHORUS_TEST_PWSH 指定）' }, () => {
  const t = tempHome()
  try {
    const parser = join(t.dir, 'parse.ps1')
    writeFileSync(parser, [
      'foreach ($f in $args) { $e = $null; $t = $null',
      '[void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$t, [ref]$e)',
      'if ($e.Count) { $e | ForEach-Object { "$f`:$($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 } }',
    ].join('\n'))
    const r = spawnSync(pwsh, ['-NoProfile', '-File', parser, join(INSTALL_DIR, 'install.ps1'), join(INSTALL_DIR, 'uninstall.ps1')], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(r.status, 0, r.stdout + r.stderr)
  } finally { t.cleanup() }
})

test('PowerShell 脚本：--dry-run 不修改系统（有 pwsh 时运行）', { skip: pwsh ? false : '本机没有 pwsh' }, () => {
  const t = tempHome()
  try {
    const env = { ...process.env, ...(process.platform === 'win32' ? {} : { PROCESSOR_ARCHITECTURE: 'AMD64' }), CHORUS_HOME: join(t.dir, 'chorus'), APPDATA: join(t.dir, 'appdata'), ...(process.platform === 'win32' ? {} : { PATH: '/usr/bin:/bin' }) }
    const r = spawnSync(pwsh, ['-NoProfile', '-File', join(INSTALL_DIR, 'install.ps1'), '--dry-run', '--no-open'], { env, encoding: 'utf8', timeout: 60_000 })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /\[dry-run\] npm install -g/)
    assert.match(r.stdout, /创建稳定的 chorus 命令入口/)
    assert.match(r.stdout, /\[dry-run\] chorus start --no-open/)
    assert.deepEqual(readdirSync(t.dir), [], 'dry-run 不创建任何文件')
    const bad = spawnSync(pwsh, ['-NoProfile', '-File', join(INSTALL_DIR, 'install.ps1'), '--bogus'], { env, encoding: 'utf8', timeout: 60_000 })
    assert.notEqual(bad.status, 0)
    const shimDir = join(env.CHORUS_HOME, 'bin')
    mkdirSync(shimDir, { recursive: true })
    writeFileSync(join(shimDir, 'chorus.cmd'), '@echo off\r\n')
    const un = spawnSync(pwsh, ['-NoProfile', '-File', join(INSTALL_DIR, 'uninstall.ps1'), '--dry-run', '--yes'], { env, encoding: 'utf8', timeout: 60_000 })
    assert.equal(un.status, 0, un.stdout + un.stderr)
    assert.match(un.stdout, /移除用户级命令入口/)
  } finally { t.cleanup() }
})

test('品牌常量：脚本里写死的名字与 src/brand.js 一致，且不涉及旧桥接服务', () => {
  const sh1 = read('install.sh')
  const sh2 = read('uninstall.sh')
  const ps1 = read('install.ps1')
  const ps2 = read('uninstall.ps1')
  for (const [name, text] of Object.entries({ 'install.sh': sh1, 'uninstall.sh': sh2, 'install.ps1': ps1, 'uninstall.ps1': ps2 })) {
    assert.ok(text.includes(`${name.endsWith('sh') ? 'CHORUS_COMMAND="' : "$ChorusCommand = '"}${BRAND.command}`), `${name} 命令名`)
    assert.ok(text.includes(BRAND.displayName), `${name} 显示名`)
    if (name === 'uninstall.sh') assert.ok(text.includes(BRAND.launchdLabel), `${name} 使用 Chorus 服务名`)
  }
  assert.ok(sh2.includes(`CHORUS_LAUNCHD_LABEL="${BRAND.launchdLabel}"`))
  assert.ok(sh2.includes(`CHORUS_KEYCHAIN_SERVICE="${BRAND.keychainService}"`))
  assert.ok(sh1.includes(`CHORUS_HOME_DIR_NAME="${BRAND.homeDirName}"`))
  assert.ok(ps1.includes(`$ChorusAppDataDirName = '${BRAND.appDataDirName}'`))
  assert.ok(ps2.includes(`$ChorusTaskName = '${BRAND.windowsTaskName}'`))
})
