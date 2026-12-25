import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const read = (path) => readFileSync(join(ROOT, path), 'utf8')
const release = read('.github/workflows/desktop-release.yml')
const ci = read('.github/workflows/desktop-ci.yml')
const doc = read('docs/desktop-release.md')
const version = JSON.parse(read('package.json')).version
const escapedVersion = version.replace(/\./g, '\\.')

test('桌面发布使用根目录 electron-builder 配置', () => {
  assert.match(doc, /根目录 `electron-builder\.yml`/)
  assert.doesNotMatch(doc, /desktop\/electron-builder\.yml/)
})

test('macOS 使用 electron-builder 内置公证', () => {
  assert.match(release, /printf '%s' "\$APPLE_API_KEY" \| base64 -D > "\$key_path"/)
  assert.match(release, /echo "APPLE_API_KEY=\$key_path"/)
  assert.match(release, /echo "APPLE_API_KEY_ID=\$APPLE_API_KEY_ID"/)
  assert.match(release, /echo "APPLE_API_ISSUER_ID=\$APPLE_API_ISSUER_ID"/)
  assert.match(release, /\} >> "\$GITHUB_ENV"/)
  assert.match(release, /run: npm run desktop:build -- --mac dmg zip --publish never/)
  const signedBuild = release.split('- name: 构建并签名 macOS 应用')[1]?.split('\n      - name:')[0]
  assert.ok(signedBuild, '缺少 macOS 签名构建步骤')
  assert.doesNotMatch(signedBuild, /--config\.mac\.notarize=false/)
  assert.doesNotMatch(release, /notarytool submit|stapler staple/)
  assert.match(doc, /`notarize: true`/)
})

test('macOS 构建后验证全部架构与归档内容', () => {
  const verification = release.split('- name: 验证所有架构的签名和装订票据\n')[1]?.split('\n      - name:')[0]
  assert.ok(verification, '缺少全架构验证步骤')
  assert.match(verification, /find dist\/desktop -type d -name '\*\.app' -prune -print0/)
  assert.match(verification, /find dist\/desktop -maxdepth 1 -type f -name '\*\.zip' -print0/)
  assert.match(verification, /find dist\/desktop -maxdepth 1 -type f -name '\*\.dmg' -print0/)
  assert.match(verification, /codesign --verify --deep --strict/)
  assert.match(verification, /xcrun stapler validate/)
  assert.doesNotMatch(verification, /-print -quit/)
  assert.match(release, /dist\/desktop\/\*\.dmg[\s\S]*dist\/desktop\/\*\.zip[\s\S]*dist\/desktop\/\*\.blockmap/)
  assert.match(release, /- name: 更新公证后的自动更新校验值/)
})

test('Windows CI 与发布构建后执行打包 CLI 的 RunAsNode 冒烟', () => {
  for (const [name, workflow] of [['CI', ci], ['发布', release]]) {
    assert.match(workflow, /\$env:ELECTRON_RUN_AS_NODE\s*=\s*'1'/, `${name} 未启用 RunAsNode`)
    assert.match(workflow, /\$appRoot\s*=\s*Split-Path\s+-Parent\s+\$exe/, `${name} 未基于 EXE 目录定位 ASAR`)
    assert.match(workflow, /\$cli\s*=\s*Join-Path\s+\$appRoot\s+['"]resources\\app\.asar\\bin\\chorus\.js['"]/, `${name} 未基于 EXE 目录解析 ASAR CLI`)
    assert.match(workflow, /&\s+\$exe\s+\$cli\s+--version/, `${name} 未使用绝对路径执行 ASAR 内 CLI`)
    // 版本号从 package.json 动态读取，避免发版时漏改工作流里的硬编码断言
    assert.match(
      workflow,
      /\$expectedVersion\s*=\s*\(Get-Content package\.json -Raw \| ConvertFrom-Json\)\.version/,
      `${name} 未从 package.json 动态读取版本`,
    )
    assert.match(
      workflow,
      /\$version\s+-ne\s+\$expectedVersion/,
      `${name} 未断言 CLI 版本等于 package.json 版本`,
    )
    assert.match(workflow, /\$LASTEXITCODE/, `${name} 未检查子进程退出码`)
    // --version 不加载 ACP SDK，v0.2.1 的 zod 缺包就是这样漏过的，必须再真实 import 一次
    assert.match(workflow, /src[\\/]agent[\\/]acp-process\.js/, `${name} 未在打包产物中加载 ACP SDK`)
    assert.match(workflow, /Set-Content -Path \$probe/, `${name} 未生成 ASAR 探针脚本`)
  }
})

test('Windows 发布 NSIS 与 ZIP', () => {
  assert.match(release, /run: npm run desktop:build -- --win nsis zip --publish never/)
  assert.match(release, /dist\/desktop\/\*\.exe[\s\S]*dist\/desktop\/\*\.zip[\s\S]*dist\/desktop\/latest\.yml/)
  assert.match(release, /YAML\.load_file\("latest-mac\.yml"\)/)
  assert.match(release, /YAML\.load_file\("latest\.yml"\)/)
})

test('缺少签名 Secrets 时自动构建未签名桌面包', () => {
  assert.match(release, /id: signing/)
  assert.match(release, /signed=true/)
  assert.match(release, /signed=false/)
  assert.match(release, /--config\.mac\.identity=null/)
  assert.match(release, /--config\.mac\.notarize=false/)
  assert.match(release, /steps\.signing\.outputs\.signed == 'true'/)
  assert.match(release, /steps\.signing\.outputs\.signed != 'true'/)
  assert.match(release, /needs\.macos\.outputs\.signed/)
  assert.match(release, /needs\.windows\.outputs\.signed/)
})

test('ad-hoc 或未签名 Release 标记为 Prerelease 并注明限制', () => {
  assert.match(release, /--prerelease/)
  assert.match(release, /ad-hoc signed macOS artifacts/i)
  assert.match(release, /Gatekeeper|SmartScreen/)
})

test('Windows 更新元数据允许声明 EXE 或 ZIP', () => {
  assert.match(release, /name\.end_with\?\("\.zip"\) \|\| name\.end_with\?\("\.exe"\)/)
})

test('桌面 CI 在脚本缺失时跳过测试和构建', () => {
  assert.match(ci, /id: preflight/)
  assert.match(ci, /pkg\.scripts\?\.\["test:desktop"\]/)
  assert.match(ci, /pkg\.scripts\?\.\["desktop:build"\]/)
  assert.equal((ci.match(/if: steps\.preflight\.outputs\.enabled == 'true'/g) || []).length, 3)
  assert.match(ci, /--config\.mac\.identity=null/)
  assert.doesNotMatch(ci, /--config\.mac\.identity=-/)
})

test('本地桌面构建与发布产物不会入库', () => {
  const ignored = read('.gitignore').split(/\r?\n/).map((line) => line.trim())
  assert.ok(ignored.includes('dist/'))
  assert.ok(ignored.includes('release/'))
})

test('桌面 Release 只上传独立校验和资产', () => {
  assert.match(release, /> SHA256SUMS/)
  assert.match(release, /cp SHA256SUMS desktop-SHA256SUMS/)
  const upload = release.split('gh release upload')[1]?.split('\n')[0]
  assert.ok(upload, '缺少 Release 上传命令')
  assert.match(upload, /desktop-SHA256SUMS/)
  assert.doesNotMatch(upload, /\sSHA256SUMS(?:\s|$)/)
})
