/**
 * 档案（docs/product/bot-admin.md §6.5）：大脑、职责、权限策略、能力四组。
 * 页面只显示当前档案的保存状态与更新时间。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { getMember, store } from '../core/store.js'
import { UNMAPPED_AGENT } from '../core/status.js'
import { deepEqual, thoughtLabel } from '../core/util.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { Select } from '../ui/select.js'
import { showDialog, useDialogClose, confirmDialog } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { clockTime } from '../core/util.js'
import { kindValue, normalizeProfile, TOOL_KINDS } from '../core/profile.js'

const emptyForm = { name: '', type: 'stdio', command: '', args: '', url: '', headers: '', env: '' }
const linesToPairs = (text) => {
  const out = {}
  for (const line of String(text || '').split('\n')) {
    const index = line.indexOf('=')
    if (index <= 0) continue
    out[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  return out
}
const pairsToLines = (obj) => Object.entries(obj || {}).map(([key, value]) => `${key}=${value}`).join('\n')
const itemToForm = (item) =>
  item.type === 'http'
    ? { name: item.name, type: 'http', command: '', args: '', url: item.url || '', headers: pairsToLines(item.headers), env: '' }
    : { name: item.name, type: 'stdio', command: item.command || '', args: (item.args || []).join('\n'), url: '', headers: '', env: pairsToLines(item.env) }
const formToItem = (form) =>
  form.type === 'http'
    ? { name: form.name.trim(), type: 'http', url: form.url.trim(), headers: linesToPairs(form.headers) }
    : { name: form.name.trim(), type: 'stdio', command: form.command.trim(), args: String(form.args || '').split('\n').map((item) => item.trim()).filter(Boolean), env: linesToPairs(form.env) }

export function ProfilePanel({ memberId, agent, profile, onChanged }) {
  useStore(() => JSON.stringify([getMember(memberId)?.feishu?.appId, store.agents.map((item) => [item.registryId, item.state])]))
  const m = getMember(memberId)
  const [draft, setDraft] = useState(null)
  const [models, setModels] = useState(null)
  const [busy, setBusy] = useState(false)
  const [fetched, setFetched] = useState(null)
  const [loadError, setLoadError] = useState(null)

  useEffect(() => {
    if (profile) return
    let alive = true
    api
      .profile(memberId)
      .then((result) => alive && setFetched(result))
      .catch((error) => alive && setLoadError(error))
    return () => {
      alive = false
    }
  }, [memberId, profile])

  const data = fetched || profile
  const current = data?.profile || null

  useEffect(() => {
    setDraft(current ? JSON.parse(JSON.stringify(current)) : null)
  }, [data?.updatedAt, data?.profile])

  const registryId = draft?.agent?.registryId || ''
  useEffect(() => {
    if (!registryId) return
    let alive = true
    setModels(null)
    api
      .agentModels(registryId)
      .then((result) => alive && setModels(result))
      .catch(() => alive && setModels(null))
    return () => {
      alive = false
    }
  }, [registryId])

  if (loadError) return html`<${ErrorBlock} error=${loadError} onRetry=${() => location.reload()} />`
  if (!data) return html`<${StateBlock} kind="loading" />`
  if (!draft) return html`<${StateBlock} kind="empty" title=${t.common.notReadyTitle} />`

  const patch = (fn) => setDraft((value) => fn(JSON.parse(JSON.stringify(value))))
  const setAgent = (key, next) => patch((value) => ({ ...value, agent: { ...value.agent, [key]: next } }))
  const setKind = (kind, next) => patch((value) => ({ ...value, permissions: { kinds: { ...(value.permissions?.kinds || {}), [kind]: next } } }))
  const setMcp = (list) => patch((value) => ({ ...value, mcpServers: list }))
  /** 换智能体：模型列表是按智能体拉的，所以模型与思考强度要跟着重选。
   *  切回保存时的那个智能体就恢复原值 —— 否则用户「改回原样」后配置并不一致，
   *  保存按钮还是亮的。 */
  const switchAgent = (next) => {
    if (next === registryId) return
    const back = next === current?.agent?.registryId
    patch((value) => ({
      ...value,
      agent: {
        ...value.agent,
        registryId: next,
        model: back ? current.agent.model ?? null : null,
        thoughtLevel: back ? current.agent.thoughtLevel ?? null : null,
      },
    }))
  }

  const thoughtOptions = models?.thoughtLevel?.options || null
  const httpOk = models?.mcp?.http !== false
  const agents = store.agents.filter((item) => item.state === 'ready' || item.state === 'needs_login' || item.registryId === registryId)
  const identityLine = m?.feishu?.appId ? t.profile.identityLine.replace('{name}', m.name).replace('{appId}', m.feishu.appId) : ''
  // 归一化后再比：权限类别「缺失」与「显式 allow」是同一个意思
  const dirty = current && !deepEqual(normalizeProfile(draft), normalizeProfile(current))

  const save = async () => {
    if (draft.agent?.registryId !== current?.agent?.registryId) {
      if (!(await confirmDialog({ title: t.profile.save, text: t.profile.agentHint, okText: t.profile.save }))) return
    }
    setBusy(true)
    try {
      const result = await api.saveProfile(memberId, draft)
      setFetched({ profile: JSON.parse(JSON.stringify(draft)), updatedAt: result.updatedAt })
      toast(result?.changed ? t.profile.saved : t.profile.unchanged, 'ok')
      if ((result?.changed || []).some((field) => String(field).startsWith('mcpServers'))) toast(t.profile.mcpAdded)
      onChanged?.({ restartRequired: result?.restartRequired, profile: true })
    } catch (error) {
      toast(`${t.common.saveFailed}：${error.message}`, 'error')
    }
    setBusy(false)
  }

  return html`<div class="stack">
    <div class="profile-bar" data-testid="profile-save-state">
      <span class="muted">${t.profile.saveState}</span>
      <span data-testid="profile-state">${dirty ? t.profile.dirty : t.profile.clean}</span>
      <span class="grow"></span>
      <span class="muted">${t.profile.updatedAt}</span>
      <span class="mono" data-testid="profile-updated-at">${data?.updatedAt ? clockTime(data.updatedAt) : '—'}</span>
    </div>

    <div class="card">
      <div class="group-head">${t.profile.brain}</div>
      <section class="section">
        <div class="field">
          <div class="row" style="gap:6px"><label for="pf-agent">${t.profile.agent}</label><${Hint} text=${t.profile.agentHint} /></div>
          <${Select}
            id="pf-agent"
            testId="agent-select"
            value=${registryId}
            options=${[
              ...(registryId === UNMAPPED_AGENT ? [{ value: UNMAPPED_AGENT, label: t.agent.pickUnmapped, disabled: true }] : []),
              ...agents.map((item) => ({ value: item.registryId, label: `${item.name}${item.state === 'ready' ? '' : t.agent.pickNotReady}` })),
            ]}
            onChange=${switchAgent}
          />
        </div>
        <div class="field">
          <label for="pf-model">${t.profile.model}</label>
          <${Select}
            id="pf-model"
            testId="profile-model"
            value=${draft.agent?.model || ''}
            disabled=${models == null}
            options=${[
              { value: '', label: models == null ? t.agent.modelLoading : t.profile.modelDefault },
              ...(models?.models || []).map((item) => ({ value: item.id, label: item.name || item.id })),
            ]}
            onChange=${(value) => setAgent('model', value || null)}
          />
        </div>
        ${thoughtOptions
          ? html`<div class="field">
              <label for="pf-thought">${t.profile.thoughtLevel}</label>
              <${Select}
                id="pf-thought"
                testId="profile-thought"
                value=${draft.agent?.thoughtLevel || models.thoughtLevel.current || ''}
                options=${thoughtOptions.map((item) => ({ value: item.id, label: thoughtLabel(item) }))}
                onChange=${(value) => setAgent('thoughtLevel', value || null)}
              />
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
            onInput=${(event) => setAgent('role', event.target.value)}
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
            value=${draft.agent?.instructions || ''}
            onInput=${(event) => setAgent('instructions', event.target.value)}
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
            (kind) => html`<div class="perm-row" key=${kind}>
              <code class="grow">${kind}</code>
              <span class="seg" role="group" aria-label=${kind}>
                ${['allow', 'ask', 'deny'].map(
                  (value) => html`<button
                    key=${value}
                    type="button"
                    aria-pressed=${String(kindValue(draft.permissions, kind) === value)}
                    disabled=${busy}
                    data-testid=${`perm-${value}-${kind}`}
                    onClick=${() => setKind(kind, value)}
                  >${t.profile.perm[value]}</button>`,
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
                (item, index) => html`<div class="list-item" key=${`${item.name}-${index}`} data-testid="mcp-row">
                  <div class="grow">
                    <div class="row" style="gap:8px"><strong>${item.name}</strong><span class="tag">${item.type}</span></div>
                    <div class="muted mono ellipsis">${item.type === 'http' ? item.url : [item.command, ...(item.args || [])].join(' ')}</div>
                  </div>
                  <button class="btn btn-sm" disabled=${busy} onClick=${() => setMcp(draft.mcpServers.filter((_, itemIndex) => itemIndex !== index))}>${t.common.remove}</button>
                </div>`,
              )}
            </div>`
          : html`<div class="muted">${t.profile.mcpEmpty}</div>`}
        <div class="row">
          <button
            class="btn btn-sm"
            data-testid="mcp-add"
            disabled=${busy || (draft.mcpServers || []).length >= 12}
            onClick=${() => showDialog({ title: t.profile.mcp, wide: true, content: html`<${McpDialog} http=${httpOk} />` }).result.then((item) => item && setMcp([...(draft.mcpServers || []), item]))}
          >${t.profile.mcpAdd}</button>
        </div>
      </section>
    </div>

    <div class="row">
      <button class="btn btn-primary" onClick=${save} disabled=${busy || !dirty} data-testid="profile-save">${t.profile.save}</button>
    </div>
  </div>`
}

function McpDialog({ http }) {
  const close = useDialogClose()
  const [form, setForm] = useState(emptyForm)
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }))
  const ok = form.name.trim() && (form.type === 'http' ? form.url.trim() : form.command.trim())
  return html`<form
    class="stack"
    onSubmit=${(event) => {
      event.preventDefault()
      if (ok) close(formToItem(form))
    }}
  >
    <div class="field">
      <label for="mcp-name">${t.profile.mcpName}</label>
      <input id="mcp-name" class="input" value=${form.name} onInput=${(event) => set('name', event.target.value)} autocomplete="off" />
    </div>
    ${http
      ? html`<div class="field">
          <label for="mcp-type">${t.profile.mcpType}</label>
          <${Select}
            id="mcp-type"
            value=${form.type}
            options=${[{ value: 'stdio', label: 'stdio' }, { value: 'http', label: 'http' }]}
            onChange=${(value) => set('type', value)}
          />
        </div>`
      : html`<input type="hidden" value="stdio" />`}
    ${form.type === 'http'
      ? html`<div class="stack-sm">
          <div class="field">
            <label for="mcp-url">${t.profile.mcpUrl}</label>
            <input id="mcp-url" class="input mono" value=${form.url} onInput=${(event) => set('url', event.target.value)} placeholder="https://mcp.example.com/mcp" />
          </div>
          <div class="field">
            <label for="mcp-headers">${t.profile.mcpHeaders}</label>
            <textarea id="mcp-headers" class="input" rows="3" value=${form.headers} onInput=${(event) => set('headers', event.target.value)}></textarea>
          </div>
        </div>`
      : html`<div class="stack-sm">
          <div class="field">
            <label for="mcp-command">${t.profile.mcpCommand}</label>
            <input id="mcp-command" class="input mono" value=${form.command} onInput=${(event) => set('command', event.target.value)} />
          </div>
          <div class="field">
            <label for="mcp-args">${t.profile.mcpArgs}</label>
            <textarea id="mcp-args" class="input" rows="2" value=${form.args} onInput=${(event) => set('args', event.target.value)}></textarea>
          </div>
          <div class="field">
            <label for="mcp-env">${t.profile.mcpEnv}</label>
            <textarea id="mcp-env" class="input" rows="2" value=${form.env} onInput=${(event) => set('env', event.target.value)}></textarea>
          </div>
        </div>`}
    <div class="dlg-actions">
      <button class="btn" type="button" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" type="submit" disabled=${!ok} data-testid="mcp-save">${t.common.save}</button>
    </div>
  </form>`
}
