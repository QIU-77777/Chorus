![Chorus：让本地 Agent 组成团队。](docs/images/chorus-banner.jpg)

# Chorus：把本地 coding agent 接入飞书群

Chorus 在你的电脑上运行一个常驻守护进程，并提供一个只在本机打开的浏览器管理页面。你在页面里创建 Bot：每个 Bot 都是一个本地智能体（claude code、codex、opencode 等）加一个飞书应用。绑定好之后，把这个飞书应用拉进群，@ 它就可以让它开始干活了，不仅你能 @ 不同的 Bot，Bot 之间也相互 @ 来实现 Bot Team 的协作效果。所有的任务都在你的本地目录中执行。

- 事件走飞书长连接，不需要公网 IP，不需要内网穿透。
- 一个守护进程承载全部 Bot。页面上添加或删除 Bot 立即生效，不需要安装或卸载系统服务。
- 每个 Bot 有独立的飞书身份、GitHub 身份和沙盒 HOME。共享环境只提供目录与变量，不会合并身份。
- 管理页面只监听 `127.0.0.1`，没有账号体系。

![Chorus 架构概念](docs/images/chorus-concept-4.png)

---

## 起停与重启（最常用）

| 操作 | 命令 | 说明 |
| --- | --- | --- |
| 启动 | `chorus start` | 守护进程已在运行时只打开管理页面 |
| 停止 | `chorus stop` | 进程无应答时用 `chorus stop --force` 强制结束 |
| 重启 | `chorus restart` | 安全重启，不打开页面；Bot 当前任务会中断，桥接层会自动恢复 |
| 查看状态 | `chorus status` | 未运行时退出码 3 |

> `chorus restart` 适合让 Bot 在任务里自己调用：先启动一个独立的重启助手，等旧守护进程退出后再拉起新进程。

## 安装方式一：发送提示词给 Agent（推荐）

> 三种安装方式任选其一，不要同时执行。本方式适合已经在自己电脑上使用 Claude Code、Codex、Cursor、OpenCode 等 Agent 的用户：把下面整段提示词发给 Agent，由它完成安装、启动和基础说明。

把下面这段提示词完整发送给你的 Agent：

```text
请帮我安装并启动 Chorus。使用官方安装脚本：macOS 运行 `curl -fsSL https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/install.sh | sh`，Windows 运行 `iwr -useb https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/install.ps1 -OutFile "$env:TEMP\chorus-install.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\chorus-install.ps1"`。

安装完成后打开网页 Admin，并用中文简要说明 Chorus 的用途和新建 Bot 的步骤。使用网页版即可，不要安装 Electron 桌面版；已有安装时不要重复安装。
```

## 安装方式二：一键安装脚本

> 三种安装方式任选其一，不要同时执行。本方式适合大多数新用户：自动准备 Node、启动守护进程并打开网页版 Admin，不需要安装 Git。

**macOS**（在终端里执行）：

```sh
curl -fsSL https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/install.sh | sh
```

**Windows**（在 PowerShell 里执行）：

```powershell
iwr -useb https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/install.ps1 -OutFile "$env:TEMP\chorus-install.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\chorus-install.ps1"
```

安装脚本依次完成：

1. 检查 Node 20 或更新版本。没有时先使用已有的 nvm 或 Homebrew 安装；都没有就把官方 Node 下载到 Chorus 的数据目录，不需要管理员权限，也不会改动系统里的其他 Node。
2. 用 `npm install -g` 安装 Chorus。
3. 启动守护进程。
4. 注册开机自启（登录系统后自动启动）。
5. 在浏览器里打开管理页面。

脚本可以重复执行：重复执行就是升级，并且会重启守护进程。需要先预览步骤时加 `--dry-run`；不想自动打开浏览器加 `--no-open`；不注册开机自启加 `--no-autostart`。

已经有 Node 20 或更新版本时，也可以手动安装：

```sh
npm install -g https://github.com/QIU-77777/Chorus/releases/latest/download/chorus.tgz
chorus start
```

卸载：运行官方卸载脚本。脚本会停止守护进程、移除开机自启，并询问是否保留数据目录。

**macOS**：

```sh
curl -fsSL https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/uninstall.sh | sh
```

**Windows**：

```powershell
iwr -usb https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/uninstall.ps1 -OutFile "$env:TEMP\chorus-uninstall.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\chorus-uninstall.ps1"
```

