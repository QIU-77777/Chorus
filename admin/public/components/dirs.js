/**
 * 工作目录选择：目录浏览器对话框 + 常用目录（保存在守护进程设置里）+ 目录字段。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, toggleFavorite } from '../core/store.js'
import { StateBlock, ErrorBlock, Spinner } from '../ui/blocks.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { pathBase } from '../core/util.js'

export const recentDirs = () => [...new Set(store.members.map((m) => m.agent?.cwd).filter(Boolean))]

/** 目录浏览器（对话框内容）：逐级浏览，选中后把路径交回调用方 */
export function DirPicker({ start }) {
  const close = useDialogClose()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [hidden, setHidden] = useState(false)

  const go = async (path, showHidden = hidden) => {
    setLoading(true)
    setError(null)
    try {
      setData(await api.dirs(path, showHidden))
      setLoading(false)
    } catch (err) {
      setError(err)
      setLoading(false)
    }
  }

  useEffect(() => {
    go(start)
  }, [])

  if (error && !data) return html`<${ErrorBlock} error=${error} onRetry=${() => go(start)} />`
  if (!data) return html`<${StateBlock} kind="loading" />`

  return html`<div class="stack-sm">
    <div class="crumb">
      <button class="btn btn-sm" onClick=${() => go(data.parent)} disabled=${data.parent == null}>${t.dirs.up}</button>
      <button class="btn btn-sm" onClick=${() => go(data.home)}>${t.dirs.home}</button>
      <span class="path" data-testid="dir-path">${data.path}</span>
      ${loading ? html`<${Spinner} />` : null}
    </div>
    ${error ? html`<div class="banner banner-error">${error.message}</div>` : null}
    ${data.entries.length
      ? html`<div class="dirs-list">
          ${data.entries.map((e) => html`<button key=${e.path} onClick=${() => go(e.path)}>📁 ${e.name}</button>`)}
        </div>`
      : html`<div class="muted" style="padding:16px 0">${t.dirs.empty}</div>`}
    <label class="row" style="margin-top:6px"
      ><input
        type="checkbox"
        checked=${hidden}
        onChange=${(e) => {
          const v = e.target.checked
          setHidden(v)
          go(data.path, v)
        }}
      />
      ${t.dirs.hidden}</label
    >
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" onClick=${() => close(data.path)} data-testid="dir-choose">${t.dirs.choose}</button>
    </div>
  </div>`
}

export function pickDirectory(start) {
  return showDialog({ title: t.dirs.title, content: html`<${DirPicker} start=${start || undefined} />`, wide: true }).result
}

/** 目录字段：显示当前路径、选择按钮、常用与正在使用的目录 */
export function DirField({ value, onChange }) {
  const favs = useStore(() => store.favoriteDirs)
  const isFav = favs.includes(value)
  const sugg = [...new Set([...favs, ...recentDirs()])].filter((p) => p !== value)
  const toggle = (path) => toggleFavorite(path).catch((err) => toast(err.message, 'error'))

  const pick = async () => {
    const p = await pickDirectory(value)
    if (p) onChange(p)
  }

  return html`<div class="stack-sm">
    <div class="row">
      <div class="input grow ellipsis mono" data-testid="dir-value" style="display:flex;align-items:center"
        >${value || html`<span class="muted">${t.agent.dirNone}</span>`}</div
      >
      <button class="btn" type="button" onClick=${pick} data-testid="dir-pick">${t.agent.dirPick}</button>
      ${value
        ? html`<button class="btn btn-ghost" type="button" onClick=${() => toggle(value)} aria-pressed=${String(isFav)}
            >${isFav ? '★' : '☆'} ${isFav ? t.agent.favRemove : t.agent.favAdd}</button
          >`
        : null}
    </div>
    ${sugg.length
      ? html`<div class="chips">
          ${sugg.map((p) => {
            const fav = favs.includes(p)
            return html`<span class="dir-chip" key=${p} role="button" tabindex="0" title=${p} onClick=${() => onChange(p)}
              >${fav ? '★ ' : ''}${pathBase(p)}${fav
                ? html`<button
                    class="x"
                    aria-label=${t.agent.favRemove}
                    onClick=${(e) => {
                      e.stopPropagation()
                      toggle(p)
                    }}
                  >
                    ✕
                  </button>`
                : null}</span
            >`
          })}
        </div>`
      : null}
  </div>`
}
