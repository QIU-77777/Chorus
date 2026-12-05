# Chorus 产品化总规格（所有子任务共同遵守）

仓库：https://github.com/QIU-77777/Chorus。
目标：把「飞书群 ⇄ 本地 coding agent」桥接产品化，让小白用户也能把本地 agent 接入飞书群协作。
体验对标 multica / dsh：用户已登录本地 agent 就自动识别、接入过程丝滑。区别：协作空间是飞书，管理界面是本机浏览器里的 admin 页面，像「操作前台」而非技术后台。

## 已定决策（不可更改）

1. 形态：单个常驻守护进程 + 浏览器管理页。仅监听 127.0.0.1；启动生成一次性令牌写入自动打开的 URL，换取 HttpOnly Cookie 会话；无账号体系，不支持远程访问。不做桌面壳。
2. 进程模型：一个守护进程承载所有「智能体成员」。每个成员在进程内有独立的飞书长连接、独立会话索引、独立身份环境。页面上添加/删除成员立即生效，不装卸系统服务。
3. 成员 = 四块：
   - 本地智能体（ACP agent + 模型 + 工作目录）
   - 飞书身份（一个飞书应用/机器人）
   - GitHub 身份（GitHub App / PAT / 无）
   - 环境变量（API 密钥、基础 URL 与其他 CLI 设置，注入本地 agent）
   页面术语：成员 / 本地智能体 / 飞书身份 / GitHub 身份 / 环境变量。页面不出现“实例 / 后端 / OAR / 运行时 / backend / runtime”等词。
4. 执行层只用 ACP（Agent Client Protocol），依赖官方 `@agentclientprotocol/sdk`（已存在于 node_modules 的 @botiverse/oar 子依赖里，作为本项目直接依赖重新安装）。目录来自官方注册表 https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json （46 个条目，distribution 有 npx / uvx / binary 三种，binary 带 darwin-aarch64/darwin-x86_64/windows-x86_64 等平台下载）。Claude/Codex/pi 通过注册表里的 ACP 适配器（claude-acp、codex-acp、pi-acp）接入。**删除** OAR 后端（src/oar*.js、admin/oar-runtimes.js、@botiverse/oar 依赖）、pi 原生后端（src/pi.js）、opencode serve 后端（src/oc.js）。dsh 暂不支持。
   - 忙时 steer 取消：排队，或取消当前回合后重发。
   - 权限卡片统一走 ACP `session/request_permission`。
   - 登录走 ACP `authenticate`；能力弱的 agent 在页面上只显示「可用 / 需登录」。
5. 自动识别本地 agent：进入页面与守护进程启动时扫描 PATH 与常见安装位置，探测各注册表 agent 是否可启动并读登录状态。已装已登录 → 「可添加」卡片；已装未登录 → 「去登录」；未装 → 折叠在「更多」，给出安装命令。**不扫描、不读取 `.dsh`、`.multica` 等相邻产品目录。**
6. 飞书身份：成员创建向导第一步走「扫码创建飞书机器人」（`lark-cli config init --new`，浏览器里完成，守护进程自带/管理 lark-cli）；权限与事件订阅尽量由流程自动配置；无法自动开启时向导显示「复制权限清单 + 当前应用直达链接」，页面轮询检测配好后自动进入下一步。手动填 appId/secret 放在「已有应用」折叠入口。
7. GitHub 身份：三条路径——一键创建独立 GitHub App（App Manifest 流程：本机起回调地址，浏览器点一次确认回传凭证，成员以 `xxx[bot]` 提交；之后引导选择安装仓库并检测）；填写已有 App 或 PAT；暂不配置。
8. 身份隔离（环境变量注入）：
   - 每个成员有独立沙盒目录 `<CHORUS_HOME>/members/<id>/home`，子进程的 `HOME`/`USERPROFILE`、`XDG_CONFIG_HOME`、`GH_CONFIG_DIR`、lark-cli 配置目录全部指向它，agent 读不到真实 `~` 下的凭证和其他成员目录。
   - 各 ACP agent 自己的登录目录（例如 claude/codex/kimi 的配置目录）按白名单透传（以符号链接或指定环境变量方式），其余全部隔离。白名单随注册表条目维护，放在一个数据文件里。
   - 密钥不进 config 明文：macOS 用系统 `security` 命令写入 Keychain；Windows 用 PowerShell DPAPI（`ConvertFrom-SecureString`）加密后存成员目录文件。只在启动子进程前解密，只注入子进程环境，不改守护进程自己的环境。不引入原生 keychain 模块。
   - GitHub 注入沿用现有四路机制（GH_TOKEN / GIT_AUTHOR_* / 凭证助手 / gh 包装脚本），见旧仓库 src/github-identity.js；飞书沿用 lark-cli 配置目录注入，见 scripts/lib/feishu-identity.sh 与 src/pi.js 的 childEnv。
