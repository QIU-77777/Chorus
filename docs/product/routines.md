# 例行任务

需求文档。给 Bot 加第四块能力：按时间或按调用，自己开始一次运行，把结果发到指定的地方。本期只做「有人预先授权、按规则触发」这一种，不做理解意图后主动做事。

界面上的单元统一称「Bot」，harness 称「本地智能体」；接口与磁盘上的字段仍叫 `member`，不改名，避免与现有契约和测试冲突。本文的「例行任务」对应产品里的 routine。

## 1. 为什么

现在 Bot 通常被人 @，或按群约定接手未 @ 的消息。所有「每天九点看一遍」「每小时扫一次」的活，都得有人守在飞书里点一下。这是 Bot 与「数字同事」之间最短的一段路：同事会自己想起事来。

同时这也是一次授权模型的补齐：没人发起的运行，权限申请该给谁点、结果该发到哪，现在都没有答案。

## 2. 范围

本期做：

- 定时触发（cron 表达式，带时区）。
- 本机触发（脚本、git hook、其他工具调一个带令牌的接口）。
- 立即运行一次（调试用）。
- 三种去向：群主聊天流、群里新开一条话题、与代办人的私聊。
- 运行记录、熔断、上限、静默。

本期不做：公网 webhook、事件源（新邮件、新 issue、新消息）、由一个 Bot 创建另一个 Bot 的例行任务、按自然语言理解后主动开始运行。原因见 §14。

## 3. 概念

一个例行任务属于某个 Bot，是它的第五块配置（身份、档案、环境、例行任务、以及它们产生的会话与运行）。

```text
例行任务
├── 触发    每 N 分钟 / 每天某时刻 / cron 表达式，带时区
├── 指令    这一次运行交给 Bot 的一段话（模板，可用变量）
├── 去向    群主聊天流 / 群里新开话题 / 与代办人的私聊
├── 代办人  没人发起的运行里，批准卡片发给谁
└── 护栏    运行频率上限、连续失败暂停、是否需要每次批准
```

四条规则：

1. **例行任务不改档案。** 它用的模型、思考强度、权限策略、MCP 全部来自 Bot 当前的档案版本，每次运行取一次当前版本并记进运行记录。
2. **指令是模板，不是提示词。** 它只构成任务正文，与群里收到的消息同一位置；身份与团队规则照常拼在前面，群规则不参与，因为例行会话不属于任何群话题。
3. **一次运行一个独立会话。** 会话键为 `routine:<routineId>`，与群话题的会话互不影响，会话列表里标为「例行任务」。
4. **没人发起的运行，批准与结果都有明确去处。** 批准发给代办人的私聊，结果按去向发送。

## 4. 授权模型

### 4.1 代办人

例行任务的三种去向都依赖飞书，因此 `feishu:null` 的 Bot 不能启用例行任务；必须先配置飞书连接。

每个例行任务有一个代办人 `delegate`，默认取 Bot 的创建者 `feishu.ownerOpenId`。作用有三处：

| 场景 | 代办人的角色 |
|---|---|
| 权限申请 | 卡片发到代办人与这个 Bot 的私聊；卡片内容与群里现有的权限卡片一致 |
| 结果送达失败 | 待处理里列出，点进去能看到失败原因 |
| 连续失败暂停 | 暂停通知发到代办人的私聊 |

代办人未绑定时，**这个例行任务不能启用**：保存时返回 400 `routine_delegate_missing`，界面上把「启用」开关置灰并给出直达「协作 → 创建者绑定」的按钮。理由：一个没人能批准的例行任务，会在第一次需要批准时卡死，用户等一周才发现。

代办人还必须落在 Bot 现有派活范围内，否则飞书卡片回调会被现有闸门拒绝。保存与启用时统一校验：

- `access.mode = owner`：代办人必须等于 `feishu.ownerOpenId`。
- `access.mode = custom`：代办人必须出现在 `access.allowFrom`。
- `access.mode = chat` 或 `all`：任意用户都可作为代办人。
- 不满足时返回 400 `routine_delegate_forbidden`。运行前再次校验；若派活范围被改小导致代办人失效，本次运行失败并进入待处理，不发送必然被拒绝的卡片。

