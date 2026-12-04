/**
 * 图标：细线 SVG，1.5px 描边，尺寸随字号。
 *
 * 之前界面用字体里的字符当图标（✕ ⋯ ＋ ← ▸），不同系统字形与粗细都不一样。
 * 这里统一成一套 currentColor 的细线图标，颜色与字重跟着文字走。
 */
import { html } from './html.js'

const base = (size, children) =>
  html`<svg
    class="icon"
    width=${size}
    height=${size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >${children}</svg>`

export const IconClose = ({ size = 14 }) => base(size, html`<path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />`)
export const IconMore = ({ size = 14 }) => base(size, html`<path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />`)
export const IconPlus = ({ size = 14 }) => base(size, html`<path d="M8 3.5v9M3.5 8h9" />`)
export const IconBack = ({ size = 14 }) => base(size, html`<path d="M10 3.5L5.5 8l4.5 4.5" />`)
export const IconChevron = ({ size = 14 }) => base(size, html`<path d="M6 3.5L10.5 8 6 12.5" />`)
export const IconCheck = ({ size = 14 }) => base(size, html`<path d="M3 8.5l3.2 3.2L13 5" />`)
