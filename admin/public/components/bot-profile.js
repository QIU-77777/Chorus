/**
 * 档案（docs/product/bot-admin.md §6.4）：大脑、职责、权限策略、能力四组，
 * 右上角一个版本下拉：历史、比较、回退。版本只增不改，回退 = 以旧版本内容生成新版本。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { getMember, store } from '../core/store.js'
import { UNMAPPED_AGENT } from '../core/status.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { showDialog, useDialogClose, confirmDialog } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { clockTime } from '../core/util.js'
import { changedText, diffProfiles, lineDiff, kindValue } from '../core/profile.js'

/** 类别直接用 ACP 的 ToolKind 取值，界面上照原样显示 */
const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']

const emptyForm = { name: '', type: 'stdio', command: '', args: '', url: '', headers: '', env: '' }
const linesToPairs = (text) => {
  const out = {}
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf('=')
    if (i <= 0) continue
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}
const pairsToLines = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k}=${v}`).join('\n')
const itemToForm = (it) =>
  it.type === 'http'
    ? { name: it.name, type: 'http', command: '', args: '', url: it.url || '', headers: pairsToLines(it.headers), env: '' }
    : { name: it.name, type: 'stdio', command: it.command || '', args: (it.args || []).join('\n'), url: '', headers: '', env: pairsToLines(it.env) }
const formToItem = (f) =>
  f.type === 'http'
    ? { name: f.name.trim(), type: 'http', url: f.url.trim(), headers: linesToPairs(f.headers) }
    : { name: f.name.trim(), type: 'stdio', command: f.command.trim(), args: String(f.args || '').split('\n').map((x) => x.trim()).filter(Boolean), env: linesToPairs(f.env) }

export function ProfilePanel({ memberId, agent, profile, onChanged }) {
  useStore(() => JSON.stringify([getMember(memberId)?.feishu?.appId, store.agents.map((a) => [a.registryId, a.state])]))
  const m = getMember(memberId)
  const [view, setView] = useState('current') // 'current' 或版本号字符串
  const [draft, setDraft] = useState(null)
  const [models, setModels] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  // 直接进这个标签页（刷新深链接）时，外壳还没取到档案：这里自己取一次
  const [fetched, setFetched] = useState(null)
  const [loadError, setLoadError] = useState(null)
  useEffect(() => {
    if (profile) return
    let alive = true
    api
      .profile(memberId)
      .then((r) => alive && setFetched(r))
      .catch((err) => alive && setLoadError(err))
    return () => {
      alive = false
    }
  }, [memberId, profile])
  const data = profile || fetched

  const current = data?.profile || null
  const versions = data?.versions || []
  const version = data?.current || 0
  const readOnly = view !== 'current'

  // 换到历史版本：取那一版的完整内容来展示
  useEffect(() => {
    if (view === 'current') {
      setDraft(current ? JSON.parse(JSON.stringify(current)) : null)
      setError(null)
      return
    }
    let alive = true
    api
      .profileVersion(memberId, Number(view))
      .then((r) => alive && setDraft(JSON.parse(JSON.stringify(r.profile))))
      .catch((err) => alive && setError(err))
    return () => {
      alive = false
    }
  }, [view, data?.current, memberId])

  const registryId = draft?.agent?.registryId || ''
  useEffect(() => {
    if (!registryId) return
    let alive = true
    setModels(null)
    api
      .agentModels(registryId)
      .then((r) => alive && setModels(r))
      .catch(() => alive && setModels(null))
    return () => {
      alive = false
    }
  }, [registryId])

  if (loadError) return html`<${ErrorBlock} error=${loadError} onRetry=${() => location.reload()} />`
  if (!data && !error) return html`<${StateBlock} kind="loading" />`
  if (error && !draft) return html`<${ErrorBlock} error=${error} onRetry=${() => setView('current')} />`
  if (!draft) return html`<${StateBlock} kind="empty" title=${t.common.notReadyTitle} />`

  const patch = (fn) => setDraft((d) => fn(JSON.parse(JSON.stringify(d))))
  const setAgent = (k, v) => patch((d) => ({ ...d, agent: { ...d.agent, [k]: v } }))
  const setKind = (kind, value) => patch((d) => ({ ...d, permissions: { kinds: { ...(d.permissions?.kinds || {}), [kind]: value } } }))
  const setMcp = (list) => patch((d) => ({ ...d, mcpServers: list }))

  const thoughtOptions = models?.thoughtLevel?.options || null
  const httpOk = models?.mcp?.http !== false
  const agents = store.agents.filter((a) => a.state === 'ready' || a.state === 'needs_login' || a.registryId === registryId)
  const identityLine = m?.feishu?.appId ? t.profile.identityLine.replace('{name}', m.name).replace('{appId}', m.feishu.appId) : ''
  const dirty = !readOnly && current && JSON.stringify(draft) !== JSON.stringify(current)

  const save = async () => {
    // 换本地智能体：进程要重启，旧会话在另一条协议上无法续接，保存前说清楚
    if (draft.agent?.registryId !== current?.agent?.registryId) {
      if (!(await confirmDialog({ title: t.profile.save, text: t.profile.agentHint, okText: t.profile.save }))) return
    }
    setBusy(true)
    try {
      const r = await api.saveProfile(memberId, draft)
      toast(r?.changed?.length ? `${t.profile.saved} v${r.version}` : t.profile.saved, 'ok')
      if ((r?.changed || []).some((c) => String(c).startsWith('mcpServers'))) toast(t.profile.mcpAdded)
      setView('current')
      onChanged?.({ restartRequired: r?.restartRequired, profile: true })
    } catch (err) {
      toast(`${t.common.saveFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const rollback = async (n) => {
    setBusy(true)
    try {
      const r = await api.rollbackProfile(memberId, n)
      toast(t.profile.rolledBack.replace('{version}', r.version), 'ok')
      setView('current')
      onChanged?.({ restartRequired: r?.restartRequired, profile: true })
    } catch (err) {
      toast(`${t.common.saveFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const openHistory = () =>
    showDialog({
      title: t.profile.historyTitle,
      wide: true,
      content: html`<${HistoryDialog} memberId=${memberId} versions=${versions} current=${version} />`,
    })

  const openCompare = () =>
    showDialog({
      title: t.profile.compare,
      wide: true,
      content: html`<${CompareDialog} memberId=${memberId} versions=${versions} current=${version} />`,
    })

  return html`<div class="stack">
    <div class="profile-bar">
      <label class="row" style="gap:8px">
        <span class="muted">${t.profile.version}</span>
        <select class="input" data-testid="profile-version" value=${view} onChange=${(e) => setView(e.target.value)} style="width:auto">
          <option value="current">v${version}（${t.profile.current}）</option>
          ${versions
            .filter((v) => v.version !== version)
            .map((v) => html`<option key=${v.version} value=${v.version}>v${v.version}</option>`)}
        </select>
      </label>
      <span class="grow"></span>
      <button class="btn btn-sm" onClick=${openHistory} data-testid="profile-history">${t.profile.history}</button>
      <button class="btn btn-sm" onClick=${openCompare} data-testid="profile-compare">${t.profile.compare}</button>
      ${readOnly ? html`<button class="btn btn-sm" onClick=${() => rollback(Number(view))} data-testid="profile-rollback">${t.profile.rollback.replace('{version}', view)}</button>` : null}
    </div>

    ${readOnly
      ? html`<div class="banner banner-warn">
          <span class="grow">${t.profile.viewingOld.replace('{version}', `v${view}`)}</span>
          <button class="btn btn-sm" onClick=${() => setView('current')} data-testid="profile-back-current">${t.profile.backToCurrent}</button>
        </div>`
      : null}

    <div class="card">
      <div class="group-head">${t.profile.brain}</div>
      <section class="section">
        <div class="field">
          <div class="row" style="gap:6px"><label for="pf-agent">${t.profile.agent}</label><${Hint} text=${t.profile.agentHint} /></div>
          <select id="pf-agent" class="input" data-testid="agent-select" value=${registryId} disabled=${readOnly} onChange=${(e) => {
            setAgent('registryId', e.target.value)
            setAgent('model', null)
            setAgent('thoughtLevel', null)
          }}>
            ${registryId === UNMAPPED_AGENT ? html`<option value=${UNMAPPED_AGENT} disabled>${t.agent.pickUnmapped}</option>` : null}
            ${agents.map((a) => html`<option key=${a.registryId} value=${a.registryId}>${a.name}${a.state === 'ready' ? '' : t.agent.pickNotReady}</option>`)}
          </select>
        </div>
        <div class="field">
          <label for="pf-model">${t.profile.model}</label>
          <select id="pf-model" class="input" data-testid="profile-model" value=${draft.agent?.model || ''} disabled=${readOnly || models == null} onChange=${(e) => setAgent('model', e.target.value || null)}>
            <option value="">${models == null ? t.agent.modelLoading : t.profile.modelDefault}</option>
            ${(models?.models || []).map((x) => html`<option key=${x.id} value=${x.id}>${x.name || x.id}</option>`)}
          </select>
        </div>
        ${thoughtOptions
          ? html`<div class="field">
              <label for="pf-thought">${t.profile.thoughtLevel}</label>
              <select id="pf-thought" class="input" data-testid="profile-thought" value=${draft.agent?.thoughtLevel || models.thoughtLevel.current || ''} disabled=${readOnly} onChange=${(e) => setAgent('thoughtLevel', e.target.value || null)}>
                ${thoughtOptions.map((x) => html`<option key=${x.id} value=${x.id}>${x.name || x.id}</option>`)}
              </select>
            </div>`
          : null}
      </section>

      <div class="group-head">${t.profile.duty}</div>
      <section class="section">
        <div class="field">
          <div class="row" style="gap:6px"><label for="pf-role">${t.profile.role}</label><${Hint} text=${t.profile.roleHint} /></div>
          <input
            id="pf-role"
            class="input"
            data-testid="persona-role"
            maxlength="12"
            value=${draft.agent?.role || ''}
            disabled=${readOnly}
            onInput=${(e) => setAgent('role', e.target.value)}
            placeholder=${t.profile.rolePlaceholder}
          />
        </div>
        <div class="field">
          <div class="row" style="gap:6px"><label for="pf-instructions">${t.profile.instructions}</label><${Hint} text=${t.profile.instructionsHint} /></div>
          <textarea
            id="pf-instructions"
            class="input"
            data-testid="persona-instructions"
            rows="6"
            maxlength="4000"
            disabled=${readOnly}
            value=${draft.agent?.instructions || ''}
            onInput=${(e) => setAgent('instructions', e.target.value)}
            placeholder=${t.profile.instructionsPlaceholder}
          ></textarea>
        </div>
        ${identityLine
          ? html`<div class="field">
              <div class="row" style="gap:6px"><span class="label">${t.profile.identity}</span><${Hint} text=${t.profile.identityLocked} /></div>
              <div class="muted" data-testid="persona-identity">${identityLine}</div>
            </div>`
          : null}
      </section>

      <div class="group-head">${t.profile.permissions}<${Hint} text=${t.profile.permHint} /></div>
      <section class="section" data-testid="permission-section">
        <div class="perm-table">
          ${TOOL_KINDS.map(
            (k) => html`<div class="perm-row" key=${k}>
              <code class="grow">${k}</code>
              <span class="seg" role="group" aria-label=${k}>
                ${['allow', 'ask', 'deny'].map(
                  (v) => html`<button
                    key=${v}
                    type="button"
                    aria-pressed=${String(kindValue(draft.permissions, k) === v)}
                    disabled=${readOnly}
                    data-testid=${`perm-${v}-${k}`}
                    onClick=${() => setKind(k, v)}
                  >
                    ${t.profile.perm[v]}
                  </button>`,
                )}
              </span>
            </div>`,
          )}
        </div>
      </section>

      <div class="group-head">${t.profile.capability}<${Hint} text=${t.profile.mcpHint} /></div>
      <section class="section" data-testid="mcp-section">
        ${(draft.mcpServers || []).length
          ? html`<div class="list">
              ${(draft.mcpServers || []).map(
                (it, i) => html`<div class="list-item" key=${`${it.name}-${i}`} data-testid="mcp-row">
                  <div class="grow">
                    <div class="row" style="gap:8px"><strong>${it.name}</strong><span class="tag">${it.type}</span></div>
                    <div class="muted mono ellipsis">${it.type === 'http' ? it.url : [it.command, ...(it.args || [])].join(' ')}</div>
                  </div>
                  <button class="btn btn-sm" disabled=${readOnly} onClick=${() => setMcp(draft.mcpServers.filter((_, j) => j !== i))}>${t.common.remove}</button>
                </div>`,
              )}
            </div>`
          : html`<div class="muted">${t.profile.mcpEmpty}</div>`}
        <div class="row">
          <button
            class="btn btn-sm"
            data-testid="mcp-add"
            disabled=${readOnly || (draft.mcpServers || []).length >= 12}
            onClick=${() =>
              showDialog({ title: t.profile.mcp, wide: true, content: html`<${McpDialog} http=${httpOk} />` }).result.then((item) => item && setMcp([...(draft.mcpServers || []), item]))}
          >
            ${t.profile.mcpAdd}
          </button>
        </div>
      </section>
    </div>

    ${readOnly
      ? null
      : html`<div class="row">
          <button class="btn btn-primary" onClick=${save} disabled=${busy || !dirty} data-testid="profile-save">${t.profile.save}</button>
        </div>`}
  </div>`
}

function McpDialog({ http }) {
  const close = useDialogClose()
  const [form, setForm] = useState(emptyForm)
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))
  const ok = form.name.trim() && (form.type === 'http' ? form.url.trim() : form.command.trim())
  return html`<form
    class="stack"
    onSubmit=${(e) => {
      e.preventDefault()
      if (ok) close(formToItem(form))
    }}
  >
    <div class="field">
      <label for="mcp-name">${t.profile.mcpName}</label>
      <input id="mcp-name" class="input" value=${form.name} onInput=${(e) => set('name', e.target.value)} autocomplete="off" />
    </div>
    ${http
      ? html`<div class="field">
          <label for="mcp-type">${t.profile.mcpType}</label>
          <select id="mcp-type" class="input" value=${form.type} onChange=${(e) => set('type', e.target.value)}>
            <option value="stdio">stdio</option>
            <option value="http">http</option>
          </select>
        </div>`
      : html`<input type="hidden" value="stdio" />`}
    ${form.type === 'http'
      ? html`<div class="stack-sm">
          <div class="field">
            <label for="mcp-url">${t.profile.mcpUrl}</label>
            <input id="mcp-url" class="input mono" value=${form.url} onInput=${(e) => set('url', e.target.value)} placeholder="https://mcp.example.com/mcp" />
          </div>
          <div class="field">
            <label for="mcp-headers">${t.profile.mcpHeaders}</label>
            <textarea id="mcp-headers" class="input" rows="3" value=${form.headers} onInput=${(e) => set('headers', e.target.value)}></textarea>
          </div>
        </div>`
      : html`<div class="stack-sm">
          <div class="field">
            <label for="mcp-command">${t.profile.mcpCommand}</label>
            <input id="mcp-command" class="input mono" value=${form.command} onInput=${(e) => set('command', e.target.value)} />
          </div>
          <div class="field">
            <label for="mcp-args">${t.profile.mcpArgs}</label>
            <textarea id="mcp-args" class="input" rows="2" value=${form.args} onInput=${(e) => set('args', e.target.value)}></textarea>
          </div>
          <div class="field">
            <label for="mcp-env">${t.profile.mcpEnv}</label>
            <textarea id="mcp-env" class="input" rows="2" value=${form.env} onInput=${(e) => set('env', e.target.value)}></textarea>
          </div>
        </div>`}
    <div class="dlg-actions">
      <button class="btn" type="button" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" type="submit" disabled=${!ok} data-testid="mcp-save">${t.common.save}</button>
    </div>
  </form>`
}

function HistoryDialog({ memberId, versions }) {
  const close = useDialogClose()
  return html`<div class="stack">
    <div class="list">
      ${versions.map(
        (v) => html`<div class="list-item" key=${v.version} data-testid="version-row">
          <div class="grow">
            <div class="row" style="gap:8px"><strong>v${v.version}</strong><span class="muted">${clockTime(v.createdAt)}</span></div>
            <div class="muted ellipsis">${changedText(v.changed) || '—'}</div>
          </div>
        </div>`,
      )}
    </div>
    <div class="dlg-actions"><button class="btn" onClick=${() => close(undefined)}>${t.common.close}</button></div>
  </div>`
}

function CompareDialog({ memberId, versions, current }) {
  const close = useDialogClose()
  const list = [...new Set([current, ...versions.map((v) => v.version)])].sort((a, b) => b - a)
  const [from, setFrom] = useState(list[1] ?? current)
  const [to, setTo] = useState(current)
  const [rows, setRows] = useState(null)

  const fetchProfile = (n) => (n === current ? api.profile(memberId).then((r) => r.profile) : api.profileVersion(memberId, n).then((r) => r.profile))

  useEffect(() => {
    let alive = true
    setRows(null)
    Promise.all([fetchProfile(from), fetchProfile(to)])
      .then(([a, b]) => alive && setRows(diffProfiles(a, b)))
      .catch(() => alive && setRows([]))
    return () => {
      alive = false
    }
  }, [from, to])

  return html`<div class="stack">
    <div class="row">
      <label class="row" style="gap:6px">
        <span class="muted">${t.profile.version}</span>
        <select class="input" value=${from} onChange=${(e) => setFrom(Number(e.target.value))} style="width:auto">
          ${list.map((n) => html`<option key=${n} value=${n}>v${n}</option>`)}
        </select>
      </label>
      <span class="muted">→</span>
      <select class="input" value=${to} onChange=${(e) => setTo(Number(e.target.value))} style="width:auto">
        ${list.map((n) => html`<option key=${n} value=${n}>v${n}</option>`)}
      </select>
      <span class="grow"></span>
      <span class="muted">${t.profile.compareTitle.replace('{from}', `v${from}`).replace('{to}', `v${to}`)}</span>
    </div>
    ${rows == null
      ? html`<${StateBlock} kind="loading" />`
      : rows.length
        ? html`<div class="diff" data-testid="profile-diff">
            ${rows.map(
              (r) => html`<div class="diff-field" key=${r.path}>
                <div class="diff-label">${r.label}</div>
                ${r.lines
                  ? html`<pre class="diff-lines">${r.lines.map(
                      (l) => html`<span class=${`diff-${l.type}`}>${l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  '}${l.text}\n</span>`,
                    )}</pre>`
                  : html`<div class="diff-values"><span class="diff-del">${r.before || '—'}</span><span class="diff-add">${r.after || '—'}</span></div>`}
              </div>`,
            )}
          </div>`
        : html`<div class="muted">${t.profile.compareEmpty}</div>`}
    <div class="dlg-actions"><button class="btn" onClick=${() => close(undefined)}>${t.common.close}</button></div>
  </div>`
}

export { lineDiff }