### 4.2 批准策略

每个例行任务三选一，默认「只对需要确认的操作发卡片」：

| 策略 | 含义 |
|---|---|
| 按 Bot 的权限策略 | 沿用档案里的三态。`ask` 的类别发卡片给代办人 |
| 全部放行 | 本次运行里所有权限申请自动允许一次。适用于只读巡检 |
| 全部先问 | 每一次权限申请都发卡片。适用于会写入外部系统的任务 |

「全部放行」与「全部先问」都只作用于本例行任务的运行，不改档案，不进档案版本。

### 4.3 批准卡片的有效期

卡片在两小时后失效。失效时：

- 这次运行以 `failed` 结束，`outcomeDetail` 为「等待批准超时」。
- 代办人收到一条失败通知。
- 若同一例行任务连续三次因超时失败，按 §8.3 暂停。

有人发起的运行（群里 @、未 @ 接手或 admin 对话）不受这条限制，卡片一直在，直到有人点。

## 5. 触发

### 5.1 定时

存 cron 表达式与 IANA 时区。界面给三种入口，底层都落到 cron：

| 界面 | 生成 |
|---|---|
| 每 N 分钟 / 每 N 小时 | `*/N * * * *` / `0 */N * * *` |
| 每天 / 每周的某个时刻 | `M H * * *` / `M H * * 1-5` |
| 高级 | 手写 cron 表达式，保存时校验 |

时区：默认取守护进程所在机器的时区（`Intl.DateTimeFormat().resolvedOptions().timeZone`），可以改成别的时区，存在例行任务上。

最小间隔 5 分钟：cron 允许更密，保存时拒绝，返回 400 `routine_too_frequent`。理由见 §8.2 的上限。

### 5.2 错过的时间点

机器睡眠、关机、守护进程重启期间错过的时间点，默认**跳过，不补跑**。每次运行记录写 `skipped` 与原因，在例行任务的运行历史里能看到「跳过 3 次」。

可以勾选「错过后只补跑最近一次」：恢复后若有多个错过点，只跑最近一个。不补跑全部，因为开机瞬间拉起一串并发运行会把额度和机器一起打死。表单里在该选项下方常驻一行说明，写明触发场景（睡眠、关机、重启）以及「不勾选则跳过、勾选只补跑一次」。

### 5.3 本机触发

守护进程只监听 `127.0.0.1`，外部服务无法直接调用。本机触发解决「同一台机器上的其他工具叫醒 Bot」：git hook、构建脚本、其他自动化。

```sh
curl -X POST http://127.0.0.1:18733/api/routines/trigger \
  -H "Authorization: Bearer <触发令牌>" \
  -H "Content-Type: application/json" \
  -d '{"input":"本次只查昨天的提交"}'
```

- 触发令牌每个例行任务一枚，24 字节随机值，存在 `secret://<memberId>/routine.<routineId>.token`，界面只显示一次，之后只显示「已生成」。
- `input` 可选：作为模板变量 `{{input}}` 拼进指令。
- 同一例行任务一分钟内重复触发，第二次返回 429 `routine_rate_limited` 并丢弃。这是为了挡住脚本死循环。
- 令牌校验失败返回 401 `routine_trigger_unauthorized`，不区分「令牌不存在」与「令牌错误」。

公网触发不在本期：需要定义对外暴露面、签名与重放保护，是独立的安全模型，见 §14。

### 5.4 立即运行一次

界面上的「立即运行」与群里 @ 一样走一次普通运行，只是触发者记为 `manual`，去向不变。它不用等待时间点，用来验证指令写得对不对。

## 6. 去向

| 去向 | 具体行为 | 适用 |
|---|---|---|
| 群主聊天流 | 直接发到群的 `chat_id` | 所有人都该看到的日报 |
| 群里新开话题 | 桥接先发一条标题消息作为根消息（内容为例行任务名与时间），答复以 `reply_in_thread` 挂在它下面 | 每次运行一份独立记录，不打扰主群 |
| 与代办人的私聊 | 用 `receive_id_type=open_id` 发到代办人的 `open_id` | 个人提醒、需要审批的巡检 |

