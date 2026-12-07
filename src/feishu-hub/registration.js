/**
 * 扫码创建飞书机器人：飞书「应用注册」设备流程（lark-cli config init --new 底层用的同一个接口）。
 *
 * 为什么不直接起 lark-cli 子进程：lark-cli 拿到凭证后把 appSecret 加密存进自己的配置目录，
 * 外部取不出明文；而这里要把 appSecret 暂存进系统密钥库、写入成员沙盒。直接走接口能同时拿到
 * appId、appSecret 与创建者的 open_id（用作默认白名单），也不会往钥匙串或真实 lark-cli 配置里写任何东西。
 *
 * 协议（实测 begin；poll 的字段按 lark-cli 行为实现）：
 *   POST {accounts}/oauth/v1/app/registration  application/x-www-form-urlencoded
 *   action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id
 *     -> {device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval}
 *   action=poll&device_code=...
 *     -> 400 {error:'authorization_pending'|'slow_down'|'access_denied'|'expired_token'}
 *        200 {client_id, client_secret, user_info:{open_id, tenant_brand}}
 */
import { gzipSync } from 'node:zlib'
import { FeishuApiError } from './api.js'

/** 与飞书 Node SDK 一致：JSON → gzip → base64url，无填充。 */
function encodeAddons(addons) {
  return gzipSync(Buffer.from(JSON.stringify(addons), 'utf8'))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

export async function beginRegistration(api, domain, { signal, addons } = {}) {
  const { status, json } = await api.registration(
    domain,
    { action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret', request_user_info: 'open_id' },
    { signal },
  )
  if (status >= 400 || !json?.device_code) {
    throw new FeishuApiError('registration_unavailable', '飞书暂时无法发起扫码创建，请稍后重试，或改用「已有应用」手动填写', { status })
  }
  const verificationUrl = new URL(json.verification_uri_complete || `${json.verification_uri}?user_code=${encodeURIComponent(json.user_code || '')}`)
  if (addons) verificationUrl.searchParams.set('addons', encodeAddons(addons))
  return {
    deviceCode: json.device_code,
    userCode: json.user_code || null,
    verificationUrl: verificationUrl.toString(),
    expiresInSec: Number(json.expires_in) || 600,
    intervalSec: Number(json.interval) > 0 ? Number(json.interval) : 5,
  }
}

/**
 * 轮询直到用户在浏览器里完成创建。
 * @returns {Promise<{appId:string, appSecret:string, ownerOpenId:string|null, domain:'feishu'|'lark'}>}
 */
export async function pollRegistration(api, domain, session, { signal, minIntervalMs = 1000, now = Date.now } = {}) {
  const deadline = now() + session.expiresInSec * 1000
  let interval = Math.max(minIntervalMs, session.intervalSec * 1000)
  let curDomain = domain
  for (;;) {
    await sleep(interval, signal)
    if (now() > deadline) throw new FeishuApiError('registration_expired', '二维码已过期，请重新开始创建')
    const { status, json } = await api.registration(curDomain, { action: 'poll', device_code: session.deviceCode }, { signal })
    if (json?.client_id && json?.client_secret) {
      const brand = json.user_info?.tenant_brand
      return {
        appId: json.client_id,
        appSecret: json.client_secret,
        ownerOpenId: json.user_info?.open_id || null,
        domain: brand === 'lark' ? 'lark' : brand === 'feishu' ? 'feishu' : curDomain,
      }
    }
    const err = json?.error
    if (err === 'authorization_pending' || (!err && status >= 500)) continue
    if (err === 'slow_down') {
      interval += 5000
      continue
    }
    if (err === 'access_denied') throw new FeishuApiError('registration_denied', '你在浏览器里取消了创建')
    if (err === 'expired_token') throw new FeishuApiError('registration_expired', '二维码已过期，请重新开始创建')
    throw new FeishuApiError('registration_failed', `飞书返回了意外的结果：${err || status}`)
  }
}
