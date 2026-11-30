/**
 * 密钥操作：对 Platform.secrets 的薄封装，加上向导暂存与过户。
 * 明文只存在于调用的参数与返回值里，不写日志、不落盘（落盘由 Platform 的 Keychain / DPAPI 完成）。
 */
import { isInternalScope, makeSecretRef, parseSecretRef } from '../platform/common.js'
import { ApiError } from '../daemon/api-error.js'

/**
 * @param {{platform:{secrets:import('../platform/index.js').Platform['secrets']}, flows?:{stage(key:string, value:string):Promise<{ref:string, expiresAt:number}>}}} deps
 */
export function createSecretsApi({ platform, flows }) {
  const store = platform.secrets
  return {
    get: (ref) => store.get(ref),
    set: (ref, value) => store.set(ref, value),
    delete: (ref) => store.delete(ref),
    has: (ref) => store.has(ref),
    /** 暂存一个手填密钥到向导作用域，返回引用；30 分钟内未过户则被清扫 */
    async stage(key, value) {
      if (!flows) throw new Error('暂存密钥需要 FlowManager')
      return flows.stage(key, value)
    },
    /**
     * 把向导暂存的密钥过户到成员作用域：先写入目标，再删除暂存。
     * @param {string} stagedRef `_flow-` 作用域的引用
     * @param {string} memberId
     * @param {string} [key] 目标 key，缺省沿用暂存 key
     * @returns {Promise<string>} 成员作用域的新引用
     */
    async transfer(stagedRef, memberId, key) {
      const src = parseSecretRef(stagedRef)
      if (!isInternalScope(src.scope) || !src.scope.startsWith('_flow-')) throw new ApiError(400, 'invalid_request', '只能过户向导暂存的密钥')
      const value = await store.get(stagedRef)
      if (value == null) throw new ApiError(400, 'secret_ref_expired', '向导暂存的密钥已失效，请重新验证')
      const dest = makeSecretRef(memberId, key || src.key)
      await store.set(dest, value)
      await store.delete(stagedRef)
      return dest
    },
  }
}