- 群去向需要 Bot 在那个群里；运行前检查，不在群里则本次失败，`outcomeDetail` 为「Bot 不在目标群」，进待处理。不自动拉群：拉群要管理员操作。
- 现有 `FeishuTransport.sendText` 固定使用 `receive_id_type=chat_id`，不能直接传 `open_id`。本方案新增 `sendDirectText(openId, text)` 与 `sendDirectCard(openId, card)`，内部调用 `POST /open-apis/im/v1/messages?receive_id_type=open_id`；返回消息 id 的语义与现有发送方法一致。
- 私聊发送失败时默认不回落，结果进入待处理。只有显式配置 `fallbackChatId` 时才回落到该群，并在运行记录里注明；未配置回落群不能静默丢弃失败。
- 去向指定群话题（回复到某条已有消息）本期不做：需要有人在飞书上选一条消息，交互半径太大，见 §14。
- 结果交付复用现有分片、`uuid` 去重、一小时窗口与失败保留，但 `TaskDelivery` 需要增加目标类型适配：交付记录新增 `receiveIdType:"chat_id"|"open_id"`，默认 `chat_id`。`open_id` 时调用 `sendDirectText(openId, text, options)`，其余仍调用 `sendText(chatId, text, options)`；两个 transport 方法必须接受相同的 `uuid`、`requireMessageId`、`attemptedAt` 选项并返回消息 id。
- 私聊回落只允许在接口明确拒绝、且 `deliveryUnknown === false` 时发生。此时把目标切换为 `fallbackChatId`、`receiveIdType` 改为 `chat_id`、清空 `replyTo`，再继续交付；发送结果不明时不回落，避免同一条答复在私聊与群里重复。
- **不产生表情状态**：例行任务没有源消息，交付记录的 `messageId` 为空，现有实现在 `messageId` 为空时跳过表情的添加与清理（`src/task-delivery.js` 的 `accept` 与 `cleanup`）。

## 7. 指令模板

- 一段纯文本，上限 4000 字，与 `agent.instructions` 同一量级。
- 可用变量：`{{date}}`（本地日期 YYYY-MM-DD）、`{{time}}`、`{{routine}}`（例行任务名）、`{{lastRun}}`（上一次运行结束时间，没有则空）、`{{input}}`（本机触发传入的内容，没有则空）。变量为空时整行消失，与提示词块的现有规则一致。
- 指令默认追加一段桥接生成的说明：这是例行运行，没有人正在看；没有新内容时最终答复只写 `[PASS]`；需要人决策时把问题写清楚，桥接会把它交到代办人那里。
- 群规则不参与：例行运行的会话不属于任何群话题。若去向是群，只影响交付位置，不影响拼进提示词的规则。

## 8. 护栏

### 8.1 串行与并发

- 同一例行任务同时只跑一次：上一次未结束时，本次的触发直接跳过，记 `skipped`，原因为「上一次仍在运行」。
- 不同例行任务之间，以及例行任务与群消息之间，共用 Bot 的执行器，各自独立会话，可以并行。
- 每个 Bot 同时运行的例行任务上限默认 2，可调到 6。超过上限的触发排队，排队超过 10 分钟则跳过并记 `skipped`。

### 8.2 频率上限

| 上限 | 默认 | 作用 |
|---|---|---|
| 单例行任务每小时运行次数 | 12 | 挡住写错的 cron |
| 整个 Bot 每小时例行运行次数 | 60 | 挡住一次导入一堆任务的场景 |
| 每分钟全局例行运行次数 | 10 | 守护进程级的兜底，不可配 |

超过上限的运行记 `skipped`，原因写「触发频率超限」，不通知代办人（避免上限本身制造通知风暴），只在待处理里汇总一条。

### 8.3 连续失败暂停

同一例行任务连续失败 3 次，自动置为暂停：

