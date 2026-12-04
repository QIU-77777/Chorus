/**
 * 日志：尾部日志、自动刷新、复制。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { toast } from '../ui/toast.js'
import { copyText } from '../core/util.js'

export function LogsPanel({ memberId }) {
  const [lines, setLines] = useState(null)
  const [error, setError] = useState(null)
  const [follow, setFollow] = useState(true)
  const boxRef = useRef(null)
  // 轮询回调是在首帧创建的闭包，用 ref 读到最新的日志，快照为空时才报错
  const linesRef = useRef(null)
  linesRef.current = lines

  const load = async (silent = false) => {
    try {
      const r = await api.memberLogs(memberId, 200)
      setError(null)
      setLines(r.lines || [])
    } catch (err) {
      if (!silent || !linesRef.current) setError(err)
    }
  }

  useEffect(() => {
    load()
  }, [])

  useEffect(() => {
    const timer = setInterval(() => {
      if (follow) load(true)
    }, 3000)
    return () => clearInterval(timer)
  }, [follow])

  // 新日志追加后停在最底部
  useEffect(() => {
    const box = boxRef.current
    if (box) box.scrollTop = box.scrollHeight
  }, [lines])

  if (error && !lines) return html`<${ErrorBlock} error=${error} onRetry=${() => load()} />`
  if (!lines) return html`<${StateBlock} kind="loading" />`

  return html`<div class="stack-sm">
    <div class="row">
      <h2 class="grow">${t.logs.title}</h2>
      <label class="row" style="gap:6px"
        ><input type="checkbox" checked=${follow} onChange=${(e) => setFollow(e.target.checked)} /> ${t.logs.follow}</label
      >
      <button class="btn btn-sm" onClick=${() => load()}>${t.common.refresh}</button>
      <button class="btn btn-sm" onClick=${async () => (await copyText((lines || []).join('\n'))) && toast(t.common.copied)}>${t.logs.copy}</button>
    </div>
    ${lines.length
      ? html`<pre class="log-box" data-testid="log-box" ref=${boxRef}>${lines.join('\n')}</pre>`
      : html`<${StateBlock} kind="empty" title=${t.logs.empty} />`}
  </div>`
}
