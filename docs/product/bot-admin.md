# 管理页改成 Bot 产品形态

需求文档。管理页从「配置表单 + 只读会话」改成 Bot 产品的形态：左栏是一排 Bot，每个 Bot 的默认视图是它此刻在做什么，配置分成档案、环境、账号三处。为支撑这个形态，补齐四件现在没有的事：一页看全的待处理、每次运行的可查记录、Bot 之间接力的停止条件，以及不依赖飞书身份的 admin 本地对话频道。

界面上的单元统一称「Bot」，harness 称「本地智能体」；接口与磁盘上的字段仍叫 `member`（`/api/members`、`member.json`），不改名，避免与现有契约、测试和迁移路径冲突。本文的「Bot」既指产品类别，也指这个单元。

## 1. 现状

管理页现在的信息架构是配置优先：

| 现在 | 问题 |
|---|---|
| Bot 墙只有头像、名字、状态点、启停按钮 | 看不出这个 Bot 在做什么、做完了什么、花了多少 |
| 详情页六个标签页全部是配置：身份、工作目录、权限、加入群聊、会话、日志 | 打开一个 Bot 第一眼看到的是一堆需要填的字段，而不是它的活动 |
| 会话标签页是落盘历史的只读列表 | 没有「这次运行怎么结束的」：触发者、耗时、步数、token、答复是否送达 |
| 权限卡片只发到飞书 | 本机的管理者不经飞书看不到有人正等一个批准；卡片没被点，任务一直挂着 |
| 环境变量只能每个 Bot 单独配一遍 | 同一台机器上五个 Bot 指向同一个项目，密钥要填五遍 |
| 档案改了就改了 | 无法确认某次运行使用的档案内容 |
| Bot 之间互相 @ 没有次数上限 | 两个 Bot 礼貌互谢就能把额度烧掉，人不在场时无人止血 |

## 2. 调研结论

看的是 Grok Bot、Devin Bots、OpenMausBot、Rakazo、Codync、Tucano、Claude Managed Agents 这七个产品的实际页面与文档。

1. **Bot 是一个「谁」，不是一个设置页。** 名字、头像、职责、记忆、权限、账号都属于这个「谁」，改它的方式是跟它说话或改它的档案，不是填一张服务表单。
2. **环境是一个「在哪」。** 工作目录、能碰的文件、注入的凭证，可以配一次给多个 Bot 用。同一个项目上五个 Bot 共用一份工作环境，符合直觉。
3. **默认视图是工作台，不是配置。** 打开一个 Bot 先看到本地对话、正在运行的任务和最近记录；配置收进二级页面。Grok Bot 的说明里干脆没有 Bot 设置页，改行为靠对话。
4. **待处理必须有一处集中入口。** 所有产品的核心页面都有一份「需要你」：批准、登录过期、任务卡住、答复没送达。这是人从「操作员」变成「管理者」的关键：一天看一眼，而不是盯着每个群。
5. **运行记录是所有其它功能的地基。** 用量、额度、失败原因、复盘，全都从一次一次运行记录里长出来。没有运行记录，活动页只能是聊天记录的另一种排版。
6. **运行要能确认使用的档案。** 档案只保存当前内容；运行记录保存内容哈希与更新时间，用来确认那次运行使用的档案。
7. **共享环境与每个 Bot 自己的账号要分开。** 项目目录、密钥可以共享；飞书身份、GitHub 身份必须每个 Bot 独立，否则提交归属和发言身份就乱了。

## 3. 对照下来缺的东西

按「没补就做不成 Bot 产品」排序。前六条进本方案，后两条登记在 §12 并说明为什么不进。

| 缺的 | 后果 | 本方案怎么补 |
|---|---|---|
| 待处理没有集中入口 | 批准与登录过期只在飞书里，本机管理者不知情；卡片没人点，任务挂着 | 新增待处理页与左栏角标；权限申请加待办登记，管理页可批准/拒绝，并同步更新飞书卡片 |
| 没有运行记录 | 活动页只能复述聊天；用量、失败原因、耗时都查不到 | 新增运行表：触发者、档案哈希与更新时间、模型、起止、步数、token、答复交付结果 |
| Bot 之间没有接力上限 | 互 @ 可以无限接力，烧额度且无人止血 | 同一话题内连续由 Bot 触发的运行达到上限即停，发一条不带 @ 的说明 |
| 没人 @ 时群里的话没人接 | 用户在话题里接着说一句，必须重新 @ 才有回应 | 所有 Bot 共同遵守的接手约定：话题里最后发言的 Bot 接手，否则由群里 Pin 指定的默认接手人接手（§10.7） |
| 环境不能复用 | 同一个项目上多个 Bot 的目录与密钥要各填一遍 | 新增环境对象：目录与共享变量；Bot 引用环境，自己的变量覆盖同名共享变量 |
| 档案没有运行标识 | 说不清哪次运行用了什么要求 | 档案只保存当前内容；运行记录保存内容哈希与更新时间 |
| 没有例行任务（定时/触发） | Bot 只能被人叫醒 | 见 §12：单独成文 `docs/product/routines.md` |
| 没有每个 Bot 的技能与 MCP 管理 | 能力只能靠 harness 自己的配置 | 见 §12：MCP 进本方案；技能受 harness 隔离方式限制，单独处理 |

## 4. 概念模型

一个 Bot 由五部分组成。名字与头像是 Bot 自己的身份；飞书与 GitHub 是可选连接，不是 Bot 存在的前提。

```text
Bot
├── 身份（谁）      名称、头像
├── 档案（会什么）  本地智能体、模型、思考强度、角色与要求、
│                   权限策略、MCP 服务器                         只保存当前内容
├── 环境（在哪）    工作目录列表 + 共享变量                       可被多个 Bot 共用
├── 连接（在哪出现）飞书应用、GitHub 身份                         可选，换绑要重新授权
└── 会话与运行      admin 本地会话、飞书话题会话；每次唤醒一次运行
```

五条规则：

1. **档案里的一切都能在任意时刻改，下一条消息生效。** 会话不钉版本。唯一例外是换本地智能体：进程要重启、旧会话在另一条协议上无法续接，保存时明确提示。
2. **环境是共享对象。** 改一个环境，用它的所有 Bot 都受影响；保存时列出受影响的 Bot，并要求重启。
3. **连接不可版本化。** 飞书应用与 GitHub App 由外部系统签发，换绑是重新授权，不是保存一个版本。未配置飞书连接的 Bot 仍可在 admin 本地频道运行。
4. **admin 与飞书共用执行核心。** 两个频道使用同一套档案、环境、队列、权限与运行记录；会话与来源按频道隔离。
5. **运行记下当时用的档案哈希、档案更新时间、环境与来源频道。** 事后能回答「那次它为什么那么做」。

`agent.extraArgs`（启动参数）保留在档案里，归入「高级」，不单独成一个概念。

## 5. 信息架构

外壳从「顶栏两个链接」改成「左栏 + 主区」。左栏常驻；列表页由主区滚动，配置与详情页固定页头，内容在自己的卡片或面板里滚动，不把局部溢出交给页面全局滚动。