- 状态写进例行任务 `pausedBy: "failures"`，与人工暂停 `pausedBy: "user"` 区分。
- 通知代办人一次，说明失败原因与恢复方式。
- 可以在界面上一键恢复，恢复后失败计数清零。

失败的定义：`outcome` 为 `failed` 或等待批准超时。`pass`、`delivered`、`skipped` 不算失败。

### 8.4 单次运行的用量上限

可设「单次运行 token 上限」，默认不设。设了之后，运行中累计 token 超过上限即中止本次运行，`outcome` 为 `failed`，`outcomeDetail` 为「超出单次用量上限」。用 ACP 已有的 usage 事件累加，不引入新协议。

## 9. 静默

例行运行最常见的输出是「今天没事」。规则与群消息一致：最终答复去空白后等于 `[PASS]`（不区分大小写，`[pass]`、`[Pass]` 同样算，见 `docs/product/bot-admin.md` §10.8）时不发任何文本，运行记录 `outcome` 为 `pass`。

与群消息不同的两点：

- 不产生任何飞书消息，也不添加表情（没有源消息可加）。
- 去向是「群里新开话题」时，为了不产生一条空话题：先在会话里跑完，若最终答复是静默，根消息也不发；否则先发根消息，再把答复挂在它下面。这与群消息的「先加表情再执行」顺序相反。
- 例行任务发出的结果是 Bot 自己的消息。用户之后在这条话题里不 @ 就接着说，按 `docs/product/bot-admin.md` §10.7 的「话题里最后一个发言的 Bot 接手」规则，正是这个 Bot 接手，例行任务因此可以自然延续成一段对话。

## 10. 数据模型

### 10.1 例行任务（`members/<id>/routines.json`）

一个文件存全部例行任务，原子写入，格式带版本。

```jsonc
{
  "version": 1,
  "routines": {
    "nightly-audit": {
      "id": "nightly-audit",                  // ^[a-z0-9][a-z0-9-]{0,31}$，成员内唯一
      "name": "每晚审计",
      "enabled": true,
      "pausedBy": null,                        // null | "user" | "failures"
      "schedule": {
        "type": "cron",
        "cron": "0 21 * * *",
        "tz": "Asia/Shanghai",
        "catchUp": "skip"                      // skip | once
      },
      "instruction": "检查昨天的提交…",
      "delivery": {
        "kind": "chat",                        // chat | topic | dm
        "chatId": "oc_xxx",                    // chat/topic 必填；dm 可为空
        "fallbackChatId": null,                // 仅 dm：显式配置后才允许回落群
        "delegate": null                       // 默认取 feishu.ownerOpenId；可改成另一个 open_id
      },
      "approval": "inherit",                   // inherit | allow-all | ask-all
      "limits": { "maxTokens": null },
      "trigger": {
        "tokenRef": "secret://alice/routine.nightly-audit.token",
        "createdAt": "…"
      },
      "failures": 0,
      "lastRunAt": "…",
      "nextRunAt": "…",
      "createdAt": "…",
      "updatedAt": "…"
    }
  }
}
```

字段规则：

- `id` 只允许小写字母、数字、连字符，最长 32。
- `cron` 解析新增一个运行时依赖 `croner`（11.x，MIT，无传递依赖）。替代方案是自己写五段解析与夏令时推进，风险集中在校时与边界，不值得。`spec.md` 的「运行时依赖尽量少」不禁止新增，只要求不可避免：Cron 解析属于这一条。
- `cron` 支持 5 段表达式，拒绝秒级字段与 `L`、`W`、`?` 等扩展语法。保存时解析后从当前时间开始连续计算至少 512 个触发点；任意相邻触发点小于 5 分钟即返回 400 `routine_too_frequent`。日级表达式会覆盖一年以上，周/月/年级表达式覆盖更久，因此能发现午夜、月末或年末的密集触发。只试算一个固定时间点不足以发现这些边界。
- `tz` 必须是 `Intl.supportedValuesOf('timeZone')` 里能查到的时区。
- `delegate` 为 `null` 时取 `feishu.ownerOpenId`；两者都为空时不能启用。代办人必须满足 §4.1 的派活范围校验。
- `kind:"dm"` 时 `chatId` 可为空；`fallbackChatId` 为空表示发送失败不回落。`fallbackChatId` 必须指向 Bot 已加入的群。
- `trigger.tokenRef` 只在生成令牌时写；令牌本身进密钥存储。