---

## 安装方式三：从源码创建第一个 Bot

> 三种安装方式任选其一，不要同时执行。本方式适合需要修改 Chorus 代码或使用仓库版本的开发者：需要先安装 Git 和 Node.js 22 LTS。

从源码安装后，按下面步骤创建第一个绑定本地 Agent 的 Bot，并把它接入飞书群。

### 1. 准备环境

先安装 Git、Node.js 22 LTS 和一个 Chorus 支持的本地 coding Agent，例如 Claude Agent、Codex、Kimi Code、OpenCode 或 pi ACP。绑定飞书时还需要一个飞书账号。

检查 Node：

```sh
node --version
```

应输出 `v22.x` 或更高的 Node 22/24 版本。

### 2. 克隆项目并安装依赖

```sh
git clone --depth 1 --single-branch https://github.com/QIU-77777/Chorus.git
cd Chorus
npm ci
```

Windows 使用 PowerShell 执行同样的命令。

### 3. 启动网页版管理页

```sh
node bin/chorus.js start --no-open
```

终端会输出一次性管理链接。把链接复制到浏览器，链接 10 分钟内有效且只能使用一次。

查看状态或重新获取链接：

```sh
node bin/chorus.js status
node bin/chorus.js open --no-open
```

### 4. 确认本地 Agent 可用

欢迎页会扫描本机 Agent：

- 「可添加」：可以直接创建 Bot。
- 「去登录」：先完成该 Agent 的登录。
- 「更多」：尚未安装，可以点安装指引，也可以在终端执行 `node bin/chorus.js agent list` 查看 Agent ID，再执行 `node bin/chorus.js agent install <agent-id>`。

安装或登录完成后，回到管理页点「重新扫描」。

### 5. 创建第一个 Bot

1. 点「新建 Bot」。
2. **身份**：填写 Bot 名称，选择头像。
3. **大脑**：选择本地 Agent、模型和思考强度，填写角色与分工。
4. **环境**：新建或选择一个环境，并选择 Bot 可以工作的项目目录。
5. **连接**：第一次使用可以先跳过飞书和 GitHub。
6. 点「确认并创建」。

### 6. 先在管理页测试

进入 Bot 的「工作台」，发送一条消息，例如：

```text
请介绍一下当前项目目录，并列出主要文件。
```

如果出现权限卡片，选择「允许」或「拒绝」。Bot 的回复、运行状态和用量会显示在工作台。这一步不需要飞书，用来确认 Agent、项目目录和权限配置正常。

### 7. 绑定飞书并拉进群

1. 进入 Bot 的「账号」页，点「配置飞书」。
2. 选择扫码创建应用，或填写已有飞书应用的 App ID 和 App Secret。
3. 扫码创建会把 Chorus 所需的权限、事件和回调预填到飞书确认页，用户确认后生效；已有应用按页面清单补齐缺失项并发布新版本，必需权限和事件齐全后才会连接成功。
4. 等待页面显示飞书已连接。
5. 在「协作」页选择「邀请到新的群聊」，按指引把 Bot 加入飞书群。

扫码创建使用飞书默认智能体模板，并额外申请 Chorus 所需权限。默认模板权限较多，包含文档、云空间等 Chorus 当前不使用的权限；飞书只支持在默认模板上增量添加，不能在扫码流程中删减这些默认权限。

已有应用即使用飞书默认智能体模板创建，也可能缺少下面这些权限。Chorus 会在绑定页面检测并列出缺失项；这些权限分别用于接收和回复消息、接收其他机器人发来的 @、读取群成员、更新任务状态表情：

```text
im:message
im:message:send_as_bot
im:message.p2p_msg:readonly
im:message.group_at_msg:readonly
im:message.group_at_msg.include_bot:readonly
im:chat:readonly
im:chat.members:read
im:message.reactions:read
im:message.reactions:write_only
```

可选权限：

```text
im:message.group_msg      话题近况、未 @ 接手
im:message:readonly       拉取话题历史消息
im:message.pins:read      通过 Pin 指定默认接手人
```

事件订阅使用长连接，添加 `im.message.receive_v1`；回调添加 `card.action.trigger`。补充权限后需要发布应用新版本，必要时等待管理员审批。

然后在群里 @ 这个 Bot。Bot 接受任务后会在消息上添加 `Get`，完成后发送答复并添加 `DONE`。启动、Agent 或飞书配置有问题时，查看下面的「常见问题」。

