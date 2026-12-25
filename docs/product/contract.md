# Chorus 产品化契约（T0 产出，各任务共同遵守）

总规格见 [spec.md](spec.md)。本文是字段级的权威契约。需要变更契约时，通过 contact_supervisor 提出，不要私自修改其他任务负责的接口。

机器可读的对应物：

| 内容 | 代码位置 |
|---|---|
| 目录布局 | `src/layout.js` |
| 品牌与命令名 | `src/brand.js` |
| 智体校验与默认值 | `src/daemon/member-schema.js` |
| 路由表 | `src/daemon/routes.js`（`test/product/routes.test.mjs` 逐行比对本文 §5 的端点表） |
| 模块接口类型 | `src/daemon/context.js`、`src/agent/driver.js`、`src/identity/identity-env.js`、`src/feishu-hub/hub.js`、`src/platform/index.js` |

## 1. 任务边界与文件所有权

| 任务 | 拥有的目录与文件 | 说明 |
|---|---|---|
| T0 | `src/brand.js` `src/layout.js` `src/platform/` `src/daemon/` `bin/` `docs/product/` `test/product/` | 骨架与契约。其他任务不改这些文件；需要改动走 supervisor |
| T1 | `src/agent/`，旧后端的删除（`src/oar*.js` `src/pi.js` `src/oc.js` `admin/oar-runtimes.js` 等），`src/handler.js` 与 `src/backend.js` 的改造 | ACP 后端 |
| T2 | `src/identity/` | 身份层、GitHub App 流程、环境变量 |
| T3 | `src/feishu-hub/` | 飞书层 |
| T4 | `admin/public/` | 前端，零构建 |

每个模块的路由处理函数放在自己目录的 `routes.js`，导出对象 `routes`，键是 `METHOD /path/:param`，与 §5 完全一致。键缺失时守护进程回 501。T0 里的占位实现已把全部键登记好，各任务把占位替换成真实处理函数即可，不新增、不删除键。

## 2. 目录布局

`CHORUS_HOME`：环境变量 `CHORUS_HOME` 优先；否则 macOS `~/.chorus`，Windows `%APPDATA%\chorus`。目录权限 700，文件权限 600（Windows 不做权限位）。所有写 JSON 的地方使用 `atomicWriteJson`（先写临时文件再改名）。

```
<CHORUS_HOME>/
├── daemon.json                 { pid, port, version, startedAt }；守护进程启动时写入，正常退出时删除
├── settings.json               §4 设置
├── delegations.json            {version:1,tasks,mentions,events} 轻量主从委托与回传任务板（§5.9）
├── inbox-acks.json            {version:1, items:{<itemId>:{at,fingerprint}}} 管理页「已读」记录
├── prompts.json                用户覆盖的提示词块（内置默认在仓库根的 prompts.json，见 docs/product/prompts.md）
├── logs/daemon.log             守护进程日志；超过 5MB 轮转为 daemon.log.1
├── auth/
│   ├── pending/<sha256(token)>.json   { expiresAt }  待换取的一次性令牌（CLI 与守护进程都会写）
│   └── sessions.json           { version:1, sessions:{ <sha256(sid)>: expiresAtMs } }
├── registry/
│   ├── registry.json           ACP 注册表缓存（T1 拥有内容）
│   └── probe.json              本地 agent探测结果缓存（T1 拥有内容）
├── flows/secrets.json          { version:2, refs:[...], staged:{<ref>: expiresAtMs} } 向导暂存密钥引用与过期时间；启动时恢复未过期的手填暂存项、清理其余遗留项
├── secrets/<scope>/<key>.dpapi 仅 Windows：内部作用域（_flow-*、env-*）的 DPAPI 密文
├── environments/<id>/
│   └── environment.json        环境：工作目录与共享变量（§3.3）
└── members/<id>/
    ├── member.json             §3.2 Member（v3）
    ├── member.v1.json          v1→v2 升级时保留的旧文件原件，只用于手工排查
    ├── profile.json            当前档案与更新时间（§3.4）
    ├── state.json              智体运行态与会话索引（T1 拥有格式，见 §6.1）
    ├── group-rules.json        这个智体在各群里的规则 {version:1, rules:{<chat_id>:{text, updatedAt}}}（T0 拥有格式，见 §5.3）
    ├── peers.json              同伴通讯录 { version:1, peers:{ <open_id>:{memberId,name} } }（T3 拥有，见 §6.3）
    ├── home/                   智体沙盒 HOME（§6.2）；子进程的 HOME/USERPROFILE/XDG_CONFIG_HOME/GH_CONFIG_DIR/lark-cli 配置目录全部指向这里
    │   ├── .config/lark-cli/   LARKSUITE_CLI_CONFIG_DIR
    │   ├── .config/gh/         GH_CONFIG_DIR
    │   └── .chorus-bin/           gh 包装脚本目录（PATH 前置）
    ├── sessions/               ACP 会话落盘（会话历史只读展示的数据来源，T1 拥有格式）
    ├── runs/<yyyy-mm-dd>.jsonl 运行记录，一行一次运行（T1 拥有格式）；明细保留 30 天
    ├── traces/<runId>.json     统一执行轨迹（T1 拥有格式）；保留 30 天
    ├── usage.json              每日用量汇总，永久保留；明细删除之前先并进这里
    ├── secrets/<key>.dpapi     仅 Windows：智体密钥的 DPAPI 密文
    └── logs/member.log         智体日志
```

目录的代码出处是 `createLayout(home)`。其他模块只通过它取路径。

## 3. 智体数据模型

### 3.1 密钥引用

密钥只存引用，不落明文。引用格式 `secret://<scope>/<key>`：

- `scope`：智体 id、环境作用域 `env-<环境 id>`，或内部作用域 `_flow-<flowId>`（向导暂存，见 §5.4）。正则 `^(?:[a-z0-9][a-z0-9-]{0,31}|_[a-z0-9-]{1,48})$`。
- `key`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`。约定的 key：`feishu.appSecret`、`github.privateKey`、`github.clientSecret`、`github.webhookSecret`、`github.pat`、`env.<KEY>`。
- macOS：Keychain，service 名 `chorus`（`BRAND.keychainService`），account 为 `<scope>/<key>`，值为 UTF-8 文本的 base64。
- Windows：DPAPI 密文文件，位置见 §2。
- 智体只能引用自己的作用域、`_flow-` 暂存作用域，以及自己所引用环境的作用域 `env-<environmentId>`；环境变量只能引用本环境的作用域或 `_flow-` 暂存。校验在 `normalizeMember`（§3.2）与 `normalizeEnvironment`（§3.3）。共享环境等于共享密钥，这条是隔离边界。

### 3.2 Member（`members/<id>/member.json`）

v3 保存身份、头像、启停、环境引用与可选飞书连接：「会什么」在当前档案里（§3.4），「在哪跑」在环境里（§3.3）。

```jsonc
{
  "schemaVersion": 3,
  "id": "alice",                       // ^[a-z0-9][a-z0-9-]{0,31}$ ；创建后不可改
  "name": "Alice",                     // 显示名，1-40 字符
  "avatar": null,                      // 或 { preset:"cat-blue", background:"#DCEBFF" } / { preset:"brand", brand:"claude-acp" }
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "enabled": true,                     // 守护进程启动时是否自动拉起
  "environmentId": "pay",              // 环境 id（§3.3）；不存在时保存返回 invalid_member
  "feishu": {
    "appId": "cli_xxx",
    "domain": "feishu",                // "feishu" | "lark"
    "appSecretRef": "secret://alice/feishu.appSecret",
    "botOpenId": null,                 // 连接成功后由 T3 回填
    "botName": null,
    "ownerOpenId": null,               // 创建者
    "access": {                        // 哪些「用户」能派活给这个智体
      "mode": "owner",                 // "owner" 仅创建者 | "custom" 自定义名单 | "chat" 群内所有人 | "all" 所有人
      "allowFrom": ["ou_xxx"]          // 仅 custom 生效，open_id 数组
    },
    "bots": {                          // 群内 Bot mention 始终允许，私聊拒绝
      "maxChain": 5                    // 同一话题内连续由 Bot 触发的轮次上限，0-20（0 表示不设上限），默认 5
    }
  },
  "github": {
    "mode": "off",                     // "off" | "app" | "pat"
    "gitName": null, "gitEmail": null,
    "app": null,                       // mode=app 时：
                                       // { appId, slug, botLogin, installationId,
                                       //   privateKeyRef, clientSecretRef|null, webhookSecretRef|null }
    "pat": null                        // mode=pat 时：{ tokenRef, login }
  },
  "env": [                             // 本智体专属变量，同名时覆盖环境的（§3.3）；值进 secret://<id>/env.<KEY>
    { "key": "KIMI_API_KEY", "valueRef": "secret://alice/env.KIMI_API_KEY" }
  ]
}
```

规则：

- `env[].key`：`^[A-Z_][A-Z0-9_]{0,63}$`，智体内唯一，且不得是保留名（`PATH HOME USERPROFILE APPDATA LOCALAPPDATA TMPDIR TEMP TMP NODE_OPTIONS LD_PRELOAD DYLD_INSERT_LIBRARIES GH_TOKEN GITHUB_TOKEN GH_CONFIG_DIR GIT_CONFIG_COUNT LARKSUITE_CLI_CONFIG_DIR FEISHU_APP_ID FEISHU_APP_SECRET FEISHU_DOMAIN`，以及前缀 `XDG_ GIT_AUTHOR_ GIT_COMMITTER_ GIT_CONFIG_ CHORUS_`）。环境的共享变量用同一套规则。
- 智体配置只能通过 `MemberRegistry`（`ctx.members`）读写。`update(id, patch)` 使用 JSON Merge Patch（对象递归合并，`null` 删除键，数组与标量整体替换）；`id`、`createdAt`、`schemaVersion` 不可改。
- **运行状态不写进 member.json**，由 `ctx.supervisor.status(id)` 提供（§5.3 `MemberRuntimeStatus`）。
- 运行时视图：`ctx.members.runtime(id)` 把当前档案的 `agent` 字段与环境的**主目录**合到成员上（`agent.cwd` = 环境主目录），交给驱动层与身份层。引用的环境不存在时抛 `env_not_found`。
- `avatar`：`null`、内置预设 `{preset, background}` 或品牌头像 `{preset:"brand", brand}`。`preset` 与 `brand` 均为 `^[a-z0-9-]{1,32}$`；内置预设的 `background` 为 `^#[0-9a-fA-F]{6}$`，品牌头像忽略 `background` 且校验失败时 `field` 为 `avatar.brand`。`brand` 只做格式校验，不绑定某一时刻的注册表快照；界面从 `GET /api/agents` 派生可选列表，找不到品牌图时用智能体名称首字兜底。
- `feishu` 可以是对象或 `null`。`null` 表示未连接，Bot 仍可在 admin 本地频道启动；此时只有 `channels:{admin:true, feishu:false}`。
- 读盘：v1、v2 文件由守护进程启动时的迁移改成 v3（§13 of bot-admin.md）；成员里出现模型不认识的旧字段时静默丢弃。
- 热生效字段：`feishu.access`、`feishu.bots`、`name`、`enabled`。其余字段变化时 `PATCH` 响应带 `restartRequired:true`（`feishu.appId`、`feishu.domain`、`feishu.appSecretRef`、`github`、`env`、`environmentId`）。档案里的热生效规则见 §3.4。
- `POST /api/members` 接受 `feishu:null` 与可选 `avatar`；`PATCH /api/members/:id` 接受 `avatar`，并把 `feishu:null` 保存为明确的未连接状态。
- `PATCH` 不再接受 `agent`、`permissions`、`profile`：返回 400 `field_moved`，`field` 是这三个键之一，`message` 指向 `PUT /api/members/:id/profile`。

### 3.3 环境（`environments/<id>/environment.json`）

环境是共享对象：工作目录与共享变量配一次，多个智体引用它；成员专属变量同名时覆盖共享的。

```jsonc
{
  "schemaVersion": 1,
  "id": "pay",
  "name": "工程组",
  "createdAt": "…", "updatedAt": "…",
  "dirs": [
    { "path": "/Users/me/qiguang/pay", "primary": true },   // 主目录 = 每个新会话的 cwd
    { "path": "/Users/me/qiguang/pay-api", "primary": false }
  ],
  "env": [
    { "key": "NPM_TOKEN", "valueRef": "secret://env-pay/env.NPM_TOKEN" }
  ]
}
```