```text
┌──────────────────┬────────────────────────────────────────────┐
│ Chorus              │                                            │
│ 待处理 ③         │                                            │
│                  │                                            │
│ Bot              │              主区                          │
│  ● 小K   工作中   │                                            │
│  ● 小L   等待处理 │                                            │
│  ○ 小P   已停止   │                                            │
│  ＋ 新建 Bot      │                                            │
│                  │                                            │
│ 环境 2           │                                            │
│ 本地智能体       │                                            │
│                  │                                            │
│ 设置             │                                            │
└──────────────────┴────────────────────────────────────────────┘
```

左栏：

- 「待处理」带数字角标，数字是本方案定义的四类待办之和（§8）。
- Bot 每行：名称、职责标签（`agent.role`）、一行活动摘要（工作中显示当前任务前 20 字，空闲显示最近一次运行，停止显示停止原因）。字形表示运行状态，右侧一行小字表示本地智能体与模型。
- 排序：保持创建顺序。状态变化只看字形，不重排列表：列表在用户眼前跳动比排序优化更糟。
- 底部三项：环境（数量）、本地智能体（有未登录时带角标）、设置。

路由（哈希）：

| 路径 | 视图 |
|---|---|
| `#/` | Bot 列表（首次无 Bot 时是欢迎页，保留现有形态） |
| `#/new` | 新建向导（§7） |
| `#/m/:id` | Bot 页，默认第一个标签页 `profile`；`routines` 排在最后 |
| `#/m/:id/:tab` | `profile` `environment` `collaborate` `account` `workspace` |
| `#/m/:id/sessions/:key` | 会话详情（多轮执行轨迹，从工作台会话列表进入） |
| `#/runs/:runId` | 一次运行的详情（单轮执行轨迹，从活动、待处理或会话进入） |
| `#/inbox` | 待处理 |
| `#/envs` · `#/envs/:envId` | 环境列表与编辑 |
| `#/agents` | 本地智能体目录（登录、安装，从设置里独立出来） |
| `#/settings` | 设置 |

## 6. 页面

### 6.1 Bot 页头部

```text
[头像·智能体角标]  小K  前端审查员     ● 工作中
                    Claude Code · opus-5.5 · 高
                                       [停止] [重启] [⋯]
```

- 「工作中 / 空闲 / 等待处理 / 需登录 / 需配置 / 已停止 / 出错」七态，前两态由运行态决定（§9 活动计算）。
- 头像：创建时从预设头像与颜色中选择，第一项是默认头像且默认选中。明确选择默认头像后始终显示 Chorus 默认图标；旧数据未选择头像时使用 harness 品牌图标，没有 harness 时显示默认头像。头像右下角保留一个 16px 的 harness 角标，鼠标悬停显示本地智能体名与版本。
- `⋯` 菜单：改名、复制 Bot ID、删除。删除确认文案列出它引用的环境不会被删。
- 重启提示条保留现有行为：保存了需要重启的字段时出现，带「立即重启」。

### 6.2 工作台（最后一个标签页）

Bot 页的「工作台」合并本地对话与活动摘要。左侧是 admin 本地频道，右侧显示状态、正在运行与会话列表。用户可以在配置好 harness、模型与环境后立即使用，不需要先创建飞书应用。窄屏时改为上下排列。

```text
┌──────────────────────────────────────────────────────────────┐
│ 小K · 本地对话                              ● 工作中           │
├──────────────────────────────────────────────────────────────┤
│ 你：帮我检查这个项目的测试覆盖                                │
│                                                              │
│ 小K：我会先运行测试，再整理未覆盖的分支。                      │
│      [需要批准] 执行 npm test -- --coverage   [允许] [拒绝]    │
│                                                              │
│ [输入消息，Enter 发送]                              [发送]    │
└──────────────────────────────────────────────────────────────┘
```

规则：

- 每个 Bot 有一个默认 admin 会话，会话键为 `admin:<memberId>`；后续需要时再增加多会话。
- admin 与飞书共用同一个 Bridge、ACP 进程、队列、权限策略与运行表。会话键不同，因此两种频道可以并行运行。
- admin 消息不调用飞书接口，不添加 `Typing` / `DONE` 表情。运行状态、耗时、步数与 token 仍写入同一条运行记录。
- admin 会话的权限申请渲染为页面内卡片；飞书会话的权限申请仍发到飞书，并同步进入待处理。所有批准都通过同一个 `requestId` 处理，不会重复执行。
- admin 会话来源记为 `channel:"admin"`，飞书来源记为 `channel:"feishu"`。活动页、运行详情与待处理都显示来源。
- 未配置飞书连接的 Bot 只有 admin 频道；配置飞书后，两个频道同时可用，不需要重新创建 Bot。
- admin 页面只监听 `127.0.0.1` 并要求现有 Cookie 会话。它不提供远程访问。

### 6.3 例行任务

「例行任务」标签页位于工作台之后。列表显示名称、调度摘要、去向、启用状态和下次运行时间，支持立即运行、暂停、恢复、编辑与删除。编辑页分为「什么时候」「做什么」「发到哪」三块，提供每 N 分钟、每 N 小时、每天、每周工作日和高级 cron 入口，并显示人话摘要。

「手动触发」折叠区生成或轮换本机触发令牌。明文只在生成响应中出现一次，之后只显示「已生成」。运行历史复用运行详情页，`skipped` 行显示跳过原因。

### 6.4 活动记录（工作台展开）

工作台右侧默认显示最近 3 个会话。点击「查看全部活动」后，在同一标签内显示完整会话列表与运行统计，共三块，从上到下：

**状态条**：一个 Bot 一行事实。

```text
运行中 · 3 个会话有活 · 队列 2 · 最近 24 小时 14 次运行 · 482k token · 待批准 1
```

**正在运行**：每个在跑的任务一行。

```text
▸ 修 500 报错                    飞书 · 工程群 · 话题 · 3 分 12 秒   1.2k token   [打开] [中止]
▸ 审 PR 412                      飞书 · 私聊 · 48 秒                 —
```

「打开」跳到 `#/runs/:runId` 看流式步骤，「中止」调用新增的中止端点。

**会话**：沿用现有的会话列表（标题、来源群、消息数、最近时间、只读标记），改成工作台的一节，点进去是会话详情。会话详情与运行详情同版式：顶部是来源、时间、消息数等基本信息与「在飞书里打开这个话题」，下部使用多轮 `TraceView` 展示统一执行轨迹。没有轨迹的旧会话保留由消息展开的时间线。

历史运行记录仍由后端保存，通过 `#/runs/:runId`（正在运行、待处理进入）查看；工作台不再重复列一份「最近运行」，Bot 页也不再有单独的「日志」标签页。

结果取值为：`完成 · 已送达`、`完成 · [PASS]`、`完成 · 送达不明`、`失败 · <原因>`、`中止`、`被接力上限拦下`、`被重启打断`。

### 6.4 运行详情

```text
← 返回小K
修 500 报错                                    完成 · 已送达
触发：小L（Bot）在 工程群 / 话题「支付回调报错」
档案：a1b2c3d4e5f6 · 更新于 14:20 · Claude Code · opus-5.5 · 思考强度 高
时间：14:22:03 – 14:25:15（3 分 12 秒）· 24 步 · 128k token（输入 96k / 输出 22k / 缓存读取 10k）
交付：文本 2 段，14:25:12 与 14:25:14，飞书已确认
```

