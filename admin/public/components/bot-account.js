/**
 * 账号（docs/product/bot-admin.md §6.7）：只放外部身份 —— 飞书应用与 GitHub。
 * 环境变量在「环境」页，分工在「档案」页。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { getMember } from '../core/store.js'
import { Avatar } from '../ui/blocks.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { FeishuSetup } from './feishu-setup.js'
import { GithubSetup } from './github-setup.js'

const accountSig = (id) => {
  const m = getMember(id)
  return JSON.stringify([m?.feishu, m?.github, m?.channels])
}

/** 「配置组件 + 保存按钮」的对话框：配置组件有可用结果后才能保存 */
function SetupDialog({ render, apply }) {
  const close = useDialogClose()
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await apply(detail)
      close(true)
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }
  return html`<div class="stack">
    ${render((v) => {
      setDetail(v)
      setError(null)
    })}
    ${error ? html`<div class="banner banner-error">${error}</div>` : null}
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" data-testid="setup-save" disabled=${detail == null || busy} onClick=${save}>${t.common.save}</button>
    </div>
  </div>`
}

export function AccountPanel({ memberId, onChanged }) {
  useStore(() => accountSig(memberId))
  const m = getMember(memberId)
  const [gh, setGh] = useState(null)
  const [inst, setInst] = useState(null)
  const mode = m?.github?.mode

  const savePatch = async (patch, okText) => {
    const r = await api.patchMember(memberId, patch)
    if (r?.restartRequired) onChanged?.({ restartRequired: true })
    if (okText) toast(okText, 'ok')
    return r
  }

  const loadGithub = async () => {
    const cur = getMember(memberId)
    if (!cur || !cur.github || cur.github.mode === 'off') {
      setGh(null)
      setInst(null)
      return
    }
    const [g, i] = await Promise.allSettled([api.memberGithub(memberId), api.memberGithubInstallations(memberId)])
    setGh(g.value || null)
    setInst(i.value?.installations || null)
  }

  useEffect(() => {
    loadGithub()
  }, [mode])

  if (!m) return null
  const f = m.feishu
  const feishuConnected = m.channels ? m.channels.feishu === true : !!f
  const g = m.github || { mode: 'off' }
  const repos = (inst || []).flatMap((i) => i.repositories || [])

  const replaceFeishu = async () => {
    await showDialog({
      title: t.feishu.replaceTitle,
      wide: true,
      content: html`<${SetupDialog}
        render=${(onChange) => html`<${FeishuSetup} compact onResult=${onChange} />`}
        apply=${(r) => savePatch({ feishu: { appId: r.appId, domain: r.domain || 'feishu', appSecretRef: r.appSecretRef, botOpenId: r.botOpenId || null, botName: r.botName || null } }, t.feishu.replaceDone)}
      />`,
    }).result
  }

  const replaceGithub = async () => {
    const ok = await showDialog({
      title: t.github.replace,
      wide: true,
      content: html`<${SetupDialog}
        render=${(onChange) => html`<${GithubSetup} quiet defaultName=${m?.name} onChange=${onChange} />`}
        apply=${(p) => savePatch({ github: p }, t.github.replaceDone)}
      />`,
    }).result
    if (ok) loadGithub()
  }

  return html`<div class="card">
    <div class="group-head">${t.account.credential}</div>
    <section class="section" data-testid="feishu-section">
      <div class="section-head">
        <h2>${t.account.feishu}</h2>
        <button class="btn btn-sm" onClick=${replaceFeishu} data-testid="replace-feishu">${feishuConnected ? t.feishu.replace : t.connection.connectFeishu}</button>
      </div>
      ${feishuConnected
        ? html`<dl class="kv">
            <dt>${t.feishu.botName}</dt>
            <dd class="row"><${Avatar} name=${f.botName || m.name} size=${24} />${f.botName || '—'}</dd>
            <dt>${t.feishu.appId}</dt>
            <dd class="mono">${f.appId}</dd>
            <dt>${t.feishu.domain}</dt>
            <dd>${f.domain === 'lark' ? t.feishu.domainLark : t.feishu.domainFeishu}</dd>
            <dt>${t.feishu.secret}</dt>
            <dd>${t.feishu.secretStored}</dd>
          </dl>`
        : html`<div class="stack-sm" data-testid="feishu-connection-off">
            <strong>${t.connection.feishuOff}</strong>
            <span class="muted">${t.connection.feishuOffText}</span>
          </div>`}
    </section>
    <section class="section" data-testid="github-section">
      <div class="section-head">
        <h2>${t.account.github}</h2>
        <button class="btn btn-sm" onClick=${replaceGithub} data-testid="replace-github">${t.github.replace}</button>
      </div>
      ${g.mode === 'off'
        ? html`<div class="muted">${t.github.off}</div>`
        : html`<dl class="kv">
            <dt>${t.github.title}</dt>
            <dd>${g.mode === 'app' ? t.github.modeApp : t.github.modePat}</dd>
            <dt>${t.github.login}</dt>
            <dd>${gh?.botLogin || g.app?.botLogin || g.pat?.login || '—'}</dd>
            ${gh && gh.tokenValid != null
              ? html`<dt>${t.github.tokenState}</dt>
                  <dd>
                    <span class=${`pill ${gh.tokenValid ? 'pill-running' : 'pill-error'}`}
                      ><i class="dot"></i>${gh.tokenValid ? t.github.tokenOk : t.github.tokenBad}</span
                    >
                  </dd>`
              : null}
            ${repos.length
              ? html`<dt>${t.github.repos}</dt>
                  <dd class="chips">${repos.map((r) => html`<span class="chip" key=${r.fullName}>${r.fullName}</span>`)}</dd>`
              : null}
          </dl>`}
    </section>
  </div>`
}
