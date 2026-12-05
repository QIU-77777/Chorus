import * as cards from '../cards.js'
import { AdminTransport } from './admin.js'

/** 按会话前缀选择发送频道。Bridge、队列与运行记录仍然只有一份。 */
export class ChannelTransport {
  constructor({ memberId, feishu, emit = () => {}, onCardAction = null, admin = null }) {
    this.memberId = memberId
    this.feishu = feishu
    this.admin = admin || new AdminTransport({
      memberId,
      emit,
      onCardAction: onCardAction ? (action) => onCardAction(action) : null,
    })
    this.label = feishu?.label || '本地对话'
    this.cards = cards
    this.workspace = feishu ? 'feishu' : 'admin'
  }

  #isAdmin(chatId) {
    return String(chatId).startsWith('admin:')
  }

  #feishu() {
    if (!this.feishu) throw new Error('这个 Bot 未连接飞书')
    return this.feishu
  }

  async sendText(chatId, text, options = {}) {
    return this.#isAdmin(chatId) ? this.admin.sendText(chatId, text, options) : this.#feishu().sendText(chatId, text, options)
  }

  async sendCard(chatId, card, options = {}) {
    return this.#isAdmin(chatId) ? this.admin.sendCard(chatId, card, options) : this.#feishu().sendCard(chatId, card, options)
  }

  async sendDirectText(openId, text, options = {}) {
    return this.#feishu().sendDirectText(openId, text, options)
  }

  async sendDirectCard(openId, card, options = {}) {
    return this.#feishu().sendDirectCard(openId, card, options)
  }

  async patchCard(cardId, card) {
    if (this.admin.cardsOf().some((entry) => entry.id === cardId)) return this.admin.patchCard(cardId, card)
    return this.#feishu().patchCard(cardId, card)
  }

  // TaskDelivery 传进来的是消息 id。admin 消息 id 带本地前缀，表情接口直接跳过。
  async setTaskStatus(messageId, status) {
    return String(messageId).startsWith('adm_msg_') ? null : this.#feishu().setTaskStatus(messageId, status)
  }

  async clearTaskStatus(messageId, reactionId) {
    if (!String(messageId).startsWith('adm_msg_')) await this.#feishu().clearTaskStatus(messageId, reactionId)
  }

  async findTaskStatus(messageId, status) {
    return String(messageId).startsWith('adm_msg_') ? null : this.#feishu().findTaskStatus(messageId, status)
  }

  splitText(text) {
    return this.feishu?.splitText?.(text) || [text]
  }

  nameOf(openId) {
    return this.feishu?.nameOf?.(openId) || ''
  }

  resolveMentions(chatId, text) {
    if (this.#isAdmin(chatId) || !this.feishu?.resolveMentions) return Promise.resolve(text)
    return this.feishu.resolveMentions(chatId, text)
  }

  taskIdentity() {
    return { ownerId: this.feishu?.taskIdentity?.().ownerId || `admin:${this.memberId}`, memberId: this.memberId }
  }

  async dispatchCardAction(context) {
    return this.admin.dispatchCardAction(context)
  }
}
