/**
 * 本机 Claude Code 的定位与适配器 env 注入。
 *
 * 背景：claude-agent-acp 默认用它自带的 SDK 平台包（解包 363 MB），首次探测必然超时。
 * 找到用户本机的 claude 原生可执行文件后，通过 CLAUDE_CODE_EXECUTABLE 指过去，
 * 并让 npx 跳过 optional 依赖，就能既用用户的 CLI、又不下载那份 363 MB。
 *
 * 这些用例全部走注入（which / exists），不碰真实文件系统：被测逻辑只做路径判断，
 * 造真实 .exe 反而会把测试绑在杀毒软件与文件系统行为上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNativeExecutable, resolveClaudeCli, claudeLaunchEnv } from '../../src/agent/claude-cli.js'
import { detectAgent } from '../../src/agent/detect.js'
import { readSnapshot } from '../../src/agent/registry.js'

const W = 'C:\\Users\\u'

test('isNativeExecutable：启动器脚本不算可执行文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-cli-'))
  try {
    const exe = join(dir, 'tool.exe')
    const cmd = join(dir, 'tool.cmd')
    writeFileSync(exe, 'x')
    writeFileSync(cmd, 'x')
    chmodSync(exe, 0o755)
    chmodSync(cmd, 0o755)
    assert.equal(isNativeExecutable(exe), true)
    // Windows 上 .cmd 需要 shell 才能启动，适配器不能直接用它
    assert.equal(isNativeExecutable(cmd), false)
    assert.equal(isNativeExecutable(join(dir, 'missing')), false)
    assert.equal(isNativeExecutable(''), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('isNativeExecutable：Windows 只接受 exe/com，不接受 js/vbs 等启动器', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-cli-win-'))
  try {
    const exe = join(dir, 'tool.exe')
    const com = join(dir, 'tool.com')
    const js = join(dir, 'tool.js')
    const vbs = join(dir, 'tool.vbs')
    for (const file of [exe, com, js, vbs]) writeFileSync(file, 'x')
    assert.equal(isNativeExecutable(exe, 'win32'), true)
    assert.equal(isNativeExecutable(com, 'win32'), true)
    assert.equal(isNativeExecutable(js, 'win32'), false)
    assert.equal(isNativeExecutable(vbs, 'win32'), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('resolveClaudeCli：env > PATH 原生二进制 > npm 包内 claude.exe > ~/.local/bin', () => {
  const shim = join(W, 'npm', 'claude.cmd')
  const packed = join(W, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  const local = join(W, '.local', 'bin', 'claude.exe')
  const named = join(W, 'custom', 'claude.exe')
  const all = new Set([packed, local, named])
  // exists 在生产里是 isNativeExecutable：启动器脚本会被排除，这里如实模拟
  const exists = (p) => all.has(p) && p !== shim
  const base = { which: () => shim, platformId: 'win32', homeDir: W, env: {}, exists }

  // 1. npm 全局：从 bin 目录旁的 node_modules 里找到随包发布的原生二进制
  assert.deepEqual(resolveClaudeCli(base), { path: packed, source: 'npm' })
  // 2. 没有 npm 包时退到官方安装器的用户级目录
  assert.deepEqual(resolveClaudeCli({ ...base, which: () => '' }), { path: local, source: 'local' })
  // 3. 环境变量最优先，但同样只接受原生可执行文件
  assert.deepEqual(resolveClaudeCli({ ...base, env: { CLAUDE_CODE_EXECUTABLE: named } }), { path: named, source: 'env' })
  assert.deepEqual(resolveClaudeCli({ ...base, env: { CLAUDE_CODE_EXECUTABLE: shim } }), { path: packed, source: 'npm' })
  assert.deepEqual(resolveClaudeCli({ ...base, env: { CLAUDE_CODE_EXECUTABLE: join(W, 'custom', 'claude.js') }, exists: () => true }), { path: packed, source: 'npm' })
  // 4. PATH 上直接就是原生二进制时直接用
  assert.deepEqual(resolveClaudeCli({ ...base, which: () => packed }), { path: packed, source: 'path' })
  // 5. 什么都没有
  assert.equal(resolveClaudeCli({ which: () => '', platformId: 'win32', homeDir: W, env: {}, exists: () => false }), null)
})

test('claudeLaunchEnv：找到本机 CLI 才注入，且一并让 npx 跳过 optional 依赖', () => {
  const shim = join(W, 'npm', 'claude.cmd')
  const packed = join(W, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  const exists = (p) => p === packed

  // 只有 .cmd 时找不到原生二进制 → 不注入，适配器回退到它自带的 CLI
  assert.deepEqual(claudeLaunchEnv({ which: () => shim, platformId: 'win32', homeDir: W, env: {}, exists: () => false }), {})
  assert.deepEqual(claudeLaunchEnv({ which: () => shim, platformId: 'win32', homeDir: W, env: {}, exists }), {
    CLAUDE_CODE_EXECUTABLE: packed,
    // 没有这一项，npx 仍会把 SDK 的平台包（363 MB）装上，因为它只是 optional 依赖
    npm_config_omit: 'optional',
  })
})

test('detectAgent：claude 型条目把本机 CLI 注入 launch.env，其它条目不动', () => {
  const shim = join(W, 'npm', 'claude.cmd')
  const packed = join(W, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  const npx = join(W, 'nodejs', 'npx.cmd')
  const which = (bin) => (bin === 'claude' ? shim : bin === 'npx' ? npx : '')
  const exists = (p) => p === packed
  const { agents } = readSnapshot()

  const claude = agents.find((a) => a.id === 'claude-acp')
  assert.ok(claude, '快照里应有 claude-acp')
  const det = detectAgent(claude, { which, platformId: 'win32', homeDir: W, env: {}, exists })
  assert.equal(det.installed, true)
  assert.equal(det.launch.via, 'npx')
  assert.equal(det.launch.env.CLAUDE_CODE_EXECUTABLE, packed)
  assert.equal(det.launch.env.npm_config_omit, 'optional')

  // 其他走 npx 的条目（底层产品不是 claude）不应被注入
  const other = agents.find((a) => a.id === 'codex-acp')
  const det2 = detectAgent(other, { which, platformId: 'win32', homeDir: W, env: {}, exists })
  assert.equal(det2.launch?.env?.CLAUDE_CODE_EXECUTABLE, undefined)
})
