/**
 * 工具账号编辑器。
 *  - 向导模式（无 memberId）：在本地维护列表，密钥通过 /api/secrets/stage 暂存，派发 tools-change。
 *  - 详情模式（有 memberId）：直接调用成员的工具账号接口。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html } from '../core/util.js'
import { api } from '../core/api.js'
import { hint, confirmDialog, toast } from './ui.js'

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const ENV_RE = /^[A-Z_][A-Z0-9_]{0,63}$/

class OcbToolAccounts extends OcbElement {
  mount() {
    this.state = { items: [...(this.value || [])], form: null, errors: {}, busy: false, notice: '' }
  }

  get remote() {
    return !!this.memberId
  }

  emitChange() {
    this.dispatchEvent(new CustomEvent('tools-change', { detail: this.state.items, bubbles: true }))
  }

  openForm(item) {
    this.setState({ form: { editing: item?.name || null, name: item?.name || '', envKey: item?.envKey || '', value: '' }, errors: {} })
  }

  validate(f) {
    const errors = {}
    if (!f.editing && !NAME_RE.test(f.name)) errors.name = t.tools.invalidName
    if (!ENV_RE.test(f.envKey)) errors.envKey = t.tools.invalidEnv
    if (!f.editing && !f.value) errors.value = t.tools.needValue
    if (!f.editing && this.state.items.some((x) => x.name === f.name)) errors.name = t.tools.invalidName
    return errors
  }

  async submit() {
    const f = this.state.form
    const errors = this.validate(f)
    if (Object.keys(errors).length) return this.setState({ errors })
    this.setState({ busy: true })
    try {
      if (this.remote) {
        if (f.editing) await api.updateToolAccount(this.memberId, f.editing, { envKey: f.envKey, ...(f.value ? { value: f.value } : {}) })
        else await api.addToolAccount(this.memberId, { name: f.name, envKey: f.envKey, value: f.value })
        const m = await api.member(this.memberId)
        this.state.items = m.toolAccounts || []
        this.setState({ notice: t.tools.restartNeeded })
        this.dispatchEvent(new CustomEvent('member-changed', { bubbles: true }))
      } else {
        let valueRef = this.state.items.find((x) => x.name === f.editing)?.valueRef
        if (f.value) valueRef = (await api.stageSecret(`tool.${f.editing || f.name}`, f.value)).ref
        const item = { name: f.editing || f.name, envKey: f.envKey, valueRef }
        this.state.items = f.editing ? this.state.items.map((x) => (x.name === f.editing ? item : x)) : [...this.state.items, item]
        this.emitChange()
      }
      this.setState({ form: null })
    } catch (err) {
      this.setState({ errors: { form: err.message } })
    } finally {
      this.setState({ busy: false })
    }
  }

  async remove(name) {
    if (!(await confirmDialog({ title: t.tools.removeConfirm, text: name, okText: t.common.remove, danger: true }))) return
    try {
      if (this.remote) {
        await api.deleteToolAccount(this.memberId, name)
        this.setState({ notice: t.tools.restartNeeded })
        this.dispatchEvent(new CustomEvent('member-changed', { bubbles: true }))
      }
      this.setState({ items: this.state.items.filter((x) => x.name !== name) })
      if (!this.remote) this.emitChange()
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  render() {
    const { items, form, errors, busy, notice } = this.state
    return html`<div class="stack">
      <div class="row"><h2 class="grow row" style="gap:8px">${this.hideTitle ? '' : t.tools.title}${hint(t.tools.hint)}</h2>
        <button class="btn btn-sm" data-act="add" data-testid="tool-add">${t.tools.add}</button></div>
      ${notice ? html`<div class="banner banner-warn">${notice}</div>` : ''}
      ${items.length
        ? html`<div class="list">${items.map((x) => html`<div class="list-item" data-testid="tool-row"><div class="grow"><div style="font-weight:600">${x.name}</div><div class="mono muted">${x.envKey}</div></div><span class="tag">${t.tools.saved}</span>
            <button class="btn btn-sm" data-act="edit" data-name="${x.name}">${t.common.edit}</button><button class="btn btn-sm btn-ghost" data-act="remove" data-name="${x.name}">${t.common.remove}</button></div>`)}</div>`
        : html`<div class="muted">${t.tools.empty}</div>`}
      ${form
        ? html`<form class="card card-pad stack-sm" data-submit="save" style="background:var(--surface-2)">
            <div class="field"><label for="ta-name">${t.tools.name}</label><input id="ta-name" class="input" data-bind="form.name" value="${form.name}" placeholder="${t.tools.namePlaceholder}" autocomplete="off" ${form.editing ? 'disabled' : ''} ${errors.name ? 'aria-invalid="true"' : ''}>${errors.name ? html`<span class="field-error">${errors.name}</span>` : ''}</div>
            <div class="field"><label for="ta-env">${t.tools.envKey}</label><input id="ta-env" class="input mono" data-bind="form.envKey" value="${form.envKey}" placeholder="${t.tools.envPlaceholder}" autocomplete="off" spellcheck="false" ${errors.envKey ? 'aria-invalid="true"' : ''}>${errors.envKey ? html`<span class="field-error">${errors.envKey}</span>` : ''}</div>
            <div class="field"><label for="ta-val">${t.tools.value}${form.editing ? html`${hint(t.tools.keepValue)}` : ''}</label><input id="ta-val" class="input" type="password" data-bind="form.value" value="${form.value}" autocomplete="new-password" ${errors.value ? 'aria-invalid="true"' : ''}>${errors.value ? html`<span class="field-error">${errors.value}</span>` : ''}</div>
            ${errors.form ? html`<div class="banner banner-error">${errors.form}</div>` : ''}
            <div class="row"><button class="btn btn-primary" type="submit" ${busy ? 'disabled' : ''}>${t.common.save}</button><button class="btn" type="button" data-act="cancel">${t.common.cancel}</button></div>
          </form>`
        : ''}
    </div>`
  }

  actions = {
    add: () => this.openForm(null),
    edit: (_e, el) => this.openForm(this.state.items.find((x) => x.name === el.dataset.name)),
    remove: (_e, el) => this.remove(el.dataset.name),
    cancel: () => this.setState({ form: null }),
    save: () => this.submit(),
  }
}
define('ocb-tool-accounts', OcbToolAccounts)