下面使用单轮 `TraceView` 展示统一执行轨迹：顶部是输入、模型、工具三条泳道，下部按用户消息分隔轮次，展示工具调用、折叠的思考与完整提示词、助手文本、权限决定和用量。运行还在进行时，前端按 `trace.updated` 事件防抖刷新。没有轨迹的旧运行保留原有事件时间线。

### 6.5 档案

分四组，保存后显示当前档案的更新时间。

| 组 | 字段 | 生效方式 |
|---|---|---|
| 大脑 | 本地智能体、模型、思考强度 | 模型与思考强度每次运行同步（§10.1）；换智能体要重启 |
| 职责 | 角色标签（≤12 字）、分工与要求（≤4000 字）、身份句（只读） | 下一条消息生效 |
| 权限策略 | 每个 ToolKind 三态：放行 / 确认 / 拒绝（默认全部放行） | 下一次权限申请生效 |
| 能力 | MCP 服务器列表（见下） | 新建会话生效，保存时提示 |

思考强度：只有在智能体上报了 `category:"thought_level"` 的会话配置项时出现下拉，否则整行不显示，不显示一个假的「默认」。各 runtime 上报的名字不统一（`Thinking: high`、`Thinking High`、`High`），页面统一归一成小写档位（`high`），提交值不变。

MCP 服务器：一行一个，`stdio` 填命令与参数，`http` 填地址与请求头。值可以写成 `{{env.KEY}}`，运行时从环境变量替换；密钥本身不进档案文件，只进环境的变量。智能体在初始化握手时声明了 http 能力才显示 http 类型。

### 6.6 环境

```text
环境：工程组
工作目录
  /Users/me/qiguang/pay          主目录（每个新会话的 cwd）
  /Users/me/qiguang/pay-api      附带目录
共享变量
  NPM_TOKEN       已配置      [替换] [删除]
  ANTHROPIC_BASE_URL  https://…  [修改] [删除]
使用它的 Bot：小K、小L          [查看]
```

- 目录必须绝对路径且存在；保存时校验。改动要求引用的 Bot 重启，保存后列出清单并给「全部重启」。
- 变量的值只写不读，界面显示「已配置」；变量名保留名规则与现在一致。
- 删除环境时，若有 Bot 引用，返回 409 `env_in_use`，并列出 Bot。

Bot 的「环境」标签页只做选择与查看：选一个环境、看它的目录与变量名、跳去编辑环境。Bot 自己的变量放在同一页的「本 Bot 专属变量」，同名时覆盖环境的。换环境要重启：变量在建子进程时注入，这条与现有的环境变量改动同一条规则，保存后提示重启。

隔离边界没有变：沙盒 HOME 仍是每个 Bot 一份，同一台机器上的 Bot 依然读不到对方沙盒里的凭证。共享环境解决的是「变量从哪来」，被引用的 Bot 才会拿到那份变量。

### 6.7 协作

把现在散在「加入群聊」和「权限」里的协作相关项集中：

| 区 | 内容 |
|---|---|
| 群 | 所在群列表、每群规则按钮、每群当前的默认接手人（只读，§10.7）、邀请指引（沿用现有 `chats` 与 `invite` 端点与二维码） |
| 谁能派活 | 用户四档（仅创建者 / 名单 / 群内所有人 / 所有人）、创建者绑定，沿用现有逻辑 |
| Bot 接力 | 「同一话题内连续 Bot 接力的上限」（默认 5，范围 0-20，0 表示不设上限）。群内 Bot mention 始终允许，私聊拒绝 |

上限的含义见 §10.3。每个受影响的群规则按钮旁显示该群规则是否已写。

每个群的行上显示该群当前的默认接手人，取自群里的 Pin（§10.7），只读：

```text
工程群   默认接手：小K（本机）       [群规则]
设计群   默认接手：小M（其他机器）   [群规则]
运营群   未指定                       [群规则]
```

提示气泡说明：在飞书群里 Pin 某个 Bot 发的一条消息，它就成为这个群的默认接手人；取消 Pin 即撤销。本 Bot 的飞书应用没开 `im:message.group_msg` 时，在「群」区顶部给出一条提示：它不会接手没 @ 的消息，并给出现有权限检测流程的入口。

### 6.8 账号（原「身份」）

只放外部身份：飞书应用（机器人名、appId、域名、密钥状态、换绑）、GitHub（模式、登录名、令牌状态、可访问仓库、换绑）。环境变量移到这里之上的「环境」页。分工移到这里之上的「档案」页。

### 6.9 待处理

一页四类，按严重程度排序，每类可折叠。顶部一行：`3 项需要你`。

| 类 | 一条长什么样 | 动作 |
|---|---|---|
| 批准 | 小K 要执行 `rm -rf dist`（工程群 / 话题「修 500 报错」，1 分钟前） | 允许一次 / 拒绝 / 去飞书 |
| 需要处理 | 小L 需登录；小P 工作目录不存在 | 直达修复位置（沿用现有 `fix` 映射） |
| 答复送达不明 | 小K 在 工程群 的答复第 2 段发送结果不明（14:25） | 复制正文 / 去飞书核对 / 已读 |
| 被接力上限拦下 | 小L 与 小K 在 工程群 连续接力 5 次，已停 | 去飞书 / 提高上限 |

- 批准项是本进程内的待办：守护进程重启后，挂起的 ACP 权限申请随智能体进程一起消失，对应项自然清空，不做持久化。
- 「已读」写入该次交付记录的 `acknowledgedAt`，不新建存储。四类待办都提供「已读」；批准与需要处理只关闭提醒，不代替作答或修复。
- 「去飞书」用 `https://applink.feishu.cn/client/chat/open?openChatId=<chatId>`。

## 7. 新建向导

五步，顺序改成「先给 Bot 名字与形象，再选大脑和环境，最后连接外部账号」。飞书与 GitHub 都是可选连接。

| 步 | 内容 | 是否必填 |
|---|---|---|
| 1 Bot 身份 | 名称、预设头像与颜色 | 必填 |
| 2 大脑 | 本地智能体、模型、思考强度、角色与分工 | 必填 |
| 3 环境 | 选已有环境或新建（目录 + 共享变量） | 必填 |
| 4 连接 | 飞书应用、GitHub App / PAT；都可以跳过 | 可选 |
| 5 确认 | 摘要、创建并启动 | 必填 |

规则：

- 第 1 步只决定 Bot 的名字与形象，不要求选择 harness 或配置凭证。
- 第 2 步的智能体卡片显示扫描到的版本号；注册表提供的官方简介收进标题右侧的信息气泡，不在卡片里展开，避免撑出横向滚动。
- 向导标题与左侧步骤条固定；内容过长时只在右侧内容卡片内部出现纵向滚动，页面本身不滚动。
- 第 4 步跳过飞书时，创建的 Bot `feishu:null`，仍可启动并在 admin「对话」页使用。
- 飞书与 GitHub 可以在创建后从「账号」页随时配置，不需要重新创建 Bot。
- Bot 的专属变量不在向导里：绝大多数情况用环境共享变量就够，需要时进详情页加。