### 10.2 运行记录

沿用 `docs/product/bot-admin.md` §9.4 的运行表，增加三个字段：

```jsonc
{"trigger":{"type":"schedule", ...}, "routineId":"nightly-audit", "routineName":"每晚审计",
 "skippedReason":null}
```

`trigger.type` 取值扩为 `user` | `bot` | `schedule` | `manual` | `trigger`。`skipped` 的运行也写一行，`outcome:"skipped"`，用于运行历史与「跳过 N 次」的统计。

### 10.3 会话

会话索引增加 `kind: "routine"` 与 `routineId`。`sessions-view.js` 现在按 `thread` 是否存在区分 `chat` / `thread`，改为三种：`chat`、`thread`、`routine`。会话列表在例行任务的运行历史里按 `routineId` 过滤。

## 11. 调度器

新增 `src/routines.js`：

- 启动时读全部成员的 `routines.json`，为每个启用的例行任务计算下一次触发时间。
- 单个 `setInterval`，30 秒一次，扫到期项。用单一定时器而不是每任务一个定时器：任务数量变化时不重建定时器，睡眠唤醒后也不会一次冒出几十个定时器。默认跳过模式下，距计划时间 60 秒以内的到点视为正常扫描延迟并执行；更早的时间点记录为错过。
- 触发时把运行交给现有的执行路径（`src/handler.js` 的 `runPrompt`），会话键为 `routine:<id>`，触发器标记 `routineId`。
- 每次运行结束更新 `lastRunAt` 与 `nextRunAt`，并写运行记录。
- 守护进程退出时记下 `nextRunAt`，重启后据此判断是否错过。

## 12. 接口

新增端点必须同时改 `src/daemon/routes.js`、`docs/product/contract.md` §5.2 的端点表与 §5.10 的错误码登记。

| 方法 | 路径 | 负责 | auth | 用途 |
|---|---|---|---|---|
| GET | `/api/members/:id/routines` | T0 | session | 全部例行任务，含下一次运行时间 |
| POST | `/api/members/:id/routines` | T0 | session | 新建 |
| GET | `/api/members/:id/routines/:routineId` | T0 | session | 单个例行任务 |
| PATCH | `/api/members/:id/routines/:routineId` | T0 | session | 修改；返回 `{restartRequired:false, nextRunAt}` |
| DELETE | `/api/members/:id/routines/:routineId` | T0 | session | 删除，同时回收触发令牌 |
| POST | `/api/members/:id/routines/:routineId/run` | T1 | session | 立即运行一次（`trigger.type = manual`） |
| POST | `/api/members/:id/routines/:routineId/token` | T2 | session | 生成或轮换触发令牌，明文只在本次响应里出现一次 |
| GET | `/api/members/:id/routines/:routineId/runs` | T1 | session | 该例行任务的运行历史，游标分页 |
| POST | `/api/routines/trigger` | T1 | `token` | 本机触发；接受触发令牌，不要 Cookie |

`auth: "token"` 是本方案新增的一种认证方式，只用于最后一行：请求头 `Authorization: Bearer <令牌>`，令牌哈希与各例行任务的令牌比对。它不能读任何其它端点，也不能访问静态页面。

`src/daemon/server.js` 现在只对 `auth === 'session'` 做 Cookie 校验；`public` 与 `state` 是已有的合法放行模式，分别用于健康检查、令牌交换和 GitHub 回调，必须保留。本方案只新增 `token`：请求头 `Authorization: Bearer <令牌>` 由处理函数校验。未知 `auth` 取值直接回 500，避免拼错后静默变成公开端点。

请求体示例（新建）：

