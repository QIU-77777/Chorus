import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binDir, installAgent, planInstall, platformKey } from '../../src/agent/install.js'

/** 造一个只回固定字节的 HTTP 服务，代替各家厂商的下载地址 */
async function fileServer(body, { status = 200 } = {}) {
  const server = createServer((req, res) => {
    if (status !== 200) return res.writeHead(status).end()
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }
}

/** 生成的假平台对象：只用到 id / homeDir / chorusHome */
function fakePlatform(id = 'darwin') {
  const home = mkdtempSync(join(tmpdir(), 'chorus-install-'))
  return {
    id,
    homeDir: home,
    chorusHome: () => join(home, '.chorus'),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

const NPX_ENTRY = { id: 'fake-acp', name: 'Fake', distribution: { npx: { package: 'fake-acp-agent@1.0.0' } } }
const UVX_ENTRY = { id: 'fake-uv', name: 'Fake UV', distribution: { uvx: { package: 'fast-agent-acp==0.10.66' } } }

test('安装计划：npx / uvx / 二进制三种分发各自成命令', () => {
  assert.equal(planInstall(NPX_ENTRY, { platformId: 'darwin', arch: 'arm64' }).kind, 'npx')
  assert.deepEqual(planInstall(NPX_ENTRY, { platformId: 'darwin', arch: 'arm64' }).steps.at(-1), ['npm', ['install', '-g', 'fake-acp-agent@1.0.0']])
  assert.equal(planInstall(UVX_ENTRY, { platformId: 'darwin', arch: 'arm64' }).kind, 'uvx')

  const bin = {
    id: 'binny',
    name: 'Binny',
    distribution: { binary: { 'darwin-aarch64': { archive: 'https://x/y.tar.gz', cmd: './bin/binny', args: ['acp'], sha256: 'abc' } } },
  }
  const plan = planInstall(bin, { platformId: 'darwin', arch: 'arm64' })
  assert.equal(plan.kind, 'binary')
  assert.equal(plan.target, 'binny')
  assert.equal(plan.cmd, 'bin/binny')

  // 没有当前平台的包时给出可读错误，列出提供了哪些平台
  assert.throws(() => planInstall(bin, { platformId: 'win32', arch: 'x64' }), /没有提供 windows-x86_64 的安装包.*darwin-aarch64/)
  assert.equal(platformKey('win32', 'x64'), 'windows-x86_64')
  assert.equal(platformKey('darwin', 'arm64'), 'darwin-aarch64')
})

test('安装执行：npx 走 npm install -g，参数原样传给执行器', async () => {
  const platform = fakePlatform()
  const calls = []
  try {
    const r = await installAgent(NPX_ENTRY, { platform, exec: async (cmd, args) => (calls.push([cmd, args]), { code: 0, stdout: '', stderr: '' }) })
    assert.equal(r.installed, true)
    assert.deepEqual(calls, [['npm', ['install', '-g', 'fake-acp-agent@1.0.0']]])
  } finally {
    platform.cleanup()
  }
})

test('安装执行：Windows 先把裸 npm 解析为 npm.cmd', async () => {
  const platform = fakePlatform('win32')
  platform.process = { which: (cmd) => (cmd === 'npm' ? 'C:\\Program Files\\nodejs\\npm.cmd' : null) }
  const calls = []
  try {
    await installAgent(NPX_ENTRY, { platform, exec: async (cmd, args) => (calls.push([cmd, args]), { code: 0, stdout: '', stderr: '' }) })
    assert.deepEqual(calls, [['C:\\Program Files\\nodejs\\npm.cmd', ['install', '-g', 'fake-acp-agent@1.0.0']]])
  } finally {
    platform.cleanup()
  }
})

test('安装执行：命令失败时把 stderr 带出来，缺运行器时给出提示', async () => {
  const platform = fakePlatform()
  try {
    await assert.rejects(
      installAgent(NPX_ENTRY, { platform, exec: async () => ({ code: 1, stdout: '', stderr: 'EACCES 权限不足' }) }),
      /安装失败（退出码 1）：EACCES 权限不足/,
    )
    await assert.rejects(
      installAgent(NPX_ENTRY, { platform, exec: async () => ({ code: -1, stdout: '', stderr: 'ENOENT npm' }) }),
      /没有找到 npm/,
    )
  } finally {
    platform.cleanup()
  }
})

test('安装执行：二进制下载、校验、解压并放到 bin 目录', async () => {
  const platform = fakePlatform('darwin')
  const work = mkdtempSync(join(tmpdir(), 'chorus-install-pkg-'))
  try {
    // 造一个带子目录的可执行文件，模拟 devin 那种 ./bin/devin 的布局
    mkdirSync(join(work, 'bin'), { recursive: true })
    writeFileSync(join(work, 'bin', 'binny'), '#!/bin/sh\necho binny\n')
    if (process.platform !== 'win32') execFileSync('chmod', ['755', join(work, 'bin', 'binny')])
    const tarPath = join(work, 'pkg.tar.gz')
    execFileSync('tar', ['-czf', tarPath, '-C', work, 'bin'])
    const bytes = readFileSync(tarPath)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const srv = await fileServer(bytes)

    const entry = {
      id: 'binny',
      name: 'Binny',
      distribution: { binary: { 'darwin-aarch64': { archive: `${srv.base}/pkg.tar.gz`, cmd: './bin/binny', sha256 }, 'darwin-x86_64': { archive: `${srv.base}/pkg.tar.gz`, cmd: './bin/binny', sha256 } } },
    }
    const logs = []
    const r = await installAgent(entry, {
      platform,
      exec: async (cmd, args) => {
        const out = JSON.parse(JSON.stringify(execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' }) || null))
        return { code: 0, stdout: String(out || ''), stderr: '' }
      },
      log: (m) => logs.push(m),
    })
    assert.equal(r.installed, true)
    assert.equal(r.binDir, join(platform.homeDir, '.local', 'bin'))
    assert.ok(existsSync(join(platform.homeDir, '.local', 'bin', 'binny')), '可执行文件已放到 bin 目录')
    assert.ok(logs.some((m) => /校验通过/.test(m)))
    await srv.close()
  } finally {
    rmSync(work, { recursive: true, force: true })
    platform.cleanup()
  }
})

test('安装执行：分发包是单个可执行文件时跳过解压直接安装', async () => {
  const platform = fakePlatform('darwin')
  const work = mkdtempSync(join(tmpdir(), 'chorus-install-bare-'))
  try {
    // 下载物与 cmd 同名（如 Antigravity 的 Windows 裸 exe）：不能再走 tar，直接放置
    const bytes = Buffer.from('#!/bin/sh\necho bare\n')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const srv = await fileServer(bytes)
    const entry = {
      id: 'bare',
      name: 'Bare',
      distribution: { binary: { 'darwin-aarch64': { archive: `${srv.base}/bare.exe`, cmd: './bare.exe', sha256 }, 'darwin-x86_64': { archive: `${srv.base}/bare.exe`, cmd: './bare.exe', sha256 } } },
    }
    const logs = []
    const r = await installAgent(entry, {
      platform,
      // tar 一旦被调用就报错：单文件分发包必须跳过解压
      exec: async () => { throw new Error('不应调用 tar：单文件分发包不走解压') },
      log: (m) => logs.push(m),
    })
    assert.equal(r.installed, true)
    assert.ok(existsSync(join(platform.homeDir, '.local', 'bin', 'bare.exe')), '裸可执行文件已放到 bin 目录')
    assert.ok(logs.some((m) => /单个可执行文件/.test(m)))
    await srv.close()
  } finally {
    rmSync(work, { recursive: true, force: true })
    platform.cleanup()
  }
})

test('安装执行：sha256 不符时中止，不留半成品', async () => {
  const platform = fakePlatform('darwin')
  const work = mkdtempSync(join(tmpdir(), 'chorus-install-bad-'))
  try {
    writeFileSync(join(work, 'binny'), 'x')
    const tarPath = join(work, 'p.tar.gz')
    execFileSync('tar', ['-czf', tarPath, '-C', work, 'binny'])
    const srv = await fileServer(readFileSync(tarPath))
    const entry = {
      id: 'binny',
      name: 'Binny',
      distribution: { binary: { 'darwin-aarch64': { archive: `${srv.base}/p.tar.gz`, cmd: './binny', sha256: '0'.repeat(64) }, 'darwin-x86_64': { archive: `${srv.base}/p.tar.gz`, cmd: './binny', sha256: '0'.repeat(64) } } },
    }
    await assert.rejects(installAgent(entry, { platform, exec: async () => ({ code: 0, stdout: '', stderr: '' }) }), /校验失败/)
    assert.equal(existsSync(join(platform.homeDir, '.local', 'bin', 'binny')), false)
    await srv.close()
  } finally {
    rmSync(work, { recursive: true, force: true })
    platform.cleanup()
  }
})

test('干跑：不下载、不执行，只说明将要做什么', async () => {
  const platform = fakePlatform()
  let called = 0
  try {
    const r = await installAgent(NPX_ENTRY, { platform, exec: async () => (called++, { code: 0, stdout: '', stderr: '' }), dryRun: true })
    assert.equal(r.dryRun, true)
    assert.equal(called, 0)
    assert.match(r.note, /通过 npm 安装/)
  } finally {
    platform.cleanup()
  }
})

test('Windows 的 bin 目录在数据目录下', () => {
  const platform = fakePlatform('win32')
  try {
    assert.equal(binDir(platform), join(platform.chorusHome(), 'bin'))
  } finally {
    platform.cleanup()
  }
})
