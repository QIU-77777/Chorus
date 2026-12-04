# 管理页（T4）

目录 `admin/public/`，由守护进程静态托管。零构建：原生 ES 模块 + Preact + htm（产物在 `vendor/`，见 `docs/product/admin-frontend.md`），样式用 CSS 变量与 `light-dark()`，浅色与深色跟随系统，视觉规范见仓库根目录 `DESIGN.md`（xAI 风格：近黑画布、描边 pill、8px 卡片 + hairline 边框、字重 400、等宽大写眉题）。浅色是深色的极性翻转。

界面的信息架构见 `docs/product/bot-admin.md`：左栏是 Bot，每个 Bot 的默认视图是它此刻在做什么，配置分成档案、环境、账号三处。界面上这个单元叫「Bot」，接口与磁盘上仍叫 `member`。

## 结构与路由

| 路径 | 视图 |
|---|---|
| `#/` | Bot 列表（没有 Bot 时进欢迎页） |
| `#/new` | 新建向导：Bot 身份 → 大脑 → 环境 → 连接 → 确认并启动 |
| `#/m/:id` | Bot 页，默认 `workspace` |
| `#/m/:id/:tab` | `workspace` `profile` `environment` `collaborate` `account` `logs` |
| `#/m/:id/sessions/:key` | 会话详情（含「在飞书里打开这个话题」） |
| `#/runs/:runId?m=:id` | 一次运行的事实头与事件时间线（进行中按 `run.updated` 追加） |
| `#/inbox` | 待处理四类 |
| `#/envs` `#/envs/:envId` | 环境列表与编辑 |
| `#/agents` | 本地智能体目录（登录、安装） |
| `#/settings` | 设置 |
| `#/welcome` | 首次引导 |

旧深链接就地换成新地址：`identity` → `account`、`directory` → `profile`、`access` 与 `chats` → `collaborate`、`chat`、`activity` 与 `sessions` → `workspace`。

| 文件 | 职责 |
|---|---|
| `index.html` `main.js` `styles.css` | 入口、样式与根组件挂载 |
| `copy.zh.js` | 全部界面文案（仅中文）。缺失键返回 `⟦键⟧` 并告警；`test/product/admin-copy.test.mjs` 检查引用的键都已定义，且文案不含旧术语 |
| `core/api.js` | 所有 `/api` 请求的唯一出口；统一错误形状（`ApiError`）、401 处理、模拟层切换 |
| `core/router.js` | 哈希路由与旧深链接重定向 |
| `core/store.js` `core/status.js` `core/activity.js` | Bot、环境、待处理共享数据；错误码与运行状态到页面状态的映射；左栏一行活动摘要 |
| `core/runfmt.js` `core/profile.js` | 运行记录的排版；权限三态的取值 |
| `components/shell.js` | 左栏 + 主区 |
| `components/wall.js` `member.js` | Bot 列表；Bot 页头部与标签页 |
| `components/bot-*.js` | 工作台、活动摘要、本地对话、当前档案、环境、协作、账号、日志 |
| `components/run-detail.js` `inbox.js` `envs.js` | 运行详情、待处理、环境库 |
| `components/wizard.js` `agents.js` `welcome.js` `feishu-setup.js` `github-setup.js` | 向导五步与本地智能体目录 |
| `components/dirs.js` `env-vars.js` | 目录选择（单目录 / 环境多目录）与环境变量编辑 |
| `avatars.json` `ui/blocks.js` | 内置 Bot 头像与颜色；默认头像使用 OCB 图标，旧数据没有头像时优先使用本地智能体品牌图标 |
| `mock/mock-server.js` | 浏览器内模拟层，按契约形状模拟全部端点 |

## 模拟层

打开 `/?mock=1`（有 Bot）、`/?mock=empty`（没有 Bot）、`/?mock=busy`（一个在跑的任务、一条待批准、一条送达不明、一次被接力上限拦下）或 `/?mock=chat`（没有飞书连接的 Bot、本地对话历史与一条权限卡片）。可加 `&legacy=1`（多一个还没有选择本地智能体的 Bot）、`&delay=毫秒` 控制向导步骤推进速度、`&latency=毫秒` 控制请求延迟。`?mock=0` 关闭。

`window.__ocbMock` 提供测试入口：`setStatus`、`setAgent`、`setProfile`、`advanceRun`（推进在跑的任务，推完就收尾）、`inbox()`、`groupRules(id)`，以及 `members`、`profiles`、`environments`、`runs`、`approvals` 等数据。

## 新建向导

五步顺序为「Bot 身份 → 大脑 → 环境 → 连接 → 确认并启动」。第一步只填名称并选择内置头像与颜色。第四步同时提供飞书与 GitHub 配置，两者都可以跳过。跳过飞书时创建载荷使用 `feishu:null`，Bot 仍以 `start:true` 启动，并直接进入可用的本地对话。

头像只引用 `avatars.json` 里的内置预设，不上传图片。第一项是默认头像，新建 Bot 默认选中。明确选择默认头像后始终显示 OCB 默认图标；旧数据没有头像时优先使用本地智能体品牌图标，没有本地智能体时显示默认头像。

## 本地对话

Bot 页的「工作台」左侧使用 admin 本地频道，右侧显示活动摘要。页面加载 `GET /api/members/:id/admin/messages` 返回的消息与卡片，发送消息调用同一路径的 `POST`，卡片动作调用 `POST /api/members/:id/admin/cards/:cardId/actions`。`admin.message` 与 `admin.card` 的 SSE 事件直接追加到页面。点击「查看全部活动」后，在同一标签内查看完整活动记录。

本地对话不依赖飞书连接。没有飞书连接时，协作页显示连接指引，账号页显示「连接飞书」入口。

## 当前档案

档案页显示当前内容、保存状态与更新时间。`GET /api/members/:id/profile` 返回 `{profile,updatedAt}`，`PUT` 返回 `{updatedAt,changed,restartRequired}`。页面不提供档案版本下拉、历史、比较或回退控件。

## 状态映射

`core/status.js` 的 `deriveStatus` 把运行状态归为运行中、需登录、需配置、已停止、出错（另有启动中、停止中）；`botStatus` 再把运行中细分为工作中、空闲、等待处理：有待批准是等待处理，有在跑的任务是工作中，否则空闲。飞书连接展示以 `MemberView.channels.feishu` 为准；`feishu:null` 且 `channels.feishu:false` 时，不会因为缺少飞书连接而显示需配置或出错。

错误码到页面状态的对照表在契约 `contract.md` §5.3「错误码与页面状态」，`STATUS_BY_CODE` 与它逐行一致（`test/product/status-map.test.mjs` 比对）。表里没有的码显示「出错」。需要处理的错误在 Bot 页头部给出直达按钮，去处是新的标签页：账号、档案、环境，或打开本地智能体登录。

## 待处理

四类待办全部由现有数据算出，不另建状态表：批准来自待批准登记，需要处理来自运行状态，答复送达不明来自交付记录的 `uncertain`，被接力上限拦下来自 `outcome:"chain_stopped"` 的运行。左栏角标是四类之和，随 `inbox.updated` 事件更新。

## 测试

`npm run test:product:admin`（已包含在 `npm run test:product`）：Playwright（`playwright-core`，驱动本机已有的 Chromium 系浏览器；可用 `OCB_TEST_BROWSER` 指定可执行文件）对临时 `OCB_HOME` 的真实守护进程与模拟层做端到端冒烟，截图写入 `docs/product/screenshots/`。