### 8. 卸载源码安装

卸载前先备份需要保留的 Bot 配置、会话、日志和项目文件。下面的操作会删除 Chorus 数据目录。

**macOS**，在项目目录中执行：

```sh
node bin/chorus.js stop
node bin/chorus.js autostart disable
cd ..
rm -rf Chorus ~/.chorus
```

**Windows**，在项目目录的 PowerShell 中执行：

```powershell
node bin\chorus.js stop
node bin\chorus.js autostart disable
cd ..
Remove-Item -Recurse -Force .\Chorus
Remove-Item -Recurse -Force "$env:APPDATA\chorus"
```

如果项目目录不叫 `Chorus`，把删除命令中的目录名改成实际名称。如果设置过 `CHORUS_HOME`，删除那个自定义目录，不要只删除默认目录。

macOS 还需要打开「钥匙串访问」，搜索服务 `chorus`，删除所有 Chorus 条目。Windows 的 DPAPI 密钥文件位于数据目录中，会随数据目录一起删除。

本地 Agent 和飞书应用独立于 Chorus。需要彻底清理时，请另外卸载不再使用的 Agent，并在飞书开发者后台删除对应应用。

---

## 产品页面展示

页面跟随系统深浅色。下面全部是浅色主题的截图，按一个 Bot 从创建、配置到运行与协作的顺序排列。

### 1. 欢迎页：认出本机已有的智能体

安装完成后浏览器自动打开这一页。已安装且已登录的归入「可添加」，已安装但未登录的归入「去登录」，没装的折叠在「更多」里并给出安装命令。

<img src="docs/product/screenshots/04-welcome.png" alt="欢迎页">

### 2. 新建向导：五步配好一个 Bot

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/product/screenshots/10-wizard-identity.png" alt="向导第一步：Bot 身份">
      <p align="center"><b>身份</b>：名字与头像。没选头像时用默认的机器人头像</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/product/screenshots/14-wizard-brain.png" alt="向导第二步：大脑">
      <p align="center"><b>大脑</b>：本地智能体、模型、思考强度与角色分工</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/product/screenshots/16-wizard-environment.png" alt="向导第三步：环境">
      <p align="center"><b>环境</b>：选一个已有环境，或新建并挑项目目录</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/product/screenshots/11-wizard-feishu-scan.png" alt="向导第四步：连接">
      <p align="center"><b>连接</b>：飞书与 GitHub 都能跳过，创建后再配</p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <img src="docs/product/screenshots/18-wizard-confirm.png" alt="向导第五步：确认">
      <p align="center"><b>确认</b>：核对摘要后创建并启动</p>
    </td>
  </tr>
</table>

### 3. Bot 列表：所有 Bot 的实时状态

创建完回到列表。每个 Bot 一行：头像、名字与职责、本地智能体与模型、当前活动、状态、启停按钮。状态胶囊按语义分色——工作中蓝、空闲绿、等待处理琥珀、需登录或需配置橙、已停止灰、出错红、启停中紫。

<img src="docs/product/screenshots/10-bot-list.png" alt="Bot 列表">

### 4. 工作台：左边对话，右边活动

进 Bot 页默认落在档案，工作台位于例行任务之前。工作台左侧是本地对话，不需要飞书也能派活；右侧是正在运行的任务与会话列表。点「查看全部活动」展开完整会话列表，未发送的草稿会保留。点会话进入详情：顶部是会话基本信息，下部是按时间展开的消息与工具调用。

<img src="docs/product/screenshots/20-bot-workspace.png" alt="Bot 工作台">

<img src="docs/product/screenshots/22-session-detail.png" alt="会话详情">

### 5. 档案（默认标签）：只存当前配置

本地智能体、模型、思考强度、角色与分工、权限策略、MCP 服务器都在这里改。保存后下一条消息就用新档案；换本地智能体、启动参数或 MCP 列表需要重启 Bot，页面会给出提示。

<img src="docs/product/screenshots/24-bot-profile.png" alt="Bot 档案">

### 6. 账号：飞书与 GitHub 身份

「账号」页管理 Bot 的外部身份。飞书应用用于接收群消息和发送答复；GitHub App 或 PAT 用于以 Bot 自己的身份访问仓库。更换身份需要重新授权，不会修改 Bot 的档案。

