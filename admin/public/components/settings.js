/**
 * 高级设置：守护进程信息、开机自启、日志。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { Select } from '../ui/select.js'
import { Hint } from '../ui/hint.js'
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

  return html`<div class="page page-narrow form-page">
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
          <${Select}
            id="st-level"
            style="width:140px"
            value=${settings.logLevel}
            options=${['debug', 'info', 'warn', 'error'].map((l) => ({ value: l, label: l }))}
            onChange=${(value) => patchSetting({ logLevel: value })}
          />
        </div>
      </section>
      <section class="section">
        <h2>${t.settings.logs}</h2>
        ${logs?.length ? html`<pre class="log-box" data-testid="daemon-log">${logs.join('\n')}</pre>` : html`<div class="muted">${t.logs.empty}</div>`}
      </section>
    </div>
  </div>`
}