```jsonc
{
  "id": "nightly-audit",
  "name": "每晚审计",
  "enabled": true,
  "schedule": { "cron": "0 21 * * *", "tz": "Asia/Shanghai", "catchUp": "skip" },
  "instruction": "检查昨天的提交，列出需要我拍板的三件事",
  "delivery": { "kind": "topic", "chatId": "oc_xxx" },
  "approval": "inherit",
  "limits": {}
}
```

错误码：

| code | HTTP | 含义 |
|---|---|---|
| `routine_not_found` | 404 | 例行任务不存在 |
| `routine_invalid` | 400 | 字段不合法，带 `field` |
| `routine_too_frequent` | 400 | cron 间隔小于 5 分钟 |
| `routine_delegate_missing` | 400 | 代办人与创建者都为空，不能启用 |
| `routine_feishu_missing` | 409 | Bot 未配置飞书连接，不能启用例行任务 |
| `routine_delegate_forbidden` | 400 | 代办人不在 Bot 的派活范围内 |
| `routine_chat_unavailable` | 409 | Bot 不在目标群 |
| `routine_limit` | 409 | 已达到该 Bot 的例行任务数量上限（默认 20） |
| `routine_rate_limited` | 429 | 本机触发过于频繁 |
| `routine_trigger_unauthorized` | 401 | 触发令牌无效 |

## 13. 管理页

`docs/product/bot-admin.md` 的信息架构里，Bot 页的标签页从七个变八个，新增「例行任务」，位置在「活动」之后：它是这个 Bot 自己会做的事，属于活动的一部分。

列表：

```text
每晚审计      每天 21:00 · 群「工程群」新开话题     ● 启用中      下次 21:00    [运行] [⋯]
每周巡检      每周一 09:30 · 与张工私聊            ‖ 已暂停（连续失败 3 次）  [恢复] [⋯]
```

编辑：

- 三块：什么时候、做什么、发到哪。
- 「什么时候」里给出人话摘要（「每天 21:00（Asia/Shanghai）」），下面才是控件。
- 「发到哪」的群列表来自现有的 `GET /api/members/:id/chats`，Bot 未运行时给出去启动的提示，与现有聊天页一致。
- 触发令牌在「手动触发」折叠区：生成、轮换、复制一次。显示 curl 示例，把端口填成当前端口。

运行历史复用运行详情页，列表按 `routineId` 过滤，`skipped` 的行显示原因。

## 14. 不做

| 不做 | 原因 |
|---|---|
| 公网 webhook | 守护进程只监听 `127.0.0.1`，对外暴露要新增签名、重放保护、限流与对外端口，是独立的安全模型；本期的本机触发已经覆盖「同机其他工具叫醒 Bot」 |
| 事件源（新邮件、新 issue、新消息） | 每个源要一套授权与轮询/订阅生命周期，先做定时这一种最确定的 |
| 由一个 Bot 创建或修改例行任务 | 需要先回答「Bot 给自己加定时任务的边界」，与档案版本、审计一起设计 |
| 理解意图后主动开始运行 | 与「规则触发」是两件事：前者要有记忆、兴趣与抑制机制，否则就是随机打扰 |
| 回复到指定的已有消息 | 需要人在飞书里选一条消息，交互半径大；三种去向已覆盖主要场景 |
| 例行任务的档案版本 | 例行任务不改档案（§3 第 1 条）；要改行为就改档案，下次运行自然生效 |
| 按分钟级高频轮询 | 与「数字同事」的使用形态不匹配，且额度成本不可控 |

## 15. 受影响的文件

