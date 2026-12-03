/**
 * 高级设置：守护进程信息、开机自启、日志、旧版配置导入。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { watchFlow } from '../core/flow.js'
import { loadMembers } from '../core/store.js'
import { StateBlock, ErrorBlock, Spinner } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { showDialog } from '../ui/dialog.js'
import { confirmDialog } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { copyText, duration } from '../core/util.js'

export function Settings() {
  const [sys, setSys] = useState(null)
  const [settings, setSettings] = useState(null)
  const [error, setError] = useState(null)
  const [logs, setLogs] = useState(null)
  const [busyAutostart, setBusyAutostart] = useState(false)

  const load = async () => {
    try {
      const [s, cfg, lg] = await Promise.all([api.system(), api.settings(), api.daemonLogs(100).catch(() => null)])
      setSys(s)
      setSettings(cfg)
      setLogs(lg?.lines || null)
      setError(null)
    } catch (err) {
      setError(err)
    }
  }

  useEffect(() => {
    load()
  }, [])

  const setAutostart = async (enabled) => {
    // 只禁用开关本身，不重绘整个页面：乐观地改本地状态，失败再翻回来
    setSys((s) => ({ ...s, autostart: { ...s.autostart, installed: enabled } }))
    setBusyAutostart(true)
    try {
      const r = await api.setAutostart(enabled)
      setSys((s) => ({ ...s, autostart: r.autostart }))
    } catch (err) {
      setSys((s) => ({ ...s, autostart: { ...s.autostart, installed: !enabled } }))
      toast(`${t.settings.autostartFailed}：${err.message}`, 'error')
    }
    setBusyAutostart(false)
  }

  const patchSetting = async (patch) => {
    try {
      setSettings(await api.patchSettings(patch))
      toast(t.settings.saved, 'ok')
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const head = html`<div class="page-head"><h1>${t.settings.title}</h1></div>`
  if (error) return html`<div class="page page-narrow">${head}<${ErrorBlock} error=${error} onRetry=${load} /></div>`
  if (!sys || !settings) return html`<div class="page page-narrow">${head}<${StateBlock} kind="loading" /></div>`

  return html`<div class="page page-narrow">
    ${head}
    <div class="card">
      <section class="section">
        <h2>${t.settings.daemon}</h2>
        <dl class="kv" data-testid="system-info">
          <dt>${t.settings.version}</dt>
          <dd>${sys.version}</dd>
          <dt>${t.settings.platform}</dt>
          <dd>${sys.platform === 'darwin' ? 'macOS' : sys.platform === 'win32' ? 'Windows' : sys.platform}</dd>
          <dt>${t.settings.port}</dt>
          <dd>${sys.port}</dd>
          <dt>${t.settings.pid}</dt>
          <dd>${sys.pid}</dd>
          <dt>${t.settings.uptime}</dt>
          <dd>${duration(Date.now() - Date.parse(sys.startedAt))}</dd>
          <dt>${t.settings.node}</dt>
          <dd>${sys.node}</dd>
          <dt>${t.settings.members}</dt>
          <dd>${sys.memberCount}</dd>
          <dt>${t.settings.home}</dt>
          <dd class="row">
            <code class="grow">${sys.home}</code
            ><button class="btn btn-sm" onClick=${async () => (await copyText(sys.home)) && toast(t.common.copied)}>${t.common.copy}</button>
          </dd>
        </dl>
      </section>
      <section class="section">
        <div class="row">
          <div class="grow row"><strong>${t.settings.autostart}</strong><${Hint} text=${t.settings.autostartHint} /></div>
          <label class="switch"
            ><input
              type="checkbox"
              data-testid="autostart-switch"
              aria-label=${t.settings.autostart}
              checked=${!!sys.autostart?.installed}
              disabled=${busyAutostart}
              onChange=${(e) => setAutostart(e.target.checked)}
          /></label>
        </div>
        <div class="row">
          <strong class="grow">${t.settings.openBrowser}</strong>
          <label class="switch"
            ><input
              type="checkbox"
              aria-label=${t.settings.openBrowser}
              checked=${!!settings.openBrowserOnStart}
              onChange=${(e) => patchSetting({ openBrowserOnStart: e.target.checked })}
          /></label>
        </div>
        <div class="row">
          <label class="grow" for="st-level"><strong>${t.settings.logLevel}</strong></label>
          <select id="st-level" class="input" style="width:140px" value=${settings.logLevel} onChange=${(e) => patchSetting({ logLevel: e.target.value })}>
            ${['debug', 'info', 'warn', 'error'].map((l) => html`<option key=${l} value=${l}>${l}</option>`)}
          </select>
        </div>
      </section>
      <section class="section"><${Migrate} /></section>
      <section class="section">
        <h2>${t.settings.logs}</h2>
        ${logs?.length ? html`<pre class="log-box" data-testid="daemon-log">${logs.join('\n')}</pre>` : html`<div class="muted">${t.logs.empty}</div>`}
      </section>
    </div>
  </div>`
}

/** 旧版配置导入：探测 → 勾选 → 预览 → 导入；卸载旧服务由用户主动点击 */
export function Migrate() {
  const [items, setItems] = useState(null)
  const [error, setError] = useState(null)
  const [sel, setSel] = useState([])
  const [flow, setFlow] = useState(null)
  const [busy, setBusy] = useState(false)
  const watch = useRef(null)

  const load = async () => {
    try {
      setItems((await api.migrateInstances()).instances)
      setError(null)
    } catch (err) {
      setError(err)
    }
  }

  useEffect(() => {
    load()
    return () => watch.current?.stop()
  }, [])

  const preview = async () => {
    try {
      const { items: found } = await api.migratePreview(sel)
      showDialog({
        title: t.settings.migratePreviewTitle,
        content: html`<div class="stack">
          ${found.map(
            (it) => html`<div class="stack-sm" key=${it.name}>
              <strong>${it.member?.name || it.name}</strong>
              <ul style="margin:0;padding-left:18px">
                <li>${t.settings.migrateSessionsCount}：${it.sessions?.chats ?? 0} / ${it.sessions?.threads ?? 0}</li>
                ${(it.warnings || []).map((w, i) => html`<li key=${i}>${t.settings.migrateWarnings}：${w}</li>`)}
              </ul>
            </div>`,
          )}
        </div>`,
      })
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const doImport = async () => {
    setBusy(true)
    try {
      const f = await api.migrateImport(sel, true)
      setFlow(f)
      watch.current = watchFlow(f, async (next) => {
        setFlow(next)
        if (next.state === 'done') {
          setBusy(false)
          setSel([])
          await Promise.all([load(), loadMembers()])
        } else if (next.state === 'failed') setBusy(false)
      })
    } catch (err) {
      setBusy(false)
      toast(err.message, 'error')
    }
  }

  const toggleSel = (name, on) => setSel((cur) => (on ? [...cur.filter((x) => x !== name), name] : cur.filter((x) => x !== name)))

  const uninstall = async (name) => {
    if (!(await confirmDialog({ title: t.settings.migrateUninstall, text: t.settings.migrateUninstallConfirm, okText: t.settings.migrateUninstall, danger: true }))) return
    try {
      await api.uninstallLegacyService(name)
      toast(t.settings.migrateUninstalled, 'ok')
      load()
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const restore = async (name) => {
    if (!(await confirmDialog({ title: t.settings.migrateRestore, text: t.settings.migrateRestoreConfirm, okText: t.settings.migrateRestore, danger: true }))) return
    try {
      await api.restoreLegacyService(name)
      toast(t.settings.migrateRestored, 'ok')
      load()
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const title = html`<div class="section-head"><h2>${t.settings.migrate}</h2><${Hint} text=${t.settings.migrateHint} /></div>`
  if (error) return html`${title}<${ErrorBlock} error=${error} onRetry=${load} />`
  if (!items) return html`${title}<${StateBlock} kind="loading" />`
  if (!items.length) return html`${title}<div class="muted">${t.settings.migrateEmpty}</div>`

  const flowView = (f) => {
    if (f.state === 'failed') return html`<div class="banner banner-error">${f.error?.message || t.common.errorText}</div>`
    if (f.state === 'done') {
      const r = f.result || {}
      // 没有自动启动的成员要告诉用户下一步：旧服务还在运行时先卸载，缺配置时去补全
      const nextStep = (m) =>
        m.startSkipped === 'legacy_running'
          ? t.settings.migrateStartLegacy
          : m.startSkipped === 'needs_config'
            ? t.settings.migrateStartConfig
            : ''
      return html`<div class="stack-sm" data-testid="migrate-done">
        <div class="banner banner-ok">
          ${t.settings.migrateDone}：${(r.members || []).map((m) => m.name).join('、')}${(r.skipped || []).length
            ? ` · ${t.settings.migrateSkipped} ${r.skipped.length}`
            : ''}
        </div>
        ${(r.members || [])
          .filter((m) => nextStep(m))
          .map(
            (m) => html`<div class="banner banner-warn" data-testid=${`migrate-hint-${m.id}`} key=${m.id}>
              <span class="grow"><strong>${m.name}</strong> · ${nextStep(m)}</span
              ><a
                class="btn btn-sm"
                href=${`#/m/${encodeURIComponent(m.id)}/${m.startSkipped === 'needs_config' ? 'directory' : 'identity'}`}
                >${t.settings.migrateGoMember}</a
              >
            </div>`,
          )}
        ${(r.skipped || []).map((x, i) => html`<div class="banner banner-error" key=${i}>${x.name}：${x.message || x.reason}</div>`)}
      </div>`
    }
    return html`<div class="progress-line"><${Spinner} /><span>${t.settings.migrateRunning}</span></div>`
  }

  return html`${title}
    <div class="list" data-testid="migrate-list">
      ${items.map(
        (i) => html`<div class="list-item" key=${i.name}>
          <input
            type="checkbox"
            aria-label=${i.name}
            checked=${sel.includes(i.name)}
            disabled=${i.imported}
            onChange=${(e) => toggleSel(i.name, e.target.checked)}
          />
          <div class="grow">
            <div style="font-weight:600">${i.name}</div>
            <div class="muted">
              ${[
                i.hasFeishu ? t.settings.migrateFeishu : '',
                i.hasGithub ? t.settings.migrateGithub : '',
                `${t.settings.migrateAllow} ${i.allowlistCount}`,
                `${t.settings.migrateSessions} ${i.sessionCount}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          ${i.imported
            ? html`<span class="pill pill-running"><i class="dot"></i>${t.settings.migrateImported}</span>`
            : null}
          ${i.service?.loaded
            ? html`<button class="btn btn-sm btn-ghost" onClick=${() => uninstall(i.name)} title=${t.settings.migrateService}>
                ${t.settings.migrateUninstall}
              </button>`
            : null}
          ${i.service?.backup?.restorable
            ? html`<button class="btn btn-sm btn-ghost" onClick=${() => restore(i.name)} data-testid="migrate-restore">${t.settings.migrateRestore}</button>`
            : null}
        </div>`,
      )}
    </div>
    ${flow ? flowView(flow) : null}
    <div class="row">
      <button class="btn" onClick=${preview} disabled=${!sel.length}>${t.settings.migratePreview}</button>
      <button class="btn btn-primary" onClick=${doImport} data-testid="migrate-import" disabled=${!sel.length || busy}>
        ${busy ? html`<${Spinner} />` : null}${t.settings.migrateImport}
      </button>
    </div>`
}
