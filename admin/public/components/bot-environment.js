/**
 * 环境（docs/product/bot-admin.md §6.5 的后半）：选一个环境、看它的目录与变量名、跳去编辑环境、
 * 以及本 Bot 专属变量（同名覆盖环境的）。换环境要重启，变量在建子进程时注入。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, getMember, getEnvironment, refreshMember, loadEnvironments } from '../core/store.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { Select } from '../ui/select.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { EnvVars } from './env-vars.js'
import { botHref } from '../core/router.js'

export function EnvironmentPanel({ memberId, onChanged }) {
  useStore(() => JSON.stringify([getMember(memberId)?.environmentId, getMember(memberId)?.env, store.environments.map((e) => [e.id, e.name, e.updatedAt])]))
  const m = getMember(memberId)
  const [busy, setBusy] = useState(false)
  const [restart, setRestart] = useState(false)

  useEffect(() => {
    if (!store.envsLoaded) loadEnvironments()
  }, [])

  if (!m) return null
  if (store.envsError && !store.environments.length) return html`<${ErrorBlock} error=${store.envsError} onRetry=${() => loadEnvironments()} />`
  if (!store.envsLoaded) return html`<${StateBlock} kind="loading" />`

  const env = m.environmentId ? getEnvironment(m.environmentId) : null

  const pick = async (envId) => {
    setBusy(true)
    try {
      const r = await api.patchMember(memberId, { environmentId: envId || null })
      await refreshMember(memberId)
      if (r?.restartRequired) {
        setRestart(true)
        onChanged?.({ restartRequired: true })
      }
      toast(t.botenv.saved, 'ok')
    } catch (err) {
      toast(`${t.common.saveFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  return html`<div class="stack">
    <section class="card">
      <div class="section">
        <div class="row">
          <h2 class="grow">${t.botenv.title}</h2>
          ${env ? html`<a class="btn btn-sm" href=${`#/envs/${encodeURIComponent(env.id)}`} data-testid="env-edit">${t.botenv.edit}</a>` : html`<a class="btn btn-sm" href="#/envs">${t.botenv.create}</a>`}
        </div>
        ${store.environments.length
          ? html`<div class="field">
              <label for="bot-env">${t.botenv.pick}</label>
              <${Select}
                id="bot-env"
                testId="env-select"
                value=${m.environmentId || ''}
                disabled=${busy}
                options=${[{ value: '', label: t.botenv.none }, ...store.environments.map((e) => ({ value: e.id, label: e.name }))]}
                onChange=${pick}
              />
            </div>`
          : html`<${StateBlock} kind="empty" title=${t.botenv.none} text=${t.botenv.noneText} actions=${html`<a class="btn btn-primary" href="#/envs">${t.botenv.create}</a>`} />`}
        ${restart ? html`<div class="banner banner-warn">${t.botenv.saved}</div>` : null}
        ${env
          ? html`<div class="stack-sm" data-testid="env-summary">
              <div class="section-head"><h3>${t.botenv.dirs}</h3></div>
              <div class="stack-sm">
                ${env.dirs.map(
                  (d) => html`<div class="row" key=${d.path}>
                    <span class="mono">${d.path}</span>${d.primary ? html`<span class="tag" title=${t.botenv.primary}>${t.envs.primary}</span>` : null}
                  </div>`,
                )}
              </div>
              <div class="section-head"><h3>${t.botenv.shared}</h3></div>
              ${env.env?.length ? html`<div class="chips">${env.env.map((x) => html`<span class="chip" key=${x.key}>${x.key}</span>`)}</div>` : html`<div class="muted">${t.botenv.noVars}</div>`}
              <div class="section-head"><h3>${t.envs.usedBy}</h3></div>
              <div class="people">
                ${(env.usedBy || []).map((id) => html`<a class="person" key=${id} href=${botHref(id)}>${getMember(id)?.name || id}</a>`)}
              </div>
            </div>`
          : null}
      </div>
    </section>

    <section class="card">
      <div class="section">
        <${EnvVars} memberId=${memberId} value=${m.env || []} title=${t.botenv.own} hint=${t.botenv.ownHint} onChanged=${onChanged} />
      </div>
    </section>
  </div>`
}
