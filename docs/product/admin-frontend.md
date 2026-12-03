# 管理页迁移到 Preact + htm

需求文档。把 `admin/public` 的界面层从手写 Web Components 换成 Preact + htm，其余不动。

## 1. 为什么换

手写组件的成本集中在渲染层：模板是字符串拼接，插值转义靠 `html` 标签函数，`Raw` 与 `String` 混用会漏（已经出过一次：`hint()` 的返回值被直接 `append` 到 DOM，页面显示 `<ocb-hint text="…">` 源码）；`data-act` / `data-bind` / `data-submit` 三套约定与 `update()` 微任务合并，每个面板都要自己维护状态签名。

Preact + htm 只替换这一层：虚节点、属性、列表 key、受控输入、组件复用由框架提供；`copy.zh.js`、`styles.css`、`core/api.js`、`core/store.js`、`mock/mock-server.js` 的行为不变。

## 2. 硬约束

| 约束 | 内容 |
| --- | --- |
| 零构建 | 不引入打包器、编译步骤或产物目录。浏览器直接加载 `.js`，`npm pack` 把静态文件原样带进包 |
| Content-Security-Policy | `index.html` 的 `default-src 'self'` 不动，不加 `unsafe-eval`、不加 `unsafe-inline` 到 `script-src` |
| 本地 vendor | Preact、hooks、htm 从 `node_modules` 复制进 `admin/public/vendor/`，运行时不从 CDN 取 |
| 外观不变 | `styles.css` 与所有 class 名不改；截图只允许字体渲染噪声差异 |
| 文案不变 | `copy.zh.js` 不改，页面不新增英文或旧术语（实例 / 后端 / OAR / 运行时 / backend / runtime） |
| 后端不变 | 不改任何 `src/` 下的代码，不改接口、契约与提示词 |
| 测试契约 | 现有 `data-testid` 全部保留；只允许文档第 7 节列出的选择器改法 |

## 3. 依赖与 vendor

devDependencies 增加 `preact ^10.29.8`、`htm ^3.1.1`。运行时依赖不变。

新增 `scripts/vendor-ui.mjs`（`npm run ui:vendor`），从 `node_modules` 复制三个文件。preact 与 htm 两份字节不改；hooks 有一处机械改写，原因见下：

| 源 | 目标 |
| --- | --- |
| `preact/dist/preact.module.js` | `admin/public/vendor/preact.module.mjs` |
| `preact/hooks/dist/hooks.module.js` | `admin/public/vendor/preact-hooks.module.mjs` |
| `htm/dist/htm.module.js` | `admin/public/vendor/htm.module.mjs` |

hooks 的构建产物第一行用裸说明符导入 preact（`from"preact"`）。浏览器解析裸说明符只能靠 import map，而 import map 只能写成内联 `<script type="importmap">`；内联脚本受 `script-src` 管，当前 CSP 只有 `default-src 'self'`，内联 import map 会被浏览器拦掉。所以复制时把这一处换成相对路径 `from"./preact.module.mjs"`，其余字节不动。这是唯一允许的改写，由 `scripts/vendor-ui.mjs` 里的字符串替换完成，不手工编辑产物；替换次数必须恰好为 1，否则脚本报错退出。

新增 `admin/public/vendor/NOTICE.md`：包名、版本、许可证（Preact MIT、htm Apache-2.0）、来源路径、刷新命令。三个 vendor 文件合计原始体积上限 24 KB。

`package.json` 的 `files` 必须覆盖 `admin/public/vendor`（现在是整个 `admin/public`，确认打包后仍在）。

## 4. 目录与职责

```text
admin/public/
  index.html            只留 <div id="app"></div> 与 <script type="module" src="./main.js">
  main.js               挂载根组件、注册路由、全局错误提示
  ui.js?                不新建；沿用 components/ 与 core/
  core/
    api.js              不改
    store.js            不改（仍是可订阅对象）
    router.js           改成导出 useRoute()：hash → {name, params, query}
    status.js           不改
    util.js             html 标签函数删除，改为 ui/html.js 的 htm 绑定；其余工具保留
    hooks.js            新增：useStore(select)、useToast()、useDialog()
  ui/
    html.js             export const html = htm.bind(h)
    hint.js             Hint 组件（原生 popover）
    dialog.js           DialogHost 与 showDialog 服务
    toast.js            顶部提示，最多 3 条、相同内容重置计时
  components/           13 个组件改成 Preact 组件，文件名沿用
  styles.css            不改
  mock/mock-server.js   不改
```