## 8. 待办的计算

待处理的数量与列表来自四类，全部由现有或新增数据直接算出，不另建状态表：

| 类 | 数据来源 | 清空条件 |
|---|---|---|
| 批准 | `src/handler.js` 新增的待批准登记（进程内 Map，键为 `requestId`） | 在飞书或管理页作答；ACP 会话结束；进程退出 |
| 需要处理 | `ctx.supervisor.status(id)` 与 `core/status.js` 的现有映射 | 状态不再落在 `needsLogin` / `needsConfig` / `error` |
| 答复送达不明 | `state.json` 的交付记录里 `pieces[].unknown === true` 且已停止重发的片段（`src/task-delivery.js` 已有该标记） | 点「已读」写入该记录的 `acknowledgedAt`；该字段由本方案新增，现有记录只多一个键 |
| 被接力上限拦下 | 运行记录里 `outcome:"chain_stopped"` 且未确认 | 点「已读」 |

## 9. 数据模型

### 9.1 Member v3

`member.json` 升到 `schemaVersion: 3`。v2 已经把 `agent.cwd` 移入环境、把权限与模型等放进档案；v3 再新增 `avatar`，并把 `feishu` 改为可选连接。

```jsonc
{
  "schemaVersion": 3,
  "id": "alice",
  "name": "小K",
  "avatar": { "preset": "cat-blue", "background": "#DCEBFF" }, // 或 { "preset": "brand", "brand": "claude-acp" }
  "createdAt": "…", "updatedAt": "…",
  "enabled": true,
  "environmentId": "pay",                    // 环境 id；不存在时 PATCH 返回 invalid_member
  "feishu": null,                            // null = 未连接；配置后与 v2 结构相同
  "github": { … },                           // 保持可选
  "env": [                                   // 本 Bot 专属变量，同名覆盖环境的
    { "key": "KIMI_API_KEY", "valueRef": "secret://alice/env.KIMI_API_KEY" }
  ]
}
```

- `avatar` 只引用内置预设或本地智能体品牌图标，不上传图片。旧预设为 `{preset, background}`：`preset` 为 1-32 位小写字母、数字和连字符，`background` 为六位十六进制颜色，读取与保存结果与旧数据完全一致。品牌头像为 `{preset:"brand", brand}`：`brand` 为 1-32 位小写字母、数字和连字符的本地智能体注册表 id，不保存背景色；非法 `brand` 返回 `invalid_member`，`field` 为 `avatar.brand`。`avatar:null` 表示使用 harness 品牌图标。
- `feishu:null` 时 Bot 仍可启动，但只有 admin 本地频道；不能加入群聊，也不会产生飞书表情或卡片。
- `feishu` 配置后，admin 与飞书两个频道同时可用。
- 同一个 `feishu.appId` 只能绑定一个 Bot。创建或换绑时返回 409 `feishu_app_in_use`；历史数据若存在重复绑定，同一应用只允许一条已启动长连接，第二个 Bot 启动失败，避免一条群消息被多个 Bot 同时处理。
- `permissions` 属于档案，结构仍是 `permissions.kinds` 三态表，见 §9.2。
- `PATCH /api/members/:id` 接受 `name`、`avatar`、`enabled`、`environmentId`、`env`、`feishu`、`github`；`agent` 与 `permissions` 仍返回 `field_moved`。

### 9.2 当前档案（`members/<id>/profile.json`）

```jsonc
{
  "version": 1,
  "updatedAt": "…",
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
    "role": "前端审查员",
    "instructions": "…"
  },
  "permissions": { "kinds": { … } },
  "mcpServers": [
    { "name": "sentry", "type": "http", "url": "https://mcp.sentry.dev/mcp",
      "headers": { "Authorization": "Bearer {{env.SENTRY_TOKEN}}" } },
    { "name": "gh", "type": "stdio", "command": "gh-mcp", "args": ["--readonly"],
      "env": { "GH_TOKEN": "{{env.GH_READ_TOKEN}}" } }
  ]
}
```

规则：

- 文件只保存当前档案。内容变化时更新 `updatedAt`；内容相同时保留原时间，`changed` 为空数组。
- `changed` 是相对保存前的字段路径列表，取值 `agent.<字段>`、`permissions.kinds`、`mcpServers`。
- 运行记录保存 `profileHash` 与 `profileUpdatedAt`。`profileHash` 为规范化档案 JSON 的 SHA-256 前 12 位；旧运行记录继续读取 `profileVersion`。
- 单条档案体积上限 64 KB；`mcpServers` 最多 12 个；`{{env.KEY}}` 只能引用本 Bot 的专属变量或所引用环境的变量，引用不存在时保存成功，启动时失败（§10.4 `mcp_env_missing`），因为变量可以先没有后补。
- 名字、`avatar`、`enabled`、`feishu`、`github`、`environmentId`、`env` 不进档案。

### 9.3 环境（`environments/<id>/environment.json`）

```jsonc
{
  "schemaVersion": 1,
  "id": "pay",
  "name": "工程组",
  "createdAt": "…", "updatedAt": "…",
  "dirs": [
    { "path": "/Users/me/qiguang/pay", "primary": true },
    { "path": "/Users/me/qiguang/pay-api" }
  ],
  "env": [
    { "key": "NPM_TOKEN", "valueRef": "secret://env-pay/env.NPM_TOKEN" }
  ]
}
```

- `id` 规则 `^[a-z0-9][a-z0-9-]{0,26}$`，最长 27 个字符：密钥作用域写成 `env-<id>`，`SCOPE_RE` 总量上限 32（`src/platform/common.js`），27 + 4 刚好落在界限内。环境 id 不得以 `env-` 开头。
- `dirs` 1-8 项，恰好一个 `primary`；保存时逐项校验存在且是目录。
- 密钥作用域 `secret://env-<id>/env.<KEY>`。环境密钥只能被引用该环境的 Bot 使用，校验时与成员密钥同样比对作用域。
- 删除时的引用检查见 §6.6。
- 环境里有变量、且引用它的 Bot 派活范围不同时（例如小K 仅创建者、小L 群内所有人），保存页给出一条提示，列出受影响的人。共享环境等于共享密钥，这一点要让用户在保存前看到；不阻止保存。

### 9.4 运行记录（`members/<id>/runs/<yyyy-mm-dd>.jsonl`）

一行一次运行，只追加。启动时把最终状态缺失的行补成 `interrupted`。

```jsonc
{"runId":"r_7f3a","channel":"feishu","sessionKey":"…","chatId":"oc_…","chatName":"工程群","threadRootId":"om_…",
 "trigger":{"type":"bot","name":"小L","openId":"ou_…","appId":"cli_…"},
 "profileHash":"a1b2c3d4e5f6","profileUpdatedAt":"…","model":"claude-opus-5-5","thoughtLevel":"high",
 "startedAt":"…","endedAt":"…","steps":24,
 "tokens":{"input":96000,"output":22000,"cacheRead":10000},
 "outcome":"delivered","outcomeDetail":null,
 "delivery":{"segments":2,"confirmedAt":"…","uncertain":false},
 "error":null}
```

