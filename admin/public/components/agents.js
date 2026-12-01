/**
 * 本地智能体相关界面：登录对话框、三态分组（可添加 / 去登录 / 更多）、安装指引。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html } from '../core/util.js'
import { api } from '../core/api.js'
import { watchFlow } from '../core/flow.js'
import { loadAgents } from '../core/store.js'
import { agentAvatar, showDialog, closeDialog, spinner, toast } from './ui.js'
import { copyText } from '../core/util.js'

export const agentIcon = (a, size = 40) => agentAvatar(a, { size })

/** 登录流程：按能力走 ACP 登录 flow，或提示去终端登录 */
class OcbAgentLogin extends OcbElement {
  mount() {
    this.state = { flow: null, error: null, starting: false, methodId: null }
    this.own(() => this.watch?.stop())
    const a = this.agent
    if (a.loginCapability === 'acp' && (a.authMethods || []).length <= 1) this.start(a.authMethods?.[0]?.id)
  }
  async start(methodId) {
    this.setState({ starting: true, error: null })
    try {
      const flow = await api.agentLogin(this.agent.registryId, methodId)
      this.setState({ flow, starting: false })
      this.watch = watchFlow(flow, (f) => {
        this.setState({ flow: f })
        if (f.state === 'done') {
          loadAgents()
          toast(t.welcome.loginDone, 'ok')
          setTimeout(() => closeDialog(this, true), 900)
        }
      })
    } catch (err) {
      this.setState({ error: err, starting: false })
    }
  }
  render() {
    const a = this.agent
    const { flow, error, starting } = this.state
    if (a.loginCapability !== 'acp') {
      return html`<div class="stack"><p>${t.welcome.loginTerminal}</p><div class="dlg-actions"><button class="btn btn-primary" data-act="rescan">${t.welcome.rescan}</button></div></div>`
    }
    if ((a.authMethods || []).length > 1 && !flow && !starting && !error) {
      return html`<div class="stack-sm">${a.authMethods.map((m) => html`<button class="option-card" data-act="method" data-id="${m.id}"><span class="t">${m.name}</span></button>`)}</div>`
    }
    if (error) return html`<div class="banner banner-error">${error.message}</div><div class="dlg-actions"><button class="btn" data-act="retry">${t.common.retry}</button></div>`
    if (flow?.state === 'failed') return html`<div class="banner banner-error">${flow.error?.message || t.common.errorText}</div><div class="dlg-actions"><button class="btn" data-act="retry">${t.common.retry}</button></div>`
    if (flow?.state === 'done') return html`<div class="banner banner-ok">${t.welcome.loginDone}</div>`
    const d = flow?.data || {}
    return html`<div class="stack">
      ${d.message ? html`<p>${d.message}</p>` : ''}
      ${d.code ? html`<div><div class="muted">${t.welcome.loginCode}</div><div class="big-code">${d.code}</div></div>` : ''}
      ${d.url ? html`<div><a class="btn btn-primary" href="${d.url}" target="_blank" rel="noopener noreferrer">${t.welcome.loginOpen}</a></div>` : ''}
      <div class="progress-line">${spinner()}<span>${t.welcome.loginWaiting}</span></div>
    </div>`
  }
  actions = {
    method: (_e, el) => this.start(el.dataset.id),
    retry: () => this.start(this.state.methodId),
    rescan: async () => {
      try {
        await api.scanAgents()
      } catch {}
      closeDialog(this, false)
    },
  }
}
define('ocb-agent-login', OcbAgentLogin)

export function openAgentLogin(agent) {
  const el = document.createElement('ocb-agent-login')
  el.agent = agent
  return showDialog({ title: `${t.welcome.loginTitle} · ${agent.name}`, content: el }).result
}

/** 安装指引（折叠在「更多」里的未安装智能体） */
/** 安装命令块。命令对所有智能体都成立（ocb agent install <id>），所以每一条都有 */
export function installBlock(a) {
  const g = a.installGuide || {}
  if (!g.command) return html`<p class="muted">${t.welcome.install}</p>`
  return html`<div class="install-cmd"><code>${g.command}</code><button class="btn btn-sm" data-act="copy-cmd" data-cmd="${g.command}">${t.common.copy}</button></div>`
}

/** 名称行右侧的官方说明链接；没有官网地址就不占位 */
export function officialLink(a, cls = '') {
  const url = a.installGuide?.url
  if (!url) return ''
  return html`<a class="${cls}" href="${url}" target="_blank" rel="noopener noreferrer">${t.welcome.installLink}</a>`
}

export async function handleCopyCmd(el) {
  if (await copyText(el.dataset.cmd)) toast(t.common.copied)
}

/** 可选中的智能体卡片 */
export function agentCard(a, { act, selected = false, tag = 'button', extra = '' } = {}) {
  const inner = html`${agentIcon(a)}<span class="meta"><span class="t">${a.name}</span><br><span class="d ellipsis">${a.description || ''}</span></span>${extra}`
  if (tag === 'div') return html`<div class="agent-card">${inner}</div>`
  return html`<button type="button" class="agent-card" data-act="${act}" data-id="${a.registryId}" aria-pressed="${String(selected)}">${inner}</button>`
}