- `id`：`^[a-z0-9][a-z0-9-]{0,26}$`，最长 27 个字符（密钥作用域 `env-<id>` 加 4 个字符，总量上限 32）；**不得以 `env-` 开头**。缺省时由 `name` 生成，中文等非 ASCII 名字生成 `environment-xxxx`。
- `dirs` 1-8 项，恰好一个 `primary`；不指定时第一个为主目录。保存时逐项校验是绝对路径且是目录。
- `env[].valueRef` 只能是本环境的作用域或 `_flow-` 暂存引用。
- 删除环境时若有智体引用，返回 409 `env_in_use` 并列出 `usedBy`；删除成功时一并删除 `env-<id>` 作用域里的密钥。

### 3.4 档案（`members/<id>/profile.json`）

档案是「这个智体会什么」。文件只保存当前内容。

```jsonc
{
  "version": 1,               // 文件格式版本
  "updatedAt": "…",          // 当前档案最后保存时间
  "profile": { … }
}
```

`profile` 的字段：

```jsonc
{
  "agent": {
    "registryId": "claude-acp",
    "model": "claude-opus-5-5" | null,
    "thoughtLevel": "high" | null,           // 智能体上报的 thought_level 取值
    "extraArgs": [],
    "role": "前端审查员",                     // ≤12 字
    "instructions": "…"                      // ≤4000 字
  },
  "permissions": { "kinds": { "read": "allow", "edit": "ask", "delete": "deny" } },
  "mcpServers": [
    { "name": "sentry", "type": "http", "url": "https://mcp.sentry.dev/mcp",
      "headers": { "Authorization": "Bearer {{env.SENTRY_TOKEN}}" } },
    { "name": "gh", "type": "stdio", "command": "gh-mcp", "args": ["--readonly"],
      "env": { "GH_TOKEN": "{{env.GH_READ_TOKEN}}" } }
  ]
}
```

规则：

- 保存时只更新当前档案。内容变化时更新 `updatedAt`；内容相同时保留原 `updatedAt`，返回空 `changed`。
- `changed` 是相对保存前的字段路径列表，取值 `agent.<字段>`、`permissions.kinds`、`mcpServers`；首次创建为空数组。
- 运行记录用 `profileHash` 与 `profileUpdatedAt` 标识档案。`profileHash` 是规范化档案 JSON 的 SHA-256 前 12 位；旧运行记录里的 `profileVersion` 继续读取。
- 单条档案体积上限 64 KB（UTF-8 字节）；`mcpServers` 最多 12 个，名称唯一，`type` 只能是 `stdio`（命令 + 参数 + 变量）或 `http`（地址 + 请求头）。
- `{{env.KEY}}` 只能引用本智体的专属变量或所引用环境的共享变量，**身份层变量（飞书密钥、GitHub 令牌）不对档案开放**。引用不存在的变量时保存成功，启动时失败（`mcp_env_missing`），因为变量可以先没有后补。
- **权限策略**：本地 agent 经 ACP `session/request_permission` 申请操作时，桥接按 `permissions.kinds` 处理：`allow` 选「允许一次」，`ask` 发卡片等人点，`deny` 选它的拒绝选项（`reject_once`）；连拒绝选项都没有时按取消回答，回合以 `cancelled` 收尾。未出现的类别按 `allow`。`kinds` 的键就是 ACP 的 `ToolKind`：`read edit delete move search execute think fetch switch_mode other`，界面照原样显示英文。`kind` 缺失或认不出来时按 `other` 处理。`allow` 只选「允许一次」，不替用户做永久授权；智能体只给出 `allow_always` 时仍发卡片。
- 读盘升级：旧字段 `askKinds` 里的类别换算成 `ask`，其余 `allow`；更旧的 `autoAllowKinds` 换算成 `TOOL_KINDS - autoAllowKinds - other` 全为 `ask`，旧 `mode:'ask'` 换算成全部 `ask`。三个旧字段只在校验迁移文件时认；接口里出现时返回 400 `invalid_member`。
- 名字、`avatar`、`enabled`、`feishu`、`github`、`environmentId`、`env` 不进档案。
- `feishu.bots.maxChain` 是同一话题内连续由智体触发的运行次数上限。第「上限 + 1」次 Bot 触发的消息不受理：在话题里发一条不带 @ 的说明，并写一条 `outcome:"chain_stopped"` 的运行记录。用户消息不计入，且把计数清零。取值必须是 0-20 的整数，0 表示不设上限（不做拦截），否则 400 `invalid_member`（`field` 为 `feishu.bots.maxChain`）。

## 4. 设置（`settings.json`）

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `port` | `int 1024-65535 \| null` | `null` | 守护进程端口；null 用 `BRAND.defaultPort`(18733)，被占用时由系统分配，实际端口以 `daemon.json` 为准 |
| `autostart` | bool | false | 开机自启（launchd / 任务计划程序） |
| `openBrowserOnStart` | bool | true | `chorus start` 是否打开浏览器 |
| `logLevel` | `debug\|info\|warn\|error` | `info` | |
| `registryUrl` | https URL | 官方注册表地址 | T1 读取 |
| `larkCliPath` | `string \| null` | null | 自定义 lark-cli 路径；T3 读取 |
| `favoriteDirs` | `string[]` | `[]` | 目录选择器的常用目录：绝对路径、不重复、最多 12 个；页面首次加载时把浏览器 `localStorage` 里旧的常用目录一次性迁移进来，之后以这里为准 |

## 5. 守护进程 HTTP API

### 5.1 通用约定

- 只监听 `127.0.0.1`。`Host` 头必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 403 `bad_host`。
- 认证：浏览器打开 `GET /auth/exchange?token=<一次性令牌>`，令牌 10 分钟有效、只能用一次，成功后下发 Cookie `chorus_sid=<sid>; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000` 并 302 到 `next`（只接受以 `/` 开头的站内路径，默认 `/`）。令牌无效、过期或已用过：403 页面。
- 令牌来源：守护进程启动后由 `chorus start/open` 写入 `auth/pending/`（CLI 与守护进程同一机制）。
- 除表中 auth 为 `public`、`state` 的端点外，所有请求需要有效 Cookie，否则 401 `{error:'unauthorized'}`。
- 写请求（非 GET/HEAD）若带 `Origin` 头，必须与本服务同源，否则 403 `bad_origin`。
- 请求体与响应体都是 UTF-8 JSON（`Content-Type: application/json`）；请求体上限 1MB，超出 413 `body_too_large`；非法 JSON 400 `invalid_json`。
- 时间字段一律 ISO-8601 UTC 字符串。
- 错误响应统一为 `{ "error": "<snake_case 错误码>", "message": "<简体中文说明>", ...附加字段 }`。常用错误码：

| HTTP | error | 含义 |
|---|---|---|
| 400 | `invalid_request` / `invalid_json` / `invalid_member` / `invalid_settings` / `invalid_path` | 参数问题；`invalid_member` 与 `invalid_settings` 带 `field` |
| 400 | `secret_ref_expired` | 向导暂存的密钥已失效，需要重新验证；带 `field`（如 `feishu.appSecretRef`、`github.app.privateKeyRef`）与 `label` 指明具体密钥 |
| 401 | `unauthorized` | 无有效会话 |
| 403 | `bad_host` / `bad_origin` / `forbidden` | 来源不被允许 |
| 404 | `not_found` / `member_not_found` / `flow_not_found` | |
| 405 | `method_not_allowed` | |
| 409 | `member_exists` / `flow_finished` | |
| 413 | `body_too_large` | |
| 500 | `internal_error` / `start_failed` | |
| 501 | `not_implemented` | 契约已登记、负责任务尚未实现；带 `owner`（`T1`/`T2`/`T3`/`T5`） |

- 各任务自己的错误码用小写蛇形，并在本文件「各模块错误码」登记（见 §5.9）。

### 5.2 端点总表

「负责」列表示处理函数的实现者。`auth`：`session` 要 Cookie；`public` 无需认证；`state` 由处理函数用 flow 的一次性 state 校验（浏览器从 GitHub 重定向回来时 SameSite=Strict 的 Cookie 不会被带上）。`test/product/routes.test.mjs` 解析下表，与 `ROUTES` 逐行比对。

<!-- ENDPOINTS:BEGIN -->
| 方法 | 路径 | 负责 | auth | 用途 |
|---|---|---|---|---|
| GET | `/healthz` | T0 | public | 存活检查：`{ok:true, name, version}` |
| GET | `/auth/exchange` | T0 | public | 一次性令牌换 Cookie |
| POST | `/auth/request` | T0 | public | 为本机登录页申请新的完整登录链接 |
| POST | `/api/auth/logout` | T0 | session | 注销当前会话 |
| GET | `/api/session` | T0 | session | 会话信息 |
| GET | `/api/events` | T0 | session | SSE 事件通道 |
| GET | `/api/system` | T0 | session | 版本、平台、端口、自启状态 |
| POST | `/api/system/autostart` | T0 | session | 开启/关闭开机自启 |
| GET | `/api/settings` | T0 | session | 读取设置 |
| PATCH | `/api/settings` | T0 | session | 修改设置 |
| GET | `/api/logs` | T0 | session | 守护进程日志尾部 |
| GET | `/api/fs/dirs` | T0 | session | 目录选择器：列出子目录 |
| GET | `/api/fs/drives` | T0 | session | 目录选择器：可切换的盘符（Windows） |
| POST | `/api/secrets/stage` | T0 | session | 暂存手填密钥，返回引用 |
| GET | `/api/flows/:id` | T0 | session | 读取 flow 状态 |
| DELETE | `/api/flows/:id` | T0 | session | 取消 flow |
| POST | `/api/flows/:id/recheck` | T0 | session | 立即重新检测 |
| POST | `/api/flows/:id/input` | T0 | session | 向 flow 提交用户输入 |
| GET | `/api/members` | T0 | session | 智体列表 |
| POST | `/api/members` | T0 | session | 创建智体 |
| GET | `/api/members/:id` | T0 | session | 智体详情 |
| PATCH | `/api/members/:id` | T0 | session | 修改智体 |
| DELETE | `/api/members/:id` | T0 | session | 删除智体 |
| POST | `/api/members/:id/start` | T0 | session | 启动智体 |
| POST | `/api/members/:id/stop` | T0 | session | 停止智体 |
| POST | `/api/members/:id/restart` | T0 | session | 重启智体 |
| GET | `/api/members/:id/status` | T0 | session | 智体运行状态 |
| GET | `/api/members/:id/logs` | T0 | session | 智体日志尾部 |
| GET | `/api/members/:id/group-rules` | T0 | session | 这个智体在各群里的规则 |
| PUT | `/api/members/:id/group-rules/:chatId` | T0 | session | 写某个群的规则；空串删除 |
| GET | `/api/members/:id/routines` | T1 | session | 例行任务列表 |
| POST | `/api/members/:id/routines` | T0 | session | 新建例行任务 |
| GET | `/api/members/:id/routines/:routineId` | T0 | session | 例行任务详情 |
| PATCH | `/api/members/:id/routines/:routineId` | T0 | session | 修改例行任务 |
| DELETE | `/api/members/:id/routines/:routineId` | T0 | session | 删除例行任务与触发令牌 |
| POST | `/api/members/:id/routines/:routineId/run` | T1 | session | 立即运行一次 |
| POST | `/api/members/:id/routines/:routineId/token` | T2 | session | 生成或轮换触发令牌 |
| GET | `/api/members/:id/routines/:routineId/runs` | T1 | session | 例行任务运行历史 |
| POST | `/api/routines/trigger` | T1 | token | 本机令牌触发 |
| GET | `/api/members/:id/profile` | T0 | session | 当前档案与更新时间 |
| PUT | `/api/members/:id/profile` | T0 | session | 保存当前档案 |
| GET | `/api/environments` | T0 | session | 环境列表（含引用它的智体 id） |
| POST | `/api/environments` | T0 | session | 新建环境 |
| GET | `/api/environments/:envId` | T0 | session | 环境详情 |
| PATCH | `/api/environments/:envId` | T0 | session | 修改目录、名称；`restartRequired` 列出受影响的智体 |
| DELETE | `/api/environments/:envId` | T0 | session | 删除；被引用时 409 `env_in_use` |
| POST | `/api/environments/:envId/env` | T2 | session | 添加共享变量 |
| PUT | `/api/environments/:envId/env/:key` | T2 | session | 替换共享变量的值 |
| DELETE | `/api/environments/:envId/env/:key` | T2 | session | 删除共享变量 |
| GET | `/api/agents` | T1 | session | 本地 agent目录 |
| POST | `/api/agents/scan` | T1 | session | 重新扫描 |
| GET | `/api/agents/:registryId` | T1 | session | 单个智能体详情与探测结果 |
| GET | `/api/agents/:registryId/install-guide` | T1 | session | 安装指引 |
| GET | `/api/agents/:registryId/models` | T1 | session | 可选模型 |
| POST | `/api/agents/:registryId/login` | T1 | session | 创建登录 flow |
| GET | `/api/members/:id/sessions` | T1 | session | 会话历史列表（只读） |
| GET | `/api/members/:id/sessions/:key/messages` | T1 | session | 单个会话的消息（只读） |
| GET | `/api/members/:id/sessions/:key/trace` | T1 | session | 会话的多轮统一轨迹 |
| POST | `/api/members/:id/admin/messages` | T1 | session | 向 admin 本地会话发送一条消息 |
| GET | `/api/members/:id/admin/messages` | T1 | session | admin 会话历史与当前临时卡片 |
| POST | `/api/members/:id/admin/cards/:cardId/actions` | T1 | session | 提交 admin 卡片动作 |
| GET | `/api/members/:id/runs` | T1 | session | 运行记录列表，游标分页 |
| GET | `/api/members/:id/runs/:runId` | T1 | session | 一次运行的事实与事件时间线 |
| GET | `/api/members/:id/runs/:runId/trace` | T1 | session | 一次运行的统一轨迹 |
| POST | `/api/members/:id/runs/:runId/cancel` | T1 | session | 中止正在运行的任务 |
| GET | `/api/members/:id/usage` | T1 | session | 每日运行数与用量（汇总 + 最近 30 天明细） |
| POST | `/api/members/:id/env` | T2 | session | 添加环境变量 |
| PUT | `/api/members/:id/env/:key` | T2 | session | 更新环境变量的值 |
| DELETE | `/api/members/:id/env/:key` | T2 | session | 删除环境变量 |
| GET | `/api/members/:id/identity` | T2 | session | 身份注入预览（只含变量名与路径） |
| POST | `/api/github/app-flows` | T2 | session | 创建 GitHub App 的 flow |
| GET | `/github/manifest/:flowId` | T2 | session | 浏览器页面：自动提交 Manifest 到 GitHub |
| GET | `/github/callback` | T2 | state | GitHub 创建 App 后的回调 |
| GET | `/github/installed` | T2 | state | GitHub App 安装完成后的回调 |
| POST | `/api/github/credentials/verify` | T2 | session | 校验手填的 App 或 PAT |
| GET | `/api/members/:id/github` | T2 | session | 智体 GitHub 身份状态 |
| GET | `/api/members/:id/github/installations` | T2 | session | App 的安装与可访问仓库 |
| GET | `/api/feishu/requirements` | T3 | session | 所需权限与事件订阅清单 |
| POST | `/api/feishu/setup-flows` | T3 | session | 创建「扫码创建飞书应用」flow |
| POST | `/api/feishu/existing-app/verify` | T3 | session | 校验已有应用的 appId 与 secret，返回 flow |
| POST | `/api/feishu/permission-checks` | T3 | session | 为某个应用创建权限检测 flow |
| POST | `/api/feishu/lark-cli/ensure` | T3 | session | 检查并准备 lark-cli |
| GET | `/api/members/:id/chats` | T3 | session | 智体所在的群 |
| GET | `/api/members/:id/chats/:chatId/members` | T3 | session | 群智体（用户与智体分桶） |
| GET | `/api/members/:id/bot-candidates` | T3 | session | Bot 候选列表：本机智体与已识别的外部智体 |
| GET | `/api/members/:id/invite` | T3 | session | 把智体拉进新群的指引 |
| GET | `/api/inbox` | T0 | session | 四类待办：批准、需要处理、答复送达不明、被接力上限拦下 |
| POST | `/api/inbox/approvals/:requestId` | T1 | session | 管理页作答一条授权申请，`{decision:'allow'\|'deny'}` |
| POST | `/api/inbox/ack` | T0 | session | 「已读」，`{itemId}`：四类待办都可以用它关闭 |
<!-- ENDPOINTS:END -->

