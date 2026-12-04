/**
 * 提示气泡：默认只显示一个小问号，点击或悬停后出现说明。
 * 用原生 popover，自带 Esc 与点击空白处关闭，位置自己算（见 place）。
 *
 * 宿主元素带 data-hint：气泡与问号在同一个宿主里，样式与测试都按宿主定位。
 */
import { useEffect, useId, useRef } from '../vendor/preact-hooks.module.mjs'
import { html } from './html.js'
import { t } from './i18n.js'

export function Hint({ text, mark = '?' }) {
  const id = useId()
  const btnRef = useRef(null)
  const popRef = useRef(null)

  useEffect(() => {
    const pop = popRef.current
    const btn = btnRef.current
    if (!pop || !btn) return

    /**
     * 贴着问号显示。popover 在顶层，绝对定位相对视口而不是问号，所以自己算坐标：
     * 水平居中于问号并夹在视口内，默认放在上方，上方放不下时才翻到下方。
     * 放上方是因为问号多在标题行，下方往往压住正在读的那段说明。
     */
    const place = () => {
      const r = btn.getBoundingClientRect()
      const w = Math.min(pop.offsetWidth || 280, window.innerWidth - 24)
      const left = Math.round(Math.max(12, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 12)))
      const h = pop.offsetHeight
      const above = r.top - h - 8
      const below = r.bottom + 8
      // beforetoggle 时高度还是 0，above 会算成 r.top - 8，看起来「上方放得下」；
      // 打开后再按真实高度校正一次，所以第一次判断偏乐观也无妨。
      const flipped = above <= 12
      const top = Math.round(flipped ? Math.min(below, Math.max(12, window.innerHeight - h - 12)) : Math.max(12, above))
      pop.style.width = `${Math.round(w)}px`
      pop.style.left = `${left}px`
      pop.style.top = `${top}px`
      // 气泡从问号那一侧长出来：放在上方就从底边缩放，翻到下方就从顶边缩放
      pop.style.transformOrigin = flipped ? 'top center' : 'bottom center'
    }

    // beforetoggle 先把位置定好（此时高度还量不到，按默认方向算），打开后再按真实高度校正一次，
    // 这样从第一帧起就在问号旁边，不会先出现在视口其他地方再跳过来
    const onToggle = (e) => {
      if (e.newState === 'open') place()
    }
    // 鼠标移开 0.15 秒后关闭。原生 popover 不会因为鼠标移开而关，之前只能靠 Esc
    // 或点空白处，气泡会一直挂在那儿。
    // 移进气泡本身算继续阅读：取消计时，移出气泡才重新计时。
    let closeTimer = 0
    const onEnter = () => {
      clearTimeout(closeTimer)
      if (!pop.matches(':popover-open')) pop.showPopover?.()
    }
    const onLeave = () => {
      clearTimeout(closeTimer)
      closeTimer = setTimeout(() => pop.matches(':popover-open') && pop.hidePopover?.(), 150)
    }
    const onPopEnter = () => clearTimeout(closeTimer)
    pop.addEventListener('beforetoggle', onToggle)
    pop.addEventListener('toggle', onToggle)
    btn.addEventListener('mouseenter', onEnter)
    btn.addEventListener('mouseleave', onLeave)
    pop.addEventListener('mouseenter', onPopEnter)
    pop.addEventListener('mouseleave', onLeave)
    return () => {
      clearTimeout(closeTimer)
      pop.removeEventListener('beforetoggle', onToggle)
      pop.removeEventListener('toggle', onToggle)
      btn.removeEventListener('mouseenter', onEnter)
      btn.removeEventListener('mouseleave', onLeave)
      pop.removeEventListener('mouseenter', onPopEnter)
      pop.removeEventListener('mouseleave', onLeave)
    }
  }, [text])

  return html`<span class="hint" data-hint="" style="display:inline-flex">
    <button ref=${btnRef} type="button" class="hint-btn" popovertarget=${id} popovertargetaction="show" aria-label=${t.common.moreInfo}>${mark}</button>
    <div ref=${popRef} id=${id} popover="auto" class="hint-pop" role="tooltip">${text}</div>
  </span>`
}
