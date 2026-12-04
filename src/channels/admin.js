import { randomUUID } from 'node:crypto'

/** 把飞书卡片 2.0 摊成 admin 页面需要的标题、正文与按钮。 */
function normalizeCard(card) {
  if (!card || card.type) return card
  const actions = []
  const textOf = (node) => {
    if (!node) return ''
    if (typeof node === 'string') return node
    if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join('\n')
    if (node.tag === 'button') {
      const value = node.value && typeof node.value === 'object' ? node.value : { a: node.value || node.text?.content }
      actions.push({ action: value.a || node.text?.content || 'action', value, label: node.text?.content || value.a || '操作' })
      return ''
    }
    if (node.text) return textOf(node.text)
    if (node.content) return textOf(node.content)
    if (node.elements) return textOf(node.elements)
    if (node.columns) return textOf(node.columns)
    return ''
  }
  const detail = textOf(card.body?.elements || card.elements || [])
  const title = card.header?.title?.content || card.title || ''
  const type = actions.some((a) => a.value?.a === 'perm') ? 'permission' : /队列/.test(title) ? 'queue' : 'info'
  return { type, title, detail, actions, status: 'pending' }
}

/** admin 本地对话的临时消息与卡片。历史消息由 SessionIndex 持久保存。 */
export class AdminTransport {
  constructor({ memberId, emit = () => {}, onCardAction = null }) {
    this.memberId = memberId
    this.emit = emit
    this.onCardAction = onCardAction
    /** @type {Map<string, {id:string, memberId:string, chatId:string, card:object, at:string}>} */
    this.cards = new Map()
    /** @type {Map<string, {id:string, memberId:string, chatId:string, text:string, at:string}>} */
    this.messages = new Map()
  }

  async sendText(chatId, text, _options = {}) {
    const message = { id: `adm_msg_${randomUUID()}`, memberId: this.memberId, chatId, text, at: new Date().toISOString() }
    this.messages.set(message.id, message)
    this.emit('admin.message', { ...message })
    return message.id
  }

  async sendCard(chatId, card, _options = {}) {
    const entry = { id: `adm_card_${randomUUID()}`, memberId: this.memberId, chatId, card: normalizeCard(card), at: new Date().toISOString() }
    this.cards.set(entry.id, entry)
    this.emit('admin.card', { ...entry })
    return entry.id
  }

  async patchCard(cardId, card) {
    const entry = this.cards.get(cardId)
    if (!entry || entry.memberId !== this.memberId) return false
    entry.card = normalizeCard(card)
    entry.at = new Date().toISOString()
    this.emit('admin.card', { ...entry })
    return true
  }

  cardsOf(memberId = this.memberId) {
    return [...this.cards.values()].filter((entry) => entry.memberId === memberId)
  }

  historyOf(memberId = this.memberId) {
    return [...this.messages.values()].filter((entry) => entry.memberId === memberId)
  }

  async dispatchCardAction({ cardId, messageId, chatId, action }) {
    const id = cardId || messageId
    const entry = this.cards.get(id)
    if (!entry || entry.memberId !== this.memberId || entry.chatId !== chatId) throw new Error('admin 卡片不存在')
    if (!this.onCardAction) throw new Error('admin 卡片动作尚未接入')
    return this.onCardAction({ memberId: this.memberId, chatId, userId: 'admin', messageId: id, action })
  }
}
