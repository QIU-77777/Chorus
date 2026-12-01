# 管理页（T4）

目录 `admin/public/`，由守护进程静态托管。零构建：原生 ES 模块 + Web Components（Light DOM），样式用 CSS 变量与 `light-dark()`，浅色/深色跟随系统。

## 结构

| 路径 | 职责 |
|---|---|
| `index.html` `main.js` `styles.css` | 入口、样式与组件注册 |
| `copy.zh.js` | 全部界面文案（仅中文）。读取缺失的键会返回 `⟦键⟧` 并在控制台告警；`test/product/admin-copy.test.mjs` 检查代码引用的键都已定义，且文案不含旧术语 |
| `core/api.js` | 所有 `/api` 请求的唯一出口；统一错误形状（`ApiError`）、401 处理、模拟层切换 |
| `core/events.js` `core/flow.js` | SSE 订阅；向导类流程（flow）的 SSE + 1.5 秒轮询跟踪 |
| `core/store.js` `core/status.js` | 智体与智能体共享数据；运行状态到「运行中 / 需登录 / 需配置 / 已停止 / 出错」的映射 |
| `core/base.js` | 组件基类：`data-act` 点击动作、`data-bind` 输入绑定、`data-submit` 表单；嵌套组件各自处理自己的事件 |
| `components/` | `app`（外壳、登录）、`welcome`、`wall`、`wizard`（含 `feishu-setup` `github-setup` `tool-accounts` `dirs` `agents`）、`member` + `member-panels`、`settings` |
| `mock/mock-server.js` | 浏览器内模拟层，按契约形状模拟全部端点 |
| `vendor/qrcode.mjs` | qrcode-generator 2.0.4（MIT），生成二维码 |

路由为哈希路由：`#/`、`#/welcome`、`#/new?agent=<registryId>`、`#/m/<id>/<identity|directory|access|chats|sessions|logs>`、`#/settings`。

## 模拟层

打开 `/?mock=1`（有智体）或 `/?mock=empty`（无智体），可加 `&legacy=1`（多一个迁移导入后未选择智能体的智体）、`&delay=毫秒` 控制向导步骤推进速度。`?mock=0` 关闭。`window.__ocbMock` 提供 `setStatus`、`setAgent`、`emit` 等测试入口。正式使用时不会加载模拟层。

## 状态映射

错误码到页面状态的对照表在契约 `contract.md` §5.3「错误码与页面状态」，`core/status.js` 的 `STATUS_BY_CODE` 与它逐行一致（`test/product/status-map.test.mjs` 比对）。表里没有的码显示「出错」。需要用户处理的状态在智体详情头部给出直达按钮：需配置跳到「工作目录」或「身份」标签页，需登录打开登录对话框。迁移导入后 `agent.registryId='unmapped'` 的智体显示「需配置」，按钮为「选择本地 agent」，在「工作目录」页的下拉框里选择后才能保存与启动。

## 设置与常用目录

常用目录保存在守护进程设置 `favoriteDirs` 里；页面启动时若设置为空而浏览器 `localStorage` 的 `ocb.favDirs` 有旧数据，则一次性迁移进设置并删除本地副本。设置页的导入区在结果里按 `startSkipped` 给出下一步提示，卸载过旧服务后出现「恢复旧服务」（`restore-service` 端点）。

## 权限模式

智体详情「权限」页的「权限请求」：默认「每次发卡片确认」；可改为「自动放行以下类型」，类别为读取、搜索、访问网页、思考、编辑（执行命令、删除、移动永远发卡片）。热生效，不需要重启。

## 测试

`npm run test:product:admin`（已包含在 `npm run test:product`）：Playwright（`playwright-core`，驱动本机已有的 Chromium 系浏览器；可用 `OCB_TEST_BROWSER` 指定可执行文件）对临时 `OCB_HOME` 的真实守护进程做端到端冒烟，截图写入 `docs/product/screenshots/`。
