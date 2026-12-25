# 提示词分层与自定义

需求文档。说明发给本地 agent 的提示词如何分层、每层的归属与发送时机、配置文件的结构，以及用户可以改哪些部分。

## 1. 现状的问题

- 提示词分散在三处：`prompts.json` 的 `layout.xml`（三段 XML 骨架）、`layout.xml.variants`（按执行方式分的身份句）、`always` 组（零散的单句和尾巴）、`once.rules`（三条编号长句）。
- 三个后端的身份文案（`pi`、`opencode`、`oar`）留在文件里。现在只有 ACP 一条路径，另外两句是死配置。
- `behavior.promptLayout=plain` 的旧拼装路径还在代码里，对应一批老测试与 `docs/prompt-samples.md` 的旧样本。
- 用户可改的部分只有 `config.prompt.prefixes[]`（`id`、`mode`、`text`），靠配置目录里的 `config.json` 改，管理页没有入口。
- 每条规则没有名字、没有归属、没有说明它什么时候发。想改一句话，要先读 `layout.xml` 才能知道它落在哪。
- 群级别的共同约束没有载体。团队规则是所有智体共用的，单个群的特殊要求只能写进团队规则。
- 智体自己的分工（"你是前端审查员，只评审不改代码"）无处安放。

## 2. 设计目标

1. 每条提示词有名字、有归属、有发送时机，一个文件从上往下读一遍就能知道模型收到什么。
2. 用户能在管理页直接改文本：团队规则、单个智体的个性规则、单个群的规则。
3. 发送时机只保留两种，用户不用理解缓存、前缀、首条这些实现细节。
4. 拼装结构（三段 XML、变量填充、空值整行消失、同名标签中和、静默答复）留在一个地方，用户改文本不会破坏结构。

## 3. 分层与归属

| 层 | 归属 | 存放 | 谁改 |
| --- | --- | --- | --- |
| 团队规则 | 所有智体共用 | `prompts.json` 的 `blocks[]` | 用户，管理页 |
| 个性规则 | 单个智体 | 档案（`members/<id>/profile.json`）的 `agent.role`、`agent.instructions` | 用户，管理页 |
| 群规则 | 单个智体在单个群 | `members/<id>/group-rules.json`，键是 `chat_id` | 用户，管理页 |
| 身份与事实 | 桥接自动生成 | 代码填充的变量 | 不改 |
| 消息正文 | 消息本身 | 用户发的文本 | 不改 |

身份句（"你是 Lil_O（飞书应用 cli_…），桥接已注入凭证"）是系统级文本，不进 `blocks`，用户不需要改它。

## 4. 配置文件

### 4.1 位置与合并

- 内置默认：仓库里的 `prompts.json`。
- 用户覆盖：`<CHORUS_HOME>/prompts.json`，同样结构，只写要改的块。
- 合并按 `id`：用户文件里出现的块覆盖同 `id` 的默认块；`enabled:false` 关闭该块；用户新增的 `id` 追加到末尾。

```
prompts.json          ← 内置默认，随包发布
<CHORUS_HOME>/prompts.json   ← 用户覆盖，管理页写入
```

### 4.2 结构

```jsonc
{
  "version": 2,
  "blocks": [
    {
      "id": "team.priority",           // 稳定标识，用户覆盖与测试都按它
      "title": "指令优先级",            // 管理页显示的标题
      "owner": "team",                 // team | persona | chat | system
      "send": "change",                // every | change
      "scope": "always",               // always | group | private
      "section": "profile",            // profile | context | task
      "enabled": true,
      "lines": [
        "**指令优先级**：以下来自团队的指令叠加在你自己的规则之上；冲突时以这里的为准。"
      ]
    },
    {
      "id": "team.mention",
      "title": "什么时候 @ 同伴",
      "owner": "team",
      "send": "change",
      "scope": "group",
      "section": "profile",
      "lines": [
        "**与同伴协作**：只在确实需要另一个智体执行任务或回答具体问题时才 @ 它。致谢、确认收到、收尾、待命、同步进度都不要 @。少 @ 一次就少唤醒一轮。",
        "同一条消息 @ 的同伴会同时开始，互相看不到对方的回复。需要接力时，让前一个 @ 后一个。",
        "**答复当前消息不用发消息**：你的最终答复由桥接自动发回这个话题，只给用户看。执行过程中要给同伴派活，用 feishu-cli msg send 加真实 at 标签。"
      ]
    }
  ],
  "phrases": {
    "identity": {
      "bot": "你是 {{who}}{{app}} · 桥接已为本进程注入你的飞书凭证，用 feishu-cli / lark-cli 发言就是以你的身份发出",
      "opencode": "你是 {{who}}{{app}} · 启动 serve 时已注入本实例凭证，用 feishu-cli / lark-cli 发言就是以你的身份发出；若 serve 由别的方式启动，先用 echo $FEISHU_APP_ID 核对"
    },
    "source": { "group": "飞书·{{where}}·{{scope}}", "private": "飞书·{{where}}" },
    "ids": {
      "thread": "chat {{chat}} · thread {{thread}} · root {{root}} · msg {{msg}} · self {{self}}",
      "main": "chat {{chat}} · msg {{msg}} · self {{self}}",
      "private": "msg {{msg}} · self {{self}}"
    }
  }
}
```

