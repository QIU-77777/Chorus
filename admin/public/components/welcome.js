/**
 * 首次引导（#/welcome）：本机还没有 Bot 时进来，列出可添加的本地智能体。
 * 目录本身在 agents.js，向导与目录页共用同一份。
 */
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { navigate } from '../core/router.js'
import { AgentCatalog } from './agents.js'

export function Welcome() {
  return html`<div class="page page-narrow">
    <div class="page-head"><h1>${t.welcome.title}</h1></div>
    <${AgentCatalog} onAdd=${(a) => navigate(`/new?agent=${encodeURIComponent(a.registryId)}`)} />
  </div>`
}
