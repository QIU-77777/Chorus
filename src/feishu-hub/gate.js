/**
 * 消息闸门：决定一条已确认「@ 了我（或私聊）」的消息能否进入 handler。
 *
 * 两套身份分开判：
 *  - 用户（真人）：按 access.mode 四档 + 自定义名单，身份键是 open_id；
 *  - Bot：群内 mention 默认允许，私聊拒绝，不再应用总开关、黑名单或 app_id 门禁。
 *
 * 全部是纯判断，成员配置由调用方每次现读，改了立即生效。
 */

/** 模式对「用户」的默认放行范围：群里是否放行陌生人、私聊是否放行陌生人 */
export const USER_POLICY = {
  owner: { group: 'owner', private: 'owner' },
  custom: { group: 'listed', private: 'listed' },
  chat: { group: 'anyone', private: 'owner' },
  all: { group: 'anyone', private: 'anyone' },
}

/**
 * @param {object} p
 * @param {object} p.feishu        member.feishu 的当前值
 * @param {string} p.userId        发送者 open_id（本应用视角）
 * @param {string|null} p.selfOpenId
 * @param {boolean} p.isBot
 * @param {boolean} p.isGroup
 * @returns {{allow:boolean, reason:string}}
 */
export function decide({ feishu, userId, selfOpenId, isBot, isGroup }) {
  // 自己发出来的消息（含卡片回流）一律不收，与发送者类型无关
  if (selfOpenId && userId === selfOpenId) return { allow: false, reason: 'self' }

  if (isBot) {
    // Bot 只在群内触发；私聊没有群上下文，保持拒绝。
    if (!isGroup) return { allow: false, reason: 'bot_in_private' }
    return { allow: true, reason: 'bot_same_chat' }
  }

  const mode = feishu?.access?.mode || 'owner'
  const policy = USER_POLICY[mode] || USER_POLICY.owner
  const scope = policy[isGroup ? 'group' : 'private']
  if (scope === 'anyone') return { allow: true, reason: `mode_${mode}` }
  if (scope === 'owner') {
    if (!feishu?.ownerOpenId) return { allow: false, reason: 'no_owner' }
    return userId === feishu.ownerOpenId ? { allow: true, reason: 'owner' } : { allow: false, reason: 'not_owner' }
  }
  const list = feishu?.access?.allowFrom || []
  if (!list.length) return { allow: false, reason: 'empty_allow_list' }
  return list.includes(userId) ? { allow: true, reason: 'allow_from' } : { allow: false, reason: 'not_in_allow_list' }
}