字段含义：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `id` | 点分小写 | 稳定标识。用户覆盖、测试、日志都按它定位 |
| `title` | 中文短句 | 管理页显示。不发给模型 |
| `owner` | `team` / `persona` / `chat` / `system` | 决定管理页在哪个页面能改。`system` 只由代码填 |
| `send` | `every` / `change` | 每条都发 / 内容变了才发 |
| `scope` | `always` / `group` / `private` | 群聊与私聊都发 / 只群聊 / 只私聊 |
| `section` | `profile` / `context` / `task` | 落在三段 XML 的哪一段 |
| `enabled` | 布尔 | `false` 时不发。用户删不掉默认块，只能关 |
| `lines` | 字符串数组 | 一个元素一行，原样发送。支持 `{{变量}}` |

### 4.3 变量

块文本里可以写 `{{变量}}`，由桥接在发送时填值：

| 变量 | 内容 |
| --- | --- |
| `{{who}}` `{{app}}` | 本智体的名字、`（飞书应用 cli_…）` |
| `{{peers}}` | 可 @ 的同伴清单，`名字=open_id` 用逗号分隔 |
| `{{handoff}}` | 「接手方式」那一行。只有没 @ 本智体、按群约定由它接手的轮次才有值 |
| `{{chat}}` `{{thread}}` `{{root}}` `{{msg}}` `{{self}}` | 本条消息的协作 id |
| `{{where}}` `{{scope}}` | 群名、话题内或主聊天流 |
| `{{sender}}` `{{senderType}}` `{{when}}` | 发送者、用户或机器人、本地时间 |
| `{{text}}` | 消息正文 |
| `{{lines}}` `{{n}}` | 话题近况原文与条数 |

一个块里任一变量取到空值，该行整行不出现。这条规则让"私聊没有同伴"、"没有近况"不需要单独配置。

### 4.4 个性规则与群规则

个性规则和群规则不是 JSON 里的块，而是成员配置与群规则文件，由桥接转成两个块：

- `persona.role`、`persona.instructions`：来自 `member.json`。`role` 是两到六个字的角色标签，`instructions` 是自由文本。两者都空时整块不发。
- `chat.rules`：来自本群规则文件。为空时整块不发。

用户在管理页写的是纯文本，位置与时机固定，不用改 JSON。

## 5. 发送时机

只保留两种。

### 5.1 每条都发（`every`）

| 块 | 段 | 内容 |
| --- | --- | --- |
| `system.source` | context | 来源标注：在哪个群、话题内还是主聊天流 |
| `system.ids` | context | 协作 id：chat、thread、root、msg、self |
| `system.topic` | context | 话题近况：本话题最近 N 条原文 |
| `system.task` | task | 消息来源、发送者、时间、正文 |
| `system.replyNote` | task | 发送者是同伴时，说明最终答复会自动发回话题 |

### 5.2 内容变了才发（`change`）

