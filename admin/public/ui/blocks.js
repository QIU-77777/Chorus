/**
 * 通用界面块：头像、状态标签、状态字形、运行结果、二维码、转圈、空/加载/错误三态。
 *
 * class 名与文案沿用迁移前的约定，样式仍然由 styles.css 决定。
 */
import { html } from './html.js'
import { t } from './i18n.js'
import { qrSvg } from '../core/qr.js'
import { brandOf } from '../core/brands.js'
import { store } from '../core/store.js'
import { initial, hue } from '../core/util.js'
import { outcomeText, outcomeKind } from '../core/runfmt.js'

export let avatarPresets = []
try {
  const response = await fetch(new URL('../avatars.json', import.meta.url))
  if (response.ok) avatarPresets = await response.json()
} catch {}

export const presetAvatar = (avatar) => avatarPresets.find((item) => item.preset === avatar?.preset) || null

/** Chorus 默认 Bot 头像：机器人图标。
 *  内联而不是 <img>：图片上下文里 SVG 拿不到 currentColor，颜色没法跟主题走。
 *  viewBox 0 0 1024 1024，尺寸交给 CSS（宽高都按 --s 的比例）。 */
const BOT_ICON = html`<svg class="avatar-default-mark" viewBox="0 0 1024 1024" fill="currentColor" aria-hidden="true" focusable="false"
  ><path d="M554.666667 251.733333V341.333333h341.333333v426.666667H170.666667V341.333333h341.333333V251.733333c-25.6-8.533333-42.666667-34.133333-42.666667-59.733333 0-34.133333 29.866667-64 64-64s64 29.866667 64 64c0 29.866667-17.066667 51.2-42.666666 59.733333zM512 384H213.333333v341.333333h640V384h-341.333333z m-384 85.333333v213.333334H85.333333v-213.333334h42.666667z m853.333333 0v213.333334h-42.666666v-213.333334h42.666666zM384 597.333333c-25.6 0-42.666667-17.066667-42.666667-42.666666s17.066667-42.666667 42.666667-42.666667 42.666667 17.066667 42.666667 42.666667-17.066667 42.666667-42.666667 42.666666z m298.666667 0c-25.6 0-42.666667-17.066667-42.666667-42.666666s17.066667-42.666667 42.666667-42.666667 42.666667 17.066667 42.666666 42.666667-17.066667 42.666667-42.666666 42.666666z"
/></svg>`

/** 机器人图标本体：选择器里直接用，不套 .avatar-default（按钮自己已有底色） */
export function DefaultAvatarMark() {
  return BOT_ICON
}

export function DefaultAvatar({ size = 40 }) {
  return html`<span class="avatar avatar-default" style=${`--s:${size}px`} aria-hidden="true">${BOT_ICON}</span>`
}

/** 品牌头像：官方头像整张图就是头像，只裁成圆形；没有品牌图时给出兜底 */
function BrandAvatar({ image, size, vars }) {
  return html`<span class="avatar avatar-brand" style=${vars} aria-hidden="true"
    ><img class="avatar-img" src=${image} alt="" width=${size} height=${size} loading="lazy" decoding="async"
  /></span>`
}

/**
 * 头像。Bot 预设头像使用内置字形与颜色；品牌头像使用官方图标；其余使用名字首字或默认头像。
 *
 * avatar.preset === 'brand' 时表示明确选择了某个本地智能体的品牌头像（brand 为注册表 id）；
 * 否则 avatar:null 或内置预设走原有逻辑，仍用传入的 brand（当前 harness 的品牌）兜底。
 */
export function Avatar({ name, size = 40, brand = null, avatar = null, fallback = 'initial' }) {
  const vars = `--h:${hue(name)};--s:${size}px`
  const preset = presetAvatar(avatar)
  if (preset?.preset === 'default') return html`<${DefaultAvatar} size=${size} />`
  if (preset) {
    return html`<span class="avatar avatar-preset" style=${`--s:${size}px;--avatar-bg:${preset.background}`} aria-hidden="true">${preset.glyph}</span>`
  }
  if (avatar?.preset === 'brand' && typeof avatar.brand === 'string') {
    const picked = brandOf(avatar.brand)
    if (picked?.avatar) return html`<${BrandAvatar} image=${picked.avatar} size=${size} vars=${vars} />`
    // 该智能体没有收录品牌图：与 AgentIcon 一致，用智能体名称首字兜底；
    // 目录尚未加载或找不到时用注册表 id 代替名字，避免先闪一下默认头像。
    const label = store.agents.find((item) => item.registryId === avatar.brand)?.name || avatar.brand
    const agentVars = `--h:${hue(label)};--s:${size}px`
    return html`<span class="avatar" style=${agentVars} aria-hidden="true">${initial(label)}</span>`
  }
  if (brand?.avatar) return html`<${BrandAvatar} image=${brand.avatar} size=${size} vars=${vars} />`
  if (fallback === 'default') return html`<${DefaultAvatar} size=${size} />`
  return html`<span class="avatar" style=${vars} aria-hidden="true">${initial(name)}</span>`
}