**静态资源**（不经路由表，由 HTTP 服务直接处理）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/icons/lobehub/<registryId>.webp` | 智能体官方头像（LobeHub Icons，MIT），由 `npm run icons:vendor` 生成在 `admin/public/icons/lobehub/` 并静态托管；同一目录的 `brands.json` 是索引，页面启动时读一次 |

头像只有两种：`brands.json` 里有官方头像的用头像，没有的用名字首字。

### 5.3 T0 端点详情

**`GET /healthz`** → `{ok:true, name:'@qiu77777/chorus', version}`。

**`GET /api/session`** → `{authenticated:true, expiresAt}`。

**`GET /api/system`** → `{name, command, version, platform:'darwin'|'win32', node, pid, startedAt, port, home, autostart:{installed,loaded,path}, memberCount}`。

**`POST /api/system/autostart`** 请求 `{enabled:boolean, dryRun?:boolean}` → `{enabled, dryRun, plan?, autostart}`。`dryRun:true` 只返回将执行的命令与文件，不执行。

**`GET/PATCH /api/settings`**：见 §4。PATCH 只接受已知键，任何值不合法整体拒绝（400 `invalid_settings`，带 `field`）；返回完整设置。

**`GET /api/logs?lines=200`** → `{lines:string[]}`（`lines` 1-2000）。**`GET /api/members/:id/logs`** 同。

**群规则**（`members/<id>/group-rules.json`，`{version:1, rules:{<chat_id>:{text, updatedAt}}}`，原子写入；文件损坏当作空表）：

- `GET /api/members/:id/group-rules` → `{rules:{<chatId>: text}}`。成员不存在 404 `member_not_found`。
- `PUT /api/members/:id/group-rules/:chatId`，请求 `{text}`，`text` 为空串表示删除该群规则 → `{rules}`（写完之后的全表）。
  - `text` 不是字符串 400 `invalid_request`；超过 4000 字 400 `invalid_request`（`field` 为 `text`）。
  - `chatId` 只校验格式（`^oc_[A-Za-z0-9]+$`），**不校验群是否存在**：群清单只有成员在运行时才能从飞书取，而群规则应当能在被拉进群之前先写好。格式不对 400 `invalid_request`（`field` 为 `chatId`）。
  - 规则在每个群只由本智体收到，Bridge 每回合现读，保存即生效，不要求重启。

**待处理**（规格见 `docs/product/bot-admin.md` §8）：

- `GET /api/inbox` → `{counts:{approval, attention, uncertain, chain}, items:[{id, type, memberId, memberName, chatId?, chatName?, at, title, detail?, requestId?, toolKind?, runId?, taskId?, fix?}]}`。四类全部现算，按批准、需要处理、送达不明、被接力上限拦下的顺序排列，同类内最新在前。`id` 形如 `approval:<requestId>`、`attention:<memberId>`、`routine:<memberId>:<routineId>`、`uncertain:<memberId>:<taskId>`、`chain:<memberId>:<runId>`；需要处理一类用本节的错误码表归类，`fix` 是表里的去处。例行任务已删除时，对应跳过记录的 `fix` 为 `null`，详情会注明任务已删除。
- `POST /api/inbox/ack` 请求 `{itemId}` → `{ok:true}`。四类待办都可以「已读」：`uncertain:` 写交付记录的 `acknowledgedAt`，`chain:` 写运行记录的 `acknowledgedAt`；`approval:`、`attention:` 与 `routine:` 写入 `inbox-acks.json`。已读只关闭待办，不代替权限决定，也不修改成员状态。重复确认保留第一次的时间；条件指纹变化后，同一成员的新待办会重新出现。其他类别 400 `invalid_request`，找不到 404 `not_found`。

**`GET /api/fs/dirs?path=<绝对路径>&hidden=0|1`** → `{path, parent:string|null, home, entries:[{name, path}]}`。只列目录，默认不含以点开头的目录；指向目录的符号链接与 Windows junction 也算目录。路径缺省为用户主目录。`parent` 在盘根为 `null`（Windows 上 `C:\\` 没有上一级），所以盘符要另取。

**`GET /api/fs/drives`** → `{drives:string[]}`。目录选择器的盘符列表，Windows 上形如 `["C:\\\\", "D:\\\\"]`，macOS 为空数组（所有卷都在 `/` 下，不走这个接口也能逐级点到）。单独成接口而不是塞进 `/api/fs/dirs`：原目录在已断开的网络盘上时，目录读取会失败，选择器仍需要盘符与路径输入才能自救。探测异步、逐盘 500ms 超时，结果缓存 30 秒；断开的网络盘不会阻塞守护进程。

**`POST /api/secrets/stage`** 请求 `{key, value}` → `{ref, expiresAt}`。`ref` 形如 `secret://_flow-s<hex>/<key>`，30 分钟有效。用于「已有应用」手填 appSecret、PAT 等：前端提交明文一次，之后创建智体时只传 `ref`。未过期的手填暂存密钥在守护进程重启后恢复，不会被重启误清；到期后仍由清扫删除。

**智体**

`MemberView` = Member（§3.2）加：

```jsonc
{
  "status": { … },                     // MemberRuntimeStatus
  "avatar": null,                      // 与 Member.avatar 相同
  "channels": { "admin": true, "feishu": true },
  "environmentName": "工程组",          // 环境的显示名；环境被删时为 null
  "env": [{ "key": "NPM_TOKEN", "configured": true }],   // 只回变量名，值只写不读
  "agent": { "registryId": "claude-acp", "model": "…|null", "role": "前端审查员" },
                                        // 只读便利副本，给左栏与状态判断用；档案本身从 GET /profile 取
  "activeRuns": 1, "queuedRuns": 2, "pendingApprovals": 1, "lastRun": null
                                        // 由运行记录与待批准登记补充（见 bot-admin.md §11）
}
```

档案字段（本地智能体、模型、思考强度、权限策略、MCP）不在 `MemberView` 里，改它们走 `PUT /profile`。

`MemberRuntimeStatus`：

```jsonc
{
  "id": "alice",
  "state": "stopped",     // stopped | starting | running | stopping | error
  "since": "ISO-8601",
  "error": null,          // { code, message, owner? }：state=error 时存在
  "feishu": null          // running 时为 FeishuHub.status(id)：{connected, state, error}
}
```

- `GET /api/members` → `{members: MemberView[]}`（按创建时间升序）。`MemberView` 另带活动摘要：`activeRuns`（正在跑几次）、`queuedRuns`（排队几条）、`pendingApprovals`（等着批准的条数）、`lastRun`（`{at, outcome}` 或 `null`，最近一次运行）。
| `agent_unmapped` | T1 | 需配置 | directory |
| `agent_not_installed` | T1 | 需配置 | directory |
| `invalid_member` | T0 | 需配置 | directory |
| `secret_missing` | T2 / T3 | 需配置 | identity |
| `mcp_env_missing` | T1 | 需配置 | profile |
| `env_not_found` | T0 | 需配置 | environment |
| `bot_identity_unknown` | T3 | 需配置 | identity |
| `bot_disabled` | T3 | 需配置 | identity |
| `invalid_credentials` | T3 | 需配置 | identity |
| `github_not_installed` | T2 | 需配置 | identity |
| `github_not_app` | T2 | 需配置 | identity |
| `github_app_incomplete` | T2 | 需配置 | identity |
| `github_error` | T2 | 需配置 | identity |
| `installation_not_found` | T2 | 需配置 | identity |
| `invalid_private_key` | T2 | 需配置 | identity |
- `DELETE /api/members/:id`：先停止，再删除智体目录与名下全部密钥。→ `{ok:true}`。
- `POST .../start`：写 `enabled:true` 后启动；失败时返回对应错误并把状态置为 `error`，`MemberRuntimeStatus.error.code` 与响应的 `error` 一致。装配链上抛出的带业务错误码（小写蛇形）的异常保留其码（如 `secret_missing`），Node 系统错误码（`ENOENT` 等）和未知异常记为 `start_failed`。`.../stop`：写 `enabled:false` 后停止。`.../restart`。三者都返回 `MemberRuntimeStatus`。

**错误码与页面状态**

智体墙与智体详情把 `MemberRuntimeStatus` 归为五种页面状态：运行中、需登录、需配置、已停止、出错（另有启动中、停止中两个过渡态）。下表是 `error.code` 到页面状态的完整对照；前端 `admin/public/core/status.js` 按这张表判断，`test/product/status-map.test.mjs` 逐行比对。表里没有的码一律按「出错」展示并显示原始说明。「去处」是智体详情里引导用户修复的标签页。

