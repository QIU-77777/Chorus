/**
 * 待处理（docs/product/bot-admin.md §6.8）：四类待办按严重程度排，每类可折叠。
 * 批准项在页面里直接作答；答复送达不明与被接力上限拦下写「已知悉」；需要处理直达修复位置。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, loadInbox, inboxTotal, getMember } from '../core/store.js'
import { useStore } from '../core/hooks.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { toast } from '../ui/toast.js'
import { botHref, runHref } from '../core/router.js'
import { relTime, chatAppLink, copyText } from '../core/util.js'

const GROUPS = ['approval', 'attention', 'uncertain', 'chain']

const inboxSig = () => JSON.stringify([store.inbox.counts, store.inbox.items.map((i) => [i.id, i.title, i.at]), store.inboxLoaded, store.inboxError?.message || null])

export function InboxPage() {
  useStore(inboxSig)
  const [busy, setBusy] = useState([])

  useEffect(() => {
    loadInbox()
  }, [])

  const head = html`<div class="page-head">
    <h1>${t.inbox.title}</h1>
    <span class="muted" data-testid="inbox-count">${t.inbox.count.replace('{n}', inboxTotal())}</span>
  </div>`

  const withBusy = async (id, fn) => {
    setBusy((b) => [...b, id])
    try {
      await fn()
    } finally {
      setBusy((b) => b.filter((x) => x !== id))
    }
  }

  const answer = (item, decision) =>
    withBusy(item.id, async () => {
      try {
        await api.answerApproval(item.requestId, decision)
        toast(t.inbox.acked, 'ok')
        await loadInbox()
      } catch (err) {
        toast(err.code === 'approval_gone' ? t.inbox.approvalGone : err.message, 'error')
        await loadInbox()
      }
    })

  const ack = (item) =>
    withBusy(item.id, async () => {
      try {
        await api.ackInbox(item.id)
        toast(t.inbox.acked, 'ok')
        await loadInbox()
      } catch (err) {
        toast(err.message, 'error')
      }
    })

  if (!store.inboxLoaded) return html`<div class="page">${head}<${StateBlock} kind="loading" /></div>`
  if (store.inboxError && !store.inbox.items.length) return html`<div class="page">${head}<${ErrorBlock} error=${store.inboxError} onRetry=${() => loadInbox()} /></div>`
  if (!store.inbox.items.length) {
    return html`<div class="page">${head}<${StateBlock} kind="empty" icon="✓" title=${t.inbox.allClear} text=${t.inbox.emptyText} /></div>`
  }

  return html`<div class="page">
    ${head}
    <div class="stack">
      ${GROUPS.map((type) => {
        const items = store.inbox.items.filter((i) => i.type === type)
        return html`<details class="fold inbox-group" key=${type} open data-type=${type} data-count=${items.length}>
          <summary>${t.inbox.group[type]} · ${items.length}</summary>
          <div class="fold-body stack-sm">
            ${items.map(
              (item) => html`<div class="inbox-item" key=${item.id} data-id=${item.id} data-type=${item.type}>
                <div class="grow">
                  <div class="ellipsis">
                    <strong>${item.memberName}</strong>
                    ${item.type === 'approval'
                      ? ` ${t.inbox.approvalTitle.replace('{tool}', item.title)}`
                      : item.type === 'attention'
                        ? ` ${item.title || ''}${item.detail ? ` · ${item.detail}` : ''}`
                        : ` ${item.title || ''}`}
                  </div>
                  <div class="muted ellipsis">
                    ${[item.chatName, item.type === 'approval' ? item.detail : null, relTime(item.at)].filter(Boolean).join(' · ')}
                  </div>
                </div>
                ${item.type === 'approval'
                  ? html`<button class="btn btn-sm btn-primary" onClick=${() => answer(item, 'allow')} disabled=${busy.includes(item.id)} data-testid="approval-allow">${t.inbox.allow}</button>
                      <button class="btn btn-sm" onClick=${() => answer(item, 'deny')} disabled=${busy.includes(item.id)} data-testid="approval-deny">${t.inbox.deny}</button>
                      ${item.chatId ? html`<a class="btn btn-sm btn-ghost" href=${chatAppLink(item.chatId, getMember(item.memberId)?.feishu?.domain)} target="_blank" rel="noopener noreferrer">${t.inbox.openFeishu}</a>` : null}`
                  : null}
                ${item.type === 'attention'
                  ? html`<a class="btn btn-sm" href=${botHref(item.memberId, item.fix || 'profile')} data-testid="inbox-fix">${t.inbox.fix}</a>`
                  : null}
                ${item.type === 'uncertain' && item.detail
                  ? html`<button class="btn btn-sm" onClick=${async () => (await copyText(item.detail)) && toast(t.common.copied)} data-testid="inbox-copy">${t.inbox.copyText}</button>`
                  : null}
                ${item.type === 'uncertain' || item.type === 'chain'
                  ? html`${item.chatId ? html`<a class="btn btn-sm" href=${chatAppLink(item.chatId, getMember(item.memberId)?.feishu?.domain)} target="_blank" rel="noopener noreferrer">${t.inbox.openFeishu}</a>` : null}
                      ${item.runId ? html`<a class="btn btn-sm" href=${runHref(item.memberId, item.runId)} data-testid="inbox-run">${t.activity.open}</a>` : null}
                      ${item.type === 'chain' ? html`<a class="btn btn-sm btn-ghost" href=${botHref(item.memberId, 'collaborate')}>${t.inbox.raiseChain}</a>` : null}
                      <button class="btn btn-sm" onClick=${() => ack(item)} disabled=${busy.includes(item.id)} data-testid="inbox-ack">${t.inbox.ack}</button>`
                  : null}
              </div>`,
            )}
            ${items.length ? null : html`<div class="muted">${t.inbox.emptyGroup}</div>`}
          </div>
        </details>`
      })}
    </div>
  </div>`
}
