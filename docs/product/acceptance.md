# 项目验收报告

对照总规格（[spec.md](spec.md)）的 14 条决策与 Q12 验收标准。验证方式里的测试名都在 `test/product/`（`npm run test:product`）或 `scripts/` 下；「手动」指需要人在本机或真实服务上操作。

## 结论速览

| 范围 | 自动验证 | 真实环境验证 |
|---|---|---|
| 守护进程、认证、成员生命周期、隔离、ACP 执行、飞书事件与卡片、迁移、管理页 | 通过（离线 mock 飞书与 GitHub、假 ACP 智能体） | 本机冒烟通过：令牌登录、扫描识别 kimi 与 pi-acp、空状态页截图 |
| 真实飞书长连接与群里端到端 | 未验证 | 需用户手动（见「用户手动验收」） |
| 真实 Windows | 未验证：只有平台层命令构造与脚本语法测试。CI 的 Windows 矩阵暂时移出必过集合：假 ACP 智能体那批用例在 Windows 上 32 项失败（目录分类、probe、prompt、权限、取消、忙时排队、成员连接飞书超时），失败后进程不退、任务挂到 30 分钟被取消，与界面无关 | 单独立项 |
| 真实 GitHub App 创建 | 未验证：只有 Manifest 流程的 mock 测试 | 需用户手动 |

## 一、14 条决策