<!-- STATUS-CODES:BEGIN -->
| error.code | 来源 | 页面状态 | 去处 |
|---|---|---|---|
| `auth_required` | T1 | 需登录 | login |
| `agent_unmapped` | T1 | 需配置 | profile |
| `agent_not_installed` | T1 | 需配置 | profile |
| `invalid_member` | T0 | 需配置 | environment |
| `mcp_env_missing` | T1 | 需配置 | profile |
| `env_not_found` | T0 | 需配置 | environment |
| `secret_missing` | T2 / T3 | 需配置 | account |
| `bot_identity_unknown` | T3 | 需配置 | account |
| `bot_disabled` | T3 | 需配置 | account |
| `invalid_credentials` | T3 | 需配置 | account |
| `github_not_installed` | T2 | 需配置 | account |
| `github_not_app` | T2 | 需配置 | account |
| `github_app_incomplete` | T2 | 需配置 | account |
| `github_error` | T2 | 需配置 | account |
| `installation_not_found` | T2 | 需配置 | account |
| `invalid_private_key` | T2 | 需配置 | account |
| `start_failed` | T0 | 出错 | — |
| `agent_start_failed` | T1 | 出错 | — |
| `passthrough_unreadable` | T2 | 出错 | — |
| `github_unreachable` | T2 | 出错 | — |
| `ws_start_failed` | T3 | 出错 | — |
| `ws_error` | T3 | 出错 | — |
| `network_error` | T3 | 出错 | — |
| `feishu_bad_response` | T3 | 出错 | — |
| `feishu_api_error` | T3 | 出错 | — |
| `timeout` | T3 | 出错 | — |
| `member_not_found` | T0 | 出错 | — |
| `internal_error` | T0 | 出错 | — |
<!-- STATUS-CODES:END -->

`state` 不是 `error` 时的归类规则：

| 条件 | 页面状态 |
|---|---|
| `state=starting` / `stopping` | 启动中 / 停止中（过渡态） |
| `state=running` 且 `feishu.state='error'` | 用 `feishu.error.code` 查上表，表里没有则「出错」 |
| `state=running` 且 `feishu.connected=false`（连接中） | 启动中 |
| `state=running` | 运行中 |
| `state=stopped` 且 `agent.registryId='unmapped'` | 需配置（尚未选择本地 agent；去处 profile，按钮「选择本地智能体」） |
| `state=stopped` 且本地 agent目录里该智能体 `state='needs_login'` | 需登录 |
| 其他 `state=stopped` | 已停止 |

**档案**

- `GET /api/members/:id/profile` → `{ profile, updatedAt }`。
- `PUT /api/members/:id/profile` 请求 `{ profile }` → `{ updatedAt, changed, restartRequired }`。内容相同时保留当前 `updatedAt`，`changed` 为空数组。`restartRequired` 在 `agent.registryId`、`agent.extraArgs` 或 `mcpServers` 变化且智体正在运行时为 true。
- 校验失败 400 `invalid_member`，`field` 取值如 `agent.role`、`permissions.kinds.execute`、`mcpServers[0].url`、`profile`（体积超限）。

**环境**

- `GET /api/environments` → `{ environments:[EnvironmentView] }`（按创建时间升序）。
- `EnvironmentView` = `{ id, name, dirs:[{path, primary}], env:[{key, configured:true}], usedBy:[memberId], createdAt, updatedAt }`。共享变量同样只回变量名。
- `POST /api/environments` 请求 `{ id?, name, dirs }` → 201 `EnvironmentView`；`id` 已存在 409 `env_exists`。
- `GET /api/environments/:envId` → `EnvironmentView`；不存在 404 `env_not_found`。
- `PATCH /api/environments/:envId` 请求 `{ name?, dirs? }` → `{ environment, restartRequired:[memberId] }`，`restartRequired` 是引用它且正在运行的智体。
- `DELETE /api/environments/:envId` → 204；有智体引用时 409 `env_in_use`（`usedBy`）。删除成功时一并删除 `env-<id>` 作用域里的密钥。

**Flow**（§5.4）：`GET/DELETE /api/flows/:id`、`POST /api/flows/:id/recheck`、`POST /api/flows/:id/input`（请求体由各 flow kind 定义）。

### 5.4 向导类长流程：flow 模式

所有向导类长流程（扫码建应用、GitHub App 创建、智能体登录、已有应用校验、权限检测）使用同一模式：

1. `POST` 某个创建端点 → **202** + `Flow`。
2. 前端轮询 `GET /api/flows/:id`（建议 1.5 秒）或订阅 SSE `flow.updated`。
3. 终态 `done` / `failed` / `cancelled` 后，flow 在 30 分钟内仍可读取，之后消失（404 `flow_not_found`）。flow 总有效期默认 60 分钟。

`Flow`：

```jsonc
{
  "id": "fl1a2b3c…",          // "fl" + 18 位小写十六进制
  "kind": "feishu.setup",     // 各 kind 见 §5.5-§5.8
  "state": "pending",         // pending | running | awaiting_user | done | failed | cancelled
  "step": "init",             // 步骤标识，取值由 kind 定义
  "data": {},                 // 展示数据（二维码链接、权限清单…）；不含密钥
  "result": null,             // done 时的结果；密钥只以引用出现
  "error": null,              // failed 时 { code, message }
  "createdAt": "ISO", "updatedAt": "ISO", "expiresAt": "ISO"
}
```

- `awaiting_user`：流程在等用户在浏览器、飞书或 GitHub 里操作；前端显示 `data` 里的指引并继续轮询。
- `POST /api/flows/:id/recheck`：立即重新检测一次（如权限是否已配好），返回最新 Flow；kind 不支持时 400 `flow_no_recheck`。
- `POST /api/flows/:id/input`：向 flow 提交用户输入；kind 不接受时 400 `flow_no_input`；已结束 409 `flow_finished`。
- `DELETE /api/flows/:id`：取消（触发 `signal` 中止、清理暂存密钥）；已结束的 flow 原样返回。
- 密钥暂存：flow 拿到的密钥用 `handle.storeSecret(key, value)` 存入作用域 `_flow-<flowId>`，result 里只放引用。创建智体时引用被过户（§5.3）。flow 终止、过期或守护进程重启后，未被过户的 flow 作用域密钥会被删除；手填暂存密钥（`_flow-s<hex>`，`POST /api/secrets/stage`）按 `expiresAt` 跨正常重启保留，过期后清扫删除（`flows/secrets.json`）。过户是一批引用先全部预检再统一写入与删除，任一失效不会消耗其余有效密钥。
- 实现者使用 `ctx.flows.start({kind, owner, params, run, onRecheck?, onInput?})`，`run(handle)` 里调 `handle.update({state, step, data})`、`handle.succeed(result)`、`handle.fail(code, message)`，并监听 `handle.signal`。run 抛出的错误自动变成 `failed`，错误码取 `err.code`（缺省 `flow_failed`）。

### 5.5 SSE：`GET /api/events`

- `?topics=flow,member` 可选，只接收这些前缀的事件。
- 首条事件 `hello`：`{lastEventId, resync}`。`resync:true` 表示断线期间有事件已不在缓冲区，前端应重新拉取列表。
- 重连带 `Last-Event-ID` 时回放缓冲区（最近 200 条）里更新的事件。每 15 秒一条注释心跳。
- 事件类型（`event:` 字段；`data:` 为 JSON）：

| type | data |
|---|---|
| `member.created` / `member.updated` / `member.removed` | `{id}` |
| `member.status` | `{id, status: MemberRuntimeStatus}` |
| `flow.updated` | `{flow: Flow}` |
| `agents.updated` | `{registryId, state}`（T1 发出：探测状态变化） |
| `member.message` | `{id, chatId?, sessionKey, role, summary}`（T1 可选，用于详情页实时会话） |
| `run.started` / `run.updated` / `run.ended` | `{id, channel:'admin'|'feishu', run: RunSummary}`（T1 发出：运行开始、进度、结束；`run.updated` 每秒最多一条） |
| `admin.message` | `{id, memberId, chatId, text, at}`（admin 最终文本；载荷里的 `id` 是消息 id） |
| `admin.card` | `{id, memberId, chatId, card, at}`（admin 卡片新建或更新；更新保留原 id） |
| `inbox.updated` | `{counts: {approval, attention, uncertain, chain}}`（待办数量变化时发出） |

模块发事件：`ctx.events.emit(type, data)`；data 不得含密钥明文。

### 5.6 T1 端点（本地 agent与会话历史）

**`AgentCatalogEntry`**（`GET /api/agents` → `{agents: AgentCatalogEntry[], scannedAt, registryFetchedAt}`）：

```jsonc
{
  "registryId": "claude-acp",
  "name": "Claude Code", "description": "…", "icon": "https://…|null",
  "state": "ready",            // ready 可添加 | needs_login 去登录 | not_installed 未安装 | error
  "installed": true, "loggedIn": true,   // loggedIn 无法判断时为 null
  "version": "1.2.3|null", "binPath": "/…|null",
  "authMethods": [{"id":"…","name":"…","type":"agent|terminal|env_var"}],
  "loginCapability": "acp|terminal|none",   // acp：可走 ACP authenticate；terminal：需要终端；none：页面只显示「可用 / 需登录」
  "distribution": ["npx","uvx","binary"],
  "installGuide": {"command":"npm i -g …|null","url":"https://…|null"},
  "group": "available|login|more"      // 页面分组：可添加 / 去登录 / 折叠在「更多」
}
```

- 通过 npx 跑适配器的条目（如 `claude-acp`）：若本机已有 Claude Code 的原生可执行文件（npm 包内 `bin/claude.exe`、官方向安装器的 `~/.local/bin/claude`、或 `CLAUDE_CODE_EXECUTABLE`），探测会把 `CLAUDE_CODE_EXECUTABLE` 指向它，并给 npx 带上 `npm_config_omit=optional`。于是不会下载适配器自带的 SDK 平台包（解包 363 MB），页面上报的 `version` 也是用户本机 CLI 的版本。代价是首次装适配器仍要下载约 71 MB（一分钟上下），所以 npx / uvx 型条目的探测超时是 3 分钟，其他类型仍用默认值。
- `GET /api/agents/:registryId` → 单个 `AgentCatalogEntry`，未知 id 404 `not_found`。
- `POST /api/agents/scan` → 202 `{scanId}`；结果通过 SSE `agents.updated` 与随后的 `GET /api/agents` 获得。
- `GET /api/agents/:registryId/install-guide` → `{url, steps:string[]}`。安装指引一律指向官方安装说明（hint 的 `installUrl` 优先，注册表的 `website`/`repository` 兜底）——Chorus 只扫描和使用用户自己安装并登录的 CLI，不代装任何智能体；装好后点「重新扫描」即被发现。没有 `command` 字段。
- `GET /api/agents/:registryId/models` → `{models:[{id,name}], default:string|null, thoughtLevel:{configId, options:[{id,name}], current}|null, mcp:{http:boolean}}`；agent 不提供模型列表时 `models:[]`。`thoughtLevel` 只在智能体上报了 `category:"thought_level"` 的会话配置项时非 null，界面据此决定是否显示思考强度下拉；`mcp.http` 来自握手声明的 MCP 能力，决定档案里能不能加 `http` 类型的 MCP 服务器。
- `POST /api/agents/:registryId/login` 请求 `{methodId?:string}` → 202 `Flow`（kind `agent.login`）。步骤：`starting` → `awaiting_user`（`data:{url?, code?, message}`）→ `done`（`result:{loggedIn:true}`）。失败 `failed`，`error.code` 如 `login_unsupported`、`login_timeout`、`login_failed`。登录判定在握手之外还做一次**真实调用验证**（issue #116）：智能体自报已登录时，用默认模型发一个极小 prompt 确认真的能调通——验证被拒则 `login_failed`，message 带智能体的原始错误原文（如 `Invalid credential`）。运行期回合因认证失败被打断后，agent 目录条目回卷为 `needs_login` 并带原始错误，直到登录或成功回合恢复。
- `GET /api/members/:id/sessions?limit=50&cursor=…` → `{sessions:[{key, kind:'admin'|'chat'|'thread', chatId, chatName|null, threadId|null, title|null, updatedAt, messageCount}], nextCursor|null}`。admin 会话键为 `admin:<memberId>`。
- `GET /api/members/:id/runs?limit=30&cursor=…&outcome=…` → `{runs: RunSummary[], nextCursor|null}`，最新在前，`cursor` 不透明（当前实现为偏移量）。`RunSummary`：`{runId, memberId, sessionKey, chatId, chatName, threadRootId, trigger:{type:'user'|'bot'|'schedule'|'manual'|'unknown', name, openId?, appId?, addressed?}, profileHash, profileUpdatedAt, profileVersion?, model, thoughtLevel, startedAt, endedAt, steps, tokens:{input, output, cacheRead}|null, outcome, outcomeDetail, delivery:{segments, confirmedAt, uncertain}|null}`。`outcome` 取值 `delivered` `pass` `uncertain` `failed` `cancelled` `chain_stopped` `interrupted`，运行中为 `null`。存储见 §2 的 `runs/` 与 `usage.json`。- `GET /api/members/:id/runs/:runId` → `{run: RunSummary, events:[{at, type:'text'|'thought'|'tool_call'|'tool_update'|'permission'|'plan', …}]}`。运行中的事件取自内存，已结束的取自会话消息上的 `events`；没有 `runId` 的旧消息不给时间线。不存在 404 `not_found`。
- `GET /api/members/:id/runs/:runId/trace` → `{turn:TraceTurn|null, truncated:boolean}`。没有轨迹的旧运行返回 `{turn:null, truncated:false}`。
- `GET /api/members/:id/sessions/:key/trace?limit=20&before=…` → `{turns:TraceTurn[], nextCursor:string|null}`。每页选取最近的轨迹，页内按 `startedAt` 正序返回；`before` 使用上一页的 `nextCursor`。
- `POST /api/members/:id/runs/:runId/cancel` → `{ok:true, cancelled:true}`，与飞书 `/stop` 同一个动作；运行已结束 409 `run_not_active`。
- `GET /api/members/:id/usage?days=7` → `{days:[{date:'yyyy-mm-dd', runs, tokens:{input, output, cacheRead}, outcomes:{<outcome>: n}}]}`，从早到晚，没有运行的天给零。
- `POST /api/inbox/approvals/:requestId` 请求 `{decision:'allow'|'deny'}` → `{handled:true}`。允许 = 这次申请的「允许一次」，拒绝 = 拒绝选项，没有拒绝选项时按取消。作答后原频道卡片改成「已在管理页处理」：飞书调用 `patchCard`，admin 再次发送 `admin.card`。已经作答过或申请已不在 409 `approval_gone`，同一个 `requestId` 不会执行第二次。
- `GET /api/members/:id/sessions/:key/messages?limit=100&before=…` → `{messages:[{id, role:'user'|'assistant'|'system', text, senderName|null, at, toolSummary|null, runId?}], nextBefore|null}`。`:key` 需要 URL 编码。
- `POST /api/members/:id/admin/messages` 请求 `{text}` → 202 `{messageId}`。消息进入 `admin:<memberId>` 会话，与飞书共用 Bridge、ACP 进程、队列和权限策略。Bot 未运行时返回 409 `member_not_running`。
- `GET /api/members/:id/admin/messages?limit=100&before=…` → `{messages:[…], cards:[{id, memberId, chatId, card, at}]}`。消息来自会话历史；卡片只含当前进程中的临时卡片。Bot 未运行时返回 409 `member_not_running`。
- `POST /api/members/:id/admin/cards/:cardId/actions` 请求 `{action:string, value:object}` → 与飞书卡片回调相同的 `{toast}`。服务端把动作名与 value 合成 `{a:action, ...value}` 后交给同一个 `Bridge.onCardAction`。admin 卡片是飞书卡片 2.0 的简化投影：`{type, title, detail, actions:[{action, value, label}], status}`；卡片不存在返回 404，Bot 未运行时返回 409 `member_not_running`。