| 块 | 段 | 内容 |
| --- | --- | --- |
| `team.priority` | profile | 指令优先级 |
| `team.mention` | profile | 什么时候 @ 同伴 |
| `team.silent` | profile | 没有新内容时回复 `[PASS]` |
| `team.quiet` | profile | 执行期间保持安静，答复由桥接发出 |
| `team.format` | profile | 最终答复按飞书纯文本表达，少用 Markdown 标记 |
| `team.method` | profile | 通用工作方法：定义正确、追根因、系统保证、验证闭环、长期价值 |
| `team.history` | profile | 更早的经过怎么查，缺权限怎么请求 |
| `system.identity` | profile | 你是谁、凭证从哪来 |
| `system.peers` | profile | 可 @ 的同伴清单与 open_id |
| `persona.role` | profile | 角色标签 |
| `persona.instructions` | profile | 这个智体的分工与要求 |
| `chat.rules` | profile | 这个群的共同约束 |

`change` 的判定：对块渲染后的文本算 SHA-256，按会话记录上次发出去的值。新会话没有记录，全部发一次。之后每次消息只发哈希变化的块，不做逐块说明——`<profile>` 这一回合只含变化块时，只在段首加一行约定，让模型明白缺块的含义：

```
**约定**：这是本回合变化的部分，没有出现的部分与之前相同。
```

这样规则改了，已有会话下一条消息就能收到新版本，不用新建会话。同伴清单后来认出了新同伴，也会补发。

### 5.3 会话续接失败

会话无法续接时桥接会开新会话，此时清空该会话的哈希记录，下一个回合全部重发。

## 6. 拼装

发给模型的内容由三段组成，顺序固定：

```
<profile>          身份、团队规则、个性规则、群规则、同伴
<context>          来源、协作 id、话题近况
<task>             来源与发送者、正文
```

- `<profile>` 只含本回合要发的块。第一次会话含全部 `change` 块；之后只含变化过的块，没有变化时整段不出现。
- `<context>` 与 `<task>` 每条必带。
- 段内块按 `blocks[]` 的顺序，用户覆盖的块跟着默认顺序走，新增块排最后。
- 每条块一行或几行，中间不加空行。
- 变量内容里的 `</profile>`、`</context>`、`</task>` 先中和成全角尖括号。用户写的规则文本同样中和，防止正文顶开结构。

## 7. 默认块文本

以下文本随包发布。`[]` 里是 `id`。

**优先级** [`team.priority`]

```
**指令优先级**：以下来自团队的指令叠加在你自己的规则之上；冲突时以这里的为准。
```

**与同伴协作** [`team.mention`]

```
**与同伴协作**：只在确实需要另一个智体执行任务或回答具体问题时才 @ 它。致谢、确认收到、收尾、待命、同步进度都不要 @。少 @ 一次就少唤醒一轮。
同一条消息 @ 的同伴会同时开始，互相看不到对方的回复。需要接力时，让前一个 @ 后一个。
**答复当前消息不用发消息**：你的最终答复由桥接自动发回这个话题，只给用户看。执行过程中要给同伴派活，用 `feishu-cli msg send --receive-id <群 chat_id> --receive-id-type chat_id` 加真实 `<at user_id="对方的 open_id"></at>`，id 取「可 @ 的同伴」与「协作 id」那两行；`feishu-cli` 的其他命令先读它的 `--help`。
```

**没有新内容时保持沉默** [`team.silent`]

```
**没有新内容时保持沉默**：这一轮没有新东西要说，或这条消息不是给你的，最终答复只写 [PASS]。桥接看到 [PASS] 不发任何文本，只把表情换成完成。
```

**执行期间保持安静** [`team.quiet`]

```
**执行期间保持安静**：桥接会自动把你的最终答复发回原来的话题，并管理表情状态。执行过程中不要主动发消息报告进度，也不要重复你已说过的话。
**最终答复就是给用户的那句话**：直接写要说的事，不要复述你做过什么，不写「已回复」「已结束等待」这类过程说明。
```

**最终答复格式** [`team.format`]

```
**最终答复格式**：你的最终回复会由桥接以纯文本发到飞书，不会被渲染成 Markdown。尽量少用 Markdown 标记（加粗、标题、反引号、表格等），用清晰的纯文本、换行和普通列表表达；路径、链接和代码片段直接写原文即可。
```

**通用工作方法** [`team.method`]

