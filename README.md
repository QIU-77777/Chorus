# OCB：把本地 coding agent 接入飞书群

OCB 在你的电脑上运行一个常驻的守护进程，并提供一个只在本机打开的浏览器管理页面。你在页面里创建「智体」（The Entity）：每个智体是一个本地 agent（Claude Code、Codex、Kimi 等）加一个飞书应用。把这个飞书应用拉进群，@ 它，任务就在你电脑的项目目录里执行。智体在原消息上添加 `Get`，执行结束后发送完整的普通文本答复。

- 事件走飞书长连接，不需要公网 IP，不需要内网穿透。
- 一个守护进程承载全部智体。页面上添加或删除智体立即生效，不需要安装或卸载系统服务。
- 每个智体有独立的飞书身份、GitHub 身份和环境变量，互相读不到对方的凭证。
- 管理页面只监听 `127.0.0.1`，没有账号体系，也不支持远程访问。

---

## 它长什么样

飞书里 @ 智体并发送任务，原消息的表情表示任务状态。最终答复以普通文本发送，末尾显示目录、模型、耗时与步数。用 `/cd` 更换目录后，`/sessions` 列出会话，点击「切换」即可回到历史会话。

<table>
<tr>
<td valign="top"><img src="docs/images/request-and-reply.png" alt="发起请求与接收回复" height="520"></td>
<td valign="top"><img src="docs/images/session-switch.png" alt="多会话管理" height="520"></td>
</tr>
</table>

---

## 安装

**macOS**（在终端里执行）：

```sh
curl -fsSL https://raw.githubusercontent.com/QIU-77777/CodeBridge/main/install/install.sh | sh
```

**Windows**（在 PowerShell 里执行）：

```powershell
iwr -useb https://raw.githubusercontent.com/QIU-77777/CodeBridge/main/install/install.ps1 -OutFile "$env:TEMP\ocb-install.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\ocb-install.ps1"
```

安装脚本依次完成：

1. 检查 Node 20 或更新版本。没有时先使用已有的 nvm 或 Homebrew 安装；都没有就把官方 Node 下载到 OCB 的数据目录，不需要管理员权限，也不会改动系统里的其他 Node。
2. 用 `npm install -g` 安装 OCB。
3. 启动守护进程。
4. 注册开机自启（登录系统后自动启动）。
5. 在浏览器里打开管理页面。

脚本可以重复执行：重复执行就是升级，并且会重启守护进程。需要先预览步骤时加 `--dry-run`；不想自动打开浏览器加 `--no-open`；不注册开机自启加 `--no-autostart`。

已经有 Node 20 或更新版本时，也可以手动安装：

```sh
npm install -g https://github.com/QIU-77777/CodeBridge/releases/latest/download/ocb.tgz
ocb start
```

卸载：`sh install/uninstall.sh`（Windows 为 `install\uninstall.ps1`）。脚本会停止守护进程、移除开机自启，并询问是否保留数据目录。

---

## 30 秒上手

1. 安装完成后浏览器自动打开管理页面。欢迎页列出已经识别到的本地 agent：已安装且已登录的归入「可添加」，已安装但未登录的归入「去登录」，没有安装的折叠在「更多」里并给出安装命令。
2. 点「添加智体」，选一个本地 agent，按向导操作：
   - 飞书身份：扫码创建飞书应用。权限与事件订阅尽量由流程自动配置；无法自动开启时，页面显示可复制的权限清单和直达链接，配置完成后自动进入下一步。已经有应用时，使用「已有应用」入口填写 appId 与 secret。
   - GitHub 身份：一键创建独立的 GitHub App，智体以 `xxx[bot]` 的身份提交；也可以填写已有 App、PAT，或者暂不配置。
   - 工作目录：选择智能体执行任务的项目目录。
3. 在飞书里把这个飞书应用拉进群（智体详情的「加入群聊」会列出它已在的群，并给出邀请方式），@ 它，开始派活。

页面随时可以用 `ocb open` 重新打开。

---

## 智体

一个智体（The Entity）由四块组成：

| 组成 | 含义 |
|---|---|
| 本地 agent | 通过 ACP（Agent Client Protocol）接入的 coding agent，加上模型与工作目录。目录来自官方注册表，进入页面与守护进程启动时会自动扫描本机已安装的 agent 并读取登录状态 |
| 飞书身份 | 一个飞书应用。智体以这个应用的身份在群里发言 |
| GitHub 身份 | GitHub App、PAT 或者不配置。智体的提交与 `gh` 操作使用这个身份 |
| 环境变量 | API 密钥、基础 URL 与其他 CLI 设置，注入给智体的本地 agent，例如 `ANTHROPIC_API_KEY`、`NPM_TOKEN` |