- `channel`：`admin` | `feishu`。admin 会话的 `chatId` 为 `admin:<memberId>`，`chatName` 为「管理页」，`threadRootId` 为 `null`；旧记录缺省为 `feishu`。
- `profileHash` 是规范化档案 JSON 的 SHA-256 前 12 位，`profileUpdatedAt` 是本次运行开始时的档案更新时间。旧记录里的 `profileVersion` 继续返回。
- `trigger.type`：`user` | `bot` | `schedule`（本期不产生） | `unknown`。Bot 触发由 `senderType:"app"` 判定。
- `outcome`：`delivered` `pass` `uncertain` `failed` `cancelled` `chain_stopped` `interrupted`。
- `tokens` 取自 ACP 的 usage 事件，智能体不上报时缺省。
- 明细保留 30 天，启动时删除更早的日期文件。
- 删除前先把那一天汇总进 `members/<id>/usage.json`（`{version:1, days:{"2026-11-03":{runs, tokens:{input,output,cacheRead}, outcomes:{delivered:n,…}}}}`），汇总永久保留。用量条与趋势图读汇总加最近 30 天明细，所以超过 30 天的用量仍然能看。

### 9.5 会话消息的 `runId`

`sessions/<key>` 的消息记录增加 `runId` 字段。admin 会话的 `kind` 为 `admin`，飞书话题仍为 `thread`，主聊天流仍为 `chat`。旧记录没有 `runId`，运行详情对旧运行只显示运行表里的事实，不显示时间线：不补造。

## 10. 执行层改动

### 10.1 每次运行同步模型与思考强度

`src/agent/driver.js` 的 `ensureSession` 现在只在建会话时设置一次模型。改为：每次 `prompt` 之前，把当前档案的 `model` 与 `thoughtLevel` 与该会话上次已知值比较，不同则调用 `session/set_config_option`（模型用 `category:"model"`，思考强度用 `category:"thought_level"`），失败只记日志、不中断本次任务，并把实际值写进运行记录。

模型或思考强度的可选值来自探测：`modelsFromConfig` 扩展为 `optionsFromConfig`，返回 `{ model: {configId, options, current}, thoughtLevel: {configId, options, current}|null }`。`GET /api/agents/:registryId/models` 的响应增加 `thoughtLevel` 字段，路径不变。

### 10.2 MCP 服务器

`session/new` 与 `session/load` 的 `mcpServers` 从空数组改为档案里的列表，`{{env.KEY}}` 在创建进程前替换成变量值。原来「MCP 一律传空、不额外挂载协作工具」的约定收窄为：桥接自己不注入工具，只传递 Bot 档案里显式配置的条目。

### 10.3 Bot 之间接力的上限

`src/feishu-hub/gate.js` 之后、受理之前增加一道判断：

- 统计本话题缓冲（`src/topic-context.js` 已有 `senderType`）里从最后一条用户消息之后连续 `senderType === 'app'` 的条数。
- Bot 触发的消息若已达到本 Bot 的 `feishu.bots.maxChain`（默认 5），不受理本次运行，在话题里发一条不带任何 @ 的文本：`已达到连续协作上限，已暂停。请有人回复后再继续，或在管理页调整上限。`
- `maxChain` 取 0 表示不设上限：计数照常统计，但不拦任何一轮，也不写 `chain_stopped`。
- 被拦下的这一次写一条运行记录，`outcome:"chain_stopped"`，进待处理。
- 用户消息不计入，且会把计数清零。

### 10.4 新错误码

| code | 触发 | 展示 |
|---|---|---|
| `mcp_env_missing` | 档案里的 `{{env.KEY}}` 找不到变量 | 需配置，直达档案页 |
| `env_not_found` | 引用的环境被删 | 需配置，直达环境标签页 |

两个码都要登记进 `docs/product/contract.md` §5.3 的错误码表与 `core/status.js` 的 `STATUS_BY_CODE`，`status-map.test.mjs` 才能通过。

### 10.5 待批准登记

`src/handler.js` 的 `onPermissionEvent` 在发卡片之前登记一条待办，记下 `requestId`、成员、会话、来源频道、工具名与参数摘要、卡片 id。在有结果时（原频道卡片点过、管理页作答、会话结束、进程退出）删除，并回写 `acknowledged`。管理页作答走新增端点，处理后若卡片还在，通过对应 transport 把卡片改为「已在管理页处理」：飞书卡片调用 `patchCard`，admin 卡片发送 `admin.card` 更新。

### 10.6 中止

`POST /api/members/:id/runs/:runId/cancel` 调用现有驱动层的 `cancel`，与飞书 `/stop` 同一个动作。

### 10.7 未 @ 时由谁接手

现在群里没有 @ 本 Bot 的消息在 `src/feishu.js` 的 `requireMention` 判断处直接返回，只把原文记进话题近况。本节在这个返回之前加一条「接手判定」。

接手规则是一条所有 Bot 都遵守的固定约定，**Chorus 里没有任何群级设置**。原因：同一个群里可能有几台机器上的 Bot，Chorus 没有托管服务与账号体系，几台机器之间没有可共享的设置存储；飞书群本身是它们唯一共享的东西。所以规则的全部输入都来自飞书，每台机器按同一条规则读同一份数据，结论自然一致。

**适用条件**，四条同时满足才进入判定：

1. 群消息（私聊本来就不需要 @）。
2. 发送者是用户：`sender_type` 为 `app` 的一律不接手，Bot 之间只能靠真实 @ 协作，接力上限（§10.3）照旧生效。
3. 消息没有 @ 任何 Bot。判定依据是本 Bot 视角下已认出的 Bot：本机同伴（`src/feishu-hub/peers.js`）与已识别的外部应用（`src/feishu-hub/bot-ids.js`）。认不出的 @ 按「人」处理。@ 了同事、没有 @ Bot 的消息，也满足这一条。
4. 发送者在接手 Bot 的「谁能派活」范围内，判定沿用 `gate.js`。

**接手顺序**：

| 位置 | 接手者 |
|---|---|
| 话题内，且话题里有 Bot 发过言 | 本话题里最后一次发言的 Bot |
| 话题内但还没有 Bot 发过言，或在主聊天流 | 本群的默认接手人（下文） |
| 以上都没有 | 谁也不接，与现状一致 |

接手者在别的机器上时，本机不接手。

**默认接手人**：本群 Pin 列表里，**最新一条发送者是 Bot 的 Pin 消息**，它的发送者就是默认接手人。

- 人发的消息被 Pin 时跳过，继续往下找；群里 Pin 一条公告不影响接手。
- 换人：在群里 Pin 另一个 Bot 发的任意一条消息。撤销：取消那条 Pin。全部在飞书里完成，Chorus 不提供设置按钮。
- 读取方式：`GET /open-apis/im/v1/pins?chat_id=`（按 Pin 的创建时间从新到旧，机器人须在群内）。Pin 列表不含消息发送者，需要按消息 id 再调读取消息的接口取 `sender`（`sender_type` 为 `app` 时 `id` 是应用的 `app_id`），这可能用到 `im:message:readonly`，实现时在真实应用上确认；读不到时按「没有默认接手人」处理并记一条日志。
- 按群缓存 60 秒。换人后其他机器最多晚一个缓存周期生效。
- 默认接手人的发送者已不在群里时，视为没有设置。

