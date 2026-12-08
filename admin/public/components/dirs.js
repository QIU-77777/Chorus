/**
 * 目录选择：目录浏览器对话框 + 常用目录（保存在守护进程设置里）+ 单目录字段 + 多目录列表。
 * 多目录列表用在环境（向导与环境页）：一个主目录，其余是附带目录。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, toggleFavorite } from '../core/store.js'
import { StateBlock, Spinner } from '../ui/blocks.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { pathBase } from '../core/util.js'

/** 环境里已经在用的目录：目录字段的候选之一 */
export const recentDirs = () => [...new Set(store.environments.flatMap((e) => (e.dirs || []).map((d) => d.path)).filter(Boolean))]

/** 目录浏览器（对话框内容）：逐级浏览，选中后把路径交回调用方 */
export function DirPicker({ start }) {
  const close = useDialogClose()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [hidden, setHidden] = useState(false)
  const [typed, setTyped] = useState(null)
  const [drives, setDrives] = useState([])

  const go = async (path, showHidden = hidden) => {
    setLoading(true)
    setError(null)
    try {
      setData(await api.dirs(path, showHidden))
      setTyped(null)
      setLoading(false)
    } catch (err) {
      setError(err)
      setData(null)
      // 失败也把尝试的路径留在输入框里：点盘符或敲路径都会走到这里，
      // 否则输入框会显示上一条已经作废的路径。
      setTyped(path)
      setLoading(false)
    }
  }

  /** 手动输入路径：盘符、UNC、粘贴的长路径都走这里。失败的提示留在对话框里 */
  const goTyped = () => {
    const next = (typed ?? data?.path ?? start ?? '').trim()
    if (next) go(next)
  }

  useEffect(() => {
    go(start)
    // 盘符与目录分开取：原目录在已断开的网络盘上时，目录读取会失败，但盘符与输入框
    // 必须照常渲染，用户才能自己敲一个能进去的路径出来。
    api
      .drives()
      .then((r) => setDrives(r?.drives || []))
      .catch(() => setDrives([]))
  }, [])

  const shownPath = typed ?? data?.path ?? start ?? ''
  const failed = Boolean(error) && !data

  /** 目录列表区：失败时不渲染（错误横幅 + 重试已在上面），没读到之前是加载态 */
  const entriesBlock = () => {
    if (failed) return null
    if (!data) return html`<${StateBlock} kind="loading" />`
    if (!data.entries.length) return html`<div class="muted" style="padding:16px 0">${t.dirs.empty}</div>`
    return html`<div class="dirs-list">
      ${data.entries.map((e) => html`<button key=${e.path} onClick=${() => go(e.path)}>📁 ${e.name}</button>`)}
    </div>`
  }

  return html`<div class="stack-sm">
    <div class="crumb">
      <button class="btn btn-sm" onClick=${() => go(data.parent)} disabled=${!data?.parent}>${t.dirs.up}</button>
      <button class="btn btn-sm" onClick=${() => go(data?.home ?? start)}>${t.dirs.home}</button>
      <input
        class="input mono grow"
        data-testid="dir-path"
        value=${shownPath}
        spellcheck=${false}
        aria-label=${t.dirs.pathInput}
        onInput=${(e) => setTyped(e.target.value)}
        onKeyDown=${(e) => {
          if (e.key === 'Enter') goTyped()
        }}
      />
      ${loading ? html`<${Spinner} />` : null}
    </div>
    ${drives.length > 0
      ? html`<div class="dirs-drives" data-testid="dir-drives">
          <span class="muted">${t.dirs.drives}</span>
          ${drives.map((d) => {
            const current = d === data?.path
            return html`<button
              key=${d}
              type="button"
              class="drive-chip"
              aria-current=${String(current)}
              onClick=${() => go(d)}
              data-testid="dir-drive"
            >
              ${d.replace(/\\$/, '')}
            </button>`
          })}
        </div>`
      : null}
    ${error ? html`<div class="banner banner-error">${error.message}</div>` : null}
    ${failed
      ? html`<div class="row"><button class="btn btn-sm" onClick=${() => go(shownPath || start)} data-testid="dir-retry">
          ${t.common.retry}
        </button></div>`
      : null}
    ${entriesBlock()}
    <label class="row" style="margin-top:6px"
      ><input
        type="checkbox"
        checked=${hidden}
        onChange=${(e) => {
          const v = e.target.checked
          setHidden(v)
          if (data) go(data.path, v)
        }}
      />
      ${t.dirs.hidden}</label
    >
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" onClick=${() => close(data.path)} disabled=${!data} data-testid="dir-choose">${t.dirs.choose}</button>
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
        >${value || html`<span class="muted">${t.dirs.none}</span>`}</div
      >
      <button class="btn" type="button" onClick=${pick} data-testid="dir-pick">${t.dirs.pick}</button>
      ${value
        ? html`<button class="btn btn-ghost" type="button" onClick=${() => toggle(value)} aria-pressed=${String(isFav)}
            >${isFav ? '★' : '☆'} ${isFav ? t.dirs.favRemove : t.dirs.favAdd}</button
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
                    aria-label=${t.dirs.favRemove}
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

/**
 * 多目录列表：环境的工作目录。第一个加进来的是主目录，也可以把别的改成主目录。
 * value 是 [{path, primary}]；至少要有一项，且恰好一个 primary。
 */
export function DirListField({ value = [], onChange }) {
  const dirs = value || []
  const add = async () => {
    const p = await pickDirectory(dirs[0]?.path)
    if (p && !dirs.some((d) => d.path === p)) onChange([...dirs, { path: p, primary: dirs.length === 0 }])
  }
  const setPrimary = (path) => onChange(dirs.map((d) => ({ ...d, primary: d.path === path })))
  return html`<div class="stack-sm" data-testid="dir-list">
    ${dirs.length
      ? dirs.map(
          (d) => html`<div class="list-item" key=${d.path} data-testid="dir-row">
            <label class="row grow" title=${t.envs.primary}>
              <input type="radio" name="primary-dir" checked=${!!d.primary} onChange=${() => setPrimary(d.path)} data-testid="dir-primary" />
              <span class="mono ellipsis">${d.path}</span>
            </label>
            <button class="btn btn-sm btn-ghost" onClick=${() => onChange(dirs.filter((x) => x.path !== d.path))} disabled=${dirs.length <= 1} aria-label=${t.dirs.remove}>
              ✕
            </button>
          </div>`,
        )
      : html`<div class="muted">${t.envs.dirEmpty}</div>`}
    <div><button class="btn btn-sm" type="button" onClick=${add} data-testid="dir-add">${t.envs.dirAdd}</button></div>
  </div>`
}
