/**
 * 单选下拉。原生 <select> 的弹层由浏览器绘制，方向、留白和配色都改不了，
 * 与页面里的卡片/列表不是一套样式，所以这里自绘：触发器沿用 .input，
 * 选项用 popover 顶层展示，样式跟着主题走。
 *
 * 默认向下展开，下方空间不足时才翻上去；箭头离右边界留出一格间距。
 */
import { useEffect, useId, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from './html.js'
import { IconChevron, IconCheck } from './icons.js'

export function Select({ id, value, options = [], onChange, disabled = false, testId, style, placeholder = '' }) {
  const uid = useId()
  const popId = `select-${uid}`
  const btnRef = useRef(null)
  const popRef = useRef(null)
  const [open, setOpen] = useState(false)
  const selected = options.find((item) => String(item.value) === String(value ?? '')) || null
  const label = selected?.label ?? placeholder

  useEffect(() => {
    const pop = popRef.current
    const btn = btnRef.current
    if (!pop || !btn) return

    // popover 在顶层，坐标按视口算；宽度始终跟触发器一致
    const place = () => {
      const r = btn.getBoundingClientRect()
      const h = pop.offsetHeight
      const width = Math.round(r.width)
      const left = Math.round(Math.max(12, Math.min(r.left, window.innerWidth - width - 12)))
      const below = r.bottom + 6
      const above = r.top - h - 6
      const flip = below + h > window.innerHeight - 12 && above > 12
      pop.style.width = `${width}px`
      pop.style.left = `${left}px`
      pop.style.top = `${Math.round(flip ? Math.max(12, above) : below)}px`
      pop.style.transformOrigin = flip ? 'bottom center' : 'top center'
    }

    // beforetoggle 时高度还是 0，先按向下摆好；打开后再按真实高度校正
    const onBefore = (e) => {
      if (e.newState === 'open') place()
    }
    const onToggle = (e) => {
      setOpen(e.newState === 'open')
      if (e.newState !== 'open') return
      place()
      requestAnimationFrame(() => {
        const items = [...pop.querySelectorAll('.select-option:not(:disabled)')]
        const hit = items.find((item) => item.dataset.value === String(value ?? '')) || items[0]
        hit?.focus({ preventScroll: true })
      })
    }
    const onScroll = () => {
      if (pop.matches(':popover-open')) place()
    }
    pop.addEventListener('beforetoggle', onBefore)
    pop.addEventListener('toggle', onToggle)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      pop.removeEventListener('beforetoggle', onBefore)
      pop.removeEventListener('toggle', onToggle)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [value])

  const choose = (item) => {
    if (item.disabled) return
    onChange?.(item.value)
    popRef.current?.hidePopover()
    btnRef.current?.focus({ preventScroll: true })
  }

  const onButtonKey = (e) => {
    if (disabled || !['ArrowDown', 'ArrowUp'].includes(e.key)) return
    e.preventDefault()
    if (!popRef.current?.matches(':popover-open')) popRef.current?.showPopover()
  }

  const onOptionKey = (e) => {
    const items = [...(popRef.current?.querySelectorAll('.select-option:not(:disabled)') || [])]
    const at = items.indexOf(e.currentTarget)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      items[(at + step + items.length) % items.length]?.focus()
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      items[e.key === 'Home' ? 0 : items.length - 1]?.focus()
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.currentTarget.click()
    }
  }

  return html`<span class="select" style=${style}>
    <button
      ref=${btnRef}
      type="button"
      id=${id}
      class="input select-trigger"
      data-testid=${testId}
      disabled=${disabled}
      popovertarget=${popId}
      aria-haspopup="listbox"
      aria-expanded=${open}
      onKeyDown=${onButtonKey}
      onBlur=${(e) => {
        if (!popRef.current?.matches(':popover-open')) return
        if (e.relatedTarget && popRef.current.contains(e.relatedTarget)) return
        if (e.relatedTarget === btnRef.current) return
        popRef.current.hidePopover()
      }}
    >
      <span class="select-label">${label}</span><span class="select-chevron"><${IconChevron} /></span>
    </button>
    <div ref=${popRef} id=${popId} popover="auto" class="select-pop" role="listbox" onBlur=${(e) => {
      if (e.relatedTarget === btnRef.current) return
      if (e.relatedTarget && popRef.current?.contains(e.relatedTarget)) return
      popRef.current?.hidePopover()
    }}>
      ${options.map(
        (item) => html`<button
          key=${String(item.value)}
          type="button"
          class="select-option"
          role="option"
          aria-selected=${String(item.value) === String(value ?? '')}
          data-value=${String(item.value)}
          disabled=${!!item.disabled}
          onClick=${() => choose(item)}
          onKeyDown=${onOptionKey}
        >
          <span class="ellipsis">${item.label}</span>${String(item.value) === String(value ?? '') ? html`<span class="select-check"><${IconCheck} /></span>` : null}
        </button>`,
      )}
    </div>
  </span>`
}
