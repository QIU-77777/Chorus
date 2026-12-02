/**
 * 环境变量编辑器：API 密钥、基础 URL 与其他 CLI 设置。
 *  - 向导模式（无 memberId）：在本地维护列表，值通过 /api/secrets/stage 暂存，回调给向导。
 *  - 详情模式（有 memberId）：直接调用智体的环境变量接口。
 */
import { useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { Hint } from '../ui/hint.js'
import { confirmDialog } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'

const KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/

export function EnvVars({ memberId, value, hideTitle = false, onChange, onChanged }) {
  const remote = !!memberId
  const [items, setItems] = useState(() => [...(value || [])])
  const [form, setForm] = useState(null)
  const [errors, setErrors] = useState({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  const emit = (list) => {
    setItems(list)
    onChange?.(list)
  }

  const openForm = (item) => {
    setForm({ editing: item?.key || null, key: item?.key || '', value: '' })
    setErrors({})
  }

  const validate = (f) => {
    const out = {}
    if (!f.editing) {
      if (!KEY_RE.test(f.key)) out.key = t.env.invalidKey
      else if (items.some((x) => x.key === f.key)) out.key = t.env.duplicateKey
    }
    if (!f.value) out.value = t.env.needValue
    return out
  }

  const submit = async (e) => {
    e.preventDefault()
    const f = form
    const found = validate(f)
    if (Object.keys(found).length) {
      setErrors(found)
      return
    }
    setBusy(true)
    try {
      if (remote) {
        if (f.editing) await api.updateEnv(memberId, f.editing, { value: f.value })
        else await api.addEnv(memberId, { key: f.key, value: f.value })
        const m = await api.member(memberId)
        setItems(m.env || [])
        setNotice(t.env.restartNeeded)
        onChanged?.({ restartRequired: true })
      } else {
        const key = f.editing || f.key
        const valueRef = (await api.stageSecret(`env.${key}`, f.value)).ref
        const item = { key, valueRef }
        const next = f.editing ? items.map((x) => (x.key === f.editing ? item : x)) : [...items, item]
        emit(next)
      }
      setForm(null)
    } catch (err) {
      setErrors({ form: err.message })
    } finally {
      setBusy(false)
    }
  }

  const remove = async (key) => {
    if (!(await confirmDialog({ title: t.env.removeConfirm, text: key, okText: t.common.remove, danger: true }))) return
    try {
      if (remote) {
        await api.deleteEnv(memberId, key)
        setNotice(t.env.restartNeeded)
        onChanged?.({ restartRequired: true })
      }
      const next = items.filter((x) => x.key !== key)
      if (remote) setItems(next)
      else emit(next)
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  return html`<div class="stack">
    <div class="row">
      <h2 class="grow row" style="gap:8px">${hideTitle ? '' : t.env.title}<${Hint} text=${t.env.hint} /></h2>
      <button class="btn btn-sm" onClick=${() => openForm(null)} data-testid="env-add">${t.env.add}</button>
    </div>
    ${notice ? html`<div class="banner banner-warn">${notice}</div>` : null}
    ${items.length
      ? html`<div class="list">
          ${items.map(
            (x) => html`<div class="list-item" key=${x.key} data-testid="env-row">
              <div class="grow mono" style="font-weight:600">${x.key}</div>
              <span class="tag">${t.env.saved}</span>
              <button class="btn btn-sm" onClick=${() => openForm(x)}>${t.common.edit}</button>
              <button class="btn btn-sm btn-ghost" onClick=${() => remove(x.key)}>${t.common.remove}</button>
            </div>`,
          )}
        </div>`
      : html`<div class="muted">${t.env.empty}</div>`}
    ${form
      ? html`<form class="card card-pad stack-sm" onSubmit=${submit} style="background:var(--surface-2)">
          <div class="field">
            <label for="ev-key">${t.env.key}</label>
            <input
              id="ev-key"
              class="input mono"
              value=${form.key}
              onInput=${(e) => setForm({ ...form, key: e.target.value })}
              placeholder=${t.env.keyPlaceholder}
              autocomplete="off"
              spellcheck="false"
              disabled=${!!form.editing}
              aria-invalid=${errors.key ? 'true' : undefined}
            />
            ${errors.key ? html`<span class="field-error">${errors.key}</span>` : null}
          </div>
          <div class="field">
            <label for="ev-val">${t.env.value}</label>
            <input
              id="ev-val"
              class="input"
              type="password"
              value=${form.value}
              onInput=${(e) => setForm({ ...form, value: e.target.value })}
              autocomplete="new-password"
              aria-invalid=${errors.value ? 'true' : undefined}
            />
            ${errors.value ? html`<span class="field-error">${errors.value}</span>` : null}
          </div>
          ${errors.form ? html`<div class="banner banner-error">${errors.form}</div>` : null}
          <div class="row">
            <button class="btn btn-primary" type="submit" disabled=${busy}>${t.common.save}</button>
            <button class="btn" type="button" onClick=${() => setForm(null)}>${t.common.cancel}</button>
          </div>
        </form>`
      : null}
  </div>`
}