**最后发言的 Bot**：守护进程维护「每个话题最后一次发言的 Bot」，按 `app_id` 记录，来源有两处：

1. 本机任一 Bot 的长连接收到的群消息里，`sender_type` 为 `app` 的那些（别的机器上的 Bot、本机其他 Bot 都在这里）。
2. 本机 Bot 自己的发言：桥接交付的答复确认送达时，以及事件流回推的本应用消息。实现时确认飞书是否把本应用的消息推回给自己；不推回时只靠第一处与交付记录，本机只有一个 Bot 时它的飞书 CLI 主动消息不计入。

**由守护进程统一裁决**：同一个群里本机的每个 Bot 都有自己的长连接，开了 `im:message.group_msg` 的都会各自收到同一条消息。判定交给守护进程级的裁决器（新增 `src/feishu-hub/handoff.js`），按 `message_id` 只算一次：

- 第一个收到这条消息的 Bot 把它交给裁决器，裁决器算出接手者并记下结果（保留 10 分钟），之后收到同一条消息的 Bot 直接查结果。
- 只有本身也收到了这条消息的 Bot 才能接手。规则选中的 Bot 收不到（没开 `im:message.group_msg`），这条消息谁也不接，**不顺延**给下一个：顺延会让不同机器因权限不同而算出不同结果，破坏跨机器一致。

跨机器只剩一个窄缝：两台机器上的 Bot 几乎同时在同一个话题里发言时，两边对「最后发言者」的判断可能短暂不同。这个时间窗只有消息到达的先后差，不另做处理。

**进入运行时**：

- 运行的触发者记为 `user`，另带 `addressed:false`，运行记录与活动页显示「未 @，按群约定接手」。
- 任务正文多一行事实：`**接手方式**：这条消息没有 @ 你，按群约定由你接手`。由 `system.task` 块的新变量 `{{handoff}}` 承载，有人 @ 时为空，整行消失。
- `team.silent` 已经要求「这条消息不是给你的，最终答复只写 [PASS]」，接手判定不另加规则。

**连续消息合并**：同一话题里接手的 Bot 正在运行时，后续未 @ 的用户消息不各自排队，只进话题近况；本次运行结束后，若期间有新的未 @ 用户消息，再跑一次，正文是最后一条，前面几条在近况里。这样十条连发只多跑一次，也不丢消息。有人 @ 的消息仍按现有队列规则。

**前提权限与退出**：飞书只把 @ 机器人的群消息推给应用。要收到未 @ 的消息，应用必须开 `im:message.group_msg`。它在 `src/feishu-hub/requirements.js` 里仍是可选项，用途改为「补充话题近况、未 @ 时接手」。一个 Bot 不想参与接手，就不给它开这个权限；代价是它的话题近况也会是空的，因为两件事共用这个权限。

**行为变化**：升级后，开了 `im:message.group_msg` 的 Bot 会开始接话题里没 @ 的用户消息，没 Pin 默认接手人的群也一样（话题里它最后发过言即可）。写进 README 的升级说明。

### 10.8 `[PASS]` 不区分大小写

`src/task-delivery.js` 现在按 `trim() === '[PASS]'` 判定。改为去空白后与 `[pass]` 不区分大小写比较：`[PASS]`、`[pass]`、`[Pass]` 都算静默。提示词仍只写 `[PASS]`，放宽的是桥接一侧的识别，不改模型收到的约定。

### 10.9 admin 本地频道

admin 频道复用现有 Bridge，不创建第二套执行器。实现分三层：

1. **本地 transport**：新增 `AdminTransport`，提供 `sendText`、`sendCard`、`patchCard` 与卡片动作处理。它不调用飞书接口，消息与卡片 id 在本地生成；不提供 `setTaskStatus`，因此 `TaskDelivery` 自动跳过表情。
2. **组合 transport**：新增 `ChannelTransport`，按 `chatId` 前缀路由。`admin:<memberId>` 交给 `AdminTransport`，其余交给 `FeishuTransport`。Bridge 仍只有一个，队列、权限与运行记录保持一份。
3. **会话来源**：admin 入口调用 `Bridge.onMessage`，消息带 `workspace:"admin"`、`channel:"admin"`、`chatId:"admin:<memberId>"`。会话索引增加 `kind:"admin"`，运行记录增加 `channel`。

生命周期：

- `MemberSupervisor` 启动 Bot 时，档案与环境有效即启动 ACP 与 admin transport；`feishu:null` 时跳过飞书连接。
- admin 的最终文本通过 SSE `admin.message` 推给页面；会话历史仍从 `SessionIndex` 读取，刷新后不丢失。
- admin 权限卡片与队列卡片通过 SSE `admin.card` 推给页面；卡片动作调用同一个 `Bridge.onCardAction`。
- 进程重启后，admin 会话历史保留；未完成的权限登记与临时卡片与飞书权限登记一样随进程清空。
- 没有飞书连接时，状态映射不能把 `feishu:null` 判成「需配置」或「出错」。

## 11. 接口

新增与删除的端点必须同时改动 `src/daemon/routes.js`、`docs/product/contract.md` §5.2 的端点表（`ENDPOINTS` 标记之间），否则 `routes.test.mjs` 失败。

| 方法 | 路径 | 负责 | 用途 |
|---|---|---|---|
| GET | `/api/environments` | T0 | 环境列表（含引用它的 Bot id） |
| POST | `/api/environments` | T0 | 新建环境 |
| GET | `/api/environments/:envId` | T0 | 环境详情 |
| PATCH | `/api/environments/:envId` | T0 | 修改目录、名称；`restartRequired` 列出受影响的 Bot |
| DELETE | `/api/environments/:envId` | T0 | 删除；被引用时 409 `env_in_use` |
| POST | `/api/environments/:envId/env` | T2 | 添加共享变量 |
| PUT | `/api/environments/:envId/env/:key` | T2 | 替换共享变量的值 |
| DELETE | `/api/environments/:envId/env/:key` | T2 | 删除共享变量 |
| GET | `/api/members/:id/profile` | T0 | 当前档案与更新时间 |
| PUT | `/api/members/:id/profile` | T0 | 保存当前档案；返回 `{updatedAt, changed, restartRequired}` |
| GET | `/api/members/:id/runs` | T1 | 运行列表，游标分页 |
| GET | `/api/members/:id/runs/:runId` | T1 | 一次运行的事实与事件时间线 |
| POST | `/api/members/:id/runs/:runId/cancel` | T1 | 中止正在运行的任务 |
| GET | `/api/inbox` | T0 | 四类待办 |
| POST | `/api/inbox/approvals/:requestId` | T1 | `{decision:'allow'|'deny'}`，返回是否已处理 |
| POST | `/api/inbox/ack` | T0 | `{itemId}`（送达不明 / 接力上限） |
| POST | `/api/members/:id/admin/messages` | T1 | `{text}`，向 admin 本地会话发送一条消息 |
| GET | `/api/members/:id/admin/messages` | T1 | admin 会话历史与当前临时卡片 |
| POST | `/api/members/:id/admin/cards/:cardId/actions` | T1 | 提交 admin 卡片动作，复用 `Bridge.onCardAction` |

