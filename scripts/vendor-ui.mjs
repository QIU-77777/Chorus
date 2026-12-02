#!/usr/bin/env node
/**
 * 把管理页的界面框架落进 admin/public/vendor/：npm run ui:vendor
 *
 * 为什么复制而不是用 CDN：index.html 的 CSP 只有 default-src 'self'，页面只从本机守护进程
 * 取资源；产物入库也让「升级框架」变成一次可审阅的提交，而不是跟着 npm range 漂移。
 *
 * 三个源文件都是包里的 ESM 构建，浏览器可直接当模块加载，没有任何构建步骤。
 * 唯一的例外是 hooks 的裸说明符，见 BARE_SPECIFIER 的注释。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const NM = join(REPO, 'node_modules')
const OUT = join(REPO, 'admin', 'public', 'vendor')

/**
 * hooks 的构建产物第一行是 `import{options as n}from"preact"` —— 一个裸说明符。
 * 浏览器解析裸说明符只能靠 import map，而 import map 只能写成内联的
 * <script type="importmap">；内联脚本受 script-src 管，而 index.html 只有
 * default-src 'self'（没有 unsafe-inline，也不该为它加例外），内联 import map 会被拦掉，
 * 模块解析直接失败。所以复制时把这一处换成相对路径，其余字节一律不动。
 */
const BARE_SPECIFIER = 'from"preact"'
const RELATIVE_SPECIFIER = 'from"./preact.module.mjs"'

const COPIES = [
  { pkg: 'preact', from: 'dist/preact.module.js', to: 'preact.module.mjs', license: 'MIT' },
  { pkg: 'preact', from: 'hooks/dist/hooks.module.js', to: 'preact-hooks.module.mjs', license: 'MIT', rewrite: true },
  { pkg: 'htm', from: 'dist/htm.module.js', to: 'htm.module.mjs', license: 'Apache-2.0' },
]

const readPkg = (name) => JSON.parse(readFileSync(join(NM, name, 'package.json'), 'utf8'))

function copy({ pkg, from, to, rewrite }) {
  let src = readFileSync(join(NM, pkg, from), 'utf8')
  if (rewrite) {
    const hits = src.split(BARE_SPECIFIER).length - 1
    if (hits !== 1) {
      console.error(`${pkg}/${from} 里 ${BARE_SPECIFIER} 出现了 ${hits} 次（期望 1 次）。`)
      console.error('新版本的导入写法变了，先确认它在浏览器里怎么解析，再更新 scripts/vendor-ui.mjs 与 NOTICE.md。')
      process.exit(1)
    }
    src = src.replace(BARE_SPECIFIER, RELATIVE_SPECIFIER)
  }
  writeFileSync(join(OUT, to), src)
  return src.length
}

function notice(versions) {
  return `# 来源与许可

本目录是管理页的界面框架产物，由 \`npm run ui:vendor\`（见 \`scripts/vendor-ui.mjs\`）从
\`node_modules\` 复制；除下面写明的一处说明符改写外，字节不改。

| 文件 | 来源 | 版本 | 许可 |
| --- | --- | --- | --- |
| \`preact.module.mjs\` | \`preact/dist/preact.module.js\` | ${versions.preact} | MIT |
| \`preact-hooks.module.mjs\` | \`preact/hooks/dist/hooks.module.js\` | ${versions.preact} | MIT |
| \`htm.module.mjs\` | \`htm/dist/htm.module.js\` | ${versions.htm} | Apache-2.0 |

## 唯一的改写：hooks 的裸说明符

\`preact/hooks/dist/hooks.module.js\` 的第一行从裸说明符导入 preact：

\`\`\`js
import{options as n}from"preact";
\`\`\`

浏览器解析不了裸说明符，只能靠 import map；而 import map 只能写成内联的
\`<script type="importmap">\`，内联脚本受 script-src 管，而 \`index.html\` 的 CSP 只有
\`default-src 'self'\`（没有 unsafe-inline，也不为它加例外），内联 import map 会被拦掉，
模块解析直接失败。所以复制时把这一处换成相对路径：

\`\`\`js
import{options as n}from"./preact.module.mjs";
\`\`\`

\`test/product/admin-vendor.test.mjs\` 会检查这处改写：升级 preact 后若导入写法变了，
测试会立刻失败，提醒重新确认在浏览器里的解析方式。

刷新命令：\`npm run ui:vendor\`。

## 许可证

Preact（MIT）：

Copyright (c) 2015-present Jason Miller

Permission is hereby granted, free of charge, to any person obtaining a copy of this software
and associated documentation files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

htm（Apache-2.0）：Copyright 2018 Google LLC，完整条款见
<https://github.com/developit/htm/blob/master/LICENSE>。
`
}

mkdirSync(OUT, { recursive: true })
const versions = { preact: readPkg('preact').version, htm: readPkg('htm').version }
let total = 0
for (const copySpec of COPIES) total += copy(copySpec)
writeFileSync(join(OUT, 'NOTICE.md'), notice(versions))
console.log(`vendor 已刷新：preact ${versions.preact} · htm ${versions.htm}，三个文件合计 ${total} 字节`)