删除：`core/base.js`（`OcbElement` / `define` / `t` / 焦点恢复）、`core/util.js` 里的 `html` / `Raw` / `setHtml`、所有 `customElements.define` 调用与 `ocb-*` 自定义元素标签。`t` 改由 `ui/i18n.js` 导出（内部仍转出 `copy.zh.js` 的 `copy`，保持 `copy` 缺失键的占位符行为与 `[copy]` 警告）。

## 5. 组件映射与状态

| 现有 | 迁移后 |
| --- | --- |
| `components/app.js`（外壳、登录、SSE） | `App` 组件 + `useRoute()`，SSE 与 401 处理沿用 `core/store.js` |
| `components/wall.js` | `Wall` |
| `components/welcome.js` | `Welcome` |
| `components/wizard.js`（五步） | `Wizard` + 步骤子组件，步骤表与 `wizard.steps` 文案不变 |
| `components/agents.js` | `AgentStep` |
| `components/feishu-setup.js` | `FeishuSetup` |
| `components/github-setup.js` | `GithubSetup` |
| `components/env-vars.js` | `EnvVars` |
| `components/dirs.js` | `DirPicker` |
| `components/member.js` | `MemberPage` |
| `components/member-panels.js`（6 个面板 + 人员选择器） | `IdentityPanel`、`DirPanel`、`AccessPanel`、`ChatsPanel`、`SessionsPanel`、`LogsPanel`、`PeoplePicker` |
| `components/settings.js` | `Settings` |
| `components/ui.js`（hint / toast / dialog / spinner / 状态块） | `ui/hint.js`、`ui/toast.js`、`ui/dialog.js`、`ui/blocks.js` |

状态规则：

- 远端数据仍由 `core/store.js` 持有；组件用 `useStore((s) => 选择器)` 订阅，选择器返回值用 `useMemo` 或整对象浅比较，避免 SSE 每次推送全页重绘。
- 表单用受控组件 + 本地 `useState`；保存成功后按现有逻辑 `refreshMember`。
- 面板不再需要签名 `sig()`；是否重绘交给选择器。
- 列表渲染必须给 `key`（chatId、openId、块 id、taskId）。

## 6. 交互契约

1. **提示气泡**：`Hint({ text })`，用 `useId()` 生成 id，渲染 `<button popoverTarget={id} aria-label="更多说明">?` 与 `<div id={id} popover="auto" role="tooltip" class="hint-pop">`。宿主元素带 `data-hint=""`。默认关闭，点击后打开，位置仍由现有 `.hint-pop` 样式决定（与问号水平、垂直间距都不超过 24 px）。
2. **对话框**：`showDialog({ title, content, wide })` 保持同名同参数，`content` 改为虚节点；返回 `{ result: Promise, close(v) }`。`DialogHost` 挂在 `App` 根部，用原生 `<dialog class="dlg">` 与 `showModal()`。
3. **顶部提示**：最多 3 条，内容与 kind 相同则重置计时不新增。
4. **表格与列表**：`kv`、`list`、`chips`、`section`、`card` 等 class 不变。
5. **空状态与错误块**：`stateBlock` / `errorBlock` 的文案与 class 不变。
6. **深色模式**：只依赖 `styles.css` 的变量与 `data-theme`，不新增内联颜色。
7. **深链接**：`#/m/:id/:tab`、`#/settings`、`#/migrate`、`#/wizard`、`#/welcome` 保持可用，刷新后落在同一页。

## 7. 测试契约

