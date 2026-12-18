/** Bot 页的本地对话：消息历史、输入框与页面内权限卡片。 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { getMember } from '../core/store.js'
import { onEvent } from '../core/events.js'
import { Avatar, BotAvatar, ErrorBlock, Spinner, StateBlock } from '../ui/blocks.js'
import { useStore } from '../core/hooks.js'
import { clockSeconds } from '../core/util.js'

const byId = (items) => [...new Map(items.filter(Boolean).map((item) => [item.id, item])).values()].sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0))

export function BotChat({ memberId, agent }) {
  const member = getMember(memberId)
  useStore(() => JSON.stringify([member?.name, member?.avatar, member?.channels]))
  const [messages, setMessages] = useState([])
  const [cards, setCards] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [cardBusy, setCardBusy] = useState('')
  const endRef = useRef(null)
  const inputRef = useRef(null)

  // 输入框没有拉伸手柄，高度跟着内容走：先归零再量 scrollHeight，拿到的是内容真实高度。
  // 放在 effect 里而不是 onInput，这样发送后清空、失败回填都能回到正确高度。
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [text])

  const reload = async () => {
    setError(null)
    try {
      const result = await api.adminMessages(memberId)
      setMessages((current) => byId([...current, ...(result.messages || [])]))
      setCards((current) => byId([...current, ...(result.cards || [])]))
    } catch (err) {
      setError(err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    reload()
    const offMessage = onEvent('admin.message', (message) => {
      if (message?.memberId === memberId) setMessages((current) => byId([...current, message]))
    })
    const offCard = onEvent('admin.card', (card) => {
      if (card?.memberId === memberId) setCards((current) => byId([...current, card]))
    })
    return () => {
      offMessage()
      offCard()
    }
  }, [memberId])

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'nearest' })
  }, [messages.length, cards.length])

  const send = async () => {
    const value = text.trim()
    if (!value || sending) return
    setSending(true)
    setError(null)
    const temporaryId = `local-${Date.now()}`
    setMessages((current) => [...current, { id: temporaryId, memberId, chatId: `admin:${memberId}`, role: 'user', text: value, at: new Date().toISOString() }])
    setText('')
    try {
      const result = await api.sendAdminMessage(memberId, value)
      setMessages((current) => byId(current.map((message) => (message.id === temporaryId ? { ...message, id: result.messageId } : message))))
    } catch (err) {
      setMessages((current) => current.filter((message) => message.id !== temporaryId))
      setText(value)
      setError(err)
    } finally {
      setSending(false)
    }
  }

  const act = async (card, action) => {
    setCardBusy(card.id)
    setError(null)
    try {
      await api.adminCardAction(memberId, card.id, action.action, action.value || {})
      await reload()
    } catch (err) {
      setError(err)
    } finally {
      setCardBusy('')
    }
  }

  const items = [
    ...messages.map((message) => ({ kind: 'message', at: message.at, data: message })),
    ...cards.map((card) => ({ kind: 'card', at: card.at, data: card })),
  ].sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0))

  return html`<section class="chat card" data-testid="chat-panel">
    <div class="chat-head">
      <${BotAvatar} member=${member} agent=${agent} size=${36} />
      <div class="grow">
        <strong>${member?.name || 'Bot'} · ${t.chat.title}</strong>
        <div class="muted">${t.chat.subtitle}</div>
      </div>
      <span class="tag">${t.connection.adminOnly}</span>
    </div>
    <div class="chat-body" data-testid="chat-messages">
      ${loading ? html`<${StateBlock} kind="loading" />` : null}
      ${!loading && !items.length ? html`<${StateBlock} kind="empty" title=${t.chat.empty} text=${t.chat.emptyText} />` : null}
      ${items.map((item) => item.kind === 'message'
        ? html`<article key=${item.data.id} class=${`msg ${item.data.role === 'user' ? 'user' : 'assistant'}`} data-testid="chat-message">
            <div class="who">${item.data.role === 'user' ? t.chat.you : member?.name || 'Bot'} · ${clockSeconds(item.data.at)}</div>
            <div class="bubble">${item.data.text}</div>
          </article>`
        : html`<${AdminCard} key=${item.data.id} card=${item.data} busy=${cardBusy === item.data.id} onAction=${act} />`)}
      <span ref=${endRef}></span>
    </div>
    ${error ? html`<div class="chat-error"><${ErrorBlock} error=${error} onRetry=${reload} /></div>` : null}
    <form
      class="chat-composer"
      onSubmit=${(event) => {
        event.preventDefault()
        send()
      }}
    >
      <textarea
        ref=${inputRef}
        class="input"
        rows="2"
        data-testid="chat-input"
        aria-label=${t.chat.placeholder}
        placeholder=${t.chat.placeholder}
        value=${text}
        onInput=${(event) => setText(event.target.value)}
        onKeyDown=${(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            send()
          }
        }}
      ></textarea>
      <button class="btn btn-primary" type="submit" data-testid="chat-send" disabled=${sending || !text.trim()}>
        ${sending ? html`<${Spinner} />` : null}${sending ? t.chat.sending : t.chat.send}
      </button>
    </form>
  </section>`
}

function AdminCard({ card, busy, onAction }) {
  const typeLabel = card.type === 'queue' ? t.chat.queue : card.type === 'permission' ? t.chat.approval : card.title
  const actions = card.actions || []
  return html`<article class=${`admin-card admin-card-${card.type || 'info'}`} data-testid="admin-card" data-card-id=${card.id}>
    <div class="admin-card-head">
      <${Avatar} name=${typeLabel} size=${28} />
      <div class="grow">
        <strong>${typeLabel}</strong>
        <div class="muted">${clockSeconds(card.at)}</div>
      </div>
      ${card.status && card.status !== 'pending' ? html`<span class="tag">${card.status === 'done' ? t.chat.actionDone : card.status}</span>` : null}
    </div>
    ${card.title && card.type !== 'queue' ? html`<div class="admin-card-title">${card.title}</div>` : null}
    ${card.detail ? html`<div class="admin-card-detail">${card.detail}</div>` : null}
    ${card.command ? html`<pre class="admin-card-command">${card.command}</pre>` : null}
    ${actions.length && (!card.status || card.status === 'pending')
      ? html`<div class="row">
          ${actions.map((action) => html`<button key=${action.action} class="btn btn-sm" data-testid=${`card-${action.action}`} disabled=${busy} onClick=${() => onAction(card, action)}>${action.label || action.action}</button>`)}
        </div>`
      : null}
  </article>`
}
