# 身份层（T2）实现说明

契约见 `docs/product/contract.md` §5.7、§6.2。本文记录契约没有写明的实现决定、实测结论与本任务新增的错误码。

## 文件

| 文件 | 职责 |
|---|---|
| `index.js` | 模块工厂 `createIdentityModule(ctx, opts?)`；`opts` 用于测试注入 GitHub 地址、刷新周期与时钟；`start()` 启动宿主侧令牌缓存刷新定时器 |
| `identity-env.js` | `buildEnv` / `prepareSandbox` / `describe` / `teardownSandbox` |
| `sandbox.js` | 沙盒目录与白名单链接（目录符号链接，Windows 用目录联接；文件按 符号链接 → 硬链接 → 复制 回退） |
| `passthrough.json` + `passthrough.js` | 各 ACP 智能体登录数据白名单，键为注册表条目 id，每项写明依据与置信度 |
| `secrets.js` | `get/set/delete/has/stage/transfer`，落盘由 Platform（Keychain / DPAPI）完成 |
| `env-vars.js` | 环境变量 CRUD |
| `github/api.js` | GitHub REST 客户端（地址与 fetch 可注入） |
| `github/token.js` | JWT、installation token、磁盘缓存、成员令牌解析 |
| `github/shims.js` + `github/cli.mjs` | gh 包装脚本（Windows 为 `.cmd`）与 git 凭证助手；独立短命进程，只读宿主维护的明文令牌缓存 |
| `github/service.js` | 手填 App / PAT 校验、成员 GitHub 状态、安装与仓库 |
| `github/app-flow.js` | App Manifest 流程与 `/github/*` 页面 |
| `routes.js` | 路由表 |

## 实测结论（本机 lark-cli 1.0.90、macOS）

- lark-cli 的配置目录环境变量是 `LARKSUITE_CLI_CONFIG_DIR`。目录内放 `config.json`：
  `{"strictMode":"bot","apps":[{"appId","appSecret","brand":"feishu|lark"}]}`，`lark-cli config show` 与 `lark-cli api … --as bot` 都读取该文件。
- 只设 `HOME` 时 lark-cli 使用 `$HOME/.lark-cli`，不是 `.config/lark-cli`，所以必须显式设置 `LARKSUITE_CLI_CONFIG_DIR`。
- 用 `LARKSUITE_CLI_APP_ID` / `LARKSUITE_CLI_APP_SECRET` 环境变量提供凭证时，lark-cli 把凭证视为外部提供，`config`、`auth` 子命令不可用，且机器人调用报 `token_missing`。因此成员配置目录里写 `config.json`（权限 600，每次启动内容不同才重写）。
- macOS 的 `security` 命令与系统接口按 `$HOME/Library/Keychains` 查找登录钥匙串。`HOME` 改成沙盒后，同一条目返回 exit 44（找不到）；把真实 `~/Library/Keychains` 链接进沙盒后恢复正常。所以把钥匙串存放登录状态的智能体（`keychain:true`）在 macOS 上额外透传 `Library/Keychains`。
- 凭证助手与 gh 包装脚本在沙盒 HOME 下运行。macOS 上宿主的 `cli.mjs` 不再直接访问 Keychain：宿主在 `buildEnv` 解析 App 令牌时把明文 installation token 缓存写到成员目录，identity 模块运行期间每 60 秒刷新运行中成员的缓存；短命 CLI 只读缓存，避免 Windows 沙盒用户（如 `CodexSandboxOffline`）无法解密宿主用户 DPAPI 密文的问题。
- PAT 是长期凭证，不写明文缓存：宿主启动成员时把 PAT 注入 `GH_TOKEN`（不过期），`cli.mjs` 在 PAT 模式直接返回进程环境里的 `GH_TOKEN`；`resolveMemberToken` 与刷新循环会清掉旧版本遗留的 PAT 缓存。成员切到 off、禁用或 `secret_missing` 时同样清理遗留缓存。
- App 令牌刷新遇到 5xx / 429 / 403 / 断网时，只要缓存仍匹配且尚未过期就保留给沙盒里的 `gh` / `git` 继续使用；只有缓存过期或绑定不匹配才清掉。缓存写失败返回 `cacheWarning`，由 `buildEnv` 与刷新循环记录 warning，不再静默忽略。
- `gh` 包装在调用 `cli.mjs` 前保存新令牌到临时变量，读取失败时清掉启动时继承的旧 `GH_TOKEN`（Windows `set "GH_TOKEN="`，POSIX `unset GH_TOKEN`），避免沿用旧身份。
- Windows `gh.cmd` 通过批处理 `%*` 转发参数，无法保留参数里的换行：例如 `gh issue create --body` 携带多行正文时只有第一行被传入（#113 的现象）。需要多行内容时用 `--body-file -`（stdin）或先写临时文件再 `--body-file <file>`；换用非 `.cmd` 启动器前保留此限制。
- Windows `gh.cmd` 的 `for /f` 若命令以引号开头会被 `cmd.exe` 剥掉首尾引号，把含空格的 node 路径拆坏；生成脚本时整条反引号命令外再包一层引号（`` ""C:\Program Files\nodejs\node.exe" ..." ``）。

## 威胁模型

沙盒阻止的是误用：智能体默认读不到用户真实 `~` 下的凭证，也读不到其他成员的目录与环境变量。同一系统用户下的进程仍可直接调用 `security` 读取 Keychain，沙盒不是对抗恶意智能体的边界。

## 本任务新增的错误码

| error | HTTP | 含义 |
|---|---|---|
| `env_key_exists` | 409 | 变量名已存在于同一智体 |
| `env_not_found` | 404 | 环境变量不存在 |
| `github_not_app` | 400 | 该成员的 GitHub 身份不是 App，没有安装信息 |
| `secret_missing` | 409 | 成员引用的密钥读取不到（`buildEnv` 抛出同名 `code`） |
| `invalid_private_key` | — | 校验结果 `error.code`：私钥不是有效 PEM |
| `installation_not_found` | — | 校验结果 `error.code`：App 下没有指定的安装 |
| `github_unauthorized` / `github_forbidden` / `github_not_found` / `github_rejected` / `github_error` | — | GitHub 返回 401 / 403 / 404 / 422 / 其他；出现在校验结果 `error.code`、flow `error.code`、成员状态 `error.code` |
| `github_unreachable` | 502 | 无法连接 GitHub（路由层）；校验结果与成员状态里作为 `error.code` |
| `github_not_installed` / `github_app_incomplete` | — | App 尚未选择安装 / 配置不完整 |

`POST /api/github/credentials/verify` 校验不通过时 HTTP 200 且 `ok:false`，请求格式错误才返回 400。

## 约定

- `buildEnv` 返回 `{env, redactions, warnings, vars}`，`warnings` 是契约之外的附加字段：启动时 GitHub 不可达时不阻止成员启动（包装脚本与凭证助手会在使用时重试），原因写进 `warnings`。
- 成员沙盒透传链接的删除：删除成员目录前调用 `identity.teardownSandbox(member)`，只摘链接本身，避免递归删除在 Windows 目录联接上跟进到真实登录目录。
- 智体环境变量可以覆盖智能体登录用的环境变量（例如成员自己的 `ANTHROPIC_API_KEY`），不能覆盖身份层变量。
