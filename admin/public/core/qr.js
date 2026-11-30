import qrcode from '../vendor/qrcode.mjs'

/** 生成二维码 SVG 字符串；文本过长无法编码时返回 null */
export function qrSvg(text, { cell = 4, margin = 2 } = {}) {
  try {
    const q = qrcode(0, 'M')
    q.addData(String(text))
    q.make()
    return q.createSvgTag({ cellSize: cell, margin: margin * cell, scalable: true })
  } catch {
    return null
  }
}
