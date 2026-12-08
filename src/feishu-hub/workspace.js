/**
 * Workspace：「协作空间」适配接口。
 *
 * 桥接层（handler / bridge）只依赖这里定义的标准化事件与发送端，不认识任何飞书专有概念
 * （open_id、事件信封、卡片 JSON 的传输方式）。FeishuHub 是它的飞书实现；将来自建协作空间时，
 * 实现同一组方法并在守护进程里注册即可替换，handler 与 supervisor 不用改。
 *
 * 飞书专有的部分只留在 src/feishu-hub/ 与 src/feishu.js：
 *   - 长连接与事件解码、@ 判定、白名单闸门
 *   - 卡片 JSON 的发送与节流更新
 *   - 开放平台权限、扫码建应用向导
 *
 * @typedef {object} WorkspaceSender
 * @property {string} id      发送者在本协作空间里的稳定标识（飞书里是本应用视角的 open_id）
 * @property {string} name    显示名，取不到为空串
 * @property {boolean} isBot  是否另一个机器人（成员）
 *
 * @typedef {object} WorkspaceMessage  通过闸门后交给 handler 的标准化消息
 * @property {string} memberId
 * @property {'feishu'|string} workspace
 * @property {WorkspaceSender} sender
 * @property {boolean} mentionedMe    群里是否 @ 了我（私聊恒为 false）
 * @property {{id:string,name:string}[]} [botMentions] 其他被 @ 的对象，按消息顺序
 * @property {string|null} [senderMemberId] Bot 发送者对应的本机成员 id
 * @property {string|null} [delegationTaskId] 当前消息执行的委托任务
 * @property {string|null} [delegationReturnId] 当前消息对应的委托回传
 * @property {boolean} [internal] 桥接生成的内部唤醒消息
 * @property {string} chatId          会话标识
 * @property {string} chatName        群名；私聊为空串
 * @property {boolean} isGroup
 * @property {string} key             会话绑定键（私聊 = chatId；群里每个话题一个）
 * @property {string|null} rootId     话题根消息
 * @property {string|null} threadId
 * @property {string} messageId
 * @property {string} text            给模型看的正文（@ 已还原成名字）
 * @property {string} cmdText         剥掉开头 @ 的正文，命令分流用
 * @property {object} facts           这一条消息的事实（谁、在哪、谁说的、协作 id、话题近况），
 *   由协作空间算好交给桥接；发给模型的句子与排版全在 prompts.json 的块里（docs/product/prompts.md）
 * 兼容字段（沿用旧版 Bridge.onMessage 入参）：userId、isBot、chatType。
 *
 * @typedef {object} CardAction  卡片按钮被点击
 * @property {string} memberId
 * @property {string} chatId
 * @property {string} userId      点击者
 * @property {object} action      按钮自带的 value
 * @property {string} messageId   按钮所在卡片
 *
 * @typedef {object} RecentMessage  话题近况条目
 * @property {string} messageId
 * @property {number} ts
 * @property {{id:string, name:string, isBot:boolean}} sender
 * @property {string} kind
 * @property {string} text
 *
 * @typedef {object} WorkspaceTransport  handler 持有的发送端
 * @property {'feishu'|string} workspace
 * @property {(chatId:string, card:object, o?:{replyTo?:string|null}) => Promise<string>} sendCard  返回卡片 id
 * @property {(cardId:string, card:object) => Promise<boolean>} patchCard  同一张卡片的频繁更新由实现节流合并
 * @property {(chatId:string, text:string, o?:{replyTo?:string|null, uuid?:string, requireMessageId?:boolean, attemptedAt?:number}) => Promise<string>} sendText
 * @property {() => {ownerId:string, memberId:string}} taskIdentity  当前发送身份，保存在每个任务的交付记录中
 * @property {(messageId:string, status:'accepted'|'done'|'failed') => Promise<string>} setTaskStatus  返回本身份的状态标识
 * @property {(messageId:string, reactionId:string) => Promise<void>} clearTaskStatus  仅清除本身份保存的状态
 * @property {(messageId:string, status:'accepted'|'done'|'failed') => Promise<string|null>} findTaskStatus  请求结果不明时查找本身份的状态
 * @property {(text:string) => string[]} splitText  按本空间的消息大小限制分片，保留字符与 mention
 * @property {(chatId:string, text:string) => Promise<string>} resolveMentions  最终答复发送前解析纯文本同伴 mention
 * @property {(o:{chatId:string, threadId?:string|null, limit?:number}) => Promise<RecentMessage[]>} fetchRecent
 * @property {() => Promise<{chatId:string, name:string, avatar:string|null, memberCount:number|null}[]>} listChats
 * @property {(chatId:string) => Promise<{openId:string, name:string, avatar:string|null, isBot:boolean}[]>} listChatMembers
 * @property {(personId:string) => string} nameOf
 * @property {string} label  协作空间显示名（用于会话默认标题）
 * @property {object} cards  卡片构造器集合（runCard、textCard、sessionsButton、permissionCard…）。handler 通过它取卡片，
 *   不直接 import src/cards.js；自建协作空间提供自己的同名构造器即可
 *
 * @typedef {object} Workspace  协作空间实现需要提供的全部能力
 * @property {(member:object, handlers:{onMessage:(m:WorkspaceMessage)=>Promise<void>, onCardAction:(a:CardAction)=>Promise<object|void>}) => Promise<void>} connect
 * @property {(memberId:string) => Promise<void>} disconnect
 * @property {(memberId:string) => WorkspaceTransport} transport
 * @property {(memberId:string) => {connected:boolean, state:string, error:object|null}} status
 * @property {(memberId:string) => Promise<object[]>} listChats
 * @property {(memberId:string, chatId:string) => Promise<object[]>} listChatMembers
 */
export {}
