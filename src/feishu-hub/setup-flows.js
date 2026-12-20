/**
 * 飞书向导的 flow 状态机（kind：feishu.setup / feishu.verify / feishu.permissions / feishu.cli）。
 * 步骤与数据字段见 docs/product/contract.md §5.8。
 *
 * 共用的后半段：权限与事件检测（缺失则等用户配置，后台每 5 秒检测，也可 recheck）
 * → 机器人能力检测 → 结果。区别只在前半段如何拿到 appId 与 appSecret。
 */
import { ApiError } from '../daemon/api-error.js'
import { parseSecretRef, isInternalScope } from '../platform/common.js'
import { createFeishuApi } from './api.js'
import { beginRegistration, pollRegistration } from './registration.js'
import { buildCopyText, consoleUrls, normDomain, registrationAddons, SCOPES } from './requirements.js'
import { createLarkCli } from './lark-cli.js'

const sleepWake = (ms, signal, wake) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const done = () => {
      clearTimeout(t)
      signal.removeEventListener('abort', onAbort)
      wake.fn = null
      resolve()
    }
    const t = setTimeout(done, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    wake.fn = done
  })

/**
 * @param {import('../daemon/context.js').DaemonContext} ctx
 * @param {{api?:ReturnType<typeof createFeishuApi>, fetch?:typeof fetch, exec?:Function, permissionPollMs?:number, registrationMinIntervalMs?:number}} [deps]
 */
