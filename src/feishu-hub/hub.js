/**
 * FeishuHub 接口（JSDoc 契约，T3 实现）。契约全文见 docs/product/contract.md §6.3。
 *
 * @typedef {object} HubHandlers  由 Bridge（T1 的 agent.createBridge）提供
 * @property {(msg:object) => Promise<void>} onMessage  msg 结构与现有 src/feishu.js 传给 Bridge.onMessage 的对象一致，再加 memberId
 * @property {(ctx:object) => Promise<object|void>} onCardAction
 *
 * @typedef {object} HubStatus
 * @property {boolean} connected
 * @property {'disconnected'|'connecting'|'connected'|'error'} state
 * @property {{code:string, message:string}|null} error
 *
 * @typedef {object} FeishuHub
 * @property {(member:import('../daemon/member-schema.js').Member, handlers:HubHandlers) => Promise<void>} connect
 *   为成员建立独立长连接；消息闸门（allowFrom、@我、visibleToMembers、去重）在 hub 内完成。
 * @property {(memberId:string) => Promise<void>} disconnect
 * @property {(memberId:string) => object} transport  给 Bridge 用的发送端：sendCard/patchCard/sendText/…
 * @property {(memberId:string) => HubStatus} status
 * @property {(memberId:string) => Promise<{chatId:string, name:string, avatar:string|null, memberCount:number|null}[]>} listChats
 * @property {(memberId:string, chatId:string) => Promise<{openId:string, name:string, avatar:string|null, isBot:boolean}[]>} listChatMembers
 */
export {}
