# 智体 CLI 协作

状态：代码审核、完整自动化测试与真实群 CLI 协作验收通过。Windows 原生执行待验证。

## 行为

- 智体主动发送消息、mention 同伴、读取飞书历史与文档时，使用已安装的飞书 CLI。
- Chorus 自动发送最终答复，管理 Get/DONE、任务队列、权限审批与交付恢复。
- 智体主动发送的消息用于协作或请求补充信息；最终答复交给桥接发送。
- 群内协作请求使用真实 mention。open_id 来自发送应用视角的同伴名单或查询结果；回复沿用原话题中的消息 ID。
- 用户再次 mention 智体时，消息进入原有命令或任务处理。登录取消仍只作用于对应登录话题。

## 身份与 CLI 配置

- 每个智体使用独立 HOME、CLI 配置目录与绑定的飞书应用凭证。
- `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_DOMAIN` 与 `LARKSUITE_CLI_CONFIG_DIR` 由身份层提供。
- lark-cli 配置保持 `strictMode:'bot'`。CLI 查询与发送均使用当前智体自己的应用身份。
- 可用的 `settings.larkCliPath` 所在目录优先进入子进程 PATH，其后是托管 `<CHORUS_HOME>/tools/lark-cli/node_modules/.bin`。目录去重，CLI 文件不存在时不添加目录。
- Windows 使用 `.cmd` 文件、Windows 目录解析与分号分隔。
- 命令通过当前已安装 CLI 的 `--help` 查询。`feishu-cli msg` 示例只适用于 feishu-cli；lark-cli 的消息命令通过 `lark-cli im --help` 查询。
- CLI 的 `execute` 类权限申请仍遵守用户选择的 `askKinds`。

## 执行接口

ACP 创建、load、resume 会话时，标准 `mcpServers` 字段传空数组。Chorus 不额外挂载协作工具。本地 agent 自己的 MCP 配置与通用协议能力保持原状。

实现入口：

- `src/agent/index.js`、`src/agent/driver.js`：ACP 会话与生命周期。
- `src/identity/identity-env.js`、`src/identity/index.js`：应用身份、独立环境与 CLI 路径。
- `src/handler.js`：任务、队列、登录与消息交付。
- `prompts.json`、`skills/bridge-collaboration/SKILL.md`：CLI 协作指令与参考。

## 验收

- 创建与恢复 ACP 会话使用空的标准 mcpServers 数组。
- Get、text、DONE、原话题位置、上下文、独立身份、队列、审批与恢复回归保持通过。
- 自定义与托管 CLI 可以通过子进程 PATH 执行，继承当前智体的 FEISHU_APP_ID。
- plain/XML 指令保留身份、协作 ID、CLI 使用方式和有效 mention 语法。
- 普通消息继续处理，登录取消只作用于对应话题。

主代理独立验证：

- `npm run test:product`：272 项，270 通过，0 失败，2 项 PowerShell 测试因没有 pwsh 跳过。未使用测试排除参数。
- `npm run test:bridge`：12 个脚本全部执行，退出码 0。
- 当前工作区修改的 24 个 JS/MJS 文件通过语法检查。主动 LSP 无错误，10 个确认通过，14 个结果未确认。
- 真实群中，Lil_K 经终端工具执行 CLI 协作发送，以自己的应用身份 mention Lil_O；Lil_O 读取前文标记并返回 text。两者 Get/DONE 正常，未被 mention 的 Lil_P 保持安静。
- 当前 Chorus 只监听 `127.0.0.1:18733`。真实验收记录见 [message-delivery-e2e.md](message-delivery-e2e.md)。

完整日志：`/tmp/chorus-cli-implementation.n0gisW/parent-product-full.log`、`/tmp/chorus-cli-implementation.n0gisW/parent-bridge-full.log`。

代码未提交。系统已安装的 skill、其他 MCP 配置、环境变量字段与 GitHub 身份未修改。真实测试仅操作已授权测试群和当前 Chorus；旧 app 服务保持停止，lil-o.serve 与旧配置、历史文件保留。

Windows 原生 CLI 子进程、真人 CLI 代发入口与 AOCI 索引维护待验证或处理。
