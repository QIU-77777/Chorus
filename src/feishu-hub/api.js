/**
 * 成员建立之前（向导阶段）调用飞书开放平台的最小 REST 客户端。
 * 用 fetch 而不是 SDK：向导里的凭证是一次性的，不需要 SDK 的令牌缓存；
 * 基础地址可注入，离线测试指向本地 mock 服务。
 */
import { SCOPES, EVENTS, openBase, accountsBase } from './requirements.js'

export class FeishuApiError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'FeishuApiError'
    this.code = code
    Object.assign(this, extra)
  }
}

/**
 * @typedef {object} FeishuApiOptions
 * @property {typeof fetch} [fetch]
 * @property {(domain:string)=>string} [openBase]
 * @property {(domain:string)=>string} [accountsBase]
 * @property {number} [timeoutMs]
 */

async function request(fetchFn, url, { method = 'GET', headers = {}, body, timeoutMs = 15_000, signal } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs)
  const onAbort = () => ctrl.abort(signal.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetchFn(url, { method, headers, body, signal: ctrl.signal })
    let json = null
    try {
      json = await res.json()
    } catch {
      json = null
    }
    return { status: res.status, json }
  } catch (err) {
    if (signal?.aborted) throw signal.reason || err
    throw new FeishuApiError('network_error', `连接飞书失败：${ctrl.signal.aborted ? '请求超时' : err.message}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** @param {FeishuApiOptions} [opts] */
export function createFeishuApi(opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch
  const open = opts.openBase || openBase
  const accounts = opts.accountsBase || accountsBase
  const timeoutMs = opts.timeoutMs || 15_000

  const api = {
    /** 取租户令牌；凭证错误抛 invalid_credentials */
    async tenantToken({ appId, appSecret, domain }, { signal } = {}) {
      const { json } = await request(fetchFn, `${open(domain)}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        timeoutMs,
        signal,
      })
      if (!json) throw new FeishuApiError('feishu_bad_response', '飞书返回了无法识别的内容')
      if (json.code !== 0 || !json.tenant_access_token) {
        // 10003 参数无效（appId 格式错）、10014 appSecret 错误、99991663 应用不存在
        throw new FeishuApiError('invalid_credentials', 'appId 或 appSecret 不正确，请到开放平台「凭证与基础信息」页重新复制', { feishuCode: json.code })
      }
      return json.tenant_access_token
    },

    /** 机器人自身信息；应用没开机器人能力时抛 bot_disabled */
    async botInfo({ token, domain }, { signal } = {}) {
      const { json } = await request(fetchFn, `${open(domain)}/open-apis/bot/v3/info`, {
        headers: { Authorization: `Bearer ${token}` },
        timeoutMs,
        signal,
      })
      const bot = json?.bot || json?.data?.bot
      if (json?.code !== 0 || !bot?.open_id) {
        throw new FeishuApiError('bot_disabled', '这个应用还没有启用「机器人」能力，请到开放平台「应用能力」里添加机器人', { feishuCode: json?.code })
      }
      return { openId: bot.open_id, name: bot.app_name || '', avatar: bot.avatar_url || null }
    },

    /**
     * 应用已开通的租户权限。接口本身失败（无法判断）返回 {indeterminate:true}，
     * 与「确实没开通」区分开：前者让用户手动确认，后者列出缺失项。
     */
    async grantedScopes({ token, domain }, { signal } = {}) {
      let res
      try {
        res = await request(fetchFn, `${open(domain)}/open-apis/application/v6/scopes`, {
          headers: { Authorization: `Bearer ${token}` },
          timeoutMs,
          signal,
        })
      } catch (err) {
        if (err?.code === 'network_error') return { indeterminate: true, granted: new Set() }
        throw err
      }
      const list = res.json?.data?.scopes
      if (res.json?.code !== 0 || !Array.isArray(list)) return { indeterminate: true, granted: new Set() }
      const granted = new Set(list.filter((s) => s.grant_status === 1 && (s.scope_type || 'tenant') === 'tenant').map((s) => s.scope_name))
      return { indeterminate: false, granted }
    },

    /**
     * 长连接订阅方式是否已启用：与 SDK 建立长连接时第一步相同，向 /callback/ws/endpoint
     * 要连接地址。没启用长连接订阅时飞书在这里返回非 0。具体订阅了哪些事件接口查不到，
     * 由清单与用户确认兜底。
     */
    async wsEndpointReady({ appId, appSecret, domain }, { signal } = {}) {
      try {
        const { json } = await request(fetchFn, `${open(domain)}/callback/ws/endpoint`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', locale: 'zh' },
          body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
          timeoutMs,
          signal,
        })
        return { ok: json?.code === 0, code: json?.code ?? null }
      } catch (err) {
        if (err?.code === 'network_error') return { ok: false, code: null, network: true }
        throw err
      }
    },

    /**
     * 综合检测。required 的权限缺失、长连接未启用都计入缺失。
     * @returns {Promise<{ok:boolean, indeterminate:boolean, missingScopes:string[], missingOptionalScopes:string[], missingEvents:string[]}>}
     */
    async checkRequirements({ appId, appSecret, domain }, { signal } = {}) {
      const token = await api.tenantToken({ appId, appSecret, domain }, { signal })
      const [scopes, ws] = await Promise.all([
        api.grantedScopes({ token, domain }, { signal }),
        api.wsEndpointReady({ appId, appSecret, domain }, { signal }),
      ])
      const missingScopes = scopes.indeterminate ? SCOPES.filter((s) => s.required).map((s) => s.scope) : SCOPES.filter((s) => s.required && !scopes.granted.has(s.scope)).map((s) => s.scope)
      const missingOptionalScopes = scopes.indeterminate ? [] : SCOPES.filter((s) => !s.required && !scopes.granted.has(s.scope)).map((s) => s.scope)
      const missingEvents = ws.ok ? [] : EVENTS.map((e) => e.event)
      return {
        ok: !scopes.indeterminate && missingScopes.length === 0 && missingEvents.length === 0,
        indeterminate: scopes.indeterminate,
        missingScopes,
        missingOptionalScopes,
        missingEvents,
      }
    },

    /** 设备注册（扫码创建应用）。见 registration.js */
    async registration(domain, form, { signal } = {}) {
      return request(fetchFn, `${accounts(domain)}/oauth/v1/app/registration`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
        timeoutMs,
        signal,
      })
    },
  }
  return api
}
