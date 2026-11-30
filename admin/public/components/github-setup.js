/**
 * GitHub 身份配置：一键创建 App / 已有 App 或令牌 / 暂不配置。
 * 向导第三步与成员详情的「更换 GitHub 身份」共用。
 * 选择有效时派发 github-change 事件，detail 是可直接放入成员 github 字段的对象；
 * 尚未完成（例如创建 App 的中途）时 detail 为 null。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html } from '../core/util.js'
import { api } from '../core/api.js'
import { watchFlow, isFinal } from '../core/flow.js'
import { spinner } from './ui.js'

const OFF = { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }

class OcbGithubSetup extends OcbElement {
  mount() {
    this.state = {
      choice: 'none',
      tab: 'pat',
      appName: this.defaultName || '',
      owner: 'user',
      org: '',
      form: { token: '', appId: '', privateKey: '', installationId: '' },
      flow: null,
      verified: null,
      error: null,
      busy: false,
    }
    this.own(() => this.stopFlow(true))
    // 更换身份的对话框带 quiet：打开时不先报告「暂不配置」，避免一点保存就清掉现有身份
    if (!this.hasAttribute('quiet')) this.emit(OFF)
  }

  emit(payload) {
    this.dispatchEvent(new CustomEvent('github-change', { detail: payload, bubbles: true }))
  }

  stopFlow(cancel = false) {
    const f = this.watch?.flow()
    this.watch?.stop()
    this.watch = null
    if (cancel && f && !isFinal(f)) api.cancelFlow(f.id).catch(() => {})
  }

  choose(choice) {
    if (choice === this.state.choice) return
    this.stopFlow(true)
    this.setState({ choice, flow: null, verified: null, error: null })
    this.emit(choice === 'none' ? OFF : null)
  }

  async createApp() {
    const { appName, owner, org } = this.state
    if (!appName.trim()) return this.setState({ error: { message: t.github.appName } })
    this.setState({ busy: true, error: null })
    try {
      const flow = await api.createGithubAppFlow({ appName: appName.trim(), owner: owner === 'org' ? { type: 'org', login: org.trim() } : { type: 'user' } })
      this.stopFlow()
      this.setState({ flow })
      this.watch = watchFlow(flow, (f) => {
        this.setState({ flow: f })
        if (f.state === 'done') this.emit({ ...OFF, ...f.result.github })
      })
    } catch (err) {
      this.setState({ error: err })
    } finally {
      this.setState({ busy: false })
    }
  }

  async verifyExisting() {
    const { tab, form } = this.state
    this.setState({ busy: true, error: null, verified: null })
    this.emit(null)
    try {
      const body = tab === 'pat' ? { mode: 'pat', token: form.token.trim() } : { mode: 'app', appId: form.appId.trim(), privateKey: form.privateKey, installationId: form.installationId.trim() || undefined }
      const r = await api.verifyGithub(body)
      // 明文提交后立即清除，之后只保留引用
      form.token = ''
      form.privateKey = ''
      if (!r.ok) return this.setState({ error: r.error || { message: t.github.invalid } })
      let payload
      if (tab === 'pat') payload = { ...OFF, mode: 'pat', pat: { tokenRef: r.stagedRefs.token, login: r.login || null } }
      else {
        const inst = form.installationId.trim() || r.installations?.[0]?.id || null
        payload = { ...OFF, mode: 'app', app: { appId: form.appId.trim(), slug: null, botLogin: r.botLogin || null, installationId: inst, privateKeyRef: r.stagedRefs.privateKey, clientSecretRef: null, webhookSecretRef: null } }
      }
      this.setState({ verified: { login: r.login || r.botLogin } })
      this.emit(payload)
    } catch (err) {
      this.setState({ error: err })
    } finally {
      this.setState({ busy: false })
    }
  }

  appFlow(flow) {
    const d = flow.data || {}
    if (flow.state === 'failed') return html`<div class="banner banner-error" role="alert"><span class="grow">${flow.error?.message || t.github.failed}</span><button class="btn btn-sm" data-act="create">${t.common.retry}</button></div>`
    if (flow.state === 'done') {
      const repos = flow.result?.repositories || []
      return html`<div class="stack" data-testid="github-ready">
        <div class="result-card"><span aria-hidden="true">✓</span><div class="grow"><div class="t">${t.github.done}</div><div>${flow.result.github.app.botLogin}</div></div></div>
        <div class="stack-sm"><span class="label">${t.github.repos}</span>
          ${repos.length ? html`<div class="chips">${repos.map((r) => html`<span class="chip">${r.fullName}</span>`)}</div>` : html`<div class="banner banner-warn">${t.github.reposEmpty}</div>`}</div>
      </div>`
    }
    if (flow.state === 'awaiting_user' && flow.step === 'open_manifest') {
      return html`<div class="stack" data-testid="github-manifest"><p>${t.github.openManifestText}</p><div><a class="btn btn-primary" href="${d.openUrl}" target="_blank" rel="noopener noreferrer">${t.github.openManifest}</a></div></div>`
    }
    if (flow.state === 'awaiting_user' && flow.step === 'install') {
      return html`<div class="stack" data-testid="github-install"><p>${t.github.installText}</p>
        <div class="row row-wrap"><a class="btn btn-primary" href="${d.installUrl}" target="_blank" rel="noopener noreferrer">${t.github.installOpen}</a><button class="btn" data-act="recheck">${t.github.recheck}</button></div></div>`
    }
    return html`<div class="progress-line" role="status">${spinner()}<span>${t.github.verifying}</span></div>`
  }

  render() {
    const { choice, tab, appName, owner, org, form, flow, verified, error, busy } = this.state
    const opt = (id, title, desc) => html`<button type="button" class="option-card" data-act="choose" data-v="${id}" aria-pressed="${String(choice === id)}"><div><div class="t">${title}</div>${desc ? html`<div class="d">${desc}</div>` : ''}</div></button>`
    return html`<div class="stack">
      <div class="option-cards">
        ${opt('app', t.github.optionApp, t.github.optionAppHint)}
        ${opt('existing', t.github.optionExisting)}
        ${opt('none', t.github.optionNone)}
      </div>
      ${error ? html`<div class="banner banner-error" role="alert">${error.message}</div>` : ''}
      ${choice === 'app'
        ? flow
          ? this.appFlow(flow)
          : html`<form class="stack-sm" data-submit="create">
              <div class="field"><label for="gh-name">${t.github.appName}</label><input id="gh-name" class="input" data-bind="appName" value="${appName}" autocomplete="off"></div>
              <div class="field"><span class="label">${t.github.appOwner}</span><span class="seg"><button type="button" data-act="owner" data-v="user" aria-pressed="${String(owner === 'user')}">${t.github.ownerUser}</button><button type="button" data-act="owner" data-v="org" aria-pressed="${String(owner === 'org')}">${t.github.ownerOrg}</button></span></div>
              ${owner === 'org' ? html`<div class="field"><label for="gh-org">${t.github.orgLogin}</label><input id="gh-org" class="input" data-bind="org" value="${org}" autocomplete="off"></div>` : ''}
              <div><button class="btn btn-primary" type="submit" ${busy ? 'disabled' : ''}>${t.github.create}</button></div>
            </form>`
        : ''}
      ${choice === 'existing'
        ? html`<form class="stack-sm" data-submit="verify">
            <span class="seg"><button type="button" data-act="tab" data-v="pat" aria-pressed="${String(tab === 'pat')}">${t.github.tabPat}</button><button type="button" data-act="tab" data-v="app" aria-pressed="${String(tab === 'app')}">${t.github.tabApp}</button></span>
            ${tab === 'pat'
              ? html`<div class="field"><label for="gh-token">${t.github.token}</label><input id="gh-token" class="input" type="password" data-bind="form.token" value="${form.token}" autocomplete="off"></div>`
              : html`<div class="field"><label for="gh-appid">${t.github.appId}</label><input id="gh-appid" class="input" data-bind="form.appId" value="${form.appId}" autocomplete="off"></div>
                <div class="field"><label for="gh-key">${t.github.privateKey}</label><textarea id="gh-key" class="input" rows="4" data-bind="form.privateKey" spellcheck="false">${form.privateKey}</textarea></div>
                <div class="field"><label for="gh-inst">${t.github.installationId}</label><input id="gh-inst" class="input" data-bind="form.installationId" value="${form.installationId}" autocomplete="off"></div>`}
            <div class="row"><button class="btn" type="submit" ${busy ? 'disabled' : ''}>${busy ? spinner() : ''}${t.github.verify}</button>
              ${verified ? html`<span class="pill pill-running" data-testid="github-verified"><i class="dot"></i>${t.github.verified}${verified.login ? ` · ${verified.login}` : ''}</span>` : ''}</div>
          </form>`
        : ''}
    </div>`
  }

  actions = {
    choose: (_e, el) => this.choose(el.dataset.v),
    owner: (_e, el) => this.setState({ owner: el.dataset.v }),
    tab: (_e, el) => {
      this.setState({ tab: el.dataset.v, verified: null, error: null })
      this.emit(null)
    },
    create: () => this.createApp(),
    verify: () => this.verifyExisting(),
    recheck: () => this.watch?.recheck(),
  }
}
define('ocb-github-setup', OcbGithubSetup)
