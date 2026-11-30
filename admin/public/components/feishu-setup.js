/**
 * 飞书身份配置：扫码创建机器人（主路径）+ 已有应用（折叠入口）。
 * 向导第一步与「更换飞书应用」共用。完成时派发 feishu-result 事件，detail 是 flow.result。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, clockTime, copyText } from '../core/util.js'
import { api } from '../core/api.js'
import { watchFlow, isFinal } from '../core/flow.js'
import { qr, spinner, hint, toast } from './ui.js'

const RUNNING_TEXT = { cli: 'preparing', credentials: 'verifying', permissions: 'configuring', verify: 'verifying' }

class OcbFeishuSetup extends OcbElement {
  mount() {
    this.state = { flow: null, domain: 'feishu', error: null, existing: { appId: '', appSecret: '' }, busy: false, result: this.value || null, rechecking: false }
    this.own(() => this.stopFlow(true))
    if (!this.state.result) this.startScan()
  }

  stopFlow(cancel = false) {
    const f = this.watch?.flow()
    this.watch?.stop()
    this.watch = null
    if (cancel && f && !isFinal(f)) api.cancelFlow(f.id).catch(() => {})
  }

  track(flow) {
    this.stopFlow()
    this.setState({ flow, error: null })
    this.watch = watchFlow(flow, (f) => {
      this.setState({ flow: f })
      if (f.state === 'done') {
        this.setState({ result: f.result })
        this.dispatchEvent(new CustomEvent('feishu-result', { detail: f.result, bubbles: true }))
      }
    })
  }

  async startScan() {
    this.stopFlow(true)
    this.setState({ flow: null, error: null, busy: true, result: null })
    try {
      this.track(await api.createFeishuSetupFlow({ domain: this.state.domain }))
    } catch (err) {
      this.setState({ error: err })
    } finally {
      this.setState({ busy: false })
    }
  }

  async submitExisting() {
    const { appId, appSecret } = this.state.existing
    if (!appId.trim() || !appSecret.trim()) {
      this.setState({ error: { message: t.feishu.existingHint } })
      return
    }
    this.stopFlow(true)
    this.setState({ busy: true, error: null, result: null })
    try {
      const flow = await api.verifyFeishuApp({ appId: appId.trim(), appSecret: appSecret.trim(), domain: this.state.domain })
      // 明文只在这一次请求里出现，之后不再保留
      this.state.existing.appSecret = ''
      this.track(flow)
    } catch (err) {
      this.setState({ error: err })
    } finally {
      this.setState({ busy: false })
    }
  }

  progress(flow) {
    const d = flow.data || {}
    if (flow.state === 'failed') {
      return html`<div class="banner banner-error" role="alert"><span class="grow">${flow.error?.message || t.feishu.failed}</span><button class="btn btn-sm" data-act="restart">${t.feishu.restart}</button></div>`
    }
    if (flow.state === 'cancelled') return html`<div class="banner"><span class="grow">${t.feishu.failed}</span><button class="btn btn-sm" data-act="restart">${t.feishu.restart}</button></div>`
    if (flow.state === 'awaiting_user' && flow.step === 'scan') {
      const link = d.verificationUrl
      return html`<div class="scan-box" data-testid="feishu-scan">
        ${qr(d.qrText || link)}
        <div class="scan-side">
          <h3>${t.feishu.scanTitle}</h3>
          ${d.userCode ? html`<div><span class="muted">${t.feishu.scanCode}</span><div class="big-code">${d.userCode}</div></div>` : ''}
          ${link ? html`<div><a class="btn" href="${link}" target="_blank" rel="noopener noreferrer">${t.feishu.scanOpen}</a></div>` : ''}
          ${d.expiresAt ? html`<span class="muted">${t.feishu.scanExpires} ${clockTime(d.expiresAt)}</span>` : ''}
        </div>
      </div>`
    }
    if (flow.state === 'awaiting_user' && flow.step === 'permissions') {
      return html`<div class="stack" data-testid="feishu-permissions">
        <div class="banner banner-warn"><span class="grow"><strong>${t.feishu.permTitle}</strong></span>${hint(t.feishu.permHint)}</div>
        <p class="muted">${t.feishu.permText}</p>
        ${(d.missingScopes || []).length ? html`<div class="stack-sm"><span class="label">${t.feishu.permScopes}</span><div class="chips">${d.missingScopes.map((s) => html`<span class="chip">${s}</span>`)}</div></div>` : ''}
        ${(d.missingEvents || []).length ? html`<div class="stack-sm"><span class="label">${t.feishu.permEvents}</span><div class="chips">${d.missingEvents.map((s) => html`<span class="chip">${s}</span>`)}</div></div>` : ''}
        <div class="row row-wrap">
          <button class="btn" data-act="copy-perm">${t.feishu.permCopy}</button>
          ${d.consoleUrl ? html`<a class="btn" href="${d.consoleUrl}" target="_blank" rel="noopener noreferrer">${t.feishu.permConsole}</a>` : ''}
          <button class="btn btn-primary" data-act="recheck" ${this.state.rechecking ? 'disabled' : ''}>${t.feishu.permRecheck}</button>
        </div>
      </div>`
    }
    if (flow.state === 'done') return ''
    return html`<div class="progress-line" role="status">${spinner()}<span>${t.feishu[RUNNING_TEXT[flow.step] || 'preparing']}</span></div>`
  }

  render() {
    const { flow, result, error, busy, domain, existing } = this.state
    if (result) {
      return html`<div class="stack">
        <div class="result-card" data-testid="feishu-ready"><span aria-hidden="true">✓</span><div class="grow"><div class="t">${t.feishu.ready}</div><div>${result.botName || result.appId}</div></div>
          <button class="btn btn-sm" data-act="restart">${this.hasAttribute('compact') ? t.feishu.replace : t.feishu.restart}</button></div>
      </div>`
    }
    const showScan = !flow || flow.kind === 'feishu.setup'
    return html`<div class="stack">
      <div class="row"><span class="seg" role="group" aria-label="${t.feishu.domain}">
        <button type="button" aria-pressed="${String(domain === 'feishu')}" data-act="domain" data-v="feishu">${t.feishu.domainFeishu}</button>
        <button type="button" aria-pressed="${String(domain === 'lark')}" data-act="domain" data-v="lark">${t.feishu.domainLark}</button></span></div>
      ${error ? html`<div class="banner banner-error" role="alert">${error.message}</div>` : ''}
      ${flow ? this.progress(flow) : busy ? html`<div class="progress-line">${spinner()}<span>${t.feishu.preparing}</span></div>` : ''}
      ${!flow && !busy && showScan && error ? html`<div><button class="btn" data-act="restart">${t.feishu.restart}</button></div>` : ''}
      <details class="fold" id="feishu-existing" ${this.existingOpen ? 'open' : ''}>
        <summary>${t.feishu.existing}</summary>
        <form class="fold-body stack-sm" data-submit="existing">
          <p class="muted">${t.feishu.existingHint}</p>
          <div class="field"><label for="fx-appid">${t.feishu.existingAppId}</label><input id="fx-appid" class="input" data-bind="existing.appId" value="${existing.appId}" autocomplete="off" spellcheck="false" placeholder="cli_xxxxxxxx"></div>
          <div class="field"><label for="fx-secret">${t.feishu.existingSecret}</label><input id="fx-secret" class="input" type="password" data-bind="existing.appSecret" value="${existing.appSecret}" autocomplete="off"></div>
          <div><button class="btn" type="submit" ${busy ? 'disabled' : ''}>${t.feishu.existingSubmit}</button></div>
        </form>
      </details>
    </div>`
  }

  afterRender() {
    const d = this.querySelector('#feishu-existing')
    d?.addEventListener('toggle', () => (this.existingOpen = d.open))
  }

  actions = {
    restart: () => this.startScan(),
    domain: (_e, el) => {
      if (this.state.domain === el.dataset.v) return
      this.state.domain = el.dataset.v
      if (!this.state.flow || this.state.flow.kind === 'feishu.setup') this.startScan()
      else this.update()
    },
    existing: () => this.submitExisting(),
    'copy-perm': async () => {
      let text = this.state.flow?.data?.copyText
      if (!text) {
        try {
          text = (await api.feishuRequirements()).copyText
        } catch {}
      }
      if (text && (await copyText(text))) toast(t.common.copied)
    },
    recheck: async () => {
      this.setState({ rechecking: true })
      await this.watch?.recheck()
      this.setState({ rechecking: false })
    },
  }
}
define('ocb-feishu-setup', OcbFeishuSetup)