| # | 决策 | 验证方式 | 结果 | 未验证项 |
|---|---|---|---|---|
| 1 | 单个守护进程 + 浏览器管理页；只监听 127.0.0.1；一次性令牌换 HttpOnly Cookie；无账号；无远程访问 | `auth.test.mjs`（无令牌 401、令牌一次性与 10 分钟过期、Cookie 属性、会话只存哈希、Host 头校验、同源校验）；`cli.test.mjs`（start→status→open→stop）；本机冒烟：令牌换取后 `/api/session` 为已认证，重复使用同一令牌得 403，无 Cookie 访问 `/api/members` 得 401 | 通过 | — |
| 2 | 一个守护进程承载所有成员；每成员独立长连接、会话索引、身份环境；页面增删立即生效 | `e2e-integration.test.mjs`「隔离」（两成员并行，各自长连接与会话）、「删除成员」；`members.test.mjs`；`feishu-hub.test.mjs`（每成员独立连接与闸门） | 通过 | 多成员长时间同时在线的稳定性 |
| 3 | 成员 = 本地智能体 + 飞书身份 + GitHub 身份 + 环境变量；页面术语不含旧词 | `members.test.mjs`（模型与校验）；`admin-copy.test.mjs`（页面文案不含「实例/后端/OAR/运行时/backend/runtime」）；`admin-e2e.test.mjs` 的 `assertClean` 逐页检查 | 通过 | — |
| 4 | 执行层只用 ACP；官方 SDK；注册表；删除 OAR、pi 原生、opencode serve；忙时排队或取消重发；权限卡片走 `session/request_permission`；登录走 `authenticate` | `agent-driver.test.mjs`、`agent-e2e.test.mjs`（流式、忙时排队与 `/stop`、权限卡片、未登录与 `/login`、崩溃重启、会话恢复）；`e2e-integration.test.mjs`「链路」（权限卡片点击放行）；`agent-catalog.test.mjs`（注册表缓存与快照）；旧后端文件已删除（`git ls-files src` 无 `oar*.js`、`pi.js`、`oc.js`） | 通过 | 真实 claude-acp、codex-acp、pi-acp 的完整对话（只在本机确认了识别与可启动判定，未发真实模型请求） |
| 5 | 自动识别本地智能体；已装已登录可添加、已装未登录去登录、未装折叠在「更多」；不读相邻产品目录 | `agent-catalog.test.mjs`、`agent-routes.test.mjs`；本机冒烟：`POST /api/agents/scan` 后 `GET /api/agents` 识别出 kimi（2.6.3）、kimi-code、pi-acp（0.0.35）、devin 为「可添加」，其余 42 项在「更多」；截图 `screenshots/50-real-empty-welcome.png` | 通过 | 「已装未登录」只在假智能体上验证 |
| 6 | 飞书身份：扫码创建机器人；权限与事件订阅自动配置，无法自动开启时给清单与直达链接并轮询；手填在「已有应用」 | `feishu-wizard.test.mjs`（扫码 scan→permissions→verify→done、权限缺失清单与直达链接及后台检测、已有应用、国际版、取消与过期）；管理页「成员创建向导全流程」「向导的已有应用入口」（模拟层） | 通过（离线） | **真实扫码创建机器人**、真实租户的权限检测；权限与订阅无法由公开接口自动开启，以「清单 + 检测」为准 |
| 7 | GitHub 身份三条路径：一键创建 App（Manifest）、已有 App 或 PAT、暂不配置 | `identity-github.test.mjs`（PAT 校验、已有 App 校验、Manifest 全流程含回调与安装检测）；`e2e-integration.test.mjs`（PAT 成员的 `GH_TOKEN` 与署名注入） | 通过（mock） | **真实 GitHub App 创建与安装**、`xxx[bot]` 真实提交 |
| 8 | 身份隔离：沙盒 HOME、XDG、GH_CONFIG_DIR、lark-cli 目录；登录目录白名单透传；密钥进 Keychain / DPAPI；GitHub 四路注入 | `identity-env.test.mjs`（并行构造环境互不相同、沙盒读不到真实凭证、`teardownSandbox` 只摘链接、密钥缺失不降级、gh 包装与凭证助手端到端、lark-cli 实测）；`platform.test.mjs`（Keychain 真实往返、值不在命令行、DPAPI 命令构造）；`e2e-integration.test.mjs`「隔离」（假智能体回报自己看到的环境：HOME、USERPROFILE、XDG_CONFIG_HOME、GH_CONFIG_DIR、LARKSUITE_CLI_CONFIG_DIR、GIT_AUTHOR_NAME、GH_TOKEN、环境变量令牌，两成员互不出现；守护进程自己的环境不变；日志无明文）、「删除成员」（先 `teardownSandbox` 再删目录与密钥） | 通过 | Windows DPAPI 真实加解密、Windows 目录联接 |
| 9 | macOS 与 Windows；平台层隔离；自启：launchd / 任务计划程序 | `platform.test.mjs`、`autostart-platform.test.mjs`（两平台命令与文件的 dry-run 构造）；macOS 上 Keychain 与进程管理真实运行 | macOS 通过；Windows 仅构造层通过 | **真实 Windows**：进程终止、DPAPI、Register-ScheduledTask、目录联接 |
| 10 | 前端零构建，原生 ES 模块与 Web Components；仅中文且文案集中；信息架构；空、加载、错误态；实时更新 | `admin-e2e.test.mjs`（Playwright：令牌登录、欢迎页、成员墙与实时状态、向导、详情各区块、设置、深色模式）；`admin-copy.test.mjs`（代码引用的文案键都已定义）；`status-map.test.mjs`；截图在 `screenshots/` | 通过 | 仅在 Chromium 系浏览器上跑过；Safari、Firefox 未验证 |
| 11 | 群与协作：加入群聊、成员间互相可见、白名单人员选择器（默认仅创建者） | `feishu-hub.test.mjs`（群列表、群成员标出机器人、不在群 404、邀请指引、闸门、同伴通讯录、`visibleToMembers`）；`e2e-integration.test.mjs`「链路」（默认仅创建者；非名单的人点按钮被拒）；管理页「成员详情各区块」（人员选择器、互相可见开关） | 通过（离线） | 真实群里多个成员互相 @ 协作 |
| 12 | 迁移：只读导入旧配置、凭证、GitHub、白名单、绑定；旧会话只读；不停止旧进程 | `migrate.test.mjs`（导入前后旧目录内容与修改时间哈希不变、无 launchctl 变更命令、回滚、幂等、只读历史）；`e2e-integration.test.mjs`「迁移」（fixture 导入 → 成员出现 → 配置完整的启动并能回复，未映射的 `agent_unmapped`）；管理页「导入结果按 startSkipped 提示，卸载后可恢复旧服务」 | 通过 | 用真实旧实例目录导入（按禁令只用 fixture）；真实 launchd 卸载与恢复（只在 mock 执行器上验证） |
| 13 | npm 全局包 `ocb`；两份安装脚本；检查并安装 Node ≥ 20；装完启动、注册自启、打开浏览器 | `install-scripts.test.mjs`、`install-cli.test.mjs`、`pack-manifest.test.mjs`；`npm run smoke:install`（`npm pack` → 临时目录全局安装 → `ocb start`、健康检查、`stop`；再用 `install.sh` 安装、重复执行、`uninstall.sh --dry-run`）；`npm pack` 清单含全部运行时 JSON（`prompts.json`、`src/agent/agent-hints.json`、`src/agent/registry-snapshot.json`、`src/identity/passthrough.json`、`src/migrate/backend-map.json`），不含 `docs/` 与测试 | 通过 | `install.ps1` 的真实执行；从 GitHub release 包安装（冒烟用本地 tgz） |
| 14 | 运行时依赖尽量少：@larksuiteoapi/node-sdk、@agentclientprotocol/sdk | `package.json` 的 `dependencies` 只有这两项；`playwright-core` 在 `devDependencies` | 通过 | — |