admin 与飞书可以同时运行，发送端按 `chatId` 的 `admin:` 前缀选择频道。未配置飞书连接的 Bot 只启动 ACP 与 admin Bridge，`status.feishu` 为 `null`。admin 文本通过 `admin.message` 推送，权限与队列卡片通过 `admin.card` 推送，不调用飞书接口，也不添加飞书表情。重启后会话历史保留，临时卡片与待批准登记随进程清空。

### 5.7 T2 端点（身份）

- 环境变量分两处：**环境的共享变量**（`/api/environments/:envId/env`）与**智体专属变量**（`/api/members/:id/env`）。同名时专属变量覆盖共享的（注入顺序见 §6.2）。
- `POST /api/environments/:envId/env` 请求 `{key, value}` → 201 `EnvironmentView`。值写入 `secret://env-<环境 id>/env.<KEY>`。`PUT /api/environments/:envId/env/:key` 请求 `{value}` → `EnvironmentView`；`DELETE` 删除变量与密钥，返回删除后的 `EnvironmentView`。变量名重复 409 `env_key_exists`，不存在 404 `env_not_found`，保留名 400 `invalid_member`（`field:'env[i].key'`）。
- `POST /api/members/:id/env` 请求 `{key, value}` → 201 `{key, valueRef, restartRequired}`。值写入 `secret://<id>/env.<KEY>`，更新 member.json（经 `ctx.members.update`），返回后 `restartRequired` 由前端按智体状态提示。`PUT .../:key` 请求 `{value}`；`DELETE` 同时删除密钥。错误码同上。读盘升级：旧字段 `toolAccounts[{name, envKey, valueRef}]` 换算成 `env[{key: envKey, valueRef}]`，`PATCH` 里不再认。
- `GET /api/members/:id/identity` → IdentityEnv.describe 的结果（§6.2）。`env[].source` 取 `feishu`、`github`、`environment`（环境的共享变量）、`env`（智体专属变量）、`sandbox`、`passthrough`；只含变量名，不含值。
- `POST /api/github/credentials/verify` 请求 `{mode:'pat', token}` 或 `{mode:'app', appId, privateKey, installationId?}` → `{ok:boolean, login?, botLogin?, installationId?, installations?:[…], error?:{code,message}, stagedRefs:{token?|privateKey?}}`。明文只进入请求体并立即暂存，响应只回引用。`installationId` 可留空并统一以字符串返回/保存，由后端与界面使用 `installations` 的第一个安装；App 尚未安装到任何账号时返回 `ok:false` 与 `github_not_installed`，不暂存私钥。成员令牌解析遇到缺 `installationId` 的旧配置时同样回退到第一个安装。
- `POST /api/github/app-flows`（App Manifest 流程）请求 `{appName, owner:{type:'user'|'org', login?}, memberId?}` → 202 `Flow`（kind `github.app`）。步骤与 `data`：
  1. `awaiting_user` / `step:'open_manifest'`：`data:{openUrl}`，`openUrl` 是本机的 `GET /github/manifest/:flowId`（该页面自动 POST manifest 到 GitHub；manifest 的 `redirect_url` 指向本机 `/github/callback`，`setup_url` 指向 `/github/installed`，均带一次性 `state`）。
  2. 用户在 GitHub 确认后浏览器回到 `/github/callback?code=…&state=…`。服务端用 `state` 找到 flow，换取凭证，密钥经 `storeSecret` 暂存，页面显示「已创建，请回到 Chorus」。
  3. `awaiting_user` / `step:'install'`：`data:{installUrl, appSlug, botLogin}`，引导用户选择安装仓库；`GET /github/installed?installation_id=…&state=…` 回调后进入检测。
  4. `step:'verify'`：检测安装与可访问仓库；`recheck` 可手动触发。
  5. `done`：`result:{github:{mode:'app', app:{appId, slug, botLogin, installationId, privateKeyRef, clientSecretRef, webhookSecretRef}, gitName, gitEmail}, repositories:[{fullName}]}`，可直接作为智体创建载荷的 `github` 字段。
- `GET /api/members/:id/github` → `{mode, botLogin|null, installationId|null, tokenValid:boolean|null, checkedAt|null, error|null}`；`GET .../github/installations` → `{installations:[{id, account, repositorySelection:'all'|'selected', repositories:[{fullName}]}]}`。
- `/github/*` 的 `state` 路由：校验失败返回 400 HTML 页面，不泄漏 flow 信息。

### 5.8 T3 端点（飞书）

- `GET /api/feishu/requirements` → `{scopes:[{scope, reason, required}], events:[{event, reason}], callbacks:[{callback, reason}], subscriptionMode, copyText:string}`。`required:false` 的权限缺失不阻塞向导。`copyText` 是可一键复制的完整清单：权限部分是开放平台「权限管理 → 批量导入」接受的 JSON，后面是订阅方式、事件、回调的文字说明。
- `POST /api/feishu/lark-cli/ensure` → 202 `Flow`（kind `feishu.cli`，step `check`/`install`），`result:{path, version, managed:boolean}`。查找顺序：设置 `larkCliPath` > `<CHORUS_HOME>/tools/lark-cli`（守护进程用 npm 自装）> PATH；都没有且有 npm 时安装到数据目录。所有子进程调用带硬超时。失败码 `lark_cli_unavailable` / `lark_cli_install_failed`。
- `POST /api/feishu/setup-flows`（扫码创建智体，决策 6）请求 `{domain?:'feishu'|'lark', name?:string}` → 202 `Flow`（kind `feishu.setup`）。`name` 保留但不生效：应用名由飞书的创建页面决定。

  **实现方式**：守护进程直接调用飞书「应用注册」设备流程接口（`lark-cli config init --new` 底层的同一个接口：`POST https://accounts.feishu.cn/oauth/v1/app/registration`，国际版 `accounts.larksuite.com`），不起 `lark-cli` 子进程。原因：lark-cli 拿到凭证后把 appSecret 加密存入自己的配置目录，外部取不出明文；直接走接口可同时拿到 appId、appSecret 与创建者 open_id，也不会写入系统钥匙串或真实 lark-cli 配置。lark-cli 的实测输出（1.0.90）：stdout 为空；stderr 为 ASCII 二维码、`打开以下链接配置应用:`、`https://open.feishu.cn/page/cli?user_code=XXXX-XXXX&…`、`等待配置应用...`，之后每 5 秒轮询注册接口。

  `step` 序列（`state` 与 `data` 如下，`data` 为浅合并，已过期的字段会被置 null）：
  1. `scan`（`running` → `awaiting_user`）：`data:{verificationUrl, userCode, qrText, expiresAt}`。`qrText` 与 `verificationUrl` 相同，前端自行渲染二维码；`expiresAt` 是 ISO 时间。用户在浏览器（或飞书扫码）里确认创建。
  2. `permissions`：检测权限与长连接订阅。必需项与可选项都就绪则直接进入下一步；否则 `awaiting_user`，`data:{missingScopes, missingOptionalScopes, missingOptionalDetails:[{scope, reason}], optionalOnly, missingEvents, indeterminate, copyText, consoleUrl, consoleUrls:{app,permissions,events,bot}, checkError}`。仅缺可选项（`required:false`，如 `im:message.group_msg`）时 `optionalOnly:true`，向导同样停下来说明缺哪项、影响什么能力，用户可去开放平台开通（后台自动检测前进）或向 `POST /api/flows/:id/input` 提交 `{confirm:true}` 选择「仍然继续」。`copyText` 只含缺失项（含缺失的可选项）；`consoleUrl` 是应用直达链接。flow 每 5 秒后台检测，也可 `recheck`，配好后自动前进。`indeterminate:true` 表示飞书没有返回已开通权限（无法判断），此时 `missingScopes` 列出全部必需权限，用户配好后向 `POST /api/flows/:id/input` 提交 `{confirm:true}` 放行。公开接口无法用应用凭证自动开通权限与事件订阅，所以没有「自动开启」动作，以检测加清单为准；具体订阅了哪些事件接口查不到，`missingEvents` 只反映长连接订阅方式是否启用。
  3. `verify`：读取智体信息。应用没有启用智体能力时 `awaiting_user`，`data:{botDisabled:true, message, consoleUrl}`（智体能力页），启用后自动继续。
  4. `done`：`result:{appId, domain, appSecretRef, botOpenId, botName, ownerOpenId}`。`appSecretRef` 为 `_flow-` 暂存引用；`domain` 以飞书返回的租户品牌为准；`ownerOpenId` 是扫码创建者本人的 open_id（本应用视角）。
  失败码：`registration_unavailable`（飞书暂不可用）、`registration_denied`（用户在浏览器里取消）、`registration_expired`（二维码过期）、`registration_failed`、`invalid_credentials`。
  **创建者 open_id 的来源：扫码流程。** 创建智体时前端把 `result.ownerOpenId` 填进 `feishu.ownerOpenId`，`allowFrom` 缺省即为 `[ownerOpenId]`，默认仅创建者本人能使唤智体。「已有应用」入口拿不到创建者，`ownerOpenId` 为 null；此时智体在 allowFrom 补上人之前没有任何人能使唤它，前端应引导用户启动智体后从「群智体」里勾选（群智体接口不受 allowFrom 限制）。
