import { randomUUID } from 'node:crypto'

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
    const entry = { id: `adm_card_${randomUUID()}`, memberId: this.memberId, chatId, card, at: new Date().toISOString() }
    this.cards.set(entry.id, entry)
    this.emit('admin.card', { ...entry })
    return entry.id
  }

  async patchCard(cardId, card) {
    const entry = this.cards.get(cardId)
    if (!entry || entry.memberId !== this.memberId) return false
    entry.card = card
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