| 文件 | 改动 |
|---|---|
| 新增 `src/routines.js` | 存储、cron 计算、调度、执行入口 |
| 新增 `src/routines/` 或并入 `src/routines.js` | 触发令牌校验 |
| `src/daemon/routes.js`、`docs/product/contract.md` | §12 的端点、`auth: "token"`、错误码 |
| `src/daemon/server.js` | 保留 `public` / `state` 现有语义，新增 `token` 认证；未知 `auth` 取值回 500 |
| `src/feishu.js` | 新增 `sendDirectText` 与 `sendDirectCard`，使用 `receive_id_type=open_id` |
| `src/handler.js` | 接受例行运行（会话键、跳过表情、无源消息的交付、`[PASS]` 时不建话题） |
| `src/task-delivery.js` | 新增 `receiveIdType` 目标适配；私聊明确拒绝后按 `fallbackChatId` 回落，结果不明时不回落；`messageId` 为空时仍不加、不清理表情 |
| `src/agent/sessions.js`、`src/agent/sessions-view.js` | 会话 `kind: "routine"` |
| `src/store.js` | 例行会话的绑定与队列 |
| `src/daemon/member-schema.js` | 代办人解析（`feishu.ownerOpenId` 回退）与派活范围校验 |
| `src/identity/secrets.js` | 触发令牌的存取（沿用密钥接口） |
| `admin/public/components/bot-routines.js`（新增） | 列表、编辑、令牌、历史 |
| `admin/public/components/member.js`、`core/router.js`、`copy.zh.js`、`mock/mock-server.js` | 新标签页、路由、文案、模拟场景 |
| `docs/product/bot-admin.md` | 标签页从七个改八个 |

## 16. 验收

自动化：

- 新增 `test/product/routines.test.mjs`：cron 解析与下一次时间计算（含夏令时切换日）、跨日/月/年边界的最小间隔校验、时区校验、错过时间点的跳过与补跑一次、`nextRunAt` 持久化与重启后判断。
- 新增 `test/product/routines-run.test.mjs`：立即运行、串行（上一次未完成时跳过）、并发上限与排队超时、频率上限、连续失败三次暂停、恢复后计数清零、单次 token 上限中止。
- 新增 `test/product/routines-trigger.test.mjs`：令牌生成与轮换、错误令牌 401、一分钟内重复触发 429、`{{input}}` 注入、未启用任务 409；同时回归 `public` 健康检查、令牌交换与 `state` GitHub 回调，确认新增 `token` 没有改变现有认证语义。
- 新增 `test/product/routines-delivery.test.mjs`：三种去向、私聊使用 `receive_id_type=open_id` 且传递 `uuid`/`requireMessageId`/`attemptedAt`、未配置 `fallbackChatId` 时不回落、明确拒绝后显式回落群、结果不明时不回落、不在目标群 409、`[PASS]` 时不发文本且不建话题、交付不调用表情接口（`messageId` 为空）、分片与 `uuid` 去重沿用。
- 代办人：`feishu:null` 时报 `routine_feishu_missing`；未绑定时启用报 `routine_delegate_missing`，不在派活范围时报 `routine_delegate_forbidden`，绑定且合法后可启用；卡片发给代办人私聊（离线测试用 mock 飞书断言收件人与 `receive_id_type`）。
- 权限策略三态：`allow-all` 自动允许一次、`ask-all` 每次发卡片、两小时超时按失败处理并计入连续失败。

界面（Playwright，`?mock=routines`）：

- 列表、启用暂停、三种触发入口生成等价 cron、人话摘要正确。
- 令牌只显示一次，关闭对话框后只剩「已生成」。
- 运行历史里 `skipped` 与 `failed` 行文案正确，能进运行详情。

真机：

- 在测试群建一个每分钟不成立的「每 5 分钟」任务，观察两次运行、运行记录与 concurrency。
- 让一个任务执行需要批准的操作，确认卡片进代办人私聊，允许后继续；两小时不点，确认超时失败。
- 睡眠 30 分钟再唤醒，确认错过的时间点按策略跳过，运行历史有「跳过」记录。
- 本机 `curl` 触发一次，确认 `{{input}}` 进入指令；用错误令牌确认 401。

## 17. 交付方式

分支 `docs/routines-spec`，只加本文档，不在本 PR 中实现。合并后按下面三个改动交付。

实现建议拆成三个改动，按依赖顺序：

1. 调度与运行（`src/routines.js`、`src/handler.js`、运行记录字段），含立即运行。
2. 授权与去向（代办人、批准策略、三种去向、`[PASS]` 时的不建话题）。
3. 本机触发令牌与管理页（`bot-routines.js`、接口、文案、模拟层）。