- `POST /api/feishu/existing-app/verify` 请求 `{appId, appSecret?, appSecretRef?, domain?}`（`appSecret` 与 `appSecretRef` 二选一，同时给或都不给 400 `invalid_request`；`appSecretRef` 只能是 `_flow-` 暂存引用，别的作用域 403 `forbidden`；明文只在此请求出现，立即暂存）→ 202 `Flow`（kind `feishu.verify`）。step：`credentials`（换取令牌，失败码 `invalid_credentials`/`secret_ref_expired`）→ `permissions`（同上）→ `verify`（同上）→ `done`，`result` 同 setup，`ownerOpenId` 恒为 null。
- `POST /api/feishu/permission-checks` 请求 `{appId, appSecretRef, domain?}` 或 `{memberId}` → 202 `Flow`（kind `feishu.permissions`，一次性，直接 `done`），`result:{ok, missingScopes, missingEvents, missingOptionalScopes, indeterminate, copyText, consoleUrl}`。
- `GET /api/members/:id/chats` → `{chats:[{chatId, name, avatar|null, memberCount|null, joinedAt|null, defaultHandoff}]}`；智体必须在运行，否则 409 `member_not_running`。`memberCount`、`joinedAt` 飞书群列表接口不返回，恒为 null。`defaultHandoff` 是本群当前的默认接手人（未 @ 时由谁接手，见 §10.7）：`{appId, name, local}|null`，取自群里最新一条发送者是智体的 Pin 消息；`local` 表示这个飞书应用就在本机，`name` 取本机成员的机器人名，别的机器上的智体只用认到的名字，认不到时为空串。没有人 Pin 智体的消息、或读取 Pin 失败时是 null。只读，Chorus 不提供设置入口。
- `GET /api/members/:id/chats/:chatId/members` → `{users:[{openId, name, avatar|null}], bots:[{openId, name, avatar|null, appId}]}`，两个桶来自飞书两个不同接口（`/members` 只返回用户，`/members/bots` 只返回智体）。不在该群 404 `chat_not_found`。智体条目里的 `openId` 是**本应用视角**下的 open_id，`appId` 只有在消息里认出来过才有值；`avatar` 恒为 null。
- `GET /api/members/:id/bot-candidates` → `{bots:[{appId, name, source, memberId?}]}`，`source` 为 `member`（本机智体，带 `memberId`）或 `external`（从群消息里认到的外部智体）。按 `appId` 去重，本机来源优先。智体未运行时只剩本机来源。
- `GET /api/members/:id/invite` → `{botName, appId, steps:string[], deepLink|null, qr|null}`。`steps` 是飞书内的操作指引（中文，可直接显示）；`deepLink` 是与智体私聊的 applink（`https://applink.feishu.cn/client/bot/open?appId=…`）；飞书没有「创建群并拉入智体」的链接，`qr` 恒为 null。智体不必在运行。

`auth: token` 只用于 `POST /api/routines/trigger`。请求头为 `Authorization: Bearer <例行任务触发令牌>`，由处理函数校验；该令牌不能访问其它接口或静态页面。`public` 与 `state` 的现有语义保持不变，未知认证方式返回 500。

### 5.9 轻量主从回传

Bot 在群内 @ 另一个本机 Bot 时，桥接创建一条委托任务。任务先持久化到 `delegations.json`，再交给被委托 Bot 执行。任务记录包含内部 `taskId`、委托消息 `messageId`、委托方、执行方、`returnTo`、原会话和终态结果。

子任务完成后，桥接保存执行结果和最终回复的消息 ID。若委托方在回传窗口内收到对应群 mention，则按群回传处理；否则桥接自动向委托方原会话投递内部唤醒。群回传和内部回传按 `taskId + returnTo + 原会话` 去重，最多产生一次有效唤醒。

内部唤醒正文由桥接固定包装，包含任务 ID、委托方、执行方、状态、唤醒原因和执行方最终回复。执行方不需要手动填写任务 ID。

完整行为见 `docs/product/delegation.md`。

### 5.10 各模块错误码登记

各任务在这里追加自己新增的错误码（含 HTTP 状态与含义）。T0 预置：

| error | HTTP | 来源 | 含义 |
|---|---|---|---|
| `member_not_running` | 409 | T3 | 智体未运行，无法查询群与人员 |
| `chat_not_found` | 404 | T3 | 智体不在该群 |
| `feishu_api_error` | 502 | T3 | 飞书接口调用失败（带 `feishuCode`） |
| `secret_missing` / `bot_identity_unknown` | — | T3 | 智体连接失败码（取不到 appSecret / 取不到智体身份），出现在智体状态的 `error.code` |
| `invalid_credentials` / `bot_disabled` | — | T3 | flow 失败码 / 状态：凭证错误、智体能力未启用 |
| `registration_unavailable` / `registration_denied` / `registration_expired` / `registration_failed` | — | T3 | 扫码创建 flow 失败码 |
| `lark_cli_unavailable` / `lark_cli_install_failed` | — | T3 | lark-cli flow 失败码 |
| `login_unsupported` | 400 | T1 | 该智能体不支持页面内登录 |
| `login_timeout` | — | T1 | flow 失败码 |
| `login_failed` / `login_cancelled` | — | T1 | flow 失败码：登录被智能体拒绝 / 用户取消 |
| `agent_not_installed` | 409 | T1 | 智能体未安装：登录请求返回 409；智体启动失败时写入 `MemberRuntimeStatus.error.code` |
| `agent_start_failed` | 500 | T1 | 智能体进程启动或握手失败，`message` 带 stderr 尾部 |
| `flow_no_recheck` / `flow_no_input` | 400 | T0 | flow 不支持该操作 |
| `agent_unmapped` | 409 | T1 | 智体的 `agent.registryId='unmapped'`（还没有选择本地 agent）：启动返回 409，同时写入 `MemberRuntimeStatus.error.code` |
| `auth_required` | — | T1 | 智能体要求登录：出现在回合失败卡片与智体状态里 |
| `teardown_failed` | 500 | T0 | 删除智体前摘除沙盒透传链接失败，已取消删除（避免递归删除进入真实登录目录） |
| `approval_gone` | 409 | T1 | 这条批准已经处理过，或对应的申请已经不在了；同一个 `requestId` 的第二个请求必得此码，不会重复执行 |
| `run_not_active` | 409 | T1 | 这次运行已经结束，没有可中止的任务 |
| `field_moved` | 400 | T0 | `PATCH /api/members/:id` 收到 `agent` / `permissions` / `profile`：`field` 指出该键，改用 `PUT /api/members/:id/profile` |
| `env_not_found` | 404 | T0 / T2 | 环境或环境变量不存在：T0 是成员引用的环境被删（同时是启动失败码），T2 是共享变量 / 成员变量不存在 |
| `env_exists` | 409 | T0 | 环境 id 已存在 |
| `env_in_use` | 409 | T0 | 删除环境时仍有智体引用，`usedBy` 列出 id |
| `feishu_app_in_use` | 409 | T0 / T3 | 同一个飞书应用已绑定或已被另一个运行中的 Bot 使用 |
| `feishu_not_connected` | 409 | T3 | 当前 Bot 没有配置飞书连接，不能执行飞书群组操作 |
| `env_key_exists` | 409 | T2 | 变量名已存在（成员专属与共享变量共用这个码） |
| `mcp_env_missing` | — | T1 | 档案里 MCP 的 `{{env.KEY}}` 找不到变量：启动失败码，`key` 指出缺失的变量 |
| `routine_not_found` | 404 | T0 / T1 | 例行任务不存在 |
| `routine_invalid` | 400 | T0 | 例行任务字段不合法，`field` 指出字段 |
| `routine_too_frequent` | 400 | T0 | cron 相邻触发点小于 5 分钟 |
| `routine_delegate_missing` | 400 | T0 | 代办人与创建者都为空 |
| `routine_feishu_missing` | 409 | T0 | Bot 未配置飞书连接 |
| `routine_delegate_forbidden` | 400 | T0 | 代办人不在派活范围内 |
| `routine_chat_unavailable` | 409 | T0 / T1 | Bot 不在目标群 |
| `routine_limit` | 409 | T0 | Bot 例行任务数量达到上限 |
| `routine_rate_limited` | 429 | T1 | 触发频率超限 |
| `routine_trigger_unauthorized` | 401 | T1 | 本机触发令牌无效 |
| `routine_disabled` / `routine_busy` | 409 | T1 | 例行任务未启用 / 上一次仍在运行 |

## 6. 内部模块接口

守护进程把 `DaemonContext`（`src/daemon/context.js`）传给每个模块工厂 `createXxxModule(ctx)`。模块通过 `ctx` 取得 `platform`、`events`、`flows`、`members`、`settings`、`logger`、`layout`，以及其他模块（`ctx.modules.agent` 等，只在运行期调用，不在工厂内调用）。

每个模块返回：

```js
{ routes, start(), stop(), ...模块专有接口 }   // routes 的键见 §5.2
```

### 6.1 AgentDriver（T1）

`ctx.modules.agent`：

```js
{
  routes, start(), stop(),
  createDriver(member) → AgentDriver,
  createBridge({member, driver, transport}) → Promise<{handlers: HubHandlers, stop(): Promise<void>}>,
  catalog() → Promise<AgentCatalogEntry[]>
}
```

`AgentDriver`（`src/agent/driver.js` 有完整 JSDoc）：

| 智体 | 说明 |
|---|---|
| `events` | EventEmitter。`'event'`：`{type, sessionId, data}`，type ∈ `text thought tool_call tool_update plan usage turn_state done error permission_request`；`'exit'`：`{code, signal}`；`'auth_required'`：`{methods, error}`，`error` 是触发本回合的原始错误原文（如 `Invalid credential`），投递消息、失败卡片与 trace 都带它——过期、激活凭证不对等原因靠它区分，不再折叠成一句「还没登录」 |
| `probe()` | 不启动会话，探测可否启动与登录状态 → `AgentProbeResult` |
| `login({methodId, signal, onInteraction})` | 走 ACP `authenticate`；`onInteraction({url?, code?, message?})` 回调给 flow 展示 |
| `start(member, {env, redactions?, vars?})` | 用 `env`（IdentityEnv.buildEnv 的结果）启动 ACP 子进程并 `initialize`，`cwd` 取 `member.agent.cwd`（环境主目录）。启动时先把档案里 MCP 的 `{{env.KEY}}` 用 `vars` 解析一遍，缺变量抛 `mcp_env_missing` |
| `stop()` | 终止子进程（经 `platform.process.terminate`） |
| `prompt({sessionKey, text, cwd?, resume?})` | 一次逻辑运行，resolve 时 `{stopReason}`；可覆盖多个 ACP prompt 回合和智能体自动续接。忙时按「排队，或取消当前回合后重发」处理（决策 4）。每轮开始前把当前档案的 `model` 与 `thoughtLevel` 与该会话上次已知值比较，不同则 `session/set_config_option`（`category:"model"` / `"thought_level"`）；失败只记日志，不中断任务。实际生效的取值经 `model` 事件报给上层（`{model, thoughtLevel}`）。后台任务续接见 [agent-followup.md](agent-followup.md) |
| `cancel(sessionKey)` | 取消当前回合 |
| `answerPermission(permissionRequestId, optionId\|null)` | 回答 `session/request_permission`；`null` 表示取消 |

`HubHandlers`（T3 的 hub 回调，由 `createBridge` 返回）：`onMessage(msg)`、`onCardAction(ctx)`。`msg` 的字段沿用现有 `src/feishu.js` 传给 `Bridge.onMessage` 的对象（`chatId key rootId threadId isGroup userId isBot sender mentionedMe chatName facts text cmdText messageId chatType`），并增加 `memberId`。`facts` 是协作空间算好的事实（`who app appKind where scope sender senderType when chat thread root msg self peers isGroup inThread topicLines topicCount peerOnly`），Bridge 只把它交给提示词块渲染，不再拼任何前缀。

智体会话索引与运行态放 `members/<id>/state.json`，格式见下文 §6.1.1。`src/handler.js` 的依赖由 T1 改造；新旧代码不得互相引用对方的启动路径（旧 `admin/server.js` 不被 `src/daemon/` 引用）。

#### 6.1.1 智体运行态与会话存储格式（T1 定义）

`members/<id>/state.json`（`src/store.js` 的 `Store`，智体运行时由桥接独占读写，停止时才可由其他模块只读）：

