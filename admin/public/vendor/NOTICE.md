# 来源与许可

本目录是管理页的界面框架产物，由 `npm run ui:vendor`（见 `scripts/vendor-ui.mjs`）从
`node_modules` 复制；除下面写明的一处说明符改写外，字节不改。

| 文件 | 来源 | 版本 | 许可 |
| --- | --- | --- | --- |
| `preact.module.mjs` | `preact/dist/preact.module.js` | 10.29.8 | MIT |
| `preact-hooks.module.mjs` | `preact/hooks/dist/hooks.module.js` | 10.29.8 | MIT |
| `htm.module.mjs` | `htm/dist/htm.module.js` | 3.1.1 | Apache-2.0 |
| `qrcode.mjs` | `qrcode-generator` | 2.0.4 | MIT |

## 唯一的改写：hooks 的裸说明符

`preact/hooks/dist/hooks.module.js` 的第一行从裸说明符导入 preact：

```js
import{options as n}from"preact";
```

浏览器解析不了裸说明符，只能靠 import map；而 import map 只能写成内联的
`<script type="importmap">`，内联脚本受 script-src 管，而 `index.html` 的 CSP 只有
`default-src 'self'`（没有 unsafe-inline，也不为它加例外），内联 import map 会被拦掉，
模块解析直接失败。所以复制时把这一处换成相对路径：

```js
import{options as n}from"./preact.module.mjs";
```

`test/product/admin-vendor.test.mjs` 会检查这处改写：升级 preact 后若导入写法变了，
测试会立刻失败，提醒重新确认在浏览器里的解析方式。

刷新命令：`npm run ui:vendor`。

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
