/**
 * GitHub 身份配置：一键创建 App / 已有 App 或令牌 / 暂不配置。
 * 向导第四步与账号页的「更换 GitHub 身份」共用。
 * 选择有效时把可直接放进 Bot 的 github 字段的对象交给调用方；
 * 尚未完成（例如创建 App 的中途）时给出 null。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { watchFlow, isFinal } from '../core/flow.js'
import { Spinner } from '../ui/blocks.js'

const OFF = { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }

export function GithubSetup({ defaultName = '', quiet = false, onChange }) {
  const [choice, setChoice] = useState('none')
  const [tab, setTab] = useState('pat')
  const [appName, setAppName] = useState(defaultName)
  const [owner, setOwner] = useState('user')
  const [org, setOrg] = useState('')
  const [form, setForm] = useState({ token: '', appId: '', privateKey: '', installationId: '' })
  const [flow, setFlow] = useState(null)
  const [verified, setVerified] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const watch = useRef(null)

  const stopFlow = (cancel = false) => {
    const f = watch.current?.flow()
    watch.current?.stop()
    watch.current = null
    if (cancel && f && !isFinal(f)) api.cancelFlow(f.id).catch(() => {})
  }

  const emit = (payload) => onChange?.(payload)

  useEffect(() => {
    // 更换身份的对话框带 quiet：打开时不先报告「暂不配置」，避免一点保存就清掉现有身份
    if (!quiet) emit(OFF)
    return () => stopFlow(true)
  }, [])

  const choose = (next) => {
    if (next === choice) return
    stopFlow(true)
    setChoice(next)
    setFlow(null)
    setVerified(null)
    setError(null)
    emit(next === 'none' ? OFF : null)
  }

  const createApp = async (e) => {
    e.preventDefault()
    if (!appName.trim()) {
      setError({ message: t.github.appName })
      return
    }
    setBusy(true)
    setError(null)
    try {
      const f = await api.createGithubAppFlow({
        appName: appName.trim(),
        owner: owner === 'org' ? { type: 'org', login: org.trim() } : { type: 'user' },
      })
      stopFlow()
      setFlow(f)
      watch.current = watchFlow(f, (next) => {
        setFlow(next)
        if (next.state === 'done') emit({ ...OFF, ...next.result.github })
      })
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const verifyExisting = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setVerified(null)
    emit(null)
    try {
      const body =
        tab === 'pat'
          ? { mode: 'pat', token: form.token.trim() }
          : { mode: 'app', appId: form.appId.trim(), privateKey: form.privateKey, installationId: form.installationId.trim() || undefined }
      const r = await api.verifyGithub(body)
      // 明文提交后立即清除，之后只保留引用
      setForm((v) => ({ ...v, token: '', privateKey: '' }))
      if (!r.ok) {
        setError(r.error || { message: t.github.invalid })
        return
      }
      let payload
      if (tab === 'pat') payload = { ...OFF, mode: 'pat', pat: { tokenRef: r.stagedRefs.token, login: r.login || null } }
      else {
        const picked = r.installationId ?? r.installations?.[0]?.id
        const inst = form.installationId.trim() || (picked != null ? String(picked) : '')
        // 防御性兜底：服务端已在没有安装时拒绝校验，避免把 null 安装 ID 存成一份坏配置
        if (!inst) {
          setError({ code: 'github_not_installed', message: t.github.installFirst })
          return
        }
        payload = {
          ...OFF,
          mode: 'app',
          gitName: r.gitName || null,
          gitEmail: r.gitEmail || null,
          app: {
            appId: form.appId.trim(),
            slug: r.appSlug || null,
            botLogin: r.botLogin || null,
            installationId: inst,
            privateKeyRef: r.stagedRefs.privateKey,
            clientSecretRef: null,
            webhookSecretRef: null,
          },
        }
      }
      setVerified({ login: r.login || r.botLogin })
      emit(payload)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const appFlow = (f) => {
    const d = f.data || {}
    if (f.state === 'failed') {
      return html`<div class="banner banner-error" role="alert">
        <span class="grow">${f.error?.message || t.github.failed}</span><button class="btn btn-sm" onClick=${createApp}>${t.common.retry}</button>
      </div>`
    }
    if (f.state === 'done') {
      const repos = f.result?.repositories || []
      return html`<div class="stack" data-testid="github-ready">
        <div class="result-card">
          <span aria-hidden="true">✓</span>
          <div class="grow">
            <div class="t">${t.github.done}</div>
            <div>${f.result.github.app.botLogin}</div>
          </div>
        </div>
        <div class="stack-sm">
          <span class="label">${t.github.repos}</span>
          ${repos.length
            ? html`<div class="chips">
                ${repos.map((r) => html`<span class="chip" key=${r.fullName}>${r.fullName}</span>`)}
              </div>`
            : html`<div class="banner banner-warn">${t.github.reposEmpty}</div>`}
        </div>
      </div>`
    }
    if (f.state === 'awaiting_user' && f.step === 'open_manifest') {
      return html`<div class="stack" data-testid="github-manifest">
        <p>${t.github.openManifestText}</p>
        <div><a class="btn btn-primary" href=${d.openUrl} target="_blank" rel="noopener noreferrer">${t.github.openManifest}</a></div>
      </div>`
    }
    if (f.state === 'awaiting_user' && f.step === 'install') {
      return html`<div class="stack" data-testid="github-install">
        <p>${t.github.installText}</p>
        <div class="row row-wrap">
          <a class="btn btn-primary" href=${d.installUrl} target="_blank" rel="noopener noreferrer">${t.github.installOpen}</a>
          <button class="btn" onClick=${() => watch.current?.recheck()}>${t.github.recheck}</button>
        </div>
      </div>`
    }
    return html`<div class="progress-line" role="status"><${Spinner} /><span>${t.github.verifying}</span></div>`
  }

  const opt = (id, title, desc) =>
    html`<button type="button" class="option-card" key=${id} onClick=${() => choose(id)} aria-pressed=${String(choice === id)}>
      <div>
        <div class="t">${title}</div>
        ${desc ? html`<div class="d">${desc}</div>` : null}
      </div>
    </button>`

  return html`<div class="stack">
    <div class="option-cards">
      ${opt('app', t.github.optionApp, t.github.optionAppHint)} ${opt('existing', t.github.optionExisting)}
      ${opt('none', t.github.optionNone)}
    </div>
    ${error ? html`<div class="banner banner-error" role="alert">${error.message}</div>` : null}
    ${choice === 'app'
      ? flow
        ? appFlow(flow)
        : html`<form class="stack-sm" onSubmit=${createApp}>
            <div class="field">
              <label for="gh-name">${t.github.appName}</label>
              <input id="gh-name" class="input" value=${appName} onInput=${(e) => setAppName(e.target.value)} autocomplete="off" />
            </div>
            <div class="field">
              <span class="label">${t.github.appOwner}</span>
              <span class="seg"
                ><button type="button" onClick=${() => setOwner('user')} aria-pressed=${String(owner === 'user')}>${t.github.ownerUser}</button
                ><button type="button" onClick=${() => setOwner('org')} aria-pressed=${String(owner === 'org')}>${t.github.ownerOrg}</button></span
              >
            </div>
            ${owner === 'org'
              ? html`<div class="field">
                  <label for="gh-org">${t.github.orgLogin}</label>
                  <input id="gh-org" class="input" value=${org} onInput=${(e) => setOrg(e.target.value)} autocomplete="off" />
                </div>`
              : null}
            <div><button class="btn btn-primary" type="submit" disabled=${busy}>${t.github.create}</button></div>
          </form>`
      : null}
    ${choice === 'existing'
      ? html`<form class="stack-sm" onSubmit=${verifyExisting}>
          <span class="seg"
            ><button
              type="button"
              onClick=${() => {
                setTab('pat')
                setVerified(null)
                setError(null)
                emit(null)
              }}
              aria-pressed=${String(tab === 'pat')}
              >${t.github.tabPat}</button
            ><button
              type="button"
              onClick=${() => {
                setTab('app')
                setVerified(null)
                setError(null)
                emit(null)
              }}
              aria-pressed=${String(tab === 'app')}
              >${t.github.tabApp}</button
            ></span
          >
          ${tab === 'pat'
            ? html`<div class="field">
                <label for="gh-token">${t.github.token}</label>
                <input
                  id="gh-token"
                  class="input"
                  type="password"
                  value=${form.token}
                  onInput=${(e) => setForm((v) => ({ ...v, token: e.target.value }))}
                  autocomplete="off"
                />
              </div>`
            : html`<div class="field">
                  <label for="gh-appid">${t.github.appId}</label>
                  <input id="gh-appid" class="input" value=${form.appId} onInput=${(e) => setForm((v) => ({ ...v, appId: e.target.value }))} autocomplete="off" />
                </div>
                <div class="field">
                  <label for="gh-key">${t.github.privateKey}</label>
                  <textarea
                    id="gh-key"
                    class="input"
                    rows="4"
                    value=${form.privateKey}
                    onInput=${(e) => setForm((v) => ({ ...v, privateKey: e.target.value }))}
                    spellcheck="false"
                  ></textarea>
                </div>
                <div class="field">
                  <label for="gh-inst">${t.github.installationId}</label>
                  <input
                    id="gh-inst"
                    class="input"
                    value=${form.installationId}
                    onInput=${(e) => setForm((v) => ({ ...v, installationId: e.target.value }))}
                    autocomplete="off"
                  />
                </div>`}
          <div class="row">
            <button class="btn" type="submit" disabled=${busy}>${busy ? html`<${Spinner} />` : null}${t.github.verify}</button>
            ${verified
              ? html`<span class="pill pill-running" data-testid="github-verified"
                  ><i class="dot"></i>${t.github.verified}${verified.login ? ` · ${verified.login}` : ''}</span
                >`
              : null}
          </div>
        </form>`
      : null}
  </div>`
}
