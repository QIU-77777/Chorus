# 旧实例迁移（T5）

代码在 `src/migrate/`，实现契约 §5.9 的 `/api/migrate/*`。

## 只读原则

- 探测、预览、导入只读取旧配置目录与旧 plist，不写入、不停止、不修改旧进程。`test/product/migrate.test.mjs` 对导入前后的旧目录做内容与修改时间哈希比对。
- 写入范围：`OCB_HOME/members/<id>/`、`OCB_HOME/imports/`、Platform 密钥存储。
- 卸载旧服务只由页面上的用户点击触发（`POST …/uninstall-service`）。命令执行器可注入，测试使用 mock。

## 探测

- 配置目录：`~/.config/opencode-feishu-bridge`（实例名 `default`）与 `~/.config/opencode-feishu-bridge-<名>`。Windows 同时扫描 `%APPDATA%` 与 `~/.config` 下同名目录。没有 `config.json` 与 `state.json` 的空目录不算旧实例。
- 服务：macOS 读取 `~/Library/LaunchAgents/ai.qiguang.ocbridge.*.plist`，用 `launchctl list`（只读）得到加载与运行状态。关联顺序：plist 里的 `OCB_CONFIG_DIR`，其次标签里的实例名。一个旧实例可以有 `app` 与 `serve` 两个服务，`service.label` 取 `app`，`loaded/running` 取并集，`service.labels` 列出全部。Windows 用 `schtasks /Query` 按任务名里的 `ocbridge` 关联。
- `GET /api/migrate/instances` 在契约字段之外追加：`memberId`、`feishu:{appId,botName,domain}`、`legacyBackend`、`agentRegistryId`（null 表示没有对应的本地 agent）、`cwd`、`githubMode`、`running`、`configReadable`、`service.labels`、`service.backup`。

## 转换规则

| 旧配置 | 新智体 |
|---|---|
| `feishu.appId` / `domain` / `botOpenId` | `feishu.appId` / `domain`（含 `larksuite` 记为 `lark`）/ `botOpenId`；`botName` 取 `feishu.names[botOpenId]` |
| `feishu.appSecret` | 密钥存储 `secret://<id>/feishu.appSecret` |
| `feishu.allowlist` ∪ `feishu.listen` | `feishu.allowFrom`（两者在旧桥接里都是「能到达我」的名单）；`listen` 非空时 `visibleToMembers=true` |
| `feishu.requireMention=false` | 不再支持，预览给出警告 |
| `feishu.names` | 不写入智体，只记入 `imports/<名>.json` 的 `legacy.names` |
| `backend` | 映射到注册表条目，映射表在 `src/migrate/backend-map.json`：opencode→`opencode`、pi→`pi-acp`、oar 的 claude→`claude-acp`、codex→`codex-acp`、kimi→`kimi-code` 等；`dsh` 与未知值没有对应条目 |
| `opencode.defaultDirectory`，其次最近使用的绑定目录 | `agent.cwd`；都不存在时暂用用户主目录并标记需补充 |
| `github` mode=app | `github.app`：appId、installationId；私钥文件内容读入 `secret://<id>/github.privateKey`；相对路径按旧配置目录解析；`botLogin` 取自署名邮箱 `…+name[bot]@users.noreply.github.com` |
| `github` mode=pat | `github.pat`，令牌存入 `secret://<id>/github.pat` |
| `github.gitName/gitEmail` | 原样保留 |
| `backend.oar.env` | 每个变量一条环境变量，值存入 `secret://<id>/env.<KEY>`；保留变量名被跳过并警告 |
| `behavior`、`prompt` | 新版没有对应项。与默认值不同的 `behavior` 项在预览里警告，并记入 `imports/<名>.json` |

没有对应的本地 agent或工作目录不存在时，智体以 `agent.registryId = "unmapped"`、`enabled=false` 创建，预览与导入结果的 `needsInput` 列出需要用户补充的字段。

## 会话与绑定

- 旧会话在 ACP 下无法恢复。新智体的 `state.json.chats` 保留每个旧绑定（`key`、`chatId`、`replyTo`、`chatName`、仍存在的 `directory`），不保留 `sessionId`，群里的下一条消息由新会话接手。
- 曾经有过会话的绑定另写一份只读历史 `members/<id>/sessions/imported/<名字>.json`（格式见契约 §6.1.1）。文件名由绑定键把非 `[A-Za-z0-9._-]` 字符换成 `_` 得到，重名加序号。
- 消息内容的取得范围：
  - pi 会话：读旧配置目录 `pi-sessions/*_<id>.jsonl`，取 user/assistant 文本与工具名，最近 200 条、单条最多 20000 字符；文件超过 20MB 只存元数据。标题取 `pi-sessions/index.json`，没有则取第一条用户消息。
  - OAR 会话：只有标题（`oar-sessions/index.json`），没有消息。
  - opencode 会话：存放在 opencode 自己的数据库里，不读取，只有元数据（无标题、无消息）。
  - 终端里直接使用的 pi 会话（`~/.pi/agent/sessions`）不在旧配置目录内，不读取。

## 导入

- `POST /api/migrate/import` 返回 `migrate.import` flow。`result:{members:[{id,name,started,startSkipped?,needsInput,warnings}], skipped:[{name,reason,message}]}`。
- `skipped.reason`：`already_imported`、`not_found`、`config_invalid`、`no_feishu_credentials`、`import_in_progress`、`import_failed`。
- 幂等：`imports/<名>.json` 存在且智体仍在，或某个智体的 `importedFrom.name` 等于该名字，即视为已导入并跳过。智体被删除后可以重新导入。
- 导入失败时回滚：删除已写入的密钥、智体目录与导入记录。
- 自动启动：`start` 默认 true，但只有在旧服务没有运行、智体不需要补充智能体与工作目录时才会启动。旧服务在运行时同一个飞书应用会出现两条长连接，消息会被随机分给两边，所以此时 `startSkipped:'legacy_running'`；需补充配置时 `startSkipped:'needs_config'`。用户卸载旧服务后手动启动智体。

## 卸载与恢复旧服务

- `POST /api/migrate/instances/:name/uninstall-service`：对该旧实例名下的全部服务先备份到 `OCB_HOME/imports/backup/<名>/`（含 `manifest.json`），再停止并移除（macOS：`launchctl bootout gui/<uid>/<label>` + 删除 plist；Windows：`schtasks /End` + `/Delete`）。任一服务停止失败时整体中止，不删除 plist。返回 `{ok, removed, backup:{dir, restorable}}`。
- 恢复：`POST /api/migrate/instances/:name/restore-service`。把备份放回原位，原本已加载的服务重新 `launchctl bootstrap`（Windows：`schtasks /Create /XML` 并按原状态 `/Run`）。返回 `{ok, restored}`。
