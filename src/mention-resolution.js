/**
 * 把最终答复里的 @名字 转成飞书 mention。先屏蔽代码与 Markdown 链接区域，
 * 再按空白 token 精确匹配当前群的 Bot 或群成员名称。
 */

function maskRange(chars, start, end) {
  for (let i = start; i < end; i++) if (chars[i] !== '\n') chars[i] = ' '
}

function maskFences(text, chars) {
  const lines = text.split('\n')
  const offsets = []
  let offset = 0
  for (const line of lines) {
    offsets.push(offset)
    offset += line.length + 1
  }
  for (let i = 0; i < lines.length; i++) {
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])
    if (!opening) continue
    const fence = opening[1]
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[\\t ]*$`)
    let endLine = lines.length - 1
    for (let j = i + 1; j < lines.length; j++) {
      if (closing.test(lines[j])) { endLine = j; break }
    }
    const end = endLine === lines.length - 1 ? text.length : offsets[endLine] + lines[endLine].length
    maskRange(chars, offsets[i], end)
    i = endLine
  }
}

function matchingBracket(text, start, open, close) {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue }
    if (text[i] === open) depth++
    else if (text[i] === close && --depth === 0) return i
  }
  return -1
}

function closingBacktick(text, from, length) {
  let pos = from
  while ((pos = text.indexOf('`', pos)) !== -1) {
    let end = pos
    while (text[end] === '`') end++
    if (end - pos === length) return pos
    pos = end
  }
  return -1
}

/** 返回与原文等长的屏蔽文本；保留换行，区域内部替换为空格。 */
function maskExcludedRegions(text) {
  const chars = text.split('')
  maskFences(text, chars)
  for (let i = 0; i < text.length;) {
    if (chars[i] !== text[i]) { i++; continue }
    if (text[i] === '<') {
      const rest = text.slice(i)
      const auto = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\n]*>/.exec(rest)
      if (auto) {
        maskRange(chars, i, i + auto[0].length)
        i += auto[0].length
        continue
      }
      const atTag = /^<at\b[^>]*>[\s\S]*?<\/at>/i.exec(rest)
      if (atTag) {
        maskRange(chars, i, i + atTag[0].length)
        i += atTag[0].length
        continue
      }
    }
    const bracket = text[i] === '!' && text[i + 1] === '[' ? i + 1 : i
    if (text[bracket] === '[') {
      const labelEnd = matchingBracket(text, bracket, '[', ']')
      if (labelEnd !== -1) {
        let end = -1
        if (text[labelEnd + 1] === '(') end = matchingBracket(text, labelEnd + 1, '(', ')')
        else if (text[labelEnd + 1] === '[') end = matchingBracket(text, labelEnd + 1, '[', ']')
        if (end !== -1) {
          maskRange(chars, i, end + 1)
          i = end + 1
          continue
        }
      }
    }
    if (text[i] === '`') {
      let runEnd = i
      while (text[runEnd] === '`') runEnd++
      const close = closingBacktick(text, runEnd, runEnd - i)
      if (close !== -1) {
        let end = close
        while (text[end] === '`') end++
        maskRange(chars, i, end)
        i = end
        continue
      }
      i = runEnd
      continue
    }
    i++
  }
  return chars.join('')
}

export function resolveMentionText(text, targets, onUnresolved = () => {}) {
  const source = String(text || '')
  if (!source.includes('@')) return source
  const names = new Map()
  for (const target of targets || []) {
    if (!target?.name || /\s/.test(target.name)) continue
    const ids = names.get(target.name) || new Set()
    ids.add(target.openId || '')
    names.set(target.name, ids)
  }
  const masked = maskExcludedRegions(source)
  const replacements = []
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== '@' || /[\p{L}\p{N}._/@]/u.test(masked[i - 1] || '')) continue
    let end = i + 1
    while (end < masked.length && !/\s/.test(masked[end])) end++
    const name = masked.slice(i + 1, end)
    if (!name || name.startsWith('@')) continue
    const ids = names.get(name)
    if (!ids) onUnresolved({ name, reason: 'unknown_mention' })
    else if (ids.size === 1 && !ids.has('')) replacements.push({ start: i, end, text: `<at user_id="${[...ids][0]}"></at>` })
    else onUnresolved({ name, reason: 'ambiguous_mention' })
    i = end - 1
  }
  let out = ''
  let cursor = 0
  for (const replacement of replacements) {
    out += source.slice(cursor, replacement.start) + replacement.text
    cursor = replacement.end
  }
  return out + source.slice(cursor)
}