变量端点分两套，不能混用：

- `POST /api/members/:id/env`、`PUT|DELETE /api/members/:id/env/:key` 保留，管理 Bot 专属变量。
- `POST /api/environments/:envId/env`、`PUT|DELETE /api/environments/:envId/env/:key` 管理共享环境变量。
- `GET /api/members/:id/identity` 仍返回注入预览，同时列出环境变量名与 Bot 专属变量名。

`GET /api/members/:id/chats` 的每一项增加 `defaultHandoff:{appId, name, local:boolean}|null`（§10.7，取自群 Pin）。未配置飞书连接时返回空列表。

`GET /api/members` 与 `GET /api/members/:id` 的返回增加字段：`avatar`、`channels:{admin:true, feishu:boolean}`、`activeRuns`、`queuedRuns`、`pendingApprovals`、`lastRun`（时间与结果）、`environmentId`、`environmentName`。`MemberView` 不再返回 `agent.cwd` 与档案字段，档案从 `GET /profile` 取。

`POST /api/members` 的 `feishu` 可以是对象或 `null`；`avatar` 可选（`null`、内置预设或 `{preset:"brand", brand}` 品牌头像）。`PATCH /api/members/:id` 接受 `name`、`avatar`、`enabled`、`feishu`、`github`、`environmentId`、`env`；`agent.*` 与 `permissions` 改为 400 `field_moved`，`field` 指出应改用 `PUT /profile`。

SSE 新增 `run.started`、`run.updated`（每秒最多一条）、`run.ended`、`inbox.updated`，以及 admin 频道的 `admin.message` 与 `admin.card`。运行事件载荷包含 `channel`；admin 卡片更新后再次发送 `admin.card`。

## 12. 不做

| 不做 | 原因 |
|---|---|
| 例行任务（定时、本机触发） | 独立的投递与授权模型，见 `docs/product/routines.md` |
| 每个 Bot 的技能库 | `claude-acp` 的隔离方式是把真实 `~/.claude` 整个软链进沙箱（`src/identity/passthrough.json`），在 Bot 里放技能等于写进用户真实的技能目录，影响所有 Bot。要么改成按目录白名单，要么只支持声明式技能，单独出方案 |
| admin 多会话、文件上传与语音 | 首个版本只做每个 Bot 一个本地文本会话；多会话、附件和语音需要额外的存储与输入协议 |
| 网络出口白名单 | 本地进程无法强制。同类的托管产品靠容器实现，我们的 Bot 跑在用户自己的机器上，写一个强制不了的白名单比不写更糟 |
| 每个 Bot 的独立工作副本（同一目录并行） | 现在同一会话串行，但不同话题与 admin、飞书两个频道仍可能同时改同一份工作目录。自动 worktree、合并与清理属于执行语义的改变，本期不做 |
| 成员记忆（跨话题） | 需要定义写入时机、审阅与遗忘，以及与环境变量的边界，单独出方案 |
| Bot 之间按角色委派、自动组队 | 现在靠飞书真实 @ 加 skill 手册，已经能用；自动组队需要拓扑与预算模型 |
| 由某个 Bot 通过对话创建新 Bot | Bot 可以在 admin 中无飞书身份创建，但新增飞书连接仍需人扫码授权；自动创建连接不在本期范围 |
| 未 @ 时「所有 Bot」都响应 | 一条消息唤醒 N 个 Bot，成本与噪音都是 N 倍；需要多个视角时 @ 多个 Bot 已经能做到 |
| 收回 Bot 主动发消息的能力 | 最终答复由桥接发布，这一点不变；但执行中途向同伴派活、向人追问依赖 Bot 自己用飞书 CLI 发消息（`team.mention`、skill `bridge-collaboration`），收回去等于要求跑完一整轮才能求助 |
| 把接口与磁盘字段一起改叫 bot | 界面称谓改成「Bot」，`/api/members`、`member.json`、`schemaVersion` 一并改名会同时牵动契约、迁移、错误码与全部测试，收益只是命名一致。本方案只改界面文案，实现时按 `copy.zh.js` 逐条替换（43 处），并同步改测试断言与截图 |

## 13. 迁移

一次性、单向往上，分两段执行：

**v1 → v2**

1. 读到 `schemaVersion: 1` 的成员，为它生成一个环境（名称取 `<name> 的环境`）。环境 id 优先直接使用成员 id；成员 id 超过 27 位或以 `env-` 开头时，必须复用 `src/daemon/members.js` 的 `migratedEnvironmentId` 生成确定性短 id。`dirs` 取旧的 `agent.cwd`，`env` 逐个复制到 `secret://env-<环境 id>/env.<KEY>`。一个成员一个环境，不做按目录合并。
2. 用旧字段生成当前档案（模型、`extraArgs`、`role`、`instructions`、`askKinds` 换算成 `kinds`、`mcpServers` 为空），写入 `profile.json`。
3. 写 `member.json` 的 v2；成功后删除成员作用域里的 `env.*` 密钥。
4. 任一步失败：环境与档案都是新增文件，成员文件仍是 v1，重试幂等。删除成员密钥放在最后，只有成员文件写成 v2 之后才执行。

**v2 → v3**

1. 读到 `schemaVersion: 2` 的成员，补 `avatar:null`，保留现有 `feishu`、`github`、环境与档案引用。
2. 把 `profile.json` 的版本表转换成 `{version:1, updatedAt, profile}`，只保留 `current` 指向的当前档案；`updatedAt` 取该版本的 `createdAt`。
3. 写 `member.json` 的 v3，删除 `profileVersion`，保留 `feishu`、`github`、环境与档案引用。v3 允许 `feishu:null`；降级前必须先为它配置飞书，或手工把 `feishu` 恢复成对象。

不提供一键回退。README 的升级说明必须写明：v1 → v2 回退要同时恢复成员配置与环境变量值；v2 → v3 回退要处理 `feishu:null` 的成员。

## 14. 受影响的文件

