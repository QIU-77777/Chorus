# Agent 后台子代理生命周期

## 规则

一次逻辑运行覆盖父 Agent 的前台工作、后台子代理和自动续接。运行状态只由协议状态、工具状态和有界超时决定。助手文字和 `[PASS]` 不参与生命周期判断。

`[PASS]` 仅在最终交付时静音。投递位置仍由会话类型决定：群聊主消息、话题回复或私聊。

## ACP 官方状态

握手中声明 `clientCapabilities.subagents: {}`。优先处理以下通知：

- `state_update`：父会话前台状态，取值为 `running`、`idle`、`requires_action`、`unknown`。
- `subagent_update`：公告子代理会话及其状态。`state` 使用相同的状态结构。
- 子代理会话的 `session/update`：更新已公告子代理的状态。

父会话 `idle` 只表示没有前台工作。只要仍有 `running`、`requires_action` 或 `unknown` 子代理，逻辑运行就保持 `waiting_background`。子代理全部结束后，父会话可以在没有新 `session/prompt` 的情况下继续工作。

无法确认状态时保持等待。`unknown` 前台状态没有后台任务时，由 `backgroundWaitMs` 限制等待时间。

## ACP v1 兼容

部分适配器不发送状态通知。兼容层使用可观察事实：

1. 后台工具启动后保持未确认。
2. 启动动作 `completed` 只表示启动完成。只有显式后台终态元数据才能清除等待。
3. 后台参数可能延迟到达，后续工具更新需要重新识别后台工具。
4. 原 prompt 返回后，如果续接产生了新助手消息，随后收到 `usage_update`，且没有前台工具或权限阻塞，则按续接结束收敛。
5. 始终没有终态时由 `backgroundWaitMs` 超时。

助手文本、工具标题和固定空闲时间不能单独证明后台任务结束。

## 最终输出

驱动按消息 ID 和到达顺序缓冲助手文字。最后一个后台任务结束之前的消息属于中间输出。

后台结束后必须出现更晚的助手消息，才具有最终交付资格。没有新消息时按 `empty_answer` 结束，不交付旧进度文字。`background_timeout` 和 `unknown_timeout` 映射为失败。

驱动在 `done` 事件中提供 `finalText`。桥接层使用该字段覆盖轨迹中的中间文字，保证最终交付和运行记录一致。

## 迟到输出

运行结束后默认保留 60 秒接收同一 ACP 会话的迟到文字：

- 相同消息的多个块防抖合并为一个 `followup_text` 事件。
- 事件携带原 `originRunId`、`messageId` 和到达时间。
- 桥接层按原运行恢复投递位置，追加到原会话。
- 相同消息重复到达时保持片段和 UUID 不变。
- 迟到文字不重新调用模型，并写入原运行轨迹和会话历史。
- 超过保留期的文字记录警告并跳过。

## 时间参数

| 选项 | 默认值 | 用途 |
|---|---:|---|
| `backgroundWaitMs` | 600000 | 后台任务或未知状态持续无活动的超时时间 |
| `lateFollowupMs` | 60000 | 运行结束后的迟到输出保留时间 |
| `finalizeDebounceMs` | 250 | 状态允许结束后的输出防抖 |
| `pendingToolIdleMs` | 180000 | 普通工具无更新超时 |
| `emptyAnswerIdleMs` | 15000 | 没有任何输出时按「距最后一次活动」计时的宽限时间 |

运行结束后的迟到输出保留 60 秒。

早期兼容方案的背景见 [agent-followup.md](agent-followup.md)。
