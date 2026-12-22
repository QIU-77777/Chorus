# 轻量主从回传

## 1. 目标

Bot 在群内 @ 另一个本机 Bot 时，桥接负责创建委托、持久化任务，并在子任务完成后唤醒委托方。该功能不引入自主认领、共享任务池或完整 Swarm 调度。

## 2. 触发方式

一条群消息同时满足以下条件时创建委托：

- 发送者是本机 Bot。
- 消息 @ 了当前本机 Bot。
- 发送者与当前 Bot 不同。
- 委托深度未超过上限。

桥接从发送者应用身份解析 `fromMemberId`，当前成员作为 `toMemberId`，`returnTo` 固定为发送者。子 Bot 不能自行修改 `returnTo`。

业务关联键使用：

```text
fromMemberId + delegationMessageId + toMemberId
```

内部仍生成独立 `taskId`，用于状态机、重试、事件关联和去重。

## 3. 任务记录

```js
{
  id: 'del_<uuid>',
  businessKey: 'lil-k|om_xxx|lil-o',
  parentTaskId: null,
  depth: 0,
  fromMemberId: 'lil-k',
  toMemberId: 'lil-o',
  returnTo: 'lil-k',
  source: {
    chatId: 'oc_xxx',
    threadId: 'omt_xxx',
    rootId: 'om_xxx',
    messageId: 'om_xxx',
    sessionKey: 'root:om_xxx'
  },
  text: '原始委托内容',
  executionState: 'queued',
  returnState: 'pending',
  resultText: '',
  error: null,
  runId: null,
  returnMessageIds: [],
  createdAt: 0,
  updatedAt: 0,
  completedAt: null,
  fallbackAt: null
}
```

`executionState` 与 `returnState` 分开记录。执行完成后，回传仍可能处于等待状态。

## 4. 执行

1. 桥接先写入任务记录。
2. 桥接调用执行方 Bridge 的普通消息执行链。
3. 执行方忙碌时，任务进入现有持久化队列。
4. 执行方停止时，任务保持待派发，成员启动后继续。
5. 执行过程复用现有 ACP 会话、运行记录、轨迹、权限和投递能力。

委托提示词只增加固定包装，不要求用户提供角色、文件清单或验收标准。内部委托消息不使用原消息 ID，也不在委托方消息上添加 Get/DONE 表情；忙碌时只进入持久化队列，不发送“已加入队列”卡片。子 Bot 的最终答复仍正常发到群里。

## 5. 回传与分片

同一任务的多段最终回复都保留在 `returnMessageIds` 中。第一段可以认领群回传，后续片段按普通 Bot 消息继续处理，不会被去重逻辑吞掉。

子任务进入终态后，桥接保存：

- 执行状态。
- 最终回复原文或错误原因。
- `runId`。
- 最终回复的消息 ID。

随后进入回传窗口：

- 收到对应群 mention：按群回传处理。
- 未收到 mention、mention 丢失或超时：内部唤醒委托方。

内部唤醒内容示例：

```text
【委托任务结果】
taskId: del_xxx
委托方: Lil_K
执行方: Lil_O
状态: completed
唤醒原因：执行方未在群内 @ 你，桥接层自动回传结果。

结果：
<执行方最终回复原文>
```

## 6. 去重与竞态

- mention 事件先落盘，再参与任务匹配。
- 最终回复发送前保存交付意图，发送后保存消息 ID。
- mention 事件与完成报告按 `taskId` 汇合。
- 群回传与内部回传按 `taskId + returnTo + 原会话` 共用原子认领。
- 先到者获得回传权，后到者被抑制。
- 委托方持久化队列确认接收后，回传状态记为 `acknowledged`。

## 7. 唤醒规则

- 委托方正在运行：支持引导时注入，否则进入现有队列。
- 委托方已休眠：复用原 ACP 会话创建新回合。
- 委托方已停止：保留回传任务，成员启动后补送。
- Bridge 或守护进程重启：从任务板和交付记录恢复未完成回传。

## 8. 清理与限制

- 默认回传窗口为 1.5 秒。
- 默认委托深度为 5。
- 默认执行中断恢复时间为 30 秒；排队后才出队执行的委托从真正开始执行的 `startedAt` 起算，启动异步窗口由 Bridge 的活跃声明覆盖，不按最初入队派发时间误判中断。
- 每个群话题默认 10 分钟内最多创建 10 条委托；接力上限达到后不会创建委托。
- 已确认回传的终态任务保留 7 天，无引用 mention 按保留期清理。
- 任务板默认最多保留 1000 条任务和 2000 条 mention，事件最多 1000 条。
- 委托交付记录默认保留 7 天，Bridge 看门狗会定期清理过期记录。
- `delegations.json` 损坏时改名为 `.corrupt-<timestamp>`，守护进程使用空任务板继续启动。
- 同一 Bot 同时只执行一个请求，后续任务进入现有队列。
- 当前不提供 Admin 页面，任务状态可通过 `delegations.json` 和日志排查。