export function createSetupFlows(ctx, deps = {}) {
  const api = deps.api || createFeishuApi({ fetch: deps.fetch, openBase: deps.openBase, accountsBase: deps.accountsBase })
  const larkCli = createLarkCli(ctx, deps)
  const pollMs = deps.permissionPollMs ?? 5000

  /** 一轮检测的展示数据 */
  function permissionData(r, creds) {
    const urls = consoleUrls(creds.appId, creds.domain)
    const optional = r.missingOptionalScopes || []
    // 接口查不到已开通权限时，清单列全部必需项让用户对照开放平台页面确认
    const scopesToList = r.indeterminate ? SCOPES.filter((s) => s.required).map((s) => s.scope) : [...r.missingScopes, ...optional]
    return {
      missingScopes: r.missingScopes,
      missingOptionalScopes: optional,
      // 可选权限附上用途：只显示 scope 名用户不知道开了有什么用
      missingOptionalDetails: SCOPES.filter((s) => !s.required && optional.includes(s.scope)).map((s) => ({ scope: s.scope, reason: s.reason })),
      missingEvents: r.missingEvents,
      indeterminate: r.indeterminate,
      copyText: buildCopyText({ scopes: scopesToList, events: r.missingEvents.length > 0 || r.indeterminate }),
      consoleUrl: urls.app,
      consoleUrls: urls,
    }
  }

  /**
   * 等权限与事件订阅全部就绪。已经就绪则立即返回，不出现 awaiting_user。
   * 通过 handle 同一个 flow 的 recheck / input 与后台轮询共用 check()。
   */
  function permissionsGate(h, creds) {
    const wake = { fn: null }
    const st = { passed: false, confirmed: false, inflight: null }
    const check = () => {
      if (st.inflight) return st.inflight
      st.inflight = (async () => {
        try {
          const r = await api.checkRequirements(creds, { signal: h.signal })
          const optionalMissing = (r.missingOptionalScopes || []).length > 0
          // 必需项齐全但可选项缺失：也停下来告诉用户缺什么，确认「仍然继续」后才放行
          if ((r.ok && (!optionalMissing || st.confirmed)) || (r.indeterminate && st.confirmed && r.missingEvents.length === 0)) {
            st.passed = true
            return r
          }
          h.update({ state: 'awaiting_user', step: 'permissions', data: { ...permissionData(r, creds), optionalOnly: r.ok, checkError: null } })
          return r
        } catch (err) {
          if (err?.code === 'invalid_credentials') throw err
          if (h.signal.aborted) throw h.signal.reason
          // 网络抖动不终止向导：记下原因，下一轮再试
          h.update({ state: 'awaiting_user', step: 'permissions', data: { checkError: err.message } })
          return null
        } finally {
          st.inflight = null
        }
      })()
      return st.inflight
    }
    return {
      check,
      st,
      async run() {
        h.update({ state: 'running', step: 'permissions' })
        await check()
        while (!st.passed) {
          await sleepWake(pollMs, h.signal, wake)
          await check()
        }
        // 权限就绪后清掉清单数据，前端不再显示缺失项
        h.update({ state: 'running', data: { missingScopes: [], missingOptionalScopes: [], missingOptionalDetails: [], optionalOnly: false, missingEvents: [], copyText: '', checkError: null } })
      },
      async recheck() {
        await check()
        wake.fn?.()
      },
      confirm() {
        st.confirmed = true
        wake.fn?.()
      },
    }
  }

  /** 机器人能力：没启用时等用户去开放平台开启，每 5 秒重试 */
  async function botGate(h, creds) {
    h.update({ state: 'running', step: 'verify' })
    for (;;) {
      const token = await api.tenantToken(creds, { signal: h.signal })
      try {
        return await api.botInfo({ token, domain: creds.domain }, { signal: h.signal })
      } catch (err) {
        if (err?.code !== 'bot_disabled') throw err
        h.update({ state: 'awaiting_user', step: 'verify', data: { botDisabled: true, message: err.message, consoleUrl: consoleUrls(creds.appId, creds.domain).bot } })
        await sleepWake(pollMs, h.signal, { fn: null })
      }
    }
  }

  /** 前半段之后的公共尾巴 */
  async function finish(h, creds, extras) {
    const gate = extras.gate
    await gate.run()
    const bot = await botGate(h, creds)
    h.update({ state: 'running', data: { botDisabled: false, message: null } })
    h.succeed({
      appId: creds.appId,
      domain: creds.domain,
      appSecretRef: creds.appSecretRef,
      botOpenId: bot.openId,
      botName: bot.name,
      ownerOpenId: creds.ownerOpenId ?? null,
    })
  }

  /** 创建 flow 并把 recheck / input 接到 permissionsGate 上 */
  function startWithGate({ kind, params, prepare }) {
    const ctl = { gate: null }
    return ctx.flows.start({
      kind,
      owner: 'T3',
      params,
      run: async (h) => {
        const creds = await prepare(h, ctl)
        await finish(h, creds, ctl)
      },
      onRecheck: async () => {
        if (ctl.gate) await ctl.gate.recheck()
      },
      onInput: async (_h, body) => {
        if (!ctl.gate) throw new ApiError(400, 'flow_no_input', '当前步骤不接受输入')
        if (body?.confirm !== true) throw new ApiError(400, 'invalid_request', '请提交 {confirm:true}')
        ctl.gate.confirm()
        await ctl.gate.recheck()
      },
    })
  }

  return {
    larkCli,

    /** 扫码创建机器人 */
    startSetup({ domain } = {}) {
      const dom = normDomain(domain)
      return startWithGate({
        kind: 'feishu.setup',
        params: { domain: dom },
        prepare: async (h, ctl) => {
          h.update({ state: 'running', step: 'scan' })
          const session = await beginRegistration(api, dom, { signal: h.signal, addons: registrationAddons() })
          h.update({
            state: 'awaiting_user',
            step: 'scan',
            data: {
              verificationUrl: session.verificationUrl,
              userCode: session.userCode,
              // 二维码内容就是验证链接，前端自行渲染
              qrText: session.verificationUrl,
              expiresAt: new Date(Date.now() + session.expiresInSec * 1000).toISOString(),
            },
          })
          const got = await pollRegistration(api, dom, session, { signal: h.signal, minIntervalMs: deps.registrationMinIntervalMs ?? 1000 })
          const appSecretRef = await h.storeSecret('feishu.appSecret', got.appSecret)
          const creds = { appId: got.appId, appSecret: got.appSecret, domain: got.domain, appSecretRef, ownerOpenId: got.ownerOpenId }
          // 扫码阶段的展示数据不再有用，置空避免前端继续显示过期的二维码
          h.update({ state: 'running', step: 'permissions', data: { verificationUrl: null, userCode: null, qrText: null, expiresAt: null, appId: got.appId } })
          ctl.gate = permissionsGate(h, creds)
          return creds
        },
      })
    },

    /** 已有应用：校验凭证并回填机器人信息 */
    startExistingApp({ appId, appSecret, appSecretRef, domain }) {
      const dom = normDomain(domain)
      return startWithGate({
        kind: 'feishu.verify',
        // 明文只在 params 里（不进 Flow 视图），run 里立刻转存进暂存区
        params: { appId, appSecret, appSecretRef, domain: dom },
        prepare: async (h, ctl) => {
          h.update({ state: 'running', step: 'credentials' })
          let secret = h.params.appSecret
          let ref = h.params.appSecretRef
          if (secret) ref = await h.storeSecret('feishu.appSecret', secret)
          else {
            secret = await ctx.platform.secrets.get(ref)
            if (secret == null) throw Object.assign(new Error('暂存的 appSecret 已失效，请重新填写'), { code: 'secret_ref_expired' })
          }
          h.params.appSecret = undefined
          await api.tenantToken({ appId, appSecret: secret, domain: dom }, { signal: h.signal })
          const creds = { appId, appSecret: secret, domain: dom, appSecretRef: ref, ownerOpenId: null }
          ctl.gate = permissionsGate(h, creds)
          return creds
        },
      })
    },

    /** 权限检测：一次性，结果里给出缺失项与可复制的清单 */
    startPermissionCheck({ appId, appSecretRef, domain }) {
      return ctx.flows.start({
        kind: 'feishu.permissions',
        owner: 'T3',
        params: { appId, appSecretRef, domain: normDomain(domain) },
        run: async (h) => {
          h.update({ state: 'running', step: 'permissions' })
          const secret = await ctx.platform.secrets.get(h.params.appSecretRef)
          if (secret == null) throw Object.assign(new Error('找不到应用的 appSecret，请重新填写'), { code: 'secret_ref_expired' })
          const creds = { appId: h.params.appId, appSecret: secret, domain: h.params.domain }
          const r = await api.checkRequirements(creds, { signal: h.signal })
          const d = permissionData(r, creds)
          h.succeed({ ok: r.ok, missingScopes: r.missingScopes, missingEvents: r.missingEvents, missingOptionalScopes: r.missingOptionalScopes, indeterminate: r.indeterminate, copyText: d.copyText, consoleUrl: d.consoleUrl })
        },
      })
    },

    /** 检查并准备 lark-cli */
    startEnsureCli() {
      return ctx.flows.start({
        kind: 'feishu.cli',
        owner: 'T3',
        run: async (h) => {
          h.update({ state: 'running', step: 'check' })
          const res = await larkCli.ensure({ onStep: (step) => h.update({ step }), signal: h.signal })
          h.succeed(res)
        },
      })
    },

    /** 校验引用只能是向导暂存或成员自己的作用域；路由层用 */
    assertUsableRef(ref, memberId = null) {
      let p
      try {
        p = parseSecretRef(ref)
      } catch {
        throw new ApiError(400, 'invalid_request', 'appSecretRef 格式不正确', { field: 'appSecretRef' })
      }
      if (isInternalScope(p.scope) ? !p.scope.startsWith('_flow-') : p.scope !== memberId) {
        throw new ApiError(403, 'forbidden', '不能使用这个密钥引用', { field: 'appSecretRef' })
      }
    },
  }
}
