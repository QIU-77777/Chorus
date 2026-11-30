/**
 * IdentityEnv 接口（JSDoc 契约，T2 实现）。契约全文见 docs/product/contract.md §6.2。
 *
 * @typedef {object} IdentityEnv
 * @property {(member:import('../daemon/member-schema.js').Member) => Promise<{env:Record<string,string>, redactions:string[]}>} buildEnv
 *   返回子进程完整环境（不含守护进程自身环境里的凭证）；redactions 是需要从日志里抹掉的明文值。
 * @property {(member:import('../daemon/member-schema.js').Member) => Promise<{home:string, created:string[]}>} prepareSandbox
 *   幂等地建立 <OCB_HOME>/members/<id>/home 及白名单符号链接。
 * @property {(member:import('../daemon/member-schema.js').Member) => Promise<object>} describe
 *   供 GET /api/members/:id/identity：只含环境变量名、路径与状态，不含值。
 * @property {{get(ref:string):Promise<string|null>, set(ref:string, value:string):Promise<void>, delete(ref:string):Promise<boolean>}} secrets
 */
export {}
