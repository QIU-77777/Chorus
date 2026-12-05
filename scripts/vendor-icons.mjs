#!/usr/bin/env node
/**
 * 把 LobeHub 官方头像（@lobehub/icons-static-avatar，MIT）落到 admin/public/icons/lobehub/。
 *
 * 为什么用这个包而不是自己拼「色底 + 白色字形」：每个品牌的头像配色是各家自己的设计
 * （Kimi 是黑底白字带一个蓝点，Claude 是橙底白花），只有官方产物能保证跟官网一致。
 * 图标包本来有一千多张，页面只需要映射表里那几十张，所以按需拷进仓库。
 *
 * 只在维护者改 src/agent/brand-map.json 后手动运行：npm run icons:vendor
 * 原图是 1280×1280、单张十几到几十 KB；这里缩到 192（头头像最大 56 CSS px，够 3 倍屏）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const MAP_PATH = join(REPO, 'src', 'agent', 'brand-map.json')
const OUT_DIR = join(REPO, 'admin', 'public', 'icons', 'lobehub')
/** 固定版本：产物入库，头像变化应当是一次可审阅的提交，而不是随 npm range 漂移 */
const PKG = '@lobehub/icons-static-avatar'
const VERSION = '2.12.0'
const SIZE = 192

function readMap() {
  let raw
  try {
    raw = readFileSync(MAP_PATH, 'utf8')
  } catch (err) {
    console.error(`读不到映射表 ${MAP_PATH}: ${err.message}`)
    process.exit(1)
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    console.error(`映射表不是合法 JSON ${MAP_PATH}: ${err.message}`)
    process.exit(1)
  }
}

/**
 * 缩放。优先用 Python 的 Pillow（跨平台、质量稳定）；没有就原样拷贝，
 * 宁可产物大一点也不让脚本在维护者机器上跑不起来。
 */
function resize(src, dest) {
  try {
    execFileSync('python3', [
      '-c',
      `from PIL import Image
im = Image.open(${JSON.stringify(src)}).convert('RGB')
im = im.resize((${SIZE}, ${SIZE}), Image.LANCZOS)
im.save(${JSON.stringify(dest)}, 'WEBP', quality=86, method=6)`,
    ])
    return 'resized'
  } catch {
    writeFileSync(dest, readFileSync(src))
    return 'copied'
  }
}

const map = readMap()
const entries = Object.entries(map).filter(([k]) => !k.startsWith('_'))
if (entries.length === 0) {
  console.error('brand-map.json 里没有可用条目')
  process.exit(1)
}

const tmp = mkdtempSync(join(tmpdir(), 'chorus-lobehub-avatar-'))
try {
  console.log(`下载 ${PKG}@${VERSION} …`)
  execFileSync('npm', ['pack', `${PKG}@${VERSION}`, '--silent'], { cwd: tmp, stdio: ['ignore', 'pipe', 'inherit'] })
  const tgz = readdirSync(tmp).find((f) => f.endsWith('.tgz'))
  if (!tgz) throw new Error('npm pack 没有产出 tgz')
  execFileSync('tar', ['xzf', tgz], { cwd: tmp })
  const srcDir = join(tmp, 'package', 'avatars')
  if (!existsSync(srcDir)) throw new Error('包结构变了：找不到 package/avatars')

  mkdirSync(OUT_DIR, { recursive: true })
  // 清掉上一版留下的 svg，避免两种资源并存
  for (const f of readdirSync(OUT_DIR)) if (f.endsWith('.svg')) rmSync(join(OUT_DIR, f))

  const icons = {}
  const missing = []
  const modes = new Set()
  for (const [registryId, spec] of entries) {
    const src = join(srcDir, `${spec.lobehub}.webp`)
    if (!existsSync(src)) {
      missing.push(`${registryId} → ${spec.lobehub}`)
      continue
    }
    modes.add(resize(src, join(OUT_DIR, `${registryId}.webp`)))
    icons[registryId] = { avatar: `/icons/lobehub/${registryId}.webp` }
  }

  writeFileSync(
    join(OUT_DIR, 'brands.json'),
    `${JSON.stringify({ version: 1, package: PKG, packageVersion: VERSION, icons }, null, 2)}\n`,
  )
  writeFileSync(
    join(OUT_DIR, 'NOTICE.md'),
    [
      '# 来源与许可',
      '',
      `本目录的智能体头像取自 [LobeHub Icons](https://github.com/lobehub/lobe-icons) 的 \`${PKG}\` ${VERSION}，MIT 许可。`,
      '',
      '文件名是 ACP 注册表条目 id。`brands.json` 是页面读的索引；没有出现在索引里的条目用注册表自带的单色图标兜底。',
      '',
      '重新生成：`npm run icons:vendor`（映射表在 `src/agent/brand-map.json`）。',
      '',
      'MIT License',
      '',
      'Copyright (c) 2023 LobeHub',
      '',
      'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:',
      '',
      'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.',
      '',
      'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
      '',
    ].join('\n'),
  )

  console.log(`已写入 ${Object.keys(icons).length} 个头像 → admin/public/icons/lobehub/（${[...modes].join('/')}）`)
  if (missing.length) {
    console.log(`映射表里有、包里没有头像（已跳过）：${missing.join('、')}`)
    process.exitCode = 2
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