智体详情页分为：身份、工作目录、权限、加入群聊、会话、日志。

- **谁能派活给这个智体**：用户与智体分开设置。用户四选一——仅创建者（默认）、自定义名单（从群里勾选）、群内所有人、所有人。智体之间默认同群互通：同一个群里被 @ 到就响应，多台机器上的智体拉进同一个群也能协作；有一个总开关可以整体关掉，还有一份黑名单可以挡住具体的智体（按 `app_id`，只有在这个群发过言的智体才认得出来）。
- **智体的身份**：用户按 open_id 识别；飞书应用在每个应用视角下的 open_id 都不同，所以智体一律按 `app_id` 识别，名单里只放用户。
- **会话**：每条群话题对应一个独立会话，多条话题可以并行。从旧版本导入的历史会话只读展示，群里的下一条消息会开启新会话。

---

## 身份隔离

每个智体的本地 agent 运行在独立的环境里，读不到你自己的凭证，也读不到其他智体的凭证：

- 每个智体有独立的沙盒目录 `<数据目录>/members/<智体 id>/home`。启动本地 agent 时，`HOME`（Windows 为 `USERPROFILE`）、`XDG_CONFIG_HOME`、`GH_CONFIG_DIR` 与 lark-cli 的配置目录全部指向这里。
- 各智能体自己的登录目录（例如 Claude、Codex 的配置目录）按白名单透传，其余全部隔离。白名单随注册表条目维护，位于 `src/identity/passthrough.json`。
- 密钥不写入配置文件。macOS 保存在系统钥匙串，Windows 用 DPAPI 加密后保存在智体目录。解密只发生在启动子进程之前，明文只注入子进程的环境变量，守护进程自己的环境保持不变。
- GitHub 身份通过四条路径注入：`GH_TOKEN`、`GIT_AUTHOR_*` 与 `GIT_COMMITTER_*`、git 凭证助手、`gh` 包装脚本。智体以 App 的 `[bot]` 账号提交，不使用你个人的 GitHub 登录。
- 飞书身份通过独立的 lark-cli 配置目录与 `FEISHU_APP_ID` 等变量注入。智体使用已安装的飞书 CLI 主动协作，发出的消息来自自己的应用。可用的 `settings.larkCliPath` 所在目录与 `<数据目录>/tools/lark-cli/node_modules/.bin` 进入沙盒 PATH；命令通过该 CLI 的 `--help` 查询。

管理页面「身份」标签页可以预览注入内容：只显示变量名与路径，不显示值。

---

## 飞书里怎么用

私聊直接发送文本；群聊主动 @ 智体。任务接收后，智体在源消息上添加自己的 `Get`。执行期间保持安静。全部答复片段发送成功后，智体移除自己的 `Get` 并添加 `DONE`；执行失败添加 `CrossMark`；中止只清除 `Get`。会话选择、登录、权限审批与队列操作继续使用交互卡片。

智体主动发送协作请求、mention 同伴或读取历史时使用飞书 CLI，群内协作请求需要 @ 接收者，并沿用原话题中的消息 ID。桥接自动交付最终答复，管理任务表情、队列、权限与恢复。ACP 会话的 `mcpServers` 传空数组，本地 agent 自己的 MCP 配置保持不变。

| 命令 | 作用 |
|---|---|
| `/help` | 命令列表 |
| `/new [目录]` | 新建会话并绑定。默认名 `飞书·YYYYMMDD·新建会话n` |
| `/sessions` | 会话列表卡片，点按钮切换 |
| `/switch <序号或 id>` | 文本方式切换会话 |
| `/rename <标题>` | 重命名当前会话 |
| `/del <序号>` | 删除会话 |
| `/cd <目录>` | 换工作目录并重置绑定 |
| `/stop` | 中止当前执行 |
| `/status` | 查看绑定、模型与用量 |
| `/login` `/logout` | 登录或登出当前本地 agent |

别名：`/ls` 等于 `/sessions`，`/use` 等于 `/switch`，`/abort` 等于 `/stop`，`/delete` 等于 `/del`，`/?` 等于 `/help`。

**群聊规则**

