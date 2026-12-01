/**
 * 智能体品牌图标与品牌色。
 *
 * 头像来自 LobeHub Icons 的官方头像包（MIT），由 scripts/vendor-icons.mjs 生成到
 * admin/public/icons/lobehub/：<注册表 id>.webp 是头像，brands.json 是索引。
 * 用顶层 await 先读一次，组件渲染时同步拿到，不再有「先显示首字、闪一下变图标」。
 *
 * 没有登记品牌色的条目（例如只有黑白字形的）用中性反白：底色取当前文字色、
 * 字形取页面底色，深色模式下自动反过来，仍然看得见。
 */
const EMPTY = { icons: {} }

async function load() {
  try {
    const res = await fetch('/icons/lobehub/brands.json', { cache: 'no-cache' })
    if (!res.ok) return EMPTY
    const json = await res.json()
    return json && typeof json.icons === 'object' ? json : EMPTY
  } catch {
    return EMPTY
  }
}

export const brands = await load()

/**
 * @param {string|null} registryId
 * @returns {{avatar:string}|null}
 */
export function brandOf(registryId) {
  if (!registryId) return null
  const hit = brands.icons[registryId]
  return hit?.avatar ? { avatar: hit.avatar } : null
}

/** 注册表自带图标（LobeHub 没收录的品牌）：单色遮罩，颜色跟随文字 */
export const registryIcon = (registryId) => (registryId ? `/icons/agents/${encodeURIComponent(registryId)}` : null)
