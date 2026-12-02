/**
 * 环境变量编辑器：API 密钥、基础 URL 与其他 CLI 设置。
 *  - 向导模式（无 memberId）：在本地维护列表，值通过 /api/secrets/stage 暂存，派发 env-change。
 *  - 详情模式（有 memberId）：直接调用智体的环境变量接口。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html } from '../core/util.js'
import { api } from '../core/api.js'
import { hint, confirmDialog, toast } from './ui.js'

const KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/

class OcbEnvVars extends OcbElement {
  mount() {
    this.state = { items: [...(this.value || [])], form: null, errors: {}, busy: false, notice: '' }
  }

  get remote() {
    return !!this.memberId
  }

  emitChange() {
    this.dispatchEvent(new CustomEvent('env-change', { detail: this.state.items, bubbles: true }))
  }

  openForm(item) {
    this.setState({ form: { editing: item?.key || null, key: item?.key || '', value: '' }, errors: {} })
  }

  validate(f) {
    const errors = {}
    if (!f.editing) {
      if (!KEY_RE.test(f.key)) errors.key = t.env.invalidKey
      else if (this.state.items.some((x) => x.key === f.key)) errors.key = t.env.duplicateKey
    }
    if (!f.value) errors.value = t.env.needValue
    return errors
  }

  async submit() {
    const f = this.state.form
    const errors = this.validate(f)
    if (Object.keys(errors).length) return this.setState({ errors })
    this.setState({ busy: true })
    try {
      if (this.remote) {
        if (f.editing) await api.updateEnv(this.memberId, f.editing, { value: f.value })
        else await api.addEnv(this.memberId, { key: f.key, value: f.value })
        const m = await api.member(this.memberId)
        this.state.items = m.env || []
        this.setState({ notice: t.env.restartNeeded })
        this.dispatchEvent(new CustomEvent('member-changed', { bubbles: true }))
      } else {
        const key = f.editing || f.key
        const valueRef = (await api.stageSecret(`env.${key}`, f.value)).ref
        const item = { key, valueRef }
        this.state.items = f.editing ? this.state.items.map((x) => (x.key === f.editing ? item : x)) : [...this.state.items, item]
        this.emitChange()
      }
      this.setState({ form: null })
    } catch (err) {
      this.setState({ errors: { form: err.message } })
    } finally {
      this.setState({ busy: false })
    }
  }

  async remove(key) {
    if (!(await confirmDialog({ title: t.env.removeConfirm, text: key, okText: t.common.remove, danger: true }))) return
    try {
      if (this.remote) {
        await api.deleteEnv(this.memberId, key)
        this.setState({ notice: t.env.restartNeeded })
        this.dispatchEvent(new CustomEvent('member-changed', { bubbles: true }))
      }
      this.setState({ items: this.state.items.filter((x) => x.key !== key) })
      if (!this.remote) this.emitChange()
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  render() {
    const { items, form, errors, busy, notice } = this.state
    return html`<div class="stack">
      <div class="row"><h2 class="grow row" style="gap:8px">${this.hideTitle ? '' : t.env.title}${hint(t.env.hint)}</h2>
        <button class="btn btn-sm" data-act="add" data-testid="env-add">${t.env.add}</button></div>
      ${notice ? html`<div class="banner banner-warn">${notice}</div>` : ''}
      ${items.length
        ? html`<div class="list">${items.map((x) => html`<div class="list-item" data-testid="env-row"><div class="grow mono" style="font-weight:600">${x.key}</div><span class="tag">${t.env.saved}</span>
            <button class="btn btn-sm" data-act="edit" data-key="${x.key}">${t.common.edit}</button><button class="btn btn-sm btn-ghost" data-act="remove" data-key="${x.key}">${t.common.remove}</button></div>`)}</div>`
        : html`<div class="muted">${t.env.empty}</div>`}
      ${form
        ? html`<form class="card card-pad stack-sm" data-submit="save" style="background:var(--surface-2)">
            <div class="field"><label for="ev-key">${t.env.key}</label><input id="ev-key" class="input mono" data-bind="form.key" value="${form.key}" placeholder="${t.env.keyPlaceholder}" autocomplete="off" spellcheck="false" ${form.editing ? 'disabled' : ''} ${errors.key ? 'aria-invalid="true"' : ''}>${errors.key ? html`<span class="field-error">${errors.key}</span>` : ''}</div>
            <div class="field"><label for="ev-val">${t.env.value}</label><input id="ev-val" class="input" type="password" data-bind="form.value" value="${form.value}" autocomplete="new-password" ${errors.value ? 'aria-invalid="true"' : ''}>${errors.value ? html`<span class="field-error">${errors.value}</span>` : ''}</div>
            ${errors.form ? html`<div class="banner banner-error">${errors.form}</div>` : ''}
            <div class="row"><button class="btn btn-primary" type="submit" ${busy ? 'disabled' : ''}>${t.common.save}</button><button class="btn" type="button" data-act="cancel">${t.common.cancel}</button></div>
          </form>`
        : ''}
    </div>`
  }

  actions = {
    add: () => this.openForm(null),
    edit: (_e, el) => this.openForm(this.state.items.find((x) => x.key === el.dataset.key)),
    remove: (_e, el) => this.remove(el.dataset.key),
    cancel: () => this.setState({ form: null }),
    save: () => this.submit(),
  }
}
define('ocb-env-vars', OcbEnvVars)
