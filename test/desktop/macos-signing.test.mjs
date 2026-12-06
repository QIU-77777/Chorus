import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const hookPath = join(root, 'scripts/macos-adhoc-sign.mjs')
const hookUrl = pathToFileURL(hookPath).href

test('无证书 macOS 构建注册 afterPack ad-hoc 签名 hook', () => {
  const builder = readFileSync(join(root, 'electron-builder.yml'), 'utf8')
  assert.match(builder, /^afterPack: scripts\/macos-adhoc-sign\.mjs$/m)

  const hook = readFileSync(hookPath, 'utf8')
  assert.match(hook, /xattr/)
  assert.match(hook, /'-cr'/)
  assert.match(hook, /codesign/)
  assert.match(hook, /--force/)
  assert.match(hook, /--deep/)
  assert.match(hook, /--sign/)
  assert.match(hook, /'-'/)
  assert.match(hook, /--verify/)
})

test('macOS afterPack 强制签名并在生成安装包前验证应用', { skip: process.platform !== 'darwin' }, async (t) => {
  const { default: afterPack } = await import(hookUrl)
  const appOutDir = mkdtempSync(join(tmpdir(), 'chorus-signing-'))
  t.after(() => rmSync(appOutDir, { recursive: true, force: true }))
  const appPath = join(appOutDir, 'Chorus.app')
  const contents = join(appPath, 'Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  mkdirSync(join(contents, 'Resources'), { recursive: true })
  const executable = join(contents, 'MacOS', 'Chorus')
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Chorus</string>
<key>CFBundleIdentifier</key><string>com.qiu77777.chorus.test</string>
</dict></plist>
`)
  assert.notEqual(spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]).status, 0)

  await afterPack({
    appOutDir,
    electronPlatformName: 'darwin',
    packager: {
      platformSpecificBuildOptions: { identity: null },
      appInfo: { productFilename: 'Chorus' },
    },
  })

  const verified = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { encoding: 'utf8' })
  assert.equal(verified.status, 0, verified.stderr)
  const signature = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', appPath], { encoding: 'utf8' })
  assert.match(signature.stderr, /Signature=adhoc/)
  assert.match(signature.stderr, /Sealed Resources/)
})

test('macOS afterPack 保留 Developer ID 签名流程', { skip: process.platform !== 'darwin' }, async () => {
  const { default: afterPack } = await import(hookUrl)
  const appOutDir = mkdtempSync(join(tmpdir(), 'chorus-signing-'))
  try {
    const appPath = join(appOutDir, 'Chorus.app')
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'Chorus'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    await afterPack({
      appOutDir,
      electronPlatformName: 'darwin',
      packager: {
        platformSpecificBuildOptions: { identity: 'Developer ID Application: Example' },
        appInfo: { productFilename: 'Chorus' },
      },
    })
    const verified = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath])
    assert.notEqual(verified.status, 0)
  } finally {
    rmSync(appOutDir, { recursive: true, force: true })
  }
})
