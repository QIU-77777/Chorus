/**
 * 消息闸门：每个成员一份，决定一条已确认「@ 了我（或私聊）」的消息能否进入 handler。
 * 全部是纯判断，成员配置由调用方每次现读，allowFrom 等热生效字段改了立即起作用。
 */

/** 谁能使唤这个成员：allowFrom；空时退回创建者；两者都空则无人可用 */
export function effectiveAllowFrom(feishu) {
  if (feishu?.allowFrom?.length) return feishu.allowFrom
  return feishu?.ownerOpenId ? [feishu.ownerOpenId] : []
}

/**
 * @param {object} p
 * @param {object} p.feishu      member.feishu 的当前值
 * @param {string} p.userId      发送者 open_id（本应用视角）
 * @param {string|null} p.selfOpenId
 * @param {boolean} p.isBot
 * @param {boolean} p.isGroup
 * @param {{memberId:string}|null} p.peer  发送者若是本守护进程里的另一个成员
 * @returns {{allow:boolean, reason:string}}
 */
export function decide({ feishu, userId, selfOpenId, isBot, isGroup, peer }) {
  if (selfOpenId && userId === selfOpenId) return { allow: false, reason: 'self' }
  if (isBot) {
    // 其他机器人只在群里、且只有对方是本守护进程的成员、本成员开了「对其他成员可见」才放行；
    // 陌生机器人一律不理，否则任何人拉个机器人进群就能使唤本地智能体
    if (!isGroup) return { allow: false, reason: 'bot_in_private' }
    if (!feishu.visibleToMembers) return { allow: false, reason: 'not_visible_to_members' }
    if (!peer) return { allow: false, reason: 'unknown_bot' }
    return { allow: true, reason: 'peer' }
  }
  const allow = effectiveAllowFrom(feishu)
  if (!allow.length) return { allow: false, reason: 'no_allowed_users' }
  if (!allow.includes(userId)) return { allow: false, reason: 'not_in_allow_from' }
  return { allow: true, reason: 'allow_from' }
}