<img src="docs/product/screenshots/36-bot-account.png" alt="Bot 账号">

### 7. 例行任务：让 Bot 按时间自己运行

「例行任务」页支持每 N 分钟、每 N 小时、每天、每周工作日和高级 cron。任务可以把结果发到群主聊天流、群里新开话题或代办人的私聊，也可以生成本机触发令牌由脚本调用。页面提供立即运行、暂停、恢复、编辑和运行历史。

<img src="docs/product/screenshots/37-bot-routines.png" alt="Bot 例行任务">

### 8. 运行详情：一次任务到底做了什么

每条运行记录保留触发者、档案哈希、耗时、步数、token 与交付结果。从「正在运行」或「待处理」点进来，按轮次查看消息与工具调用；点击任意事件，在右侧查看参数、结果和耗时。轨迹卡片触达视口顶部后固定，列表与详情分别在卡片内部滚动。

<img src="docs/product/screenshots/21-run-detail.png" alt="运行详情">

### 9. 待处理：需要你介入的事集中在这里

权限申请、登录失效、配置缺失都汇总到待处理页，左栏的计数会实时更新。处理完自动从列表里消失。

<img src="docs/product/screenshots/40-inbox.png" alt="待处理">

### 10. 环境与设置

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/product/screenshots/30-env-edit.png" alt="环境编辑">
      <p align="center"><b>环境</b>：工作目录与共享变量，可被多个 Bot 引用</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/product/screenshots/41-settings.png" alt="设置">
      <p align="center"><b>设置</b>：守护进程状态、日志与本机配置</p>
    </td>
  </tr>
</table>

页面随时可以用 `chorus open` 重新打开。

---

## Bot

一个 Bot 由四块组成：

| 组成 | 含义 |
|---|---|
| 档案 | 本地智能体、模型、思考强度、角色与分工、权限策略、MCP 服务器。只保存当前配置，不保留历史版本 |
| 环境 | 工作目录与共享变量，可被多个 Bot 引用。Bot 自己的变量可以覆盖同名共享变量 |
| 身份 | 名称与头像，以及可选的飞书应用、GitHub App / PAT。换绑要重新授权，不修改档案 |
| 工作台 | 本地对话与活动摘要。正在运行的任务、会话与用量可在工作台展开查看；会话详情用顶部基本信息加下部时间线展示消息与工具调用。运行记录保留触发者、档案哈希、耗时、步数、token 与交付结果 |

Bot 详情页分为：档案、环境、协作、账号、工作台、例行任务。左栏常驻 Bot 列表与待处理入口。

- **谁能派活给这个 Bot**：用户四选一——仅创建者（默认）、自定义名单（群内勾选）、群内所有人、所有人。群内 Bot mention 始终允许，私聊拒绝；可以设置同一话题内连续 Bot 接力的上限。
- **身份**：用户按 open_id 识别；飞书应用在每个应用视角下的 open_id 都不同，所以 Bot 一律按 `app_id` 识别。同一个飞书应用只能绑定一个 Bot，重复绑定会返回冲突。
- **会话**：每条群话题对应一个独立会话，多条话题可以并行。
- **未 @ 接手**：规则全群共用，配置只存在于飞书的 Pin 与消息历史，Chorus 不保存群级设置。详见下面「未 @ 时由谁接手」。
- **档案生效方式**：会话不固定档案内容。保存后，下一条消息使用最新档案；更换本地智能体、启动参数或 MCP 列表需要重启 Bot，管理页会给出提示。运行记录保留那次运行使用的档案哈希与更新时间。模型与思考强度在每次运行前同步。
- **共享环境的边界**：共享环境共享目录与变量。引用同一环境的 Bot 都能读取这些变量；保存环境时，管理页会列出各 Bot 的派活范围差异。飞书与 GitHub 身份凭证仍属于单个 Bot。
- **MCP 变量**：MCP 配置中的 `{{env.KEY}}` 只能引用 Bot 专属变量或所引用环境的共享变量，不能读取飞书密钥、GitHub 令牌等身份层变量。

---

## 运行记录与待处理

每次运行记录触发者、来源频道、档案哈希、模型、起止时间、步数、token 和答复交付结果。运行明细保留 30 天；删除前会先把按日用量汇总写入 `usage.json`，因此长期用量历史仍然保留。