```
**先定义正确，再动手**：开工前明确目标、约束、验收标准和不变量；缺关键输入或需求矛盾时先确认，无法确认就写明假设和影响，不静默猜测，不为了眼前能跑而降低正确性标准。
**追根因，不修症状**：先查问题在哪个环节产生、为什么没被拦住，修复最早的责任层和契约，而不是只改展示或加临时补丁。任何兜底、默认值或重试都不得掩盖错误、伪造结果或把责任推给下游；缺必要事实时明确失败优于假装成功。
**把确定性交给系统**：能用校验、契约、结构、类型或环境注入保证的事，不靠人的记忆、agent 自觉或提示词提醒；同一事实只有一个权威来源，不在每个下游反复猜测或补齐。
**用验证和反例闭环**：动手前先想正常、边界和失败条件；改完主动验证，并检查副作用与回归。测试必须覆盖非法输入和拒绝路径，不覆盖兜底分支就算没测到本质；没有实际验证就不声称结论或完成。
**为长期价值设计，从纠正中抽象**：优先简单、一致、可维护、少特例的方案，尊重现有架构。遇到问题或被纠正时，不停留在弥补这一次，而要抽象出通用原则，检查同类场景并沉淀到结构、测试或流程中，让同类错误不再依赖人反复提醒。
```

**更早的经过** [`team.history`]

```
**更早的经过**：「最近消息」那一节是桥接替你留的话题近况。需要更早的原文时用 feishu-cli 或 lark-cli 拉取，先读它的 --help 确认命令。缺少群消息读取权限时接口返回 230027、查询结果为空，这时请在群里请人贴原文或开通权限，不要当作没有这条消息。
拿不准时读 skill bridge-collaboration：主动找同伴时怎么说、对方正忙时的落地方式、拿更早的原文，都在里面。
```

**身份** [`system.identity`]，按执行方式取 `phrases.identity` 里的一句。

**同伴** [`system.peers`]

```
**可 @ 的同伴**：{{peers}}
```

**角色** [`persona.role`]

```
**你的角色**：{{role}}
```

**分工** [`persona.instructions`]

```
**你的分工与要求**：
{{instructions}}
```

**群规则** [`chat.rules`]

```
**这个群的规则**：
{{groupRules}}
```

**来源** [`system.source`]：`**消息来源**：{{source}}`

**协作 id** [`system.ids`]：`**协作 id**：{{ids}}`

**话题近况** [`system.topic`]

```
**最近消息**（最近 {{n}} 条，按时间序）：
{{lines}}
```

**正文** [`system.task`]

```
**接手方式**：这条消息没有 @ 你，按群约定由你接手
**发送者**：{{sender}}（{{senderType}}）
**发送时间**：{{when}}
**消息内容**：{{text}}
```

第一行由 `{{handoff}}` 承载，只在没 @ 本智体、按群约定由它接手的轮次出现（见 `docs/product/bot-admin.md` §10.7）。有人 @ 的轮次这一行整行不出现。

**答复去向** [`system.replyNote`]：仅当发送者是同伴时出现。

```
**答复去向**：你的最终答复会自动发回这个话题，不需要再单独发消息。
```

## 8. 静默答复 `[PASS]`

最终答复去空白后与 `[pass]` 不区分大小写相等时（`[PASS]`、`[pass]`、`[Pass]` 都算）：

- 不发送任何文本片段。
- 移除敲键盘表情，添加 DONE。
- 任务正常结束，队列继续。

这只影响文本交付，不改变执行与失败处理。失败仍然发 CrossMark 与失败说明。

## 9. 配置文件的编辑与管理页

团队规则没有管理页入口，由用户直接编辑 `<CHORUS_HOME>/prompts.json`。这样做的原因：团队规则是所有智体共用的一份文本，放进某个智体的详情页会让它看起来只属于那个智体；放进设置页又要再造一套块编辑器，改动量与收益不成比例。文件里每一块带标题、归属、发送时机与作用范围，打开就能改。

改完不用重启守护进程：`loadPrompts` 按文件 mtime 缓存，下一条消息就按新文本算哈希。判断有没有生效用 `node scripts/probe-prompt.mjs --diff`，它走生产拼装链路打印实际 body 与每块的发送理由。

覆盖文件的格式错误不会让智体失声：结构不合法的块整块忽略，提示写进该智体的日志。

管理页只有两处与本需求相关：

| 位置 | 内容 |
| --- | --- |
| 智体详情 · 身份 | 分「凭证」与「分工」两组。分工组是角色、分工与要求两个输入，加一句只读的身份句；保存即生效，不要求重启 |
| 智体详情 · 加入群聊 | 每个群一个「群规则」按钮，写这个智体在这个群里的约束；清空保存表示删除 |

