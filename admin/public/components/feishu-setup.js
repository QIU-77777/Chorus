/**
 * 飞书身份配置：扫码创建机器人（主路径）+ 已有应用（折叠入口）。
 * 向导连接步骤与「更换飞书应用」共用。完成时把 flow.result 交给调用方。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { watchFlow, isFinal } from '../core/flow.js'
import { Qr, Spinner } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { toast } from '../ui/toast.js'
import { clockTime, copyText } from '../core/util.js'

const RUNNING_TEXT = { cli: 'preparing', credentials: 'verifying', permissions: 'configuring', verify: 'verifying' }

export function FeishuSetup({ value = null, compact = false, autoStart = true, onResult }) {
  const [flow, setFlow] = useState(null)
  const [domain, setDomain] = useState('feishu')
  const [error, setError] = useState(null)
  const [existing, setExisting] = useState({ appId: '', appSecret: '' })
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(value)
  const [rechecking, setRechecking] = useState(false)
  const [existingOpen, setExistingOpen] = useState(false)
  const watch = useRef(null)

  const stopFlow = (cancel = false) => {
    const f = watch.current?.flow()
    watch.current?.stop()
    watch.current = null
    if (cancel && f && !isFinal(f)) api.cancelFlow(f.id).catch(() => {})
  }

  const track = (flow) => {
    stopFlow()
    setFlow(flow)
    setError(null)
    watch.current = watchFlow(flow, (f) => {
      setFlow(f)
      if (f.state === 'done') {
        setResult(f.result)
        onResult?.(f.result)
      }
    })
  }

  const startScan = async (dom = domain) => {
    stopFlow(true)
    setFlow(null)
    setError(null)
    setBusy(true)
    setResult(null)
    try {
      track(await api.createFeishuSetupFlow({ domain: dom }))
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!value && autoStart) startScan()
    return () => stopFlow(true)
  }, [])

  const submitExisting = async (e) => {
    e.preventDefault()
    if (!existing.appId.trim() || !existing.appSecret.trim()) {
      setError({ message: t.feishu.existingHint })
      return
    }
    stopFlow(true)
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const next = await api.verifyFeishuApp({ appId: existing.appId.trim(), appSecret: existing.appSecret.trim(), domain })
      // 明文只在这一次请求里出现，之后不再保留
      setExisting((v) => ({ ...v, appSecret: '' }))
      track(next)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const switchDomain = (v) => {
    if (v === domain) return
    setDomain(v)
    if (!flow || flow.kind === 'feishu.setup') startScan(v)
  }

  const copyPerm = async () => {
    let text = flow?.data?.copyText
    if (!text) {
      try {
        text = (await api.feishuRequirements()).copyText
      } catch {
        // 拿不到清单就不提示，保持页面安静
      }
    }
    if (text && (await copyText(text))) toast(t.common.copied)
  }

  const recheck = async () => {
    setRechecking(true)
    await watch.current?.recheck()
    setRechecking(false)
  }

  const continueWithoutOptional = async () => {
    setRechecking(true)
    try {
      await api.flowInput(flow.id, { confirm: true })
    } catch (err) {
      setError(err)
    } finally {
      setRechecking(false)
    }
  }

  const progress = (f) => {
    const d = f.data || {}
    if (f.state === 'failed') {
      return html`<div class="banner banner-error" role="alert">
        <span class="grow">${f.error?.message || t.feishu.failed}</span>
        <button class="btn btn-sm" onClick=${startScan}>${t.feishu.restart}</button>
      </div>`
    }
    if (f.state === 'cancelled') {
      return html`<div class="banner">
        <span class="grow">${t.feishu.failed}</span><button class="btn btn-sm" onClick=${startScan}>${t.feishu.restart}</button>
      </div>`
    }
    if (f.state === 'awaiting_user' && f.step === 'scan') {
      const link = d.verificationUrl
      return html`<div class="scan-box" data-testid="feishu-scan">
        <${Qr} text=${d.qrText || link} />
        <div class="scan-side">
          <h3>${t.feishu.scanTitle}</h3>
          ${d.userCode
            ? html`<div><span class="muted">${t.feishu.scanCode}</span><div class="big-code">${d.userCode}</div></div>`
            : null}
          ${link
            ? html`<div><a class="btn" href=${link} target="_blank" rel="noopener noreferrer">${t.feishu.scanOpen}</a></div>`
            : null}
          ${d.expiresAt ? html`<span class="muted">${t.feishu.scanExpires} ${clockTime(d.expiresAt)}</span>` : null}
        </div>
      </div>`
    }
    if (f.state === 'awaiting_user' && f.step === 'permissions') {
      return html`<div class="stack" data-testid="feishu-permissions">
        <div class="banner banner-warn">
          <span class="grow"><strong>${t.feishu.permTitle}</strong></span><${Hint} text=${t.feishu.permHint} />
        </div>
        <p class="muted">${t.feishu.permText}</p>
        ${d.optionalOnly ? html`<p class="muted">${t.feishu.permOptionalOnly}</p>` : null}
        ${(d.missingScopes || []).length
          ? html`<div class="stack-sm">
              <span class="label">${t.feishu.permScopes}</span>
              <div class="chips">
                ${d.missingScopes.map((s) => html`<span class="chip" key=${s}>${s}</span>`)}
              </div>
            </div>`
          : null}
        ${(d.missingOptionalDetails || []).length
          ? html`<div class="stack-sm">
              <span class="label">${t.feishu.permOptionalScopes}</span>
              ${d.missingOptionalDetails.map((x) => html`<div class="muted" key=${x.scope}><code>${x.scope}</code> · ${x.reason}</div>`)}
              <span class="muted">${t.feishu.permOptionalHint}</span>
            </div>`
          : null}
        ${(d.missingEvents || []).length
          ? html`<div class="stack-sm">
              <span class="label">${t.feishu.permEvents}</span>
              <div class="chips">
                ${d.missingEvents.map((s) => html`<span class="chip" key=${s}>${s}</span>`)}
              </div>
            </div>`
          : null}
        <div class="row row-wrap">
          <button class="btn" onClick=${copyPerm}>${t.feishu.permCopy}</button>
          ${d.consoleUrl
            ? html`<a class="btn" href=${d.consoleUrl} target="_blank" rel="noopener noreferrer">${t.feishu.permConsole}</a>`
            : null}
          <button class="btn btn-primary" onClick=${recheck} disabled=${rechecking}>${t.feishu.permRecheck}</button>
          ${d.optionalOnly ? html`<button class="btn" onClick=${continueWithoutOptional} disabled=${rechecking}>${t.feishu.permContinue}</button>` : null}
        </div>
      </div>`
    }
    if (f.state === 'done') return null
    return html`<div class="progress-line" role="status">
      <${Spinner} /><span>${t.feishu[RUNNING_TEXT[f.step] || 'preparing']}</span>
    </div>`
  }

  if (result) {
    return html`<div class="stack">
      <div class="result-card" data-testid="feishu-ready">
        <span aria-hidden="true">✓</span>
        <div class="grow">
          <div class="t">${t.feishu.ready}</div>
          <div>${result.botName || result.appId}</div>
        </div>
        <button class="btn btn-sm" onClick=${startScan}>${compact ? t.feishu.replace : t.feishu.restart}</button>
      </div>
      ${result.ownerOpenId ? null : html`<div class="banner banner-warn" data-testid="feishu-owner-hint">${t.feishu.existingOwnerHint}</div>`}
    </div>`
  }

  const showScan = !flow || flow.kind === 'feishu.setup'
  return html`<div class="stack">
    <div class="row">
      <span class="seg" role="group" aria-label=${t.feishu.domain}>
        <button type="button" aria-pressed=${String(domain === 'feishu')} onClick=${() => switchDomain('feishu')}>${t.feishu.domainFeishu}</button>
        <button type="button" aria-pressed=${String(domain === 'lark')} onClick=${() => switchDomain('lark')}>${t.feishu.domainLark}</button>
      </span>
    </div>
    ${error ? html`<div class="banner banner-error" role="alert">${error.message}</div>` : null}
    ${flow ? progress(flow) : busy ? html`<div class="progress-line"><${Spinner} /><span>${t.feishu.preparing}</span></div>` : null}
    ${!autoStart && !flow && !busy && !error ? html`<div><button class="btn" onClick=${() => startScan()} data-testid="feishu-start">${t.feishu.connect}</button></div>` : null}
    ${!flow && !busy && showScan && error ? html`<div><button class="btn" onClick=${startScan}>${t.feishu.restart}</button></div>` : null}
    <details
      class="fold"
      id="feishu-existing"
      open=${existingOpen}
      onToggle=${(e) => setExistingOpen(e.currentTarget.open)}
    >
      <summary>${t.feishu.existing}</summary>
      <form class="fold-body stack-sm" onSubmit=${submitExisting}>
        <p class="muted">${t.feishu.existingHint}</p>
        <div class="field">
          <label for="fx-appid">${t.feishu.existingAppId}</label>
          <input
            id="fx-appid"
            class="input"
            value=${existing.appId}
            onInput=${(e) => setExisting((v) => ({ ...v, appId: e.target.value }))}
            autocomplete="off"
            spellcheck="false"
            placeholder="cli_xxxxxxxx"
          />
        </div>
        <div class="field">
          <label for="fx-secret">${t.feishu.existingSecret}</label>
          <input
            id="fx-secret"
            class="input"
            type="password"
            value=${existing.appSecret}
            onInput=${(e) => setExisting((v) => ({ ...v, appSecret: e.target.value }))}
            autocomplete="off"
          />
        </div>
        <div><button class="btn" type="submit" disabled=${busy}>${t.feishu.existingSubmit}</button></div>
      </form>
    </details>
  </div>`
}