管理页「待处理」集中展示四类事项：等待批准、需要登录或配置、答复送达不明、Bot 接力达到上限。权限申请可以在飞书卡片中回答，也可以在本机管理页回答；同一个申请只会执行一次。

---

## 身份隔离

每个 Bot 的本地 agent 运行在独立的沙盒 HOME 中，读不到你自己的凭证，也读不到其他 Bot 的专属身份凭证。共享环境变量由引用该环境的 Bot 共同读取，边界如下：

- 每个 Bot 有独立的沙盒目录 `<数据目录>/members/<Bot id>/home`。启动本地 agent 时，`HOME`（Windows 为 `USERPROFILE`）、`XDG_CONFIG_HOME`、`GH_CONFIG_DIR` 与 lark-cli 的配置目录全部指向这里。
- 各智能体自己的登录目录（例如 Claude、Codex 的配置目录）按白名单透传，其余全部隔离。白名单随注册表条目维护，位于 `src/identity/passthrough.json`。
- 密钥不写入配置文件。macOS 保存在系统钥匙串，Windows 用 DPAPI 加密后保存在 Bot 目录。解密只发生在启动子进程之前，明文只注入子进程的环境变量，守护进程自己的环境保持不变。
- GitHub 身份通过四条路径注入：`GH_TOKEN`、`GIT_AUTHOR_*` 与 `GIT_COMMITTER_*`、git 凭证助手、`gh` 包装脚本。Bot 以 App 的 `[bot]` 账号提交，不使用你个人的 GitHub 登录。
- 飞书身份通过独立的 lark-cli 配置目录与 `FEISHU_APP_ID` 等变量注入。Bot 使用已安装的飞书 CLI 主动协作，发出的消息来自自己的应用。可用的 `settings.larkCliPath` 所在目录与 `<数据目录>/tools/lark-cli/node_modules/.bin` 进入沙盒 PATH；命令通过该 CLI 的 `--help` 查询。

管理页面「环境」与「账号」页可以预览注入内容：只显示变量名与路径，不显示值。

---

## 飞书里怎么用

私聊直接发送文本或 post 富文本；群聊主动 @ Bot。任务接收后，Bot 在源消息上添加自己的 `Get`。普通任务执行期间不向群里播报中间过程；主动协作消息除外。全部答复片段发送成功后，Bot 移除自己的 `Get` 并添加 `DONE`；执行失败添加 `CrossMark`；中止只清除 `Get`。Bot 之间的委托同样有状态表情：被 @ 的执行方在派单消息上加 `Get`，跑完换成 `DONE`，失败换成 `CrossMark`，中止只清 `Get`；执行方把结果交回时，发起方会在对方的结果消息上贴 `FISTBUMP`（碰拳）表示"收活"，这条回执不会被后续状态覆盖。会话选择、登录、权限审批与队列操作继续使用交互卡片。

Bot 主动给同伴派活或读取历史时使用飞书 CLI，派活发到群的主聊天流并 @ 接收者；答复当前消息不自己发，最终答复由桥接交付。桥接自动交付最终答复，管理任务表情、队列、权限与恢复。ACP 会话使用 Bot 档案里配置的 MCP 服务器；桥接自己不再额外注入协作工具。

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
- 话题内继续说话一般仍需 @ Bot，消息接在同一条话题的会话上。按群约定接手的情况见下面「未 @ 时由谁接手」。
- 没有 @ 的消息先进入「话题近况」缓冲。命中下面「未 @ 时由谁接手」规则时才触发执行；下一次被 @ 唤醒时，最近的若干条原文也会随任务一起交给智能体。设计说明见 [docs/topic-context-spec.md](docs/topic-context-spec.md)。
- 权限申请通过 ACP 的权限请求统一处理。档案里的权限策略按类别设为放行、确认或拒绝，默认放行。需要确认的操作发送审批卡片，也可以在本机管理页的待处理区回答。
- 同一消息可以同时 @ 多个 Bot。每个 Bot 独立执行，只管理自己的表情。普通答复进入群聊上下文；答复正文保留模型主动生成的 mention，不自动 @ 原发言人。
- Bot 之间连续接力达到上限后停止，默认上限为 5，可在 Bot 的「协作」页调整。被拦下的运行会进入待处理，用户回复后计数清零。

**未 @ 时由谁接手**