```jsonc
{
  "version": 1,
  "chats": {                        // 话题绑定。键 = 绑定键：私聊是 chat_id，群里一个话题是 "root:<话题根消息 id>"
    "root:om_xxx": { "key": "root:om_xxx", "chatId": "oc_xxx", "replyTo": "om_xxx|null",
                     "sessionId": "acp-1a2b3c4d", "directory": "/abs/path", "chatName": "可选", "updatedAt": 1700000000000 }
  },
  "queue":    { "<绑定键>": [ { "qid", "taskId", "text", "sender", "messageId", "chatId", "replyTo", "cardId", "at" } ] }, // 排队卡片与任务接收状态分别保存
  "inflight": { "<桥接会话 id>": { "taskId", "messageId", "chatId", "replyTo", "key", "startedAt" } }, // 新任务不依赖 cardId；旧 cardId 记录仍可恢复
  "deliveries": { "<taskId>": { "taskId", "ownerId", "memberId", "messageId", "chatId", "replyTo", "key", "phase", "reactionId", "getUnknown", "getCleared", "sourceGone", "reactionBlocked", "status", "startedAt", "endedAt", "meta", "pieces", "acknowledgedAt?" } },
  "acceptedMessages": [ { "messageId", "ownerId", "memberId" } ], // 最近 2000 条已接收源消息，避免重启后的事件重放
  "sessionSeq": { "day": "20260101", "n": 3 }
}
```

`deliveries.phase` 为 `queued`、`running`、`pending` 或 `cleanup`。`acknowledgedAt` 是管理页对「答复送达不明」点「已读」的时间，只用于把这条记录移出待处理，不改变交付与恢复。`ownerId` 是协作空间的应用身份（飞书为 `app_id`），`memberId` 是本地智体 ID。换绑后不使用新身份操作旧记录。每个 `pieces` 条目含 `{text, uuid, attemptedAt?, messageId?, unknown?, blocked?, error?}`。终态正文、结束时间与片段先原子写入 `state.json`，再执行外部请求；首次 `attemptedAt` 在请求之前保存，后续重试不刷新起点。

全部片段取得非空消息 ID 后进入 `cleanup`，清除本智体的敲键盘后才添加终态表情。交付失败或表情清理失败的记录独立保留，运行清理与后续队列继续执行。添加敲键盘的结果不明且无法查询到自己的表情时，保留清理记录，不叠加终态表情。单个完整 mention 超出消息大小限制时，保留完整正文并停止该答复的自动交付，后续任务继续执行。表情权限不足等永久错误停止自动重试；源消息撤回后停止表情请求。回复目标明确不可用且此前没有结果不明请求时，可以回到同一群聊。

飞书 `uuid` 长度不超过 50，去重窗口为首次请求起的一小时。超时、连接中断与成功响应缺少消息 ID 属于结果不明。窗口内重试沿用原 `uuid`；达到一小时后，结果不明片段停止自动重发，后续片段暂停，正文与记录保留。接口明确拒绝与结果不明分别记录。重启时，运行中的任务转换为一次幂等中止交付；待交付任务只恢复未确认的片段；已交付任务只恢复表情清理，不重新执行 ACP。旧 `cardId` inflight 继续按中止卡片收尾。

`members/<id>/sessions/`：

| 文件 | 内容 |
|---|---|
| `index.json` | `{version:1, sessions:{ <桥接会话 id>: {id, title, location:{directory}, model:{providerID,id}\|null, registryId, acpId\|null, messageCount, time:{created,updated}} }}`。桥接会话 id 形如 `acp-xxxxxxxx`；`acpId` 是智能体自己的会话 id，智能体重启后按它 `session/resume`（或 `session/load`）恢复 |
| `<桥接会话 id>.jsonl` | 每行一条消息 `{id, role:'user'\|'assistant'\|'system', text, senderName\|null, at(ISO), toolSummary\|null, runId?, events?}`。`runId` 是这条消息所属的运行；`events` 只挂在助手消息上，是那次运行的事件时间线；`GET .../sessions/:key/messages` 返回它供会话详情按时间线展示，`GET .../admin/messages` 不返回。旧消息没有这两个字段 |

`GET /api/members/:id/sessions` 的列表项 = `state.json.chats` 里有会话的绑定，按 `updatedAt` 倒序；`cursor` 是不透明字符串（当前实现为偏移量）。`GET .../messages` 的 `before` 同样不透明，`nextBefore` 为 null 表示已到最早。智体停止时这两个端点直接读盘，仍然可用。

#### 6.1.2 其他约定

- `AgentDriver.start(member, {env, redactions?})`：`redactions` 可选，来自 `IdentityEnv.buildEnv`，用于从智能体 stderr 日志里抹掉明文；另外名字含 TOKEN / SECRET / PASSWORD / PRIVATE / API_KEY 的环境变量值也会被抹掉。
- `AgentDriver.prompt` 额外接受 `acpSessionId`、`model`、`onBusy`、`turnId`，resolve 值额外带 `acpSessionId`、`resumed`。`turnId` 由普通任务身份生成，随驱动和桥接事件传递；旧回合的事件不能更改新回合。`login` 的 `onInteraction` 额外带 `command`（终端类登录要用户在终端运行的整行命令）。
- `turn_state` 事件报告逻辑运行状态 `running`、`waiting_background`、`finishing`。后台任务等待期间继续接收同一会话的续接更新，最终文字交付前不发送空回答占位文字。状态机、超时与 ACP v1/v2 兼容规则见 [agent-followup.md](agent-followup.md)。
- 智能体进程意外退出：进行中的回合以 `error` 事件收尾，`events` 触发 `'exit'`；下一次 `prompt` 自动重启进程并恢复会话。智体状态不因此变为 `error`（只有 `start` 失败才会）。
- 登录 flow（kind `agent.login`）的 `data`：`{message?:string, url?:string, code?:string, command?:string}`，`awaiting_user` 状态下前端把 `command` 显示成可复制的终端命令，flow 每 4 秒自动检测登录是否完成，10 分钟超时（`login_timeout`）。
- SSE `agents.updated` 除逐个智能体的 `{registryId, state}` 外，整轮扫描结束时再发一条 `{registryId:'*', state:'scanned', scanId}`。
- 智体主动协作使用已安装的飞书 CLI，以本智体的应用身份发送消息、mention 同伴和读取历史；群内协作请求需要 mention 接收者，话题回复使用原话题中的消息 ID。桥接负责敲键盘/DONE 表情、最终文本答复、队列、权限与交付恢复。ACP `session/new`、`session/load`、`session/resume` 的标准 `mcpServers` 字段传空数组；本地 agent 自己的 MCP 配置与通用协议能力保持不变。
- `HubHandlers.onMessage(msg)` 可选字段：`chatName`（群名，记入绑定供会话列表展示）、`senderName`（发言人显示名，写入消息历史）。
- Bridge（`src/handler.js`）不再做任何放行判定：消息闸门（白名单、@ 判定、智体间可见）与卡片回调的点击者校验（`allowFrom`，缺省 `[ownerOpenId]`）都在协作空间（FeishuHub）完成，到达 handler 的消息与回调都已放行。Bridge 只读标准化消息的 `sender`、`mentionedMe`、`workspace`、`memberId`、`chatName`、`isGroup`，出站只依赖 `WorkspaceTransport`（§6.3）：`sendCard` / `patchCard` / `sendText` / `nameOf` / `label` / `cards`；卡片构造器经 `transport.cards` 取得，handler 不 import `src/cards.js`，源码里不出现 open_id、飞书卡片 JSON 等协作空间私有概念（`test/product/handler-boundary.test.mjs` 检查）。`sendCard` / `sendText` 返回消息 id 字符串。
- 档案里的 `permissions.kinds`（§3.4）由 `AcpBackend` 在每次 `permission_request` 到达时现读：`allow` 且存在 `allow_once` 时自动允许一次；`ask` 发审批卡片；`deny` 选它的拒绝选项，连拒绝选项都没有时按取消回答。ACP ToolKind 保持英文名称。
- `session/new` 与 `session/load` / `session/resume` 的 `mcpServers` 取档案里的列表（`{{env.KEY}}` 已替换为变量值，只用智体专属变量与所引用环境的共享变量），桥接自己不注入任何工具。

### 6.2 IdentityEnv（T2）

`ctx.modules.identity.identity`（`src/identity/identity-env.js`）：

| 方法 | 说明 |
|---|---|
| `buildEnv(member)` → `{env, redactions, warnings, vars}` | 返回子进程完整环境。`vars` 是智体专属变量与环境共享变量（MCP 的 `{{env.KEY}}` 只能引用它们）。基线只包含最小必要变量（`PATH`、`LANG`、`TERM`、`SHELL` 等白名单），不整体复制守护进程环境。注入：`HOME`/`USERPROFILE` → `members/<id>/home`；环境的共享变量与智体专属变量（同名时专属优先，`source` 分别为 `environment` 与 `env`）；`XDG_CONFIG_HOME`、`GH_CONFIG_DIR`、`LARKSUITE_CLI_CONFIG_DIR`；飞书 `FEISHU_APP_ID/FEISHU_APP_SECRET/FEISHU_DOMAIN`；GitHub 四路（`GH_TOKEN`、`GIT_AUTHOR_*/GIT_COMMITTER_*`、`GIT_CONFIG_*` 凭证助手、PATH 前置 gh 包装脚本，沿用 `src/github-identity.js`）；工具账号 `envKey=value`；各智能体登录目录白名单透传（数据文件放 `src/identity/`）。`redactions` 是需要从日志里抹掉的明文值。只在启动子进程前解密，不改守护进程自己的环境 |
| `prepareSandbox(member)` → `{home, created}` | 幂等地建立沙盒目录、lark-cli 配置、白名单符号链接 |
| `describe(member)` → object | 供 `GET /api/members/:id/identity`：`{home, env:[{key, source:'feishu'|'github'|'env'|'sandbox'|'passthrough', secret:boolean}], passthrough:[{path}], github:{mode, botLogin}}`，只含变量名与路径，不含值 |
| `secrets.get/set/delete(ref)` | 薄封装 `platform.secrets` |

CLI 可用性：`buildEnv` 现读 `settings.larkCliPath`，并通过 `getEnvironment`（`ctx.environments.get`）取环境的共享变量；成员引用的环境不存在时抛 `env_not_found`。可用的自定义 CLI 所在目录优先于 `<CHORUS_HOME>/tools/lark-cli/node_modules/.bin`，两者进入沙盒 PATH 并去重；对应 CLI 文件不存在时不添加目录。Windows 使用 `.cmd` 文件、Windows 目录解析与分号分隔。独立 HOME、`FEISHU_APP_ID/FEISHU_APP_SECRET/FEISHU_DOMAIN`、`LARKSUITE_CLI_CONFIG_DIR` 与 lark-cli 配置中的 `strictMode:'bot'` 保持不变。命令通过当前 CLI 的 `--help` 查询，CLI 的 execute 类权限请求仍遵守成员的 `askKinds`。

GitHub 令牌缓存：`resolveMemberToken` 把 App 的当前 installation token 写到成员目录的 `.config/chorus/github-token.json`；PAT 是长期凭证，不落明文缓存，`gh` 包装与 git 凭证助手直接使用启动时注入的 `GH_TOKEN`。identity 模块 `start()` 后每 60 秒按需刷新运行中成员的 App 缓存：缓存缺失或剩余不足 5 分钟时由宿主用户解密私钥并换新；刷新遇到 5xx/429/限流/断网时保留尚未过期的旧缓存，写缓存失败会产生一次可见告警。成员切到 off、被禁用或 `secret_missing` 时清理遗留缓存。`gh` 包装脚本与 git 凭证助手调用的 `github/cli.mjs` 只读缓存或 PAT 环境变量，不在沙盒进程里访问 DPAPI/Keychain；读取失败时 shim 清掉继承的旧 `GH_TOKEN`，CLI 不输出旧令牌。Windows `gh.cmd` 经批处理 `%*` 转发参数，无法保留含换行的多行参数（多行正文请用 `--body-file -` 或 `--body-file <file>`）。

约束：`buildEnv` 对任一密钥读取失败时抛出带 `code`（如 `secret_missing`）的错误，由 supervisor 记入状态；不得静默降级为守护进程自身环境。

### 6.3 FeishuHub（T3）与 Workspace 抽象

**Workspace 抽象。** 桥接层（handler、supervisor）只依赖「协作空间」接口 `Workspace`（JSDoc 在 `src/feishu-hub/workspace.js`），不认识任何飞书专有概念。FeishuHub 是它的飞书实现；将来自建协作空间时，实现同一组方法（`connect/disconnect/transport/status/listChats/listChatMembers`）并在守护进程里替换 `ctx.modules.feishuHub.hub` 即可，handler 不改。飞书专有的部分只留在 `src/feishu-hub/` 与 `src/feishu.js`：长连接与事件解码、@ 判定、白名单闸门、卡片 JSON 的发送与节流、开放平台权限与向导。

`ctx.modules.feishuHub.hub`（`src/feishu-hub/hub.js`）：

