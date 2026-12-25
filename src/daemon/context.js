/**
 * DaemonContext：守护进程传给每个模块与路由处理函数的唯一依赖入口。
 * 只放类型，不含运行时代码。
 *
 * @typedef {object} RouteRequest
 * @property {Record<string,string>} params 路径参数
 * @property {URLSearchParams} query
 * @property {any} body 已解析的 JSON；无请求体时为 undefined
 * @property {import('node:http').IncomingMessage} raw
 * @property {{origin:string}} server  如 'http://127.0.0.1:18733'
 *
 * 处理函数返回：普通对象（200 JSON）、reply()/redirect()/html()、或 RawResponse。抛 ApiError 得到对应错误响应。
 * @typedef {(req:RouteRequest, ctx:DaemonContext) => Promise<any>|any} RouteHandler
 *
 * @typedef {object} ModuleBase
 * @property {Record<string, RouteHandler>} routes 键为 `METHOD /path/:param`，与 src/daemon/routes.js 一致
 * @property {() => Promise<void>} start 守护进程启动后调用
 * @property {() => Promise<void>} stop 守护进程退出前调用
 *
 * @typedef {ModuleBase & {
 *   createDriver(member:import('./member-schema.js').Member): Promise<import('../agent/driver.js').AgentDriver>|import('../agent/driver.js').AgentDriver,
 *   createBridge(o:{member:import('./member-schema.js').Member, driver:import('../agent/driver.js').AgentDriver, transport:object}): Promise<{handlers:import('../feishu-hub/hub.js').HubHandlers, stop():Promise<void>}>|{handlers:import('../feishu-hub/hub.js').HubHandlers, stop():Promise<void>},
 *   catalog(): Promise<object[]>
 * }} AgentModule
 * @typedef {ModuleBase & {identity: import('../identity/identity-env.js').IdentityEnv}} IdentityModule
 * @typedef {ModuleBase & {hub: import('../feishu-hub/hub.js').FeishuHub}} FeishuHubModule
 *
 * @typedef {object} DaemonContext
 * @property {string} version
 * @property {number} startedAt
 * @property {() => number} port 实际监听端口
 * @property {() => string} origin 如 'http://127.0.0.1:18733'
 * @property {string} cliPath bin/chorus.js 的绝对路径（自启注册用）
 * @property {ReturnType<typeof import('../layout.js').createLayout>} layout
 * @property {import('../platform/index.js').Platform} platform
 * @property {import('./settings.js').SettingsStore} settings
 * @property {import('./events.js').EventBus} events
 * @property {import('./flows.js').FlowManager} flows
 * @property {import('./auth.js').AuthManager} auth
 * @property {import('./members.js').MemberRegistry} members
 * @property {import('./environments.js').EnvironmentStore} environments
 * @property {import('./profiles.js').ProfileStore} profiles
 * @property {import('./supervisor.js').MemberSupervisor} supervisor
 * @property {ReturnType<typeof import('./logger.js').createLogger>} logger
 * @property {{agent:AgentModule, identity:IdentityModule, feishuHub:FeishuHubModule, delegation:object}} modules
 */
export {}
