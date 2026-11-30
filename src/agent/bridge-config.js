/**
 * 由成员配置合成 Bridge（src/handler.js）需要的配置对象。
 * 放行闸门（白名单、@ 判定）在协作空间那一层完成，这里只给 handler 行为参数与默认目录。
 */

/** 卡片与看门狗的行为默认值。产品页面暂不开放这些旋钮，统一取默认 */
export const BEHAVIOR_DEFAULTS = Object.freeze({
  streamIntervalMs: 1800,
  showReasoning: false,
  showTools: false,
  maxBodyChars: 6000,
  idleTimeoutMs: 5 * 60_000,
  toolIdleTimeoutMs: 30 * 60_000,
  maxParallel: 2,
  topicContext: true,
  topicContextMessages: 20,
  topicContextChars: 2500,
  promptLayout: 'xml',
})

/** @param {() => import('../daemon/member-schema.js').Member|null} getMember */
export function buildBridgeConfig(getMember) {
  const m0 = getMember()
  return {
    agent: { defaultDirectory: m0?.agent?.cwd || process.cwd() },
    behavior: { ...BEHAVIOR_DEFAULTS },
  }
}

/** Bridge 的能力面板：ACP 下没有 agent 切换、忙时不能注入，权限走卡片 */
export function acpCapabilities(label) {
  return { type: 'acp', label: label || '本地智能体', streaming: true, agents: false, permissions: true, steer: false, oneShot: false, images: false, login: true }
}
