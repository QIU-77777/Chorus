/**
 * 高级设置：守护进程信息、开机自启、日志、旧版配置导入。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, duration, copyText } from '../core/util.js'
import { api } from '../core/api.js'
import { watchFlow } from '../core/flow.js'
import { loadMembers } from '../core/store.js'
import { stateBlock, errorBlock, showDialog, confirmDialog, spinner, toast } from './ui.js'

class OcbSettings extends OcbElement {
  mount() {
    this.state = { sys: null, settings: null, error: null, logs: null }
    this.load()
  }
  async load() {
    try {
      const [sys, settings, logs] = await Promise.all([api.system(), api.settings(), api.daemonLogs(100).catch(() => null)])
      this.setState({ sys, settings, logs: logs?.lines || null, error: null })
    } catch (err) {
      this.setState({ error: err })
    }
  }
  render() {
    const { sys, settings, error, logs } = this.state
    const head = html`<div class="page-head"><h1>${t.settings.title}</h1></div>`
    if (error) return html`<div class="page page-narrow">${head}${errorBlock(error, 'reload')}</div>`
    if (!sys || !settings) return html`<div class="page page-narrow">${head}${stateBlock('loading')}</div>`
    return html`<div class="page page-narrow">${head}
      <div class="card">
        <section class="section">
          <h2>${t.settings.daemon}</h2>
          <dl class="kv" data-testid="system-info">
            <dt>${t.settings.version}</dt><dd>${sys.version}</dd>
            <dt>${t.settings.platform}</dt><dd>${sys.platform === 'darwin' ? 'macOS' : sys.platform === 'win32' ? 'Windows' : sys.platform}</dd>
            <dt>${t.settings.port}</dt><dd>${sys.port}</dd>
            <dt>${t.settings.pid}</dt><dd>${sys.pid}</dd>
            <dt>${t.settings.uptime}</dt><dd>${duration(Date.now() - Date.parse(sys.startedAt))}</dd>
            <dt>${t.settings.node}</dt><dd>${sys.node}</dd>
            <dt>${t.settings.members}</dt><dd>${sys.memberCount}</dd>
            <dt>${t.settings.home}</dt><dd class="row"><code class="grow">${sys.home}</code><button class="btn btn-sm" data-act="copy-home">${t.common.copy}</button></dd>
          </dl>
        </section>
        <section class="section">
          <div class="row"><div class="grow row"><strong>${t.settings.autostart}</strong><ocb-hint text="${t.settings.autostartHint}"></ocb-hint></div>
            <label class="switch"><input type="checkbox" data-act="autostart" data-testid="autostart-switch" aria-label="${t.settings.autostart}" ${sys.autostart?.installed ? 'checked' : ''} ></label></div>
          <div class="row"><strong class="grow">${t.settings.openBrowser}</strong>
            <label class="switch"><input type="checkbox" data-act="open-browser" aria-label="${t.settings.openBrowser}" ${settings.openBrowserOnStart ? 'checked' : ''}></label></div>
          <div class="row"><label class="grow" for="st-level"><strong>${t.settings.logLevel}</strong></label>
            <select id="st-level" class="input" style="width:140px" data-act="log-level">${['debug', 'info', 'warn', 'error'].map((l) => html`<option ${settings.logLevel === l ? 'selected' : ''}>${l}</option>`)}</select></div>
        </section>
        <section class="section"><ocb-migrate></ocb-migrate></section>
        <section class="section">
          <h2>${t.settings.logs}</h2>
          ${logs?.length ? html`<pre class="log-box" data-testid="daemon-log">${logs.join('\n')}</pre>` : html`<div class="muted">${t.logs.empty}</div>`}
        </section>
      </div></div>`
  }
  connectedCallback() {
    super.connectedCallback()
    this.addEventListener('change', async (e) => {
      const a = e.target.dataset?.act
      if (a === 'autostart') {
        // 只禁用开关本身，不重绘页面，避免开关节点被替换后丢失点击反馈
        const sw = e.target
        sw.disabled = true
        try {
          const r = await api.setAutostart(sw.checked)
          this.state.sys.autostart = r.autostart
        } catch (err) {
          toast(`${t.settings.autostartFailed}：${err.message}`, 'error')
          sw.checked = !sw.checked
        }
        sw.disabled = false
      } else if (a === 'open-browser') {
        try {
          this.state.settings = await api.patchSettings({ openBrowserOnStart: e.target.checked })
          toast(t.settings.saved, 'ok')
        } catch (err) {
          toast(err.message, 'error')
        }
      } else if (a === 'log-level') {
        try {
          this.state.settings = await api.patchSettings({ logLevel: e.target.value })
          toast(t.settings.saved, 'ok')
        } catch (err) {
          toast(err.message, 'error')
        }
      }
    })
  }
  actions = {
    reload: () => this.load(),
    'copy-home': async () => {
      if (await copyText(this.state.sys.home)) toast(t.common.copied)
    },
    autostart: () => {},
    'open-browser': () => {},
    'log-level': () => {},
  }
}
define('ocb-settings', OcbSettings)

/** 旧版配置导入：探测 → 勾选 → 预览 → 导入；卸载旧服务由用户主动点击 */
class OcbMigrate extends OcbElement {
  mount() {
    this.state = { items: null, error: null, sel: new Set(), flow: null, busy: false }
    this.own(() => this.watch?.stop())
    this.load()
  }
  async load() {
    try {
      this.setState({ items: (await api.migrateInstances()).instances, error: null })
    } catch (err) {
      this.setState({ error: err })
    }
  }
  async preview() {
    const names = [...this.state.sel]
    try {
      const { items } = await api.migratePreview(names)
      const content = html`<div class="stack">${items.map((it) => html`<div class="stack-sm"><strong>${it.member?.name || it.name}</strong>
        <ul style="margin:0;padding-left:18px"><li>${t.settings.migrateSessionsCount}：${it.sessions?.chats ?? 0} / ${it.sessions?.threads ?? 0}</li>
        ${(it.warnings || []).map((w) => html`<li>${t.settings.migrateWarnings}：${w}</li>`)}</ul></div>`)}</div>`
      showDialog({ title: t.settings.migratePreviewTitle, content })
    } catch (err) {
      toast(err.message, 'error')
    }
  }
  async doImport() {
    this.setState({ busy: true })
    try {
      const flow = await api.migrateImport([...this.state.sel], true)
      this.setState({ flow })
      this.watch = watchFlow(flow, async (f) => {
        this.setState({ flow: f })
        if (f.state === 'done') {
          this.setState({ busy: false, sel: new Set() })
          await Promise.all([this.load(), loadMembers()])
        } else if (f.state === 'failed') this.setState({ busy: false })
      })
    } catch (err) {
      this.setState({ busy: false })
      toast(err.message, 'error')
    }
  }
  render() {
    const { items, error, sel, flow, busy } = this.state
    const title = html`<div class="section-head"><h2>${t.settings.migrate}</h2><ocb-hint text="${t.settings.migrateHint}"></ocb-hint></div>`
    if (error) return html`${title}${errorBlock(error, 'reload')}`
    if (!items) return html`${title}${stateBlock('loading')}`
    if (!items.length) return html`${title}<div class="muted">${t.settings.migrateEmpty}</div>`
    return html`${title}
      <div class="list" data-testid="migrate-list">${items.map((i) => html`<div class="list-item">
        <input type="checkbox" data-act="sel" data-name="${i.name}" aria-label="${i.name}" ${sel.has(i.name) ? 'checked' : ''} ${i.imported ? 'disabled' : ''}>
        <div class="grow"><div style="font-weight:600">${i.name}</div>
          <div class="muted">${[i.hasFeishu ? t.settings.migrateFeishu : '', i.hasGithub ? t.settings.migrateGithub : '', `${t.settings.migrateAllow} ${i.allowlistCount}`, `${t.settings.migrateSessions} ${i.sessionCount}`].filter(Boolean).join(' · ')}</div></div>
        ${i.imported ? html`<span class="pill pill-running"><i class="dot"></i>${t.settings.migrateImported}</span>` : ''}
        ${i.service?.loaded ? html`<button class="btn btn-sm btn-ghost" data-act="uninstall" data-name="${i.name}" title="${t.settings.migrateService}">${t.settings.migrateUninstall}</button>` : ''}
        ${i.service?.backup?.restorable ? html`<button class="btn btn-sm btn-ghost" data-act="restore" data-name="${i.name}" data-testid="migrate-restore">${t.settings.migrateRestore}</button>` : ''}
      </div>`)}</div>
      ${flow ? this.flowView(flow) : ''}
      <div class="row"><button class="btn" data-act="preview" ${sel.size ? '' : 'disabled'}>${t.settings.migratePreview}</button>
        <button class="btn btn-primary" data-act="import" data-testid="migrate-import" ${sel.size && !busy ? '' : 'disabled'}>${busy ? spinner() : ''}${t.settings.migrateImport}</button></div>`
  }
  flowView(f) {
    if (f.state === 'failed') return html`<div class="banner banner-error">${f.error?.message || t.common.errorText}</div>`
    if (f.state === 'done') {
      const r = f.result || {}
      // 没有自动启动的成员要告诉用户下一步：旧服务还在运行时先卸载，缺配置时去补全
      const hint = (m) => (m.startSkipped === 'legacy_running' ? t.settings.migrateStartLegacy : m.startSkipped === 'needs_config' ? t.settings.migrateStartConfig : '')
      return html`<div class="stack-sm" data-testid="migrate-done">
        <div class="banner banner-ok">${t.settings.migrateDone}：${(r.members || []).map((m) => m.name).join('、')}${(r.skipped || []).length ? ` · ${t.settings.migrateSkipped} ${r.skipped.length}` : ''}</div>
        ${(r.members || []).filter((m) => hint(m)).map((m) => html`<div class="banner banner-warn" data-testid="migrate-hint-${m.id}"><span class="grow"><strong>${m.name}</strong> · ${hint(m)}</span><a class="btn btn-sm" href="#/m/${encodeURIComponent(m.id)}/${m.startSkipped === 'needs_config' ? 'directory' : 'identity'}">${t.settings.migrateGoMember}</a></div>`)}
        ${(r.skipped || []).map((x) => html`<div class="banner banner-error">${x.name}：${x.message || x.reason}</div>`)}
      </div>`
    }
    return html`<div class="progress-line">${spinner()}<span>${t.settings.migrateRunning}</span></div>`
  }
  connectedCallback() {
    super.connectedCallback()
    this.addEventListener('change', (e) => {
      const el = e.target
      if (el.dataset?.act !== 'sel') return
      if (el.checked) this.state.sel.add(el.dataset.name)
      else this.state.sel.delete(el.dataset.name)
      this.update()
    })
  }
  actions = {
    reload: () => this.load(),
    sel: () => {},
    preview: () => this.preview(),
    import: () => this.doImport(),
    uninstall: async (_e, el) => {
      if (!(await confirmDialog({ title: t.settings.migrateUninstall, text: t.settings.migrateUninstallConfirm, okText: t.settings.migrateUninstall, danger: true }))) return
      try {
        await api.uninstallLegacyService(el.dataset.name)
        toast(t.settings.migrateUninstalled, 'ok')
        this.load()
      } catch (err) {
        toast(err.message, 'error')
      }
    },
    restore: async (_e, el) => {
      if (!(await confirmDialog({ title: t.settings.migrateRestore, text: t.settings.migrateRestoreConfirm, okText: t.settings.migrateRestore, danger: true }))) return
      try {
        await api.restoreLegacyService(el.dataset.name)
        toast(t.settings.migrateRestored, 'ok')
        this.load()
      } catch (err) {
        toast(err.message, 'error')
      }
    },
  }
}
define('ocb-migrate', OcbMigrate)