/** 本地智能体头像：按注册表 id 取官方头像，没有就用首字 */
export const AgentIcon = ({ agent, size = 40 }) => html`<${Avatar} name=${agent?.name || ''} size=${size} brand=${brandOf(agent?.registryId)} />`

/** Bot 头像：用这个 Bot 运行的那个本地智能体的品牌图标 */
export const MemberAvatar = ({ member, size = 44 }) => html`<${Avatar} name=${member?.name} size=${size} avatar=${member?.avatar} brand=${brandOf(member?.agent?.registryId)} fallback="default" />`

/**
 * Bot 头像 + 右下角的本地智能体角标（16px）。悬停显示本地智能体名与版本。
 */
export function BotAvatar({ member, agent, size = 44 }) {
  const label = agent ? `${agent.name}${agent.version ? ` ${agent.version}` : ''}` : null
  return html`<span class="bot-avatar" style=${`--s:${size}px`} title=${label || undefined}>
    <${Avatar} name=${member?.name} size=${size} avatar=${member?.avatar} brand=${brandOf(member?.agent?.registryId)} fallback="default" />
    ${agent
      ? html`<span class="bot-avatar-badge" aria-hidden="true"><${Avatar} name=${agent.name || ''} size=${16} brand=${brandOf(agent.registryId)} /></span>`
      : null}
  </span>`
}

/** 运行状态标签；title 给出错误原因 */
export function StatusPill({ status, title }) {
  const label = t.status[status] || status
  const pulse = status === 'starting' || status === 'stopping' || status === 'working'
  return html`<span class=${`pill pill-${status}`} title=${title || undefined}
    ><i class=${`dot${pulse ? ' pulse' : ''}`}></i>${label}</span
  >`
}

/** 左栏的状态字形：只有一个带颜色的点，不抢视线 */
export function StatusGlyph({ status, title }) {
  return html`<span class=${`glyph glyph-${status}`} title=${title || t.status[status] || undefined} aria-hidden="true"></span>`
}

/** 运行结果标签：完成 · 已送达 / 完成 · [PASS] / 失败 · … */
export function OutcomeTag({ run }) {
  return html`<span class=${`outcome outcome-${outcomeKind(run)}`}>${outcomeText(run)}</span>`
}

export const Spinner = ({ label }) => html`<span class="spinner" role="status" aria-label=${label || t.common.loading}></span>`

/** 空/加载/错误三态块；actions 是已经渲染好的按钮 */
export function StateBlock({ kind = 'empty', title, text, actions, icon }) {
  if (kind === 'loading') return html`<div class="state state-loading"><${Spinner} /><p>${title || t.common.loading}</p></div>`
  return html`<div class=${`state state-${kind}`}>
    ${icon ? html`<div class="state-icon" aria-hidden="true">${icon}</div>` : null}
    ${title ? html`<h3>${title}</h3>` : null}
    ${text ? html`<p>${text}</p>` : null}
    ${actions ? html`<div class="state-actions">${actions}</div>` : null}
  </div>`
}

/** 把 ApiError 转成一块错误态；501 表示对应能力还没有接入 */
export function ErrorBlock({ error, onRetry }) {
  const notReady = error?.notReady
  return html`<${StateBlock}
    kind="error"
    title=${notReady ? t.common.notReadyTitle : t.common.errorTitle}
    text=${notReady ? t.common.notReadyText : error?.message || t.common.errorText}
    actions=${notReady || !onRetry ? null : html`<button class="btn" onClick=${onRetry}>${t.common.retry}</button>`}
  />`
}

/** 二维码：白底之外的码点始终是黑色，保证深色模式下可扫描 */
export function Qr({ text }) {
  if (!text) return null
  const svg = qrSvg(text)
  if (!svg) return html`<div class="qr-fallback">${t.common.qrFailed}</div>`
  // 码点来自本地 qrcode 库生成的 SVG 字符串，不是外部输入拼出来的 HTML
  return html`<div class="qr" role="img" aria-label=${t.common.qrLabel} dangerouslySetInnerHTML=${{ __html: svg }}></div>`
}