一条群里没 @ 任何 Bot 的用户消息，可能由某个 Bot 接手，规则是全群共用的约定，Chorus 里没有群级设置：

- 话题里有 Bot 发过言：本话题最后一次发言的 Bot 接手。
- 话题里还没有 Bot 发过言，或在主聊天流：群里最新一条「发送者是 Bot」的 Pin 消息的发送者接手。换人在飞书里 Pin 另一个 Bot 的消息，撤销就取消那条 Pin；Pin 人的消息不影响接手。
- 都不满足：没有人接手，与以前一样。

Bot 之间不互相接手，Bot 之间只能靠真实 @ 协作。要收到没 @ 的消息，飞书应用必须开通 `im:message.group_msg`；没开就不会接手，也不会顺延给别的 Bot。读取群 Pin 与 Pin 消息详情也需要相应权限；读取失败时按没有默认接手人处理，并写入日志。

**排队与引导**

同一会话同时只执行一个任务。上一条还在执行时，有人 @ 的新消息排进队列，卡片显示排在第几位。卡片上的「引导」把新消息改成取消当前回合后重新发送，「取消」把它从队列里移除。未 @ 的接手消息不逐条排队：它们合并成一次补跑，正文取最后一条，前面的内容保留在话题近况中。

**最终答复与恢复**

完整答复使用 `text` 消息，保留换行、代码、链接和模型主动生成的有效 mention。长答复按 UTF-8 与 JSON 序列化后的大小顺序分片。

交付记录保存在 Bot 自己的 `state.json`。重启会交付未发送片段并恢复表情清理，不重新执行已经结束的任务。在途任务重启后发送一次中止说明。飞书应用换绑后，旧身份的记录保留，新应用不会操作这些记录。

每个片段使用固定的 `uuid`。飞书只保证同一 `uuid` 在一小时内去重。超时、连接中断或缺少消息 ID 时，交付结果仍然不明。超过首次请求的一小时窗口后，自动重发停止，正文与记录保留，后续独立任务继续执行。Get 的添加结果不明或删除失败时，表情清理记录独立保留。

---

## 例行任务

打开 Bot 详情，进入「例行任务」标签页。这里可以创建由时间或本机脚本触发的自动运行，也可以点「立即运行」检查指令。

- **定时**：支持每 N 分钟、每 N 小时、每天、每周工作日和高级五段 cron。时区默认取守护进程所在机器，最小间隔为 5 分钟。
- **错过时间点**：电脑睡眠、关机或 Chorus 重启期间错过计划时，默认跳过；勾选「错过后只补跑最近一次」后，恢复时只补跑最近一次，不会把错过的全部补一遍。
- **指令模板**：支持 `{{date}}`、`{{time}}`、`{{routine}}`、`{{lastRun}}` 和 `{{input}}`。最终答复为 `[PASS]` 时不发送消息。
- **去向**：群主聊天流、群里新开话题、与代办人的私聊。启用前必须配置飞书和有效的代办人。
- **护栏**：同一任务串行，Bot 级并发排队，频率超限跳过，连续失败三次暂停，可设置单次运行 token 上限。

本机触发使用每个任务独立的令牌。在编辑页的「手动触发」中生成或轮换令牌，明文只显示一次：

```sh
curl -X POST http://127.0.0.1:18733/api/routines/trigger \
  -H "Authorization: Bearer <触发令牌>" \
  -H "Content-Type: application/json" \
  -d '{"input":"本次只查昨天的提交"}'
```

端口以 `chorus status` 显示的实际端口为准。触发接口只监听 `127.0.0.1`，不接受 Cookie 认证；同一任务一分钟内重复触发返回 429。完整契约见 [docs/product/routines.md](docs/product/routines.md)。

---

## 命令行

| 命令 | 作用 |
|---|---|
| `chorus start [--no-open] [--port N]` | 启动守护进程并打开管理页面；已经运行时只打开页面。`--port` 指定的端口被其他程序占用时直接报错；省略 `--port` 时，默认端口 18733 被占用会自动换一个空闲端口 |
| `chorus open [--no-open]` | 打开管理页面。`--no-open` 只打印一次性登录链接（10 分钟内有效） |
| `chorus status` | 查看运行状态；未运行时退出码为 3 |
| `chorus stop [--force]` | 停止守护进程。记录里的进程没有应答时需要 `--force` 才会强制结束 |
| `chorus restart` | 安全重启守护进程，不打开浏览器。先启动独立重启助手，再停止旧进程；助手等待旧进程退出后自动启动新进程，适合 Bot 在任务中调用 |
| `chorus autostart enable\|disable\|status [--dry-run]` | 开启、关闭或查看开机自启；`--dry-run` 只打印将要执行的命令与文件 |
| `chorus --version` | 显示版本 |