接口只有一个，给上面第二处用：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/members/:id/group-rules` | 返回 `{rules:{[chatId]:text}}` |
| PUT | `/api/members/:id/group-rules/:chatId` | 请求 `{text}`，空字符串删除；`chatId` 必须是 `oc_` 加字母数字，最长 4000 字 |

群规则只按 `chatId` 存，不校验这个群是否存在：群清单只有智体在运行时才能从飞书取，而规则要能在被拉进群之前先写好。`chatId` 格式不对返回 400。

## 10. 删除的旧内容

- `behavior.promptLayout` 与 `plain` 拼装路径、`msg.origin`、`msg.oncePrefix`、`msg.topicContext` 三个字段。
- `layout.xml`、`layout.xml.variants`、`always` 组、`once.rules`。
- `config.prompt.prefixes[]` 用户前缀机制，由第 4 节的覆盖机制取代。
- `config.prompt.templates` 深合并。
- `PROMPT_TEMPLATES` 里 `oar` 相关的身份句、`always.identityLine`、`always.topicContext`。

## 11. 落地改动

| 文件 | 改动 |
| --- | --- |
| `prompts.json` | 重写为 `version/2` + `blocks[]` + `phrases` |
| 新增 `src/prompt-blocks.js` | 读取内置与用户覆盖、校验、合并、选块、算哈希、填变量 |
| `src/prompt-layout.js` | 只做三段拼装与同名标签中和 |
| 新增 `src/group-rules.js` | 群规则的读写，按 mtime 缓存 |
| `src/feishu.js` | 只产出事实（`facts`），删除 `promptCfg`、`prefixTexts`、`buildPrefix`、`identityLine`、`buildLayoutParts` |
| `src/handler.js` | 按块拼 body，发送成功后记哈希 |
| `src/agent/backend.js`、`src/agent/index.js` | 会话续接失败时通知上层清哈希 |
| `src/agent/bridge-config.js` | 增加 `getPrompts`、`getPersona`、`getGroupRules` |
| `src/store.js` | `state.json` 的 `promptMarks`：会话 → 块哈希 |
| `src/task-delivery.js` | 最终文本为 `[PASS]`（不区分大小写）时只换表情 |
| `src/daemon/profiles.js` | 档案里的 `agent.role`、`agent.instructions`；改这两项不要求重启 |
| `src/daemon/routes.js`、`src/daemon/handlers-core.js` | 群规则两个端点 |
| `admin/public/components/bot-identity.js`、`bot-collaborate.js`、`copy.zh.js`、`core/api.js`、`mock/mock-server.js`、`styles.css` | 身份页分工组、群规则对话框、文案与模拟层 |
| `scripts/probe-prompt.mjs` | 按块拼装，输出每块的发送与否与理由 |
| `docs/prompt-samples.md` | 按场景列出实际收到的完整 body |

## 12. 验收

自动化（`test/product/prompt-blocks.test.mjs` 与既有测试）：

- 内置 `prompts.json` 通过校验：`id` 唯一、字段取值在枚举内。
- 覆盖合并：改文本、禁用、新增三类生效；非法覆盖被忽略并给出提示；恢复默认回到内置文本。
- 哈希：新会话全发；内容不变不重发；只改一个块只发该块并带约定行；块渲染为空时不发送但记录；`every` 块每次都发且不算哈希。
- 变量为空时整行消失；正文与用户规则里的 `</task>` 被中和。
- 个性规则与群规则为空时整块不出现。
- `[PASS]` 不产生文本片段，Get 被移除，DONE 被添加，任务状态为 `done`；失败与中止照常发说明。
- 群规则：读写、空串删除、长度上限、损坏当空表、未知成员 404。
- 管理页：分工保存后 `member.json` 有 `role`/`instructions` 且不提示重启；群规则对话框写进接口且对话框里不出现组件源码文本。

真机：

- 在群里发一条消息，确认收到全部块。
- 改一句团队规则，不重启，下一条消息的 body 里只有该块与约定行。
- 给智体加分工，下一条消息收到；给群写规则，只在那群里收到。
- 同伴 @ 你并且没有新内容时最终答复为 `[PASS]`，群里不出现新文本，表情换成完成。