9. 平台：macOS 与 Windows 都要支持。平台相关部分（路径、进程启动与终止、密钥存储、开机自启、打开浏览器）隔离成一个 `src/platform/` 接口，各平台一个实现文件。开机自启：macOS launchd LaunchAgent，Windows 任务计划程序。
10. 前端：零构建。原生 ES 模块 + Web Components，不引入框架与打包工具。仅中文，所有文案集中在一个文件（例如 admin/public/copy.zh.js），将来加英文只翻译该文件。信息架构：首次引导 → 成员墙 → 成员详情（身份、工作目录、权限、会话）→ 群与协作。旧「实例/日志/会话」页并入成员详情与高级设置。设计规范：不加多余的次级标签与说明文字，靠布局表达；必要说明放进提示气泡，默认不显示；空状态、加载态、错误态都要有；状态通过轮询或 SSE 实时更新。
11. 群与协作：成员详情提供「加入群聊」——列出机器人已在的群，并给出邀请方式让用户把机器人拉进新群；「成员间互相可见/可 @」开关替代手写 listen/allowlist；白名单改为「谁能使唤这个成员」的人员选择器（从群成员里勾选），默认仅创建者本人。
12. 迁移：导入旧实例（`~/.config/opencode-feishu-bridge`、`-lil-k`、`-lil-o`、`-lil-p`）的配置、飞书凭证、GitHub 身份、白名单、群与话题会话绑定。旧会话在 ACP 下不能恢复，显示为只读历史，群里下一条消息开新会话。导入过程只读旧目录，绝不修改、绝不停止、绝不卸载用户正在运行的旧进程（卸载旧 plist 的动作做成页面上用户主动点击的一键操作，开发与测试期间不执行）。
13. 安装与发布：npm 全局包，命令名 `chorus`（品牌名与命令名放在单一常量处，将来更名只改一处）。安装脚本两份：macOS `curl | sh`，Windows PowerShell；检查并安装 Node ≥ 20，装完启动守护进程、注册开机自启、打开浏览器。
14. 运行时依赖尽量少：@larksuiteoapi/node-sdk、@agentclientprotocol/sdk，另外仅在不可避免时才加。

## 目录与环境约定

- 产品数据目录 `CHORUS_HOME`：默认 macOS `~/.chorus`，Windows `%APPDATA%\chorus`；环境变量 `CHORUS_HOME` 优先，并回退读取旧 `OCB_HOME`。新目录不存在且旧数据目录存在时继续使用旧目录。**所有开发与测试一律使用临时 `CHORUS_HOME`（如 /tmp/chorus-test-xxx），不得读写真实 `~/.chorus` 或 `~/.ocb`，不得读写 `~/.config/chorus*` 与 `~/.config/opencode-feishu-bridge*` 的内容（迁移的离线测试用 fixture 拷贝）。**
- 守护进程固定监听 127.0.0.1，端口可配置，默认写入 `CHORUS_HOME/daemon.json`（含端口、pid）。

## 全局禁令

- 不得停止、重启、修改正在运行的旧桥接进程与其 launchd 服务（`ai.qiguang.ocbridge.*`）、配置目录、state.json。
- 不得向真实飞书群发消息，除非任务明确写了「真实飞书验收」且由主调度者授权。
- 不得在主分支（main）提交；所有提交只落在自己的 worktree 分支上，一个任务合成清晰的少量提交即可。
- 不得提交任何密钥。
- 遵守旧仓库 AGENTS.md 里的 AOCI 约定：改动受管文件后，任务收尾前调用 `aoci_maintain` 并按结果维护 aoci 索引；如当前环境没有 AOCI 工具，在交付说明里写明哪些文件需要维护索引。
- 现有 scripts/test-*.mjs 离线测试：被删除的后端对应的测试一并删除或改写；其余保持通过。新增模块必须带离线测试，并登记到 package.json 的 scripts。
- 文案用清晰简体中文；代码注释说明「为什么」。

## 集成方式

- 集成分支由调度者指定。任务完成后汇报实际分支名与提交状态。
- 模块边界以 T0 产出的 `docs/product/contract.md`（API 契约与目录布局）为准；发现契约需要变更时，通过 contact_supervisor 提出，不要私自改别人负责的接口。
