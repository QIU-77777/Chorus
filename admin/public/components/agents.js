/**
 * 本地智能体相关界面：登录对话框、安装指引、可选中的智能体卡片。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { watchFlow } from '../core/flow.js'
import { loadAgents } from '../core/store.js'
import { AgentIcon, Spinner } from '../ui/blocks.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { copyText } from '../core/util.js'

/** 登录流程：按能力走 ACP 登录 flow，或提示去终端登录 */
export function AgentLogin({ agent }) {
  const close = useDialogClose()
  const [flow, setFlow] = useState(null)
  const [error, setError] = useState(null)
  const [starting, setStarting] = useState(false)
  const watch = useRef(null)

  const stopFlow = () => {
    watch.current?.stop()
    watch.current = null
  }

  const start = async (methodId) => {
    setStarting(true)
    setError(null)
    try {
      const f = await api.agentLogin(agent.registryId, methodId)
      setFlow(f)
      setStarting(false)
      watch.current = watchFlow(f, (next) => {
        setFlow(next)
        if (next.state === 'done') {
          loadAgents()
          toast(t.welcome.loginDone, 'ok')
          setTimeout(() => close(true), 900)
        }
      })
    } catch (err) {
      setError(err)
      setStarting(false)
    }
  }

  useEffect(() => {
    if (agent.loginCapability === 'acp' && (agent.authMethods || []).length <= 1) start(agent.authMethods?.[0]?.id)
    return stopFlow
  }, [])

  const rescan = async () => {
    try {
      await api.scanAgents()
    } catch {
      // 扫描失败时仍然关闭对话框：用户可以在欢迎页再点一次重新扫描
    }
    close(false)
  }

  if (agent.loginCapability !== 'acp') {
    return html`<div class="stack">
      <p>${t.welcome.loginTerminal}</p>
      <div class="dlg-actions"><button class="btn btn-primary" onClick=${rescan}>${t.welcome.rescan}</button></div>
    </div>`
  }
  if ((agent.authMethods || []).length > 1 && !flow && !starting && !error) {
    return html`<div class="stack-sm">
      ${agent.authMethods.map((m) => html`<button key=${m.id} class="option-card" onClick=${() => start(m.id)}><span class="t">${m.name}</span></button>`)}
    </div>`
  }
  if (error) {
    return html`<div class="banner banner-error">${error.message}</div>
      <div class="dlg-actions"><button class="btn" onClick=${() => start()}>${t.common.retry}</button></div>`
  }
  if (flow?.state === 'failed') {
    return html`<div class="banner banner-error">${flow.error?.message || t.common.errorText}</div>
      <div class="dlg-actions"><button class="btn" onClick=${() => start()}>${t.common.retry}</button></div>`
  }
  if (flow?.state === 'done') return html`<div class="banner banner-ok">${t.welcome.loginDone}</div>`
  const d = flow?.data || {}
  return html`<div class="stack">
    ${d.message ? html`<p>${d.message}</p>` : null}
    ${d.code
      ? html`<div><div class="muted">${t.welcome.loginCode}</div><div class="big-code">${d.code}</div></div>`
      : null}
    ${d.url
      ? html`<div><a class="btn btn-primary" href=${d.url} target="_blank" rel="noopener noreferrer">${t.welcome.loginOpen}</a></div>`
      : null}
    <div class="progress-line"><${Spinner} /><span>${t.welcome.loginWaiting}</span></div>
  </div>`
}

export function openAgentLogin(agent) {
  return showDialog({ title: `${t.welcome.loginTitle} · ${agent.name}`, content: html`<${AgentLogin} agent=${agent} />` }).result
}

/** 安装命令块。命令对所有智能体都成立（ocb agent install <id>），所以每一条都有 */
export function InstallBlock({ agent }) {
  const g = agent.installGuide || {}
  if (!g.command) return html`<p class="muted">${t.welcome.install}</p>`
  return html`<div class="install-cmd">
    <code>${g.command}</code><button class="btn btn-sm" onClick=${() => handleCopyCmd(g.command)}>${t.common.copy}</button>
  </div>`
}

/** 名称行右侧的官方说明链接；没有官网地址就不占位 */
export function OfficialLink({ agent, class: cls = '' }) {
  const url = agent.installGuide?.url
  if (!url) return null
  return html`<a class=${cls} href=${url} target="_blank" rel="noopener noreferrer">${t.welcome.installLink}</a>`
}

export async function handleCopyCmd(cmd) {
  if (await copyText(cmd)) toast(t.common.copied)
}

/** 可选中的智能体卡片（向导里选本地智能体用） */
export function AgentCard({ agent, onPick, selected = false }) {
  return html`<button type="button" class="agent-card" onClick=${() => onPick(agent)} aria-pressed=${String(selected)}>
    <${AgentIcon} agent=${agent} />
    <span class="meta"
      ><span class="t">${agent.name}</span><br /><span class="d ellipsis">${agent.description || ''}</span></span
    >
  </button>`
}