`--home <目录>` 或环境变量 `CHORUS_HOME` 可以改变数据目录。管理页面「设置」里的「开机自启」开关与 `chorus autostart` 是同一个功能。

---

## macOS 与 Windows 的差异

| 项目 | macOS | Windows |
|---|---|---|
| 数据目录 | `~/.chorus` | `%APPDATA%\chorus` |
| 安装脚本 | `install.sh`（POSIX sh） | `install.ps1`（PowerShell 5.1 或 7） |
| 开机自启 | launchd LaunchAgent `ai.qiguang.chorus`，登录后启动，异常退出自动重启 | 任务计划程序任务 `Chorus Daemon`，登录时运行，使用当前用户权限，不需要管理员 |
| Bot 密钥 | 系统钥匙串（service 名 `chorus`） | DPAPI 加密文件，只有同一个 Windows 用户能解开 |
| 停止进程 | 向进程组发送 SIGTERM，超时后 SIGKILL | `taskkill /T`，超时后 `/F` |
| 沙盒里的登录目录 | 符号链接 | 目录联接；文件依次尝试符号链接、硬链接、复制 |
| `gh` 包装脚本 | shell 脚本 | `.cmd` 文件 |
| 打开浏览器 | `open` | `rundll32 url.dll,FileProtocolHandler` |

管理页面、Bot 与群聊规则在两个平台上的设计一致；Windows 原生验证尚未加入 CI 必过矩阵。

---

## 常见问题

**终端提示 `chorus: command not found`。**
安装脚本会在 `~/.chorus/bin/chorus` 创建稳定的用户级入口，并把这个目录加入 shell PATH。先重新打开终端；zsh 也可以执行 `rehash`。仍然找不到时，重新执行安装脚本即可修复。管理页面可以直接点击登录，不依赖命令行。

**提示端口被占用。**
默认端口 18733 被占用时，守护进程会自动换一个空闲端口，实际端口见 `chorus status`。用 `--port` 指定端口时，端口被占用会直接报错，换一个端口重试。

**`chorus start` 提示启动失败。**
看输出里附带的日志末尾，完整日志在数据目录的 `logs/daemon.log`。

**`chorus stop` 提示无法确认进程。**
记录里的进程仍在运行，但端口上没有应答，可能是守护进程卡住，也可能是系统重启后其他程序复用了同一个进程号。确认后执行 `chorus stop --force`。

**Bot 在群里没有反应。**
依次检查：Bot 状态是否为「运行中」；飞书应用是否在这个群里；消息是否 @ 了它；发消息的人是否在「谁能派活给这个 Bot」的范围内（用户看名单，Bot 看 Bot 之间的设置）；飞书应用的权限与事件订阅是否配置完整（向导会检测并给出缺少的项目）。

**Bot 显示「需登录」。**
对应的本地 agent 登录已经过期。在欢迎页或 Bot 详情点「去登录」，按提示完成登录。

**怎么升级。**
重新执行安装脚本。守护进程会重启并加载新版本。首次启动会先把旧成员配置迁移成 v2：为每个 Bot 建立环境与当前档案，并把成员变量搬进环境；随后迁移到 v3：把 `avatar` 置空（页面渲染时兜底成默认头像），并把旧档案版本表压缩成当前档案。迁移单向推进，旧版本读不了新成员格式，因此不提供一键回退。手工回退需要恢复 `member.v1.json`，并把环境变量从 `env-<环境 id>` 作用域复制回原 Bot 作用域；只恢复配置文件会让旧版本缺少变量值。

升级后有一处行为变化：开通了 `im:message.group_msg` 的 Bot 会开始接手话题里没 @ 它的用户消息——话题里它最后发过言，或者群里 Pin 了它发的消息时。没开通这个权限的 Bot 不受影响。不想让某个 Bot 接手，就别给它开这个权限；代价是它的话题近况也会是空的，因为两件事共用这个权限。