- 群里每 @ 一次开一条话题，并为这条话题建立独立会话。多条话题并行执行。
- 话题内继续说话仍需 @ 智体，消息接在同一条话题的会话上。
- 没有 @ 的消息不触发执行，但它的原文会进入「话题近况」缓冲。下一次被 @ 唤醒时，最近的若干条原文随任务一起交给智能体。设计说明见 [docs/topic-context-spec.md](docs/topic-context-spec.md)。
- 权限申请通过 ACP 的权限请求统一处理。`permissions.askKinds` 默认空数组，自动选择 `allow_once`。被勾选的类别继续发送审批卡片，由有权限的人点击允许或拒绝。
- 同一消息可以同时 @ 多个智体。每个智体独立执行，只管理自己的表情。普通答复进入群聊上下文；答复正文保留模型主动生成的 mention，不自动 @ 原发言人。

**排队与引导**

同一会话同时只执行一个任务。上一条还在执行时，新消息排进队列，卡片显示排在第几位。卡片上的「引导」把新消息改成取消当前回合后重新发送，「取消」把它从队列里移除。

**最终答复与恢复**

完整答复使用 `text` 消息，保留换行、代码、链接和模型主动生成的有效 mention。末尾附一行 `目录：… · 模型：… · 耗时：… · 步数：…`。耗时在任务终止时固定；缺少字段显示「未知」。长答复按 UTF-8 与 JSON 序列化后的大小顺序分片，任务信息只附在最后一条。

交付记录保存在智体自己的 `state.json`。重启会交付未发送片段并恢复表情清理，不重新执行已经结束的任务。在途任务重启后发送一次中止说明。飞书应用换绑后，旧身份的记录保留，新应用不会操作这些记录。

每个片段使用固定的 `uuid`。飞书只保证同一 `uuid` 在一小时内去重。超时、连接中断或缺少消息 ID 时，交付结果仍然不明。超过首次请求的一小时窗口后，自动重发停止，正文与记录保留，后续独立任务继续执行。Get 的添加结果不明或删除失败时，表情清理记录独立保留。

---

## 命令行

| 命令 | 作用 |
|---|---|
| `ocb start [--no-open] [--port N]` | 启动守护进程并打开管理页面；已经运行时只打开页面。`--port` 指定的端口被其他程序占用时直接报错；省略 `--port` 时，默认端口 18733 被占用会自动换一个空闲端口 |
| `ocb open [--no-open]` | 打开管理页面。`--no-open` 只打印一次性登录链接（10 分钟内有效） |
| `ocb status` | 查看运行状态；未运行时退出码为 3 |
| `ocb stop [--force]` | 停止守护进程。记录里的进程没有应答时需要 `--force` 才会强制结束 |
| `ocb autostart enable\|disable\|status [--dry-run]` | 开启、关闭或查看开机自启；`--dry-run` 只打印将要执行的命令与文件 |
| `ocb --version` | 显示版本 |

`--home <目录>` 或环境变量 `OCB_HOME` 可以改变数据目录。管理页面「设置」里的「开机自启」开关与 `ocb autostart` 是同一个功能。

---

## macOS 与 Windows 的差异

| 项目 | macOS | Windows |
|---|---|---|
| 数据目录 | `~/.ocb` | `%APPDATA%\ocb` |
| 安装脚本 | `install.sh`（POSIX sh） | `install.ps1`（PowerShell 5.1 或 7） |
| 开机自启 | launchd LaunchAgent `ai.ocb.daemon`，登录后启动，异常退出自动重启 | 任务计划程序任务 `OCB Daemon`，登录时运行，使用当前用户权限，不需要管理员 |
| 智体密钥 | 系统钥匙串（service 名 `ocb`） | DPAPI 加密文件，只有同一个 Windows 用户能解开 |
| 停止进程 | 向进程组发送 SIGTERM，超时后 SIGKILL | `taskkill /T`，超时后 `/F` |
| 沙盒里的登录目录 | 符号链接 | 目录联接；文件依次尝试符号链接、硬链接、复制 |
| `gh` 包装脚本 | shell 脚本 | `.cmd` 文件 |
| 打开浏览器 | `open` | `rundll32 url.dll,FileProtocolHandler` |

其余行为（管理页面、智体、群聊规则）两个平台一致。

---

## 常见问题

**浏览器没有自动打开。**
执行 `ocb open --no-open`，复制输出的链接到浏览器。链接只能使用一次，10 分钟内有效。

**提示端口被占用。**
默认端口 18733 被占用时，守护进程会自动换一个空闲端口，实际端口见 `ocb status`。用 `--port` 指定端口时，端口被占用会直接报错，换一个端口重试。

**`ocb start` 提示启动失败。**
看输出里附带的日志末尾，完整日志在数据目录的 `logs/daemon.log`。

**`ocb stop` 提示无法确认进程。**
记录里的进程仍在运行，但端口上没有应答，可能是守护进程卡住，也可能是系统重启后其他程序复用了同一个进程号。确认后执行 `ocb stop --force`。