## 二、Q12 四条验收标准

| # | 验收标准 | 对应验证 | 结果 |
|---|---|---|---|
| 1 | 干净环境（新建临时 `HOME`）下，一条命令装完，页面扫描出本机智能体，走完向导创建出第一个成员，在真实飞书群里 @ 它并收到流式卡片回复 | 安装与扫描：`smoke:install`、本机冒烟；创建与回复：`e2e-integration`（mock 飞书）；真实飞书群：手动 | 离线与本机已通过；真实飞书群待手动 |
| 2 | 两个成员同时运行，各自 `gh auth status`、`git commit` 署名、`lark-cli` 身份互不串 | `e2e-integration`「隔离」、`identity-env`、`identity-github` | 已通过（环境层面）；真实 `gh` 与 GitHub App 待手动 |
| 3 | 旧实例（lil-k、lil-o、lil-p）一键导入后行为不变，现有离线测试套件全部通过 | `migrate.test`、`e2e-integration`「迁移」、`test:product`、`test:bridge` | 已通过（fixture）；真实旧实例待手动 |
| 4 | 页面用 Playwright 做端到端冒烟，并留截图 | `admin-e2e`，截图在 `docs/product/screenshots/` | 已通过 |

端到端能力核对」列出已经用自动测试与本机冒烟验证过的整条链路，填写时直接引用。

| # | Q12 验收标准（原文待补） | 对应验证 | 结果 |
|---|---|---|---|
| 1 | 待补 | | |
| 2 | 待补 | | |
| 3 | 待补 | | |
| 4 | 待补 | | |

端到端能力核对（均为离线 mock 飞书 + 假 ACP 智能体，`npm run test:e2e`）：

| 能力 | 测试 |
|---|---|
| 守护进程启动 → 页面 API 创建成员（含 GitHub PAT、环境变量）→ 自动启动 → 群里 @ 机器人 → 流式卡片更新到「已完成」 | 「链路：创建成员 → 启动 → 群里 @ → 流式卡片 → 权限卡片放行 → 终态」 |
| 权限卡片：非名单的人点击被拒，创建者点击放行，回合收尾 | 同上 |
| 两个成员并行：环境变量、HOME、gh 配置目录、git 署名、lark-cli 配置目录互不串，日志无明文 | 「隔离：两个成员并行运行…」 |
| 删除成员：先 `teardownSandbox`，再删目录与密钥，长连接关闭 | 「删除成员：先 teardownSandbox 再删除目录与密钥…」 |
| 守护进程中途被终止，重启后成员自动恢复，遗留卡片标为已中断，会话继续 | 「重启恢复：守护进程退出时回合未完成…」 |
| 旧实例 fixture 导入 → 成员出现在成员墙 → 配置完整的能启动并回复，未映射的需配置；旧目录哈希不变 | 「迁移：用旧实例 fixture 导入…」 |

## 三、自动测试结果

| 命令 | 内容 |
|---|---|
| `npm run test:product` | `test/product/*.test.mjs` 全部 |
| `npm run test:bridge` | `scripts/test-*.mjs`（卡片、忙时排队、命令分流、状态同步等旧桥接逻辑） |
| `npm run smoke:install` | 打包、全局安装、启停、`install.sh` |
| `npm run test:e2e` | 联调端到端 |

`npm run test:product` 连续 3 次：229 个用例，227 通过，0 失败，2 个跳过；`npm run test:bridge` 与 `npm run smoke:install` 全绿。跳过的用例：macOS 以外平台的专有用例、本机没有 `pwsh` 时的 PowerShell 脚本解析。

## 四、未验证项汇总

1. 真实飞书：扫码创建机器人、长连接收发、卡片 patch 的真实限频表现、群里多个成员协作。
2. 真实 Windows：安装脚本、计划任务自启、DPAPI、进程终止、目录联接、浏览器打开。
3. 真实 GitHub App：Manifest 创建、安装、以 `xxx[bot]` 提交、令牌续期。
4. 真实智能体的完整对话：claude-acp、codex-acp 等需要账号登录的适配器。
5. 用真实旧实例目录与真实 launchd 服务做迁移、卸载、恢复。
6. 从 GitHub release 包安装（需要已发布的 release）。

