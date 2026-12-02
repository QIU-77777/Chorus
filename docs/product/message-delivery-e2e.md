# 飞书消息交互真实端到端验收

状态：真实群三智体消息交付、CLI mention 交接与话题上下文读取通过。真人 CLI 代发入口与 Windows 实机未纳入通过结论。

## 环境

- 工作区：`feat/ocb`，改动未提交。
- OCB 守护进程：PID `95992`，只监听 `127.0.0.1:18733`。
- 真实群：桥接话题探针，`oc_eaae4e2d9fa07208665004e2b84e2a4b`。
- 测试 query 由已绑定的 Lil_O 飞书应用发起。观察消息与表情使用当前已授权用户身份。
- 协作由智体在终端中使用已安装的飞书 CLI 发起。最终答复与任务表情由 OCB 管理。
- 三个旧 app 服务保持停止，`ai.qiguang.ocbridge.lil-o.serve`（PID `11447`）、旧配置与历史文件保留。
- Lil_O 的 `im:message.group_msg` 已由用户开通，应用身份读取话题消息已验证成功。

## 同一 query 的两智体状态与文本答复

标记：`OCB-E2E-8683319f`。

- query：`om_x100b7fdfa30868a4b098b7edf491178`。
- 话题：`omt_186b3615784f5ca5`。
- 同时 mention Lil_P、Lil_K。

| 检查 | Lil_P | Lil_K |
| --- | --- | --- |
| 源 query 出现本应用的 Get | 通过 | 通过 |
| 最终答复为 text | 通过 | 通过 |
| 固定答复与目录、模型、耗时、步数齐全 | 通过 | 通过 |
| 每个智体只有一条最终答复 | 通过 | 通过 |
| 答复留在原话题 | 通过 | 通过 |
| Get 清除后出现本应用的 DONE | 通过 | 通过 |
| 答复没有自动 mention | 通过 | 通过 |

实际耗时：Lil_P `14.2s`，Lil_K `2.0s`。步数均为 `0`，沿用当前 ACP 适配器的步数事件统计。

证据：`/tmp/ocb-live-e2e/phase1-OCB-E2E-8683319f.json`。

## CLI 交接与上下文

标记：`OCB-CLI-8deb3e92`。

- 发给 Lil_K 的 query：`om_x100b7fdfa1ef4c7cb0857dc98bf238d`。
- CLI 协作消息：`om_x100b7fdfa14764a8cf1b0d33d83c660`。
- Lil_K 最终答复：`om_x100b7fdfa16c28a8cfce54248c833dc`。
- Lil_O 最终答复：`om_x100b7fdfbe56cca4b4ae98ca7b0f9a6`。

任务指定通过已安装的 feishu-cli 向原话题回复。Lil_K 的会话记录包含两次终端工具调用，摘要为 `Bash；Bash`。飞书返回的实际消息发送者为 Lil_K 应用，mentions 中包含 Lil_O。

交接正文没有复制前文的 `OCB-E2E-8683319f` 标记。Lil_O 返回：

```text
OCB-CLI-8deb3e92 CONTEXT=OCB-E2E-8683319f

目录：/Users/jyxc-dz-0101032/qiguang · 模型：stepgo/claude-opus-5-5-working · 耗时：14.6s · 步数：1
```

| 检查 | 结果 |
| --- | --- |
| 协作消息以 Lil_K 应用身份发出 | 通过 |
| 真实 mention 指向 Lil_O | 通过 |
| 交接消息没有携带要读取的前文标记 | 通过 |
| Lil_O 从前面的智体答复中读取正确标记 | 通过 |
| Lil_K 源 query 使用 Get/DONE，最终答复为 text | 通过 |
| Lil_O 交接消息使用 Get/DONE，最终答复为 text | 通过 |
| 所有消息位于同一话题 | 通过 |
| 未被 mention 的 Lil_P 没有再次回复 | 通过 |
| 没有执行卡片或额外的 Lil_O 回复 | 通过 |

证据：

- `/tmp/ocb-live-e2e/cli-OCB-CLI-8deb3e92.json`
- `/tmp/ocb-live-e2e/cli-tool-evidence.json`
- `/tmp/ocb-cli-implementation.n0gisW/parent-live-listeners.log`

## 自动化回归与范围

- ACP 创建、load、resume 的标准 `mcpServers` 字段为空数组。
- CLI 路径、自定义目录优先级、托管目录、应用环境变量与配置隔离验证通过。
- `npm run test:product`：272 项，270 通过，0 失败，2 项因没有 pwsh 跳过；未使用测试排除参数。
- `npm run test:bridge`：12 个脚本完整执行，退出码 0。
- 当前工作区修改的 24 个 JS/MJS 文件通过语法检查；`git diff --check` 通过。
- 主动 LSP 检查无错误，10 个确认通过，14 个结果未确认。

完整日志：

- `/tmp/ocb-cli-implementation.n0gisW/parent-product-full.log`
- `/tmp/ocb-cli-implementation.n0gisW/parent-bridge-full.log`

本次通过结论覆盖应用发起 query 和智体之间的 CLI mention。真人 CLI 代发入口、Windows 原生执行与真实故障恢复未实机验收。系统安装的 skill、其他 MCP 配置与飞书应用密钥未修改。AOCI 工具接口未提供，索引维护尚未执行。