| 文件 | 改动 |
|---|---|
| `src/daemon/member-schema.js` | v3 校验、`avatar`、可空 `feishu`、`environmentId` |
| `src/daemon/members.js` | 写 `member.json` v3；创建时建当前档案；v2 → v3 迁移 |
| 新增 `src/daemon/environments.js` | 环境存储、引用检查、密钥作用域 |
| 新增 `src/daemon/profiles.js` | 当前档案读写、差异、内容哈希 |
| `src/daemon/routes.js`、`docs/product/contract.md` | §11 的端点与字段 |
| `src/identity/identity-env.js`、`src/identity/env-vars.js` | 变量来源改为「环境 + Bot 专属」；`feishu:null` 时跳过飞书变量与 lark-cli 配置文件写入；注入顺序与保留名不变 |
| `src/identity/routes.js` | Bot 专属变量保留在成员作用域，共享变量放在环境作用域 |
| `src/agent/driver.js`、`src/agent/probe.js` | 每次运行同步模型与思考强度；`optionsFromConfig`；MCP 列表 |
| `src/agent/backend.js`、`src/agent/index.js` | 把档案交给驱动层；运行记录写入 |
| 新增 `src/runs.js` | 运行表读写、明细保留 30 天、删除前汇总进 `usage.json`、用量求和 |
| `src/handler.js` | 待批准登记、中止、运行记录、接力上限拦截、`field_moved`、未 @ 接手的连续消息合并 |
| `src/feishu-hub/gate.js` | 接力上限判定所需的发送者类型透传 |
| `src/feishu.js` | 接力上限、待批准登记、未 @ 接手判定（在 `requireMention` 返回之前） |
| 新增 `src/feishu-hub/handoff.js` | 接手裁决器：每话题最后发言的 Bot、按群缓存的 Pin 默认接手人、按 `message_id` 只算一次 |
| `src/feishu-hub/requirements.js` | `im:message.group_msg` 的用途文案改为「补充话题近况、未 @ 时接手」 |
| `src/task-delivery.js` | `[PASS]` 不区分大小写；admin transport 不提供表情方法时自动跳过表情 |
| 新增 `src/channels/admin.js`、`src/channels/index.js` | admin 本地 transport 与按 `chatId` 前缀路由的组合 transport |
| `src/daemon/supervisor.js`、`src/agent/index.js` | `feishu:null` 时仍启动 ACP 与 admin；组合 transport 接入 Bridge |
| `prompts.json`、`docs/product/prompts.md` | `system.task` 增加 `{{handoff}}` 一行 |
| `admin/public/components/` | 新增 `shell.js` `inbox.js` `bot-chat.js` `bot-activity.js` `bot-profile.js` `bot-environment.js` `bot-collaborate.js` `bot-account.js` `run-detail.js` `envs.js`；`wall.js` 改为列表；`member.js` 改为 Bot 页外壳；`member-panels.js` 拆分归位；`wizard.js` 五步重排；新增预设头像选择器 |
| `admin/public/core/router.js`、`core/status.js`、`core/store.js`、`core/hooks.js` | 新路由；两个新错误码；活动与待办状态 |
| `admin/public/copy.zh.js` | 新增文案；全文 43 处「智体」改为「Bot」，旧键位尽量复用 |
| `admin/public/mock/mock-server.js` | 新端点；`?mock=busy` 场景：一个在跑的任务、一条待批准、一条送达不明、一次被拦下的接力 |
| `admin/public/styles.css` | 左栏外壳、列表行、时间线；变量按 `DESIGN.md` 统一，浅色与深色跟随系统 |
| `docs/product/admin.md`、`README.md` | 新的信息架构、截图、升级说明 |

## 15. 验收

自动化：

- `npm run test:product` 与 `npm run test:bridge` 全绿；`routes.test.mjs` 与契约端点表一致；`status-map.test.mjs` 含两个新错误码；`admin-copy.test.mjs` 无缺失键、无旧术语。
- 新增 `test/product/environments.test.mjs`：环境 CRUD、引用检查、409、密钥作用域隔离（环境 A 的变量不能被引用环境 B 的 Bot 使用）。
- 新增 `test/product/profiles.test.mjs`：保存当前档案、`changed` 计算正确、相同内容保留 `updatedAt`、内容哈希、单条 64 KB 上限、`mcpServers` 上限。
- 新增 `test/product/runs.test.mjs`：运行表写入、30 天清理、启动时把残留行补成 `interrupted`、用量求和、游标分页。
- 新增 `test/product/chain-guard.test.mjs`：连续 Bot 触发达上限后不受理、发说明、写 `chain_stopped`；用户消息清零。
- 新增 `test/product/handoff.test.mjs`：四条适用条件逐条反例（Bot 发的、@ 了 Bot 的、不在派活范围的都不接手；@ 了同事的照常判定）；话题里最后发言的 Bot 优先于默认接手人；默认接手人取最新一条 Bot 发的 Pin、人发的 Pin 跳过、没有 Pin 时谁也不接；Pin 读取失败按没有默认接手人处理；本机两个 Bot 同时收到同一条消息时只有一个接手；接手者在别的机器上时本机不接手；规则选中的 Bot 收不到消息时不顺延；连续十条未 @ 消息只多跑一次且正文是最后一条。
- `test/product/message-delivery.test.mjs` 补三例：`[pass]`、`[Pass]`、` [PASS] ` 都不发文本、表情换成完成。
- 新增 `test/product/permissions-kinds.test.mjs`：三态生效，`deny` 走 ACP 的拒绝分支；旧 `askKinds` 读盘换算；`PATCH` 旧字段返回 `field_moved`。
- 迁移测试：v1 成员启动后得到环境与当前档案，`env.*` 密钥搬走且旧引用删除；中途失败重试幂等；v2 成员补 `avatar:null`、保留飞书连接、删除 `profileVersion`，档案版本表转成当前档案。
- 新增 `test/product/admin-chat.test.mjs`：无飞书身份的 Bot 可启动并在 admin 对话；会话键为 `admin:<memberId>`；运行记录 `channel:"admin"`；不调用飞书接口；权限卡片在 admin 中允许与拒绝；刷新后会话历史保留。
- 新增 `test/product/channel-routing.test.mjs`：admin 与飞书消息按 `chatId` 前缀路由到不同 transport；两个频道可并行；同一 `requestId` 在任一频道回答后另一频道显示已处理。

界面（Playwright，`?mock=busy`）：

- 左栏、待处理角标、Bot 列表行的一行活动摘要随状态变化。
- 新建向导第 1 步只填名字与头像；第 4 步跳过飞书后仍创建并启动 Bot。
- admin「对话」页可发送消息、看到流式运行状态、回答权限卡片；刷新后历史保留。
- 工作台右栏按 §6.3 渲染；会话详情与运行详情都用事实头加时间线。
- 档案保存后显示新的更新时间；相同内容再次保存时更新时间保持不变。
- 环境页改动目录后提示受影响的 Bot；删除被引用的环境报错并列出 Bot。
- 待处理四类各有一条，批准可在页面完成；完成后飞书卡片显示「已在管理页处理」（真实群里验证）。
- 刷新任意深链接落在同一页；页面无缺失文案键（`⟦`）、无标签源码、无 `[object Object]`。

真机：

- 不配置飞书身份创建一个 Bot，在 admin 对话页发送任务，确认 ACP 执行、运行记录与权限卡片都正常。
- 在真实群 @ 一个 Bot，活动页出现进行中的任务，运行结束后出现运行记录与 token；同一 Bot 的 admin 与飞书会话可以并行。
- 两个 Bot 互相 @ 到上限，话题里出现说明，待处理出现一条；人回一句后可以继续。
- 只有一台机器上的两个人同时打开管理页时，批准一次不会重复执行（同一 `requestId` 第二个请求返回已处理）。

## 16. 交付方式

初始实现已通过 PR #53 合并。本次补充按以下顺序单独交付：

1. Member v3、可选飞书连接与预设头像（`src/daemon/`、契约与迁移）。
2. admin 本地 transport、组合 transport 与对话接口（`src/channels/`、`src/agent/`、`src/handler.js`）。
3. 管理页「对话」标签、头像选择器与创建向导重排（`admin/public/`）。
4. 双频道权限、运行来源、会话恢复与端到端验收。
