/**
 * 本地智能体相关界面：登录对话框、安装指引、可选中的智能体卡片。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { watchFlow } from '../core/flow.js'
import { loadAgents, store } from '../core/store.js'
import { AgentIcon, Spinner, StateBlock, ErrorBlock } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { copyText } from '../core/util.js'
import { navigate } from '../core/router.js'
import { useStore } from '../core/hooks.js'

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

/** 安装命令块。命令对所有智能体都成立（chorus agent install <id>），所以每一条都有 */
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
  // 版本号直接显示；注册表简介放进标题旁的信息气泡，避免长文本撑开卡片。
  const sub = agent.version ? `${t.welcome.version} ${agent.version}` : ''
  const pick = () => onPick(agent)
  return html`<div
    class="agent-card"
    role="button"
    tabindex="0"
    aria-pressed=${String(selected)}
    onClick=${pick}
    onKeyDown=${(event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      pick()
    }}
  >
    <${AgentIcon} agent=${agent} />
    <span class="meta"
      ><span class="t"
        >${agent.name}${agent.description ? html`<${Hint} text=${agent.description} mark="!" />` : null}</span
      ><br /><span class="d ellipsis" title=${sub}>${sub}</span></span
    >
  </div>`
}

const groupOfAgent = (a) => {
  if (a.state === 'ready') return 'available'
  if (a.state === 'needs_login') return 'login'
  return 'more'
}

/**
 * 本地智能体目录：可添加 / 去登录 / 更多 三组。
 * 「添加」与「去登录」的动作交给调用方，向导与目录页各自决定点完之后去哪。
 */
export function AgentCatalog({ onAdd }) {
  const [scanning, setScanning] = useState(false)
  useStore(() => JSON.stringify(store.agents.map((a) => [a.registryId, a.name, a.state, a.group || groupOfAgent(a), a.version, a.description])))

  useEffect(() => {
    if (!store.agentsLoaded) loadAgents()
  }, [])

  const rescan = async () => {
    setScanning(true)
    try {
      await api.scanAgents()
    } catch {
      // 扫描失败也要复位按钮；结果还会经 agents.updated 推送
    }
    setTimeout(async () => {
      await loadAgents()
      setScanning(false)
    }, 1500)
  }

  if (!store.agentsLoaded) return html`<${StateBlock} kind="loading" />`
  if (store.agentsError) return html`<${ErrorBlock} error=${store.agentsError} onRetry=${() => loadAgents()} />`

  const by = (g) => store.agents.filter((a) => (a.group || groupOfAgent(a)) === g)
  const ready = by('available')
  const login = by('login')
  const more = by('more')

  return html`<div class="stack">
    <div class="row">
      <span class="grow muted">${t.welcome.pick}</span>
      <button class="btn" onClick=${rescan} disabled=${scanning}>
        ${scanning ? html`<${Spinner} />` : null}${scanning ? t.welcome.scanning : t.welcome.rescan}
      </button>
    </div>
    <div class="group-title">${t.welcome.groupReady}</div>
    ${ready.length
      ? html`<div class="agents">
          ${ready.map(
            (a) => html`<div class="agent-card" key=${a.registryId}>
              <${AgentIcon} agent=${a} />
              <span class="meta"
                ><span class="t">${a.name}</span><br /><span class="d ellipsis"
                  >${a.version ? `${t.welcome.version} ${a.version}` : a.description || ''}</span
                ></span
              >
              <button class="btn btn-primary btn-sm" onClick=${() => onAdd(a)} data-testid=${`add-${a.registryId}`}>${t.welcome.add}</button>
            </div>`,
          )}
        </div>`
      : html`<${StateBlock} kind="empty" title=${t.welcome.noneReady} text=${t.welcome.noneReadyText} />`}
    ${login.length
      ? html`<div class="group-title">${t.welcome.groupLogin}</div>
          <div class="agents">
            ${login.map(
              (a) => html`<div class="agent-card" key=${a.registryId}>
                <${AgentIcon} agent=${a} />
                <span class="meta"
                  ><span class="t">${a.name}</span><br /><span class="d ellipsis">${a.description || ''}</span></span
                >
                <button
                  class="btn btn-sm"
                  onClick=${async () => {
                    await openAgentLogin(a)
                    loadAgents()
                  }}
                  >${t.welcome.login}</button
                >
              </div>`,
            )}
          </div>`
      : null}
    ${more.length
      ? html`<details class="fold" style="margin-top:22px">
          <summary>${t.welcome.groupMore} · ${more.length}</summary>
          <div class="fold-body stack">
            ${more.map(
              (a) => html`<div class="stack-sm" key=${a.registryId}>
                <div class="row">
                  <${AgentIcon} agent=${a} />
                  <div class="grow">
                    <div class="t">${a.name}</div>
                    <div class="agent-desc">
                      <span class="muted ellipsis" title=${a.description || undefined}>${a.description || ''}</span>
                      <${OfficialLink} agent=${a} class="agent-link" />
                    </div>
                  </div>
                </div>
                <${InstallBlock} agent=${a} />
              </div>`,
            )}
          </div>
        </details>`
      : null}
  </div>`
}

/** 本地智能体目录页（#/agents）：登录、安装与「用它建一个 Bot」都在这里 */
export function AgentsPage() {
  return html`<div class="page page-narrow">
    <div class="page-head"><h1>${t.agent.title}</h1></div>
    <${AgentCatalog} onAdd=${(a) => navigate(`/new?agent=${encodeURIComponent(a.registryId)}`)} />
  </div>`
}
