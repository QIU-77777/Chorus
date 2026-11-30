# 管理页（T4）

目录 `admin/public/`，由守护进程静态托管。零构建：原生 ES 模块 + Web Components（Light DOM），样式用 CSS 变量与 `light-dark()`，浅色/深色跟随系统。

## 结构

| 路径 | 职责 |
|---|---|
| `index.html` `main.js` `styles.css` | 入口、样式与组件注册 |
| `copy.zh.js` | 全部界面文案（仅中文）。读取缺失的键会返回 `⟦键⟧` 并在控制台告警；`test/product/admin-copy.test.mjs` 检查代码引用的键都已定义，且文案不含旧术语 |
| `core/api.js` | 所有 `/api` 请求的唯一出口；统一错误形状（`ApiError`）、401 处理、模拟层切换 |
| `core/events.js` `core/flow.js` | SSE 订阅；向导类流程（flow）的 SSE + 1.5 秒轮询跟踪 |
| `core/store.js` `core/status.js` | 成员与智能体共享数据；运行状态到「运行中 / 需登录 / 需配置 / 已停止 / 出错」的映射 |
| `core/base.js` | 组件基类：`data-act` 点击动作、`data-bind` 输入绑定、`data-submit` 表单；嵌套组件各自处理自己的事件 |
| `components/` | `app`（外壳、登录）、`welcome`、`wall`、`wizard`（含 `feishu-setup` `github-setup` `tool-accounts` `dirs` `agents`）、`member` + `member-panels`、`settings` |
| `mock/mock-server.js` | 浏览器内模拟层，按契约形状模拟全部端点 |
| `vendor/qrcode.mjs` | qrcode-generator 2.0.4（MIT），生成二维码 |

路由为哈希路由：`#/`、`#/welcome`、`#/new?agent=<registryId>`、`#/m/<id>/<identity|directory|access|chats|sessions|logs>`、`#/settings`。

## 模拟层

打开 `/?mock=1`（有成员）或 `/?mock=empty`（无成员），可加 `&delay=毫秒` 控制向导步骤推进速度。`?mock=0` 关闭。`window.__ocbMock` 提供 `setStatus`、`setAgent`、`emit` 等测试入口。正式使用时不会加载模拟层。

## 状态映射

契约没有规定 `MemberRuntimeStatus.error.code` 的取值。页面按下列规则归类，其余显示「出错」：

- 需登录：`auth*` / `login*` / `unauthor*` / `not_logged*`（`github_` 开头的除外），或成员已停止且本地智能体 `state=needs_login`。
- 需配置：`github_*`、含 `secret_missing` `missing` `config` `invalid_member` `cwd` `permission` `scope` `credential` 的错误码。
- 运行中但飞书长连接 `connected=false`：`state=error` 显示「出错」，否则显示「启动中」。

## 测试

`npm run test:product:admin`（已包含在 `npm run test:product`）：Playwright（`playwright-core`，驱动本机已有的 Chromium 系浏览器；可用 `OCB_TEST_BROWSER` 指定可执行文件）对临时 `OCB_HOME` 的真实守护进程做端到端冒烟，截图写入 `docs/product/screenshots/`。
