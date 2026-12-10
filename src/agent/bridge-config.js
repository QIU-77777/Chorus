/**
 * 由成员配置合成 Bridge（src/handler.js）需要的配置对象。
 * 放行闸门（白名单、@ 判定）在协作空间那一层完成，这里只给 handler 行为参数、
 * 提示词文档与默认目录。
 */
import { BUILTIN_PROMPTS_PATH, loadPrompts } from '../prompt-blocks.js'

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
  emptyAnswerGraceMs: 5_000,
})

/**
 * @param {() => import('../daemon/member-schema.js').Member|null} getMember
 * @param {{promptsPath?:string|null, groupRule?:(chatId:string)=>string, warn?:(msg:string)=>void,
 *   defaultDirectory?:string|null, getProfile?:() => object|null}} [deps]
 *   promptsPath  用户覆盖的 prompts.json（`<CHORUS_HOME>/prompts.json`），缺省只用内置默认
 *   groupRule    读某个群的规则（见 src/group-rules.js）；每回合现读，改完下一条消息生效
 *   warn         覆盖文件有问题的提示去处（写进成员日志）
 *   defaultDirectory  环境主目录：每个新会话的默认 cwd
 *   getProfile   当前档案；分工与要求每回合现读，改完下一条消息生效
 */
export function buildBridgeConfig(getMember, deps = {}) {
  // 用户改坏了覆盖文件时只喊一次：getPrompts 每条消息都要调，重复刷日志没人看得下去
  let announced = ''
  return {
    agent: { defaultDirectory: deps.defaultDirectory || getMember()?.agent?.cwd || process.cwd() },
    behavior: { ...BEHAVIOR_DEFAULTS },
    // 接力上限：Bot 之间互相 @ 的连续轮次上限，热生效（每回合现读成员配置）
    get botChainLimit() { return getMember()?.feishu?.bots?.maxChain ?? 5 },
    /** 团队规则：内置 prompts.json 叠加用户覆盖，按 mtime 缓存 */
    getPrompts: () => {
      const { doc, warnings } = loadPrompts(BUILTIN_PROMPTS_PATH, deps.promptsPath || null)
      const said = warnings.join('；')
      if (said !== announced) {
        announced = said
        if (said) deps.warn?.(`提示词覆盖有问题：${said}`)
      }
      return doc
    },
    /** 个性规则：档案里的 agent.role / agent.instructions，每回合现读 */
    getPersona: () => {
      // 档案由 ctx.profiles 提供；直接构造配置时（测试、脚本）也可以传带 agent 的对象
      const agent = (deps.getProfile ? deps.getProfile() : getMember())?.agent || {}
      return { role: agent.role || '', instructions: agent.instructions || '' }
    },
    /** 群规则：这个智体在这个群里的共同约束 */
    getGroupRules: (chatId) => (deps.groupRule ? deps.groupRule(chatId) : ''),
  }
}

/** Bridge 的能力面板：ACP 下没有 agent 切换、忙时不能注入，权限走卡片 */
export function acpCapabilities(label) {
  return { type: 'acp', label: label || '本地智能体', streaming: true, agents: false, permissions: true, steer: false, oneShot: false, images: false, login: true }
}
