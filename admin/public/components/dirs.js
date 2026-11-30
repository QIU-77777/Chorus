/**
 * 工作目录选择：目录浏览器对话框 + 常用目录（保存在本机浏览器里）+ 目录字段。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, pathBase } from '../core/util.js'
import { api } from '../core/api.js'
import { store } from '../core/store.js'
import { showDialog, closeDialog, stateBlock, errorBlock, spinner } from './ui.js'

const FAV_KEY = 'ocb.favDirs'
export function loadFavs() {
  try {
    const v = JSON.parse(localStorage.getItem(FAV_KEY) || '[]')
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}
function saveFavs(list) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(list.slice(0, 12)))
  } catch {}
}
export const toggleFav = (path) => {
  const l = loadFavs()
  saveFavs(l.includes(path) ? l.filter((x) => x !== path) : [path, ...l])
}
export const recentDirs = () => [...new Set(store.members.map((m) => m.agent?.cwd).filter(Boolean))]

class OcbDirPicker extends OcbElement {
  mount() {
    this.state = { data: null, error: null, loading: true, hidden: false }
    this.go(this.start)
  }
  async go(path) {
    this.setState({ loading: true, error: null })
    try {
      this.setState({ data: await api.dirs(path, this.state.hidden), loading: false })
    } catch (err) {
      this.setState({ error: err, loading: false })
    }
  }
  render() {
    const { data, error, loading, hidden } = this.state
    if (error && !data) return errorBlock(error)
    if (!data) return stateBlock('loading')
    return html`<div class="stack-sm">
      <div class="crumb">
        <button class="btn btn-sm" data-act="up" ${data.parent == null ? 'disabled' : ''}>${t.dirs.up}</button>
        <button class="btn btn-sm" data-act="home">${t.dirs.home}</button>
        <span class="path" data-testid="dir-path">${data.path}</span>
        ${loading ? spinner() : ''}
      </div>
      ${error ? html`<div class="banner banner-error">${error.message}</div>` : ''}
      ${data.entries.length
        ? html`<div class="dirs-list">${data.entries.map((e) => html`<button data-act="enter" data-path="${e.path}">📁 ${e.name}</button>`)}</div>`
        : html`<div class="muted" style="padding:16px 0">${t.dirs.empty}</div>`}
      <label class="row" style="margin-top:6px"><input type="checkbox" data-bind="hidden" data-rerender ${hidden ? 'checked' : ''}> ${t.dirs.hidden}</label>
      <div class="dlg-actions"><button class="btn" data-act="cancel">${t.common.cancel}</button><button class="btn btn-primary" data-act="choose" data-testid="dir-choose">${t.dirs.choose}</button></div>
    </div>`
  }
  onBind(path) {
    if (path === 'hidden') this.go(this.state.data?.path)
  }
  actions = {
    enter: (_e, el) => this.go(el.dataset.path),
    up: () => this.go(this.state.data.parent),
    home: () => this.go(this.state.data.home),
    cancel: () => closeDialog(this, undefined),
    choose: () => closeDialog(this, this.state.data.path),
  }
}
define('ocb-dir-picker', OcbDirPicker)

export function pickDirectory(start) {
  const el = document.createElement('ocb-dir-picker')
  el.start = start || undefined
  return showDialog({ title: t.dirs.title, content: el, wide: true }).result
}

/** 目录字段：显示当前路径，选择按钮，常用与正在使用的目录 */
class OcbDirField extends OcbElement {
  mount() {
    this.state = { value: this.getAttribute('value') || '', favs: loadFavs() }
  }
  get current() {
    return this.state.value
  }
  render() {
    const { value, favs } = this.state
    const isFav = favs.includes(value)
    const sugg = [...new Set([...favs, ...recentDirs()])].filter((p) => p !== value)
    return html`<div class="stack-sm">
      <div class="row">
        <div class="input grow ellipsis mono" data-testid="dir-value" style="display:flex;align-items:center">${value || html`<span class="muted">${t.agent.dirNone}</span>`}</div>
        <button class="btn" type="button" data-act="pick" data-testid="dir-pick">${t.agent.dirPick}</button>
        ${value ? html`<button class="btn btn-ghost" type="button" data-act="fav" aria-pressed="${String(isFav)}">${isFav ? '★' : '☆'} ${isFav ? t.agent.favRemove : t.agent.favAdd}</button>` : ''}
      </div>
      ${sugg.length
        ? html`<div class="chips">${sugg.map((p) => html`<span class="dir-chip" data-act="use" data-path="${p}" title="${p}" role="button" tabindex="0">${favs.includes(p) ? '★ ' : ''}${pathBase(p)}${favs.includes(p) ? html`<button class="x" data-act="unfav" data-path="${p}" aria-label="${t.agent.favRemove}">✕</button>` : ''}</span>`)}</div>`
        : ''}
    </div>`
  }
  set(path) {
    this.state.value = path
    this.update()
    this.dispatchEvent(new CustomEvent('dir-change', { detail: path, bubbles: true }))
  }
  actions = {
    pick: async () => {
      const p = await pickDirectory(this.state.value)
      if (p) this.set(p)
    },
    use: (_e, el) => this.set(el.dataset.path),
    unfav: (e, el) => {
      e.stopPropagation()
      toggleFav(el.dataset.path)
      this.setState({ favs: loadFavs() })
    },
    fav: () => {
      toggleFav(this.state.value)
      this.setState({ favs: loadFavs() })
    },
  }
}
define('ocb-dir-field', OcbDirField)
