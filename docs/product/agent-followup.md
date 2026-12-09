# Agent 后台任务续接

> 完整生命周期设计见 [agent-lifecycle.md](agent-lifecycle.md)。本文保留早期兼容方案的背景与协议边界。

## 问题

部分 ACP 智能体会在启动子代理或后台任务后结束当前 `session/prompt` 回合。后台任务完成后，智能体在没有新 `session/prompt` 的情况下自动开启新回合，继续生成最终回复。

Chorus 当前把一次 ACP prompt 当作一次完整运行，存在两种失败：

- 原回合结束后立即收尾，晚到的续接输出被丢弃，用户收到“执行已结束，未返回文字答复。”
- 子代理工具调用没有完成更新，`pendingTools` 一直非空，运行永久显示“进行中”。

## 协议边界

ACP v1 稳定协议没有统一的后台任务等待状态。`session/update` 可以出现在活动回合之外，但客户端无法可靠区分后台进度和新的前台工作。`prompt_only` 是部分适配器使用的扩展，不属于稳定 `StopReason`。

ACP v2 草案通过 `state_update` 和 `subagent_update` 定义前台状态与子代理状态。Chorus 在检测到这些更新时优先使用协议状态；当前 ACP v1 路径使用后台工具识别和空闲收敛作为兼容机制。

## 设计目标

- 让一次 Chorus 逻辑运行覆盖多个 ACP 回合。
- 后台任务等待期间保持运行打开，不发送空回答占位文字。
- 子代理结果触发续接后，继续记录输出并交付最终回复。
- 后台任务或工具调用异常时，运行在有界时间内收尾。
- 不依赖某一个智能体的工具调用 ID 格式作为唯一正确性条件。

## 逻辑运行状态

`AgentDriver.prompt()` 返回逻辑运行结束，而不是单个 ACP prompt 结束。

```text
running
  ├─ 普通模型输出、工具调用、权限请求
  ├─ 发现子代理或后台工具 → waiting_background
  └─ 最终文字后的空闲窗口 → finishing → done

waiting_background
  ├─ 收到续接输出 → running
  ├─ 后台等待超时 → done(background_timeout)
  └─ 用户取消 → done(cancelled)

finishing
  ├─ 出现新工具调用 → running
  └─ 空闲窗口到期 → done
```

驱动新增 `turn_state` 事件，载荷为 `{ state, reason? }`。状态值为 `running`、`waiting_background`、`finishing`。后端可以把它写入统一轨迹，现有交付逻辑保持不变。

## 后台任务识别

按以下优先级判断后台工作：

1. ACP v2 `subagent_update` 或子会话状态更新。
2. 工具种类明确为子代理或后台任务。
3. ACP v1 兼容：`toolCallId` 使用子会话命名空间，例如 `ses_...:call_...`。

发现后台工具时记录 `backgroundUntil = now + backgroundWaitMs`，进入 `waiting_background`。工具调用是否已经返回 `completed` 不影响该判断，因为“启动子代理成功”只表示任务已派出。

收到后续模型文字、工具更新或权限请求时，重新进入 `running` 并清除当前后台等待标记。如果又派出新的后台任务，重新计算 `backgroundUntil`。

## 空闲收敛

空闲计时器必须自我重排，不能在发现 `pendingTools` 后直接退出。

- 普通工具调用记录最后活动时间。
- 超过 `pendingToolIdleMs` 未更新的普通工具调用被清理，并记录警告。
- 权限请求在用户处理前继续阻塞。
- 最终文字出现后，如果最后一条文字晚于最后一次工具调用，使用较短的 `followupIdleMs` 确认收尾。
- 宽限期内出现新工具调用时回到 `running`。
- 后台等待超过 `backgroundWaitMs` 时以 `background_timeout` 收尾，避免永久运行。

## 配置

`createAcpDriver` 增加以下选项：

| 选项 | 默认值 | 用途 |
|---|---:|---|
| `followupIdleMs` | 5000 | 最终文字后的收尾宽限期 |
| `backgroundWaitMs` | 600000 | 后台任务最长等待时间 |
| `pendingToolIdleMs` | 180000 | 普通工具调用未更新超时 |

现有 `promptOnlyIdleMs` 和 `emptyAnswerIdleMs` 继续保留，分别用于 `prompt_only` 和空回答后的立即续接。

## 交付语义

- 存在后台任务或未确认续接时，不发送“执行已结束，未返回文字答复。”
- 后台续接期间收到 `[PASS]` 时，只记录这条控制标记，不清除后台等待，也不进入收尾；后续最终汇总继续写入同一逻辑运行。
- 逻辑运行结束后，现有 `TaskDelivery` 正常交付最终文字。
- `background_timeout` 使用明确的超时说明，不能伪装成正常空回答。
- 同一会话的续接输出继续写入原运行轨迹和原飞书话题。

## 测试要求

驱动单测覆盖：

- `end_turn` 后立即续接。
- `prompt_only` 后等待后台任务。
- 子代理工具调用没有完成更新时，最终文字出现后仍能收尾。
- 后台任务超时收尾。
- 普通长工具在超时前继续等待。
- 权限请求在用户处理前不收尾。
- 取消和进程退出仍能结束逻辑运行。

集成测试覆盖：

- 子代理结果触发第二个 ACP 回合。
- 第二个回合的最终文字写入同一条飞书话题。
- Admin 运行记录最终变为完成，不出现空回答占位文字。