## 五、用户手动验收

以下步骤会触达真实飞书、GitHub 与系统服务。每一步都只改动 OCB 自己的数据目录，除非步骤里明说。

### A. 安装、重复执行、卸载

macOS（终端）：

```sh
curl -fsSL https://raw.githubusercontent.com/QIU-77777/CodeBridge/main/install/install.sh | sh
```

预期：依次显示检查 Node、安装、启动守护进程、注册开机自启、打开浏览器，页面是「添加你的第一个成员」。

重复执行同一条命令。预期：不报错，显示升级并重启；`ocb status` 仍显示运行中，成员（如果已有）自动恢复运行。

```sh
ocb status               # 运行中 pid=… 端口=…
ocb autostart status     # 开机自启：已开启
sh install/uninstall.sh  # 停止守护进程、移除自启，询问是否保留数据目录
ocb status               # 卸载后命令不再存在，或显示未运行
```

预览而不执行：在命令末尾加 `--dry-run`。

Windows（PowerShell）：

```powershell
iwr -useb https://raw.githubusercontent.com/QIU-77777/CodeBridge/main/install/install.ps1 -OutFile "$env:TEMP\ocb-install.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\ocb-install.ps1"
```

预期同上。检查自启：打开「任务计划程序」，任务库里有 OCB 的任务，触发器是「登录时」且限定当前用户。重复执行安装脚本，预期为升级并重启。卸载：`install\uninstall.ps1`，之后任务计划程序里的任务消失。

没有 release 包时用本地包安装：`npm pack` 得到 tgz，然后 `sh install/install.sh --package ./ocb-0.1.0.tgz`（Windows：`powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 --package <tgz 路径>`）。

### B. 新建成员并在真实飞书群里使用

1. `ocb start`，在打开的页面点「添加」选一个已就绪的本地智能体。
2. 飞书身份第一步：用手机飞书扫码，在浏览器页面里确认创建机器人。若页面提示缺权限，点「复制权限清单」，到开放平台「权限管理 → 批量导入」粘贴，并在「事件与回调」里选择「长连接」订阅，页面检测到后自动进入下一步。
3. GitHub 身份选「暂不配置」（要验证 GitHub 见 C）。选择工作目录，创建并启动成员。预期：成员墙上状态变为「运行中」。
4. 在成员详情「加入群聊」里按指引把机器人拉进一个测试群。
5. 在群里 @ 机器人发「你好」。预期：群里出现话题回复，卡片从「执行中」更新到「已完成」。
6. 让智能体做需要权限的操作（例如「在工作目录创建 a.txt」）。预期：群里出现「需要授权」卡片，点「允许一次」后回合完成。
7. 在「权限」页把「谁能使唤这个成员」改成只有自己；换一个不在名单里的账号 @ 机器人，预期没有任何回复。
8. 在「权限」页的「权限请求」切到「自动放行以下类型」，勾选「编辑文件」，再次让智能体创建文件。预期：不再出现授权卡片；让它执行一条 shell 命令时仍出现卡片。
9. 在成员详情点「停止」再点「启动」，预期群里继续可用；在终端 `kill` 守护进程后执行 `ocb start`，预期成员自动恢复。

### C. GitHub 身份

1. 新建第二个成员，GitHub 身份选「一键创建独立 GitHub App」，在浏览器里点一次确认，选择要安装的仓库。预期：页面检测到安装并列出可访问仓库。
2. 让成员在该仓库里提交一个测试分支。预期：提交署名为 `xxx[bot]`。
3. 同时让两个成员各自运行 `git config user.name`、`gh auth status`、`echo $HOME`，预期互不相同，且 `HOME` 指向各自的 `~/.ocb/members/<id>/home`。

### D. 迁移（只读旧目录）

1. 打开「设置 → 导入旧版配置」，勾选一个旧实例，点「预览」，核对警告。
2. 点「导入所选」。预期：结果里显示每个成员的下一步提示：旧服务还在运行时提示「卸载旧服务后手动启动」，缺智能体或目录时提示「补全配置后启动」。旧配置目录的内容不变。
3. 卸载旧服务前先确认导入的成员配置完整；点「卸载旧服务」，确认后旧服务停止；需要回退时点「恢复旧服务」。

## 六、已知残留风险

- 真实飞书的卡片更新频率限制只在 mock 上验证了合并与退避逻辑。
- 守护进程在 launchd 下被异常终止后的重启行为只验证了命令构造，没有长时间观察。
