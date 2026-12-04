/** Bot 工作台：本地对话与活动摘要并排，展开后查看完整活动记录。 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { IconBack } from '../ui/icons.js'
import { BotChat } from './bot-chat.js'
import { ActivityPanel } from './bot-activity.js'

export function WorkspacePanel({ memberId, agent }) {
  const [expanded, setExpanded] = useState(false)
  const activityRef = useRef(null)

  useEffect(() => {
    if (expanded) return
    let secondFrame = 0
    const firstFrame = requestAnimationFrame(() => {
      if (activityRef.current) activityRef.current.scrollTop = 0
      secondFrame = requestAnimationFrame(() => {
        if (activityRef.current) activityRef.current.scrollTop = 0
      })
    })
    return () => {
      cancelAnimationFrame(firstFrame)
      cancelAnimationFrame(secondFrame)
    }
  }, [expanded])

  return html`<section data-testid="workspace-panel">
    <div class="workspace-grid" hidden=${expanded}>
      <div class="workspace-chat"><${BotChat} memberId=${memberId} agent=${agent} /></div>
      <aside ref=${activityRef} class="workspace-activity" aria-label=${t.bot.tabs.workspace}>
        <${ActivityPanel} memberId=${memberId} agent=${agent} compact onExpand=${() => setExpanded(true)} />
      </aside>
    </div>
    ${expanded
      ? html`<div class="stack">
          <div><button class="btn btn-sm" data-testid="workspace-back" onClick=${() => setExpanded(false)}><${IconBack} /> ${t.workspace.back}</button></div>
          <${ActivityPanel} memberId=${memberId} agent=${agent} />
        </div>`
      : null}
  </section>`
}
