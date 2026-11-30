/**
 * AgentDriver 接口（JSDoc 契约，T1 实现）。契约全文见 docs/product/contract.md §6.1。
 * 本文件只放类型，不含运行时代码。
 *
 * @typedef {object} AgentProbeResult
 * @property {string} registryId
 * @property {'ready'|'needs_login'|'not_installed'|'error'} state
 * @property {boolean} installed
 * @property {boolean|null} loggedIn  无法判断时为 null
 * @property {string|null} version
 * @property {string|null} binPath
 * @property {{id:string, name:string, type:string}[]} authMethods  ACP initialize 返回的登录方式
 * @property {string|null} error
 *
 * @typedef {object} AgentEvent  driver.events 上的事件（EventEmitter 'event'）
 * @property {'text'|'thought'|'tool_call'|'tool_update'|'plan'|'usage'|'done'|'error'|'permission_request'} type
 * @property {string} sessionId
 * @property {object} data
 *
 * @typedef {object} AgentDriver
 * @property {import('node:events').EventEmitter} events  事件名固定 'event'，载荷 AgentEvent；另有 'exit'、'auth_required'
 * @property {() => Promise<AgentProbeResult>} probe
 * @property {(opts?:{methodId?:string, signal?:AbortSignal, onInteraction?:(i:{url?:string, code?:string, message?:string})=>void}) => Promise<void>} login
 * @property {(member:import('../daemon/member-schema.js').Member, opts:{env:Record<string,string>}) => Promise<void>} start
 * @property {() => Promise<void>} stop
 * @property {(req:{sessionKey:string, text:string, cwd?:string, resume?:boolean}) => Promise<{stopReason:string}>} prompt
 * @property {(sessionKey:string) => Promise<void>} cancel
 * @property {(permissionRequestId:string, optionId:string|null) => void} answerPermission  null 表示拒绝/取消
 */
export {}