必须保留的 `data-testid`（共 49 个，现状全量）：
`access-section agent-select autostart-switch bots-enabled bots-section chat-list custom-empty daemon-log dir-choose dir-path dir-pick dir-save dir-value env-add env-row ext-bots feishu-permissions feishu-ready feishu-scan github-install github-manifest github-ready github-verified log-box member-delete member-error member-fix member-toggle messages migrate-done migrate-import migrate-list migrate-restore owner-bind owner-block owner-change owner-empty owner-name people people-add permission-section persona-identity persona-instructions persona-role persona-save persona-section pick-agent pp-chat pp-ok replace-feishu replace-github session-list system-info wizard-create wizard-next`

允许的测试改动，只有这四处与两条断言：

- `test/product/admin-e2e.test.mjs` 的 `ocb-hint` 选择器改为 `[data-hint]`：
  - `ocb-hint [popover]:popover-open` → `[data-hint] [popover]:popover-open`
  - `ocb-hint button` → `[data-hint] button`
  - `document.querySelector('ocb-hint [popover]:popover-open')` → `document.querySelector('[data-hint] [popover]:popover-open')`
  - `document.querySelector('ocb-hint:has([popover]:popover-open)')` → `document.querySelector('[data-hint]:has([popover]:popover-open)')`
- `assertClean` 的 `assert.doesNotMatch(text, /<ocb-/)` 改为 `assert.doesNotMatch(text, /<\/?(div|span|button|textarea|input)\b/)`：页面可见文字里不得出现标签源码。
- 新增一条断言：任何页面都不得出现 `[object Object]`。

不允许削弱任何既有断言，不允许为了通过测试改文案或改行为。

## 8. 打包与体积

- `npm pack --dry-run` 必须包含 `admin/public/vendor/*.mjs` 与 `NOTICE.md`。
- 新增 `test/product/admin-vendor.test.mjs`：
  - 三个 vendor 文件存在，首行含 `export`；
  - 全文不含 `eval(` 与 `new Function`（CSP 无 `unsafe-eval`，出现即在浏览器里被拦）；
  - hooks 文件里不出现裸说明符 `from"preact"` 或 `from 'preact'`，且包含 `./preact.module.mjs`；
  - 三个文件合计 ≤ 24 KB；
  - `NOTICE.md` 含 `preact`、`htm` 与许可证名；
  - `package.json` 的 `files` 覆盖 `admin/public`。
- `admin/public` 下所有 `.js`（除 vendor）不得出现 `eval(` 与 `new Function`。

## 9. 验收

自动化，全部退出码 0：

- `npm run test:product`（含 `admin-e2e`、`admin-copy`、`admin-vendor`）
- `npm run test:bridge`
- `node scripts/test-skill.mjs`、`node scripts/test-prompt-ids.mjs`
- `npm run smoke:install`、`npm pack --dry-run`
- `git diff --check`

界面检查（Playwright，`?mock=1`）：

- 登录 → 智体墙 → 新建智体五步向导 → 详情六个标签 → 设置 → 迁移，逐页无控制台报错、无缺失文案键（`⟦`）、无标签源码。
- 提示气泡与问号间距 ≤ 24 px。
- 顶部提示最多 3 条。
- 刷新深链接落在同一页。
- 截图写入 `docs/product/screenshots/`，除字体噪声外与迁移前一致；本次只允许更新身份页、权限页、加入群聊页三张（迁移前刚改过这三页）。

## 10. 不做的事

- 不引入打包器、TypeScript、JSX 编译、CSS 框架或组件库。
- 不引入 `@preact/signals`、`preact/compat`、`react-router`。
- 不保留旧的自定义元素与 `OcbElement`，不做双轨并行。
- 不改后端、接口、契约、文案、样式表外观。
- 不改 `mock/mock-server.js` 的行为（可以为了导出形态调整 import 路径）。
- 不加 CSP 例外，不引 CDN，不加 `unsafe-eval`。

## 11. 交付方式

分支 `feat/admin-preact`，一个提交，提交信息说明迁移范围与验证结果；推送后用 `gh pr create --base main --head feat/admin-preact` 开 PR，PR 正文写：改了什么、行为如何保持、体积变化、测试命令与结果、风险与回滚方式（`git revert`）。不合并、不动 `main`、不改远端已有分支。