**开机自启没有生效。**
执行 `chorus autostart status` 查看登记状态。macOS 上自启使用的 Node 路径记录在 LaunchAgent 里，Node 的位置变化后重新执行 `chorus autostart enable` 刷新。

---

## 开发

源码克隆、依赖安装和启动步骤见上面的「从源码创建第一个 Bot」。本节只列开发测试命令。

所有测试使用临时数据目录，不读写真实的 `~/.chorus`，不访问真实的飞书、GitHub 或智能体：

| 命令 | 内容 |
|---|---|
| `npm run test:product` | 守护进程、Bot、身份、本地 agent 层、管理页面、安装脚本、包内容清单等离线测试 |
| `npm run test:bridge` | 卡片渲染、命令分发、排队、话题近况等桥接层测试 |
| `npm run test:install` | 安装与自启相关测试（`test:product` 已包含） |
| `npm run smoke:install` | `npm pack`、在临时目录全局安装、`chorus start`、健康检查、`chorus stop`；macOS 上再用 `install.sh` 安装一遍 |

持续集成在 macOS 上使用 Node 20 与 22 运行同样的命令（[.github/workflows/ci.yml](.github/workflows/ci.yml)）；Windows 在 windows-latest 上以 Node 20/22 矩阵运行全量产品测试（`windows-product` job）。推送 `v*` 标签时，[release.yml](.github/workflows/release.yml) 把 `npm pack` 的产物 `qiu77777-chorus-${version}.tgz` 与固定别名 `chorus.tgz` 上传到 GitHub Release，不会自动执行 `npm publish`。

品牌名与命令名集中在 [src/brand.js](src/brand.js)，更名时同时修改 `package.json` 与 `install/` 下脚本开头的常量，`npm run test:product` 会校验它们一致。

### 目录

```
bin/chorus.js          命令行入口
src/daemon/         守护进程：HTTP 接口、认证、Bot、环境、档案与待处理
src/platform/       操作系统差异：路径、进程、密钥存储、开机自启、打开浏览器
src/agent/          ACP 执行层：智能体目录与探测、会话、登录
src/identity/       身份层：沙盒、密钥、GitHub 身份、环境变量
src/feishu-hub/     飞书层：每个 Bot 独立的长连接、消息闸门与接手裁决
src/runs.js         运行记录、30 天明细与永久用量汇总
admin/public/       管理页面（Preact + htm，零构建）
install/            安装与卸载脚本
```

### 文档

| 文档 | 内容 |
|---|---|
| [docs/product/contract.md](docs/product/contract.md) | 接口与目录布局的权威契约 |
| [docs/product/admin.md](docs/product/admin.md) | 管理页面的结构与测试 |
| [docs/product/bot-admin.md](docs/product/bot-admin.md) | Bot 产品形态、环境、档案、运行记录与接手规则的设计方案 |
| [docs/product/routines.md](docs/product/routines.md) | 例行任务、本机触发、授权、去向与护栏的需求和验收标准 |
| [docs/design-notes.md](docs/design-notes.md) | 设计笔记：飞书卡片 2.0 的坑、状态与并发、群聊话题模型 |
| [docs/topic-context-spec.md](docs/topic-context-spec.md) | 话题近况的需求与决策 |
| [docs/context-marking-proposal.md](docs/context-marking-proposal.md) | 发给模型的内容结构方案 |
| [docs/prompt-samples.md](docs/prompt-samples.md) | 提示词的真实输出样本 |
| [docs/archive/](docs/archive/) | 产品化之前的旧架构文档，已被当前架构取代，仅作历史记录 |
| [prompts.json](prompts.json) | 发给模型的全部提示词模板 |

---

## 已知限制

1. 处理文本与 post 富文本消息。post 中的图片只传递 `[图片]` 占位文本；独立图片、文件、语音消息会回一句「暂不支持」。
2. 同一会话任务串行，新消息排队等待。
3. 飞书文本消息有大小限制。长答复自动分片；发送结果不明且超过一小时去重窗口的片段需要人工核查。
4. 守护进程必须存活。电脑休眠、断网或关机期间 Bot 不会响应；开机自启让登录系统后自动恢复。
5. 同一条话题里所有人共用一个会话，隔离粒度是话题。
6. 多条话题可以并行，但同一工作目录没有自动 worktree 隔离；同时修改同一份文件时仍可能互相覆盖。
7. 不支持公网 webhook 触发或跨话题的 Bot 长期记忆。
