/**
 * 首次引导：自动扫描本机的本地智能体，按「可添加 / 去登录 / 更多」分组；选择后进入创建向导。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, loadAgents } from '../core/store.js'
import { StateBlock, ErrorBlock, Spinner, AgentIcon } from '../ui/blocks.js'
import { AgentLogin, InstallBlock, OfficialLink, openAgentLogin } from './agents.js'
import { useStore } from '../core/hooks.js'

const groupOf = (a) => {
  if (a.state === 'ready') return 'available'
  if (a.state === 'needs_login') return 'login'
  return 'more'
}

const welcomeSig = () => {
  if (!store.agentsLoaded) return 'loading'
  if (store.agentsError) return `error:${store.agentsError.message || store.agentsError.code || ''}`
  return JSON.stringify(store.agents.map((a) => [a.registryId, a.name, a.state, a.group || groupOf(a), a.version, a.description]))
}

export function Welcome() {
  useStore(welcomeSig)
  const [scanning, setScanning] = useState(false)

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
    // 扫描结果经 SSE agents.updated 推送；兜底再主动拉一次
    setTimeout(async () => {
      await loadAgents()
      setScanning(false)
    }, 1500)
  }

  const head = html`<div class="page-head">
    <h1>${t.welcome.title}</h1>
    <button class="btn" onClick=${rescan} disabled=${scanning}>
      ${scanning ? html`<${Spinner} />` : null}${scanning ? t.welcome.scanning : t.welcome.rescan}
    </button>
  </div>`

  if (!store.agentsLoaded) return html`<div class="page page-narrow"><${StateBlock} kind="loading" /></div>`
  if (store.agentsError) return html`<div class="page page-narrow">${head}<${ErrorBlock} error=${store.agentsError} onRetry=${() => loadAgents()} /></div>`

  const by = (g) => store.agents.filter((a) => (a.group || groupOf(a)) === g)
  const ready = by('available')
  const login = by('login')
  const more = by('more')

  return html`<div class="page page-narrow">
    ${head}
    <p class="muted">${t.welcome.pick}</p>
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
              <button class="btn btn-primary btn-sm" onClick=${() => navigate(`/new?agent=${encodeURIComponent(a.registryId)}`)}>${t.welcome.add}</button>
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

export { AgentLogin }
