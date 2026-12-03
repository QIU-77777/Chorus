/**
 * 通用界面块：头像、状态标签、二维码、转圈、空/加载/错误三态。
 *
 * class 名与文案与迁移前完全一致，样式仍然由 styles.css 决定。
 */
import { html } from './html.js'
import { t } from './i18n.js'
import { qrSvg } from '../core/qr.js'
import { brandOf } from '../core/brands.js'
import { initial, hue } from '../core/util.js'

/**
 * 头像。有官方头像的品牌用 LobeHub 头像（整张图即头像），其余一律用名字首字。
 *
 * 为什么不叠注册表单色图标：那个图标是 16px 的简笔字形，缩到圆形头像里既看不清，
 * 又和首字叠成两层。有官方头像的显示头像，没有的显示首字，只有这两种。
 */
export function Avatar({ name, size = 40, brand = null }) {
  const vars = `--h:${hue(name)};--s:${size}px`
  if (brand?.avatar) {
    return html`<span class="avatar avatar-brand" style=${vars} aria-hidden="true"
      ><img class="avatar-img" src=${brand.avatar} alt="" width=${size} height=${size} loading="lazy" decoding="async"
    /></span>`
  }
  return html`<span class="avatar" style=${vars} aria-hidden="true">${initial(name)}</span>`
}

/** 本地智能体头像：按注册表 id 取官方头像，没有就用首字 */
export const AgentIcon = ({ agent, size = 40 }) => html`<${Avatar} name=${agent?.name || ''} size=${size} brand=${brandOf(agent?.registryId)} />`

/** 成员头像：用这个成员运行的那个本地智能体的品牌图标 */
export const MemberAvatar = ({ member, size = 44 }) => html`<${Avatar} name=${member?.name} size=${size} brand=${brandOf(member?.agent?.registryId)} />`

/** 运行状态标签；title 给出错误原因 */
export function StatusPill({ status, title }) {
  const label = t.status[status] || status
  const pulse = status === 'starting' || status === 'stopping'
  return html`<span class=${`pill pill-${status}`} title=${title || undefined}
    ><i class=${`dot${pulse ? ' pulse' : ''}`}></i>${label}</span
  >`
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
