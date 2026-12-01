/**
 * 消息闸门：决定一条已确认「@ 了我（或私聊）」的消息能否进入 handler。
 *
 * 两套身份分开判：
 *  - 用户（真人）：按 access.mode 四档 + 自定义名单，身份键是 open_id；
 *  - 机器人（飞书应用）：按 bots.members / bots.external，身份键是 app_id。
 *    机器人在不同应用视角下的 open_id 不同，用 open_id 做白名单会随应用漂移。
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
 * @param {{memberId:string, appId:string}|null} p.peer  发送者若是本守护进程里的另一个成员
 * @param {string} p.senderAppId   机器人发送者的 app_id（用户消息为空）
 * @returns {{allow:boolean, reason:string}}
 */
export function decide({ feishu, userId, selfOpenId, isBot, isGroup, peer = null, senderAppId = '' }) {
  if (!isBot && selfOpenId && userId === selfOpenId) return { allow: false, reason: 'self' }

  if (isBot) {
    if (peer) {
      if (!isGroup) return { allow: false, reason: 'peer_in_private' }
      if (feishu?.bots?.members !== 'allow') return { allow: false, reason: 'peer_blocked' }
      return { allow: true, reason: 'peer' }
    }
    const external = feishu?.bots?.external || 'block'
    if (external === 'block') return { allow: false, reason: 'external_blocked' }
    if (external === 'listed') {
      const appId = senderAppId || ''
      if (!appId || !(feishu?.bots?.allowAppIds || []).includes(appId)) return { allow: false, reason: 'external_not_listed' }
    }
    return isGroup ? { allow: true, reason: 'external_bot' } : { allow: false, reason: 'external_bot_in_private' }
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