| 方法 | 说明 |
|---|---|
| `connect(member, handlers)` | 为智体建立独立长连接；消息闸门在 hub 内完成，通过闸门的消息调 `handlers.onMessage`，卡片回调调 `handlers.onCardAction`。重复 connect 先断开旧连接。智体身份取不到时失败（`bot_identity_unknown`），不退化成「@ 到谁都算」。密钥缺失失败码 `secret_missing` |
| `disconnect(memberId)` | 关闭长连接，幂等 |
| `transport(memberId)` | Bridge 用的发送端（`WorkspaceTransport`），**connect 之前就能取**：发送时才懒建 REST 客户端，Bridge 启动时补写遗留卡片不依赖长连接已建立 |
| `status(memberId)` | `{connected, state:'disconnected'\|'connecting'\|'connected'\|'error', error, lastEventAt}`；长连接掉线、重连会触发 `member.status` 事件 |
| `listChats(memberId)` / `listChatMembers(memberId, chatId)` | §5.8 的数据来源；飞书接口失败 502 `feishu_api_error`，不在群 404 `chat_not_found` |

**标准化消息。** `handlers.onMessage(msg)` 的 `msg` 在契约原字段（`chatId key rootId threadId isGroup userId isBot origin oncePrefix topicContext layout text cmdText messageId chatType`）之外增加：`memberId`、`workspace:'feishu'`、`sender:{id,name,isBot}`、`mentionedMe`、`chatName`。`userId`、`isBot`、`chatType` 作为兼容字段保留给飞书层自己的测试，handler 只读 `sender`、`mentionedMe`、`isGroup`、`chatName`。`cmdText` 先在原文里剥掉开头的 @ 占位符再还原名字，智体名带空格（如「Alice Bot」）时命令识别也正确。`handlers.onCardAction({memberId, chatId, userId, action, messageId})`，返回值是卡片回调响应（`{toast}`）；点击者的放行校验在 hub 内完成（`gateAction`），不通过时直接回「无权限」，不进入 handler。

**WorkspaceTransport**（`hub.transport(id)`）：`sendCard(chatId, card, {replyTo})`、`patchCard(cardId, card)`、`sendText(chatId, text, {replyTo})`、`fetchRecent({chatId, threadId, limit})`（话题近况，标准化条目）、`listChats()`、`listChatMembers(chatId)`（返回 `{users, bots}`）、`listExternalBots()`、`nameOf(personId)`、`workspace`，以及 **`cards`**：卡片构造器集合（`runCard textCard sessionsCard loginCard permissionCard queuedCard… helpCard statusCard`，即 `src/cards.js` 的导出）。handler 通过 `transport.cards.xxx(...)` 取卡片，不直接 `import src/cards.js`；自建协作空间提供自己的同名构造器。`sendCard` 返回的卡片 id 交给 `patchCard`。`patchCard` 对同一张卡片按最小间隔（1 秒）合并：间隔内到达的更新只发最新一份，所有等待者在它发出后一起返回，终态卡片不会被中间帧覆盖或丢弃；飞书限频错误自动退避重试。handler 自己的刷新节流可保留，二者叠加无副作用。

普通任务通过 `taskIdentity()`、`setTaskStatus(messageId, status)`、`clearTaskStatus(messageId, reactionId)`、`findTaskStatus(messageId, status)` 与 `splitText(text)` 交付。任务状态采用通用的 `accepted`、`done`、`failed`；飞书适配器分别映射为 `Typing`（敲键盘）、`DONE`、`CrossMark`，只查询和删除本应用的表情。收活回执二段式：`receipt`（收到对方委托结果）也贴 `Typing`，本智体处理完成、最终答复发出后换成 `receiptDone`（比心 `FINGERHEART`），失败换 `CrossMark`。普通任务接收后不发送执行卡片，不直播过程。`RunState.text` 保留完整叙述；最终答复使用单独的 `finalText`，通过助手消息 ID 或实际 ACP 工具边界选择最后一个答复段，工具、推理与执行前叙述不进入答复。最终答复为 `msg_type:text`，沿用会话与话题位置，不自动 mention 原发言人；长文本按 UTF-8 和 JSON 序列化大小分片，保护 Unicode 字符与完整 mention。普通答复进入 TopicLog 与历史补读路径；只有主动 mention 才触发任务。权限、会话、登录和队列按钮继续使用交互卡片。

`sendText(chatId, text, {replyTo, uuid?, requireMessageId?, attemptedAt?})` 扩展现有调用。普通任务使用稳定的每片段 `uuid`，并设置 `requireMessageId:true`；缺少非空消息 ID 不能确认交付。每个消息与表情请求有明确超时，最多尝试三次；限频采用服务端退避信息，超过有界等待预算时保留记录。协作空间错误通过 `deliveryUnknown`、`permanent`、`sourceGone` 标记交付结果与恢复边界。`im:message` 已覆盖表情读写，不增加事件订阅或身份权限模型。

**闸门规则**（hub 内，每条消息现读 `ctx.members.get(id)`，热生效）：
1. 群消息必须 @ 的是本智体（按 `botOpenId` 精确比对）；私聊不需要 @。
2. 用户发送者按 `access.mode` 判：`owner` 仅创建者；`custom` 看 `allowFrom`（空则无人）；`chat` 群里任何人、私聊仅创建者；`all` 任何人。身份键是 open_id。
3. Bot 发送者：自己发的（含卡片回溯）拦下，私聊拦下；群内 @ 本 Bot 的消息始终放行。`app_id` 解析只用于同伴身份、接手判定与诊断，不参与唤醒门禁。旧数据中的 `enabled`、`blockedAppIds` 字段忽略。
4. 话题近况采集在闸门之前，没 @ 我的群消息照常进缓冲；重启后首次被 @ 时用接口补一次（每个话题只补一次，自己发的不记）。近况行的发言人优先显示名字：机器人走同伴通讯录 / 身份缓存（回填行只有 `app_id`，按 `cli_` 前缀反查，本机成员对 `botName`），用户 open_id 在渲染前按群成员名单预解析并 memo；都取不到才显示完整 id。

**同伴通讯录**（`members/<id>/peers.json`）：open_id 按应用隔离，别的智体在本智体眼里的 open_id 只能从事件里认出：消息里 @ 的名字等于某智体的 `botName`/`name`；或智体发来的消息经「查消息」接口对上智体 `appId`。认出后落盘。提示词里的「可 @ 的同伴」来自已认出的本地智体。识别不到本机智体的智体记为**外部智体**，落盘到 `members/<id>/external-bots.json`（`{appId: {name, at}}`），名字来自 `bot-ids.json`（群机器人列表是唯一给得出名字的地方）。

**身份缓存**（`members/<id>/bot-ids.json`）：`{ids: {open_id: {appId, name, at}}}`。认不出的智体每来一条消息都要查一次接口，所以解析一次就缓存，同伴判定与接手判定先查它。换绑飞书应用时 `peers.json` 与 `bot-ids.json` 整表丢弃——open_id 是按应用视角给的，换应用即失效。

连接成功后，hub 通过 `ctx.members.update(id, {feishu:{botOpenId, botName}})` 回填智体信息。

### 6.4 Platform（T0 实现，其他任务只调用）

`createPlatform(opts)`（`src/platform/index.js`）。

| 智体 | darwin | win32 |
|---|---|---|
| `chorusHome()` | `CHORUS_HOME` 或 `~/.chorus` | `CHORUS_HOME` 或 `%APPDATA%\chorus` |
| `secrets.set/get/has/delete(ref)` | `security -i`（值经 stdin、base64）/ `find-generic-password -w` / `delete-generic-password`；not found → `get` 返回 null | PowerShell DPAPI：`ConvertFrom-SecureString` 加密，密文文件落 §2 位置 |
| `process.spawnDetached(cmd, args, {cwd, env, logFile})` → `{pid}` | 新进程组，输出追加到 logFile | `detached`，隐藏窗口 |
| `process.isAlive(pid)` / `terminate(pid, {graceMs})` | SIGTERM 进程组 → 超时 SIGKILL | `taskkill /T`，超时 `/F` |
| `process.which(bin)` | 在 PATH 与常见安装目录（`userBinDirs()`）查找 | 同，使用 PATHEXT；**可执行扩展名优先，空扩展名最后兜底**——npm 全局目录里同时有无扩展名的 POSIX shim 与 `.cmd`，前者在 Windows 上 spawn 不了（`ENOENT`） |
| `autostart.plan/install/uninstall/status` | launchd LaunchAgent：`~/Library/LaunchAgents/ai.qiguang.chorus.plist`，`launchctl bootstrap/bootout gui/<uid>` | 任务计划程序：`powershell -EncodedCommand` 执行 `Register-ScheduledTask`（触发器 AtLogOn 限定当前用户、`RunLevel Limited` 无需提权、`ExecutionTimeLimit` 为 0 以免 72 小时后连带结束守护进程）；删除用 `schtasks /Delete /TN … /F`，状态用 `schtasks /Query` |
| `openBrowser(url)` | `open` | `rundll32 url.dll,FileProtocolHandler` |

`autostart.install(o, {dryRun:true})` 只返回计划，不写文件、不执行命令。`autostart.plan()` 返回 `{kind, taskName|label, files, installCommands, uninstallCommands, removeFiles}`，Windows 另含 `script`（注册任务的 PowerShell 源码，供 dry-run 展示；`installCommands` 里是它的 `-EncodedCommand` 形式）。`exec` 可注入（测试用 mock）。

### 6.5 智体装配顺序（supervisor）

`start(id)`：`identity.prepareSandbox` → `identity.buildEnv` → `agent.createDriver` → `driver.start(member,{env})` → `agent.createBridge({member, driver, transport: hub.transport(id)})` → `hub.connect(member, bridge.handlers)`。任一步失败：按相反顺序回收已完成的步骤，状态置为 `error` 并记录 `{code, message, owner?}`，错误向调用方抛出。`stop(id)` 按相反顺序。同一智体的启停串行化。守护进程启动后在后台拉起所有 `enabled` 智体，单个失败不影响其他智体；退出时先 `stopAll`。

## 7. CLI

`chorus start [--no-open] [--port N]`：已有守护进程（`daemon.json` 的 pid 存活且 `/healthz` 应答）则只打开页面（沿用原端口，忽略 `--port` 并提示）；否则脱离终端启动 `chorus daemon` 并等待就绪（最多 15 秒），再打开浏览器（URL 含新的一次性令牌）。`--no-open` 只打印链接；设置 `openBrowserOnStart=false` 时 `start` 同样不打开浏览器，`open` 总是打开。`chorus open`、`chorus status`（未运行退出码 3）、`chorus --version`。`--home <dir>` 覆盖数据目录。

`chorus stop [--force]`：只有 `/healthz` 应答确认是本程序的守护进程才终止（pid 可能被无关进程复用）；开机之前写入的 `daemon.json` 一定过期，直接清理。进程存活但没有应答时默认不做任何事并退出码 1，用户确认后加 `--force` 强制结束。

`chorus restart`：安全重启守护进程，不打开浏览器。CLI 先通过 Platform 启动独立重启助手，再停止旧守护进程；助手等待旧 PID 退出后执行 `chorus start --no-open --home <dir> --port <原端口>`。macOS 使用独立进程组，Windows 通过 WMI `Win32_Process.Create` 启动助手，避免被 `taskkill /T` 一起终止。Bot 当前任务可能中断，但桥接层会自动恢复。

`chorus autostart enable|disable|status [--dry-run]`：开启、关闭、查看开机自启（`status` 未开启退出码 3）。守护进程在运行时经它的 `POST /api/system/autostart` 切换（`settings.json` 由守护进程内存副本整体写回，CLI 直接改文件会被覆盖）；未运行时直接调用 Platform 并写设置。`--dry-run` 只打印计划。

`chorus daemon`：内部命令，前台运行守护进程。**单实例**：启动时已有健康的守护进程（pid 存活且 `/healthz` 应答，且不是自己）则打印提示并以退出码 0 退出——开机自启与手动 `start` 同时拉起时，不会出现两条飞书长连接，launchd 的 `KeepAlive` 只在异常退出时重启，也不会反复拉起。

## 8. 依赖与测试约定

- 新增代码不引用旧启动路径（`src/index.js`、`admin/server.js`）。
- 所有测试使用临时 `CHORUS_HOME`；测试里密钥存储用内存实现（`test/product/helpers.mjs` 的 `memorySecrets`），只有 `platform.test.mjs` 的 Keychain 往返用临时 service 名真实读写并清理。
- `npm run test:product` 运行 `test/product/*.test.mjs`。各任务的新测试放进 `test/product/` 并以 `.test.mjs` 结尾即被自动纳入。