**智体在群里没有反应。**
依次检查：智体状态是否为「运行中」；飞书应用是否在这个群里；消息是否 @ 了它；发消息的人是否在「谁能派活给这个智体」的范围内（用户看名单，智体看智体之间的设置）；飞书应用的权限与事件订阅是否配置完整（向导会检测并给出缺少的项目）。

**智体显示「需登录」。**
对应的本地 agent 登录已经过期。在欢迎页或智体详情点「去登录」，按提示完成登录。

**怎么升级。**
重新执行安装脚本。守护进程会重启并加载新版本，智体配置与会话保持不变。

**从旧版本迁移。**
进入「设置」，点「导入旧版配置」。导入过程只读取旧目录，不会停止或修改旧版本的进程；旧版本的开机自启需要在导入确认无误后，由你在页面上点击卸载。

**开机自启没有生效。**
执行 `ocb autostart status` 查看登记状态。macOS 上自启使用的 Node 路径记录在 LaunchAgent 里，Node 的位置变化后重新执行 `ocb autostart enable` 刷新。

---

## 开发

```sh
git clone https://github.com/QIU-77777/CodeBridge.git
cd CodeBridge
npm install
node bin/ocb.js start        # 使用仓库里的代码启动
```

所有测试使用临时数据目录，不读写真实的 `~/.ocb`，不访问真实的飞书、GitHub 或智能体：

| 命令 | 内容 |
|---|---|
| `npm run test:product` | 守护进程、智体、身份、本地 agent 层、管理页面、安装脚本、包内容清单等离线测试 |
| `npm run test:bridge` | 卡片渲染、命令分发、排队、话题近况等桥接层测试 |
| `npm run test:install` | 安装与自启相关测试（`test:product` 已包含） |
| `npm run smoke:install` | `npm pack`、在临时目录全局安装、`ocb start`、健康检查、`ocb stop`；macOS 上再用 `install.sh` 安装一遍 |

持续集成在 macOS 与 Windows 上使用 Node 20 与 22 运行同样的命令（[.github/workflows/ci.yml](.github/workflows/ci.yml)）。推送 `v*` 标签时，[release.yml](.github/workflows/release.yml) 把 `npm pack` 的产物上传到 GitHub Release，不会自动执行 `npm publish`。

品牌名与命令名集中在 [src/brand.js](src/brand.js)，更名时同时修改 `package.json` 与 `install/` 下脚本开头的常量，`npm run test:product` 会校验它们一致。

### 目录

```
bin/ocb.js          命令行入口
src/daemon/         守护进程：HTTP 接口、认证、智体管理、设置
src/platform/       操作系统差异：路径、进程、密钥存储、开机自启、打开浏览器
src/agent/          ACP 执行层：智能体目录与探测、会话、登录
src/identity/       身份层：沙盒、密钥、GitHub 身份、环境变量
src/feishu-hub/     飞书层：每个智体独立的长连接
src/migrate/        旧版配置迁移
admin/public/       管理页面（原生 ES 模块与 Web Components，无需构建）
install/            安装与卸载脚本
```

### 文档

| 文档 | 内容 |
|---|---|
| [docs/product/contract.md](docs/product/contract.md) | 接口与目录布局的权威契约 |
| [docs/product/admin.md](docs/product/admin.md) | 管理页面的结构与测试 |
| [docs/design-notes.md](docs/design-notes.md) | 设计笔记：飞书卡片 2.0 的坑、状态与并发、群聊话题模型 |
| [docs/topic-context-spec.md](docs/topic-context-spec.md) | 话题近况的需求与决策 |
| [docs/context-marking-proposal.md](docs/context-marking-proposal.md) | 发给模型的内容结构方案 |
| [docs/prompt-samples.md](docs/prompt-samples.md) | 提示词的真实输出样本 |
| [docs/archive/](docs/archive/) | 产品化之前的旧架构文档，已被当前架构取代，仅作历史记录 |
| [prompts.json](prompts.json) | 发给模型的全部提示词模板 |

---

## 已知限制

1. 只处理文本消息。图片、文件、语音会回一句「暂不支持」。
2. 同一会话任务串行，新消息排队等待。
3. 飞书文本消息有大小限制。长答复自动分片；发送结果不明且超过一小时去重窗口的片段需要人工核查。
4. 守护进程必须存活。电脑休眠、断网或关机期间智体不会响应；开机自启让登录系统后自动恢复。
5. 同一条话题里所有人共用一个会话，隔离粒度是话题。
6. 旧版本的会话在 ACP 下无法恢复，导入后只读展示。
