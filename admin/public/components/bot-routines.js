import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { request } from '../core/api.js'
import { toast } from '../ui/toast.js'
import { confirmDialog, showDialog, useDialogClose } from '../ui/dialog.js'
import { StateBlock } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { copyText } from '../core/util.js'
import { runHref } from '../core/router.js'

const base = (id) => `/api/members/${encodeURIComponent(id)}/routines`
const tr = t.routines
const fieldLabel = (text, required = false) => html`<span class="field-label">${text}${required ? html`<span class="required-mark" aria-hidden="true">*</span>` : null}</span>`

function summary(r) {
  const { cron, tz } = r.schedule
  if (/^\*\/(\d+) \* \* \* \*$/.test(cron)) return `${tr.summaryInterval} ${cron.match(/\d+/)[0]} ${tr.minutesUnit}（${tz}）`
  if (/^0 \*\/(\d+) \* \* \*$/.test(cron)) return `${tr.summaryInterval} ${cron.match(/\d+/)[0]} ${tr.hoursUnit}（${tz}）`
  const clock = (expression) => expression.split(' ').slice(0, 2).reverse().map((part) => part.padStart(2, '0')).join(':')
  if (/^\d+ \d+ \* \* 1-5$/.test(cron)) return `${tr.summaryWeekdays} ${clock(cron)}（${tz}）`
  if (/^\d+ \d+ \* \* \*$/.test(cron)) return `${tr.summaryDaily} ${clock(cron)}（${tz}）`
  return `${cron}（${tz}）`
}

export function RoutinesPanel({ memberId }) {
  const [routines, setRoutines] = useState([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState('')
  const load = async () => {
    try { setRoutines((await request('GET', base(memberId))).routines || []) } catch (err) { setError(err.message) } finally { setLoaded(true) }
  }
  useEffect(() => { load() }, [memberId])
  const act = async (id, fn, message) => {
    setBusy(id)
    try { await fn(); await load(); if (message) toast(message, 'ok') } catch (err) { toast(err.message, 'error') } finally { setBusy('') }
  }
  const edit = (routine) => showDialog({ title: routine ? tr.edit : tr.add, content: html`<${RoutineForm} memberId=${memberId} routine=${routine} onSaved=${load} />` }).result
  const toggle = (r) => act(r.id, () => request('PATCH', `${base(memberId)}/${r.id}`, { enabled: !r.enabled || Boolean(r.pausedBy), pausedBy: null }), tr.saved)
  const run = (r) => act(r.id, () => request('POST', `${base(memberId)}/${r.id}/run`, {}), tr.started)
  const remove = async (r) => {
    if (!await confirmDialog({ title: `${tr.delete} · ${r.name}`, text: r.name, okText: tr.delete, danger: true })) return
    act(r.id, () => request('DELETE', `${base(memberId)}/${r.id}`), tr.deleted)
  }
  if (!loaded) return html`<${StateBlock} kind="loading" />`
  if (error) return html`<${StateBlock} kind="error" title=${error} />`
  return html`<section class="panel" data-testid="routines-panel">
    <div class="row panel-heading routine-panel-heading"><div><h2>${tr.title}</h2></div><button class="btn btn-primary" data-testid="routine-add" onClick=${() => edit(null)}>${tr.add}</button></div>
    ${routines.length === 0 ? html`<${StateBlock} kind="empty" title=${tr.empty} />` : html`<div class="routine-list">
      ${routines.map((r) => html`<article class="routine-row" key=${r.id} data-testid=${`routine-${r.id}`}>
        <div class="grow"><div class="row"><strong>${r.name}</strong><span class="tag">${r.pausedBy === 'failures' ? tr.failuresPaused : r.enabled ? tr.enabled : tr.paused}</span></div>
          <div class="muted">${summary(r)} · ${tr[r.delivery.kind]}</div>
          <div class="muted">${tr.next} ${r.nextRunAt ? new Date(r.nextRunAt).toLocaleString('zh-CN', { hour12: false }) : tr.never}</div></div>
        <div class="row"><button class="btn btn-sm" disabled=${Boolean(busy)} onClick=${() => run(r)}>${tr.run}</button>
          ${r.pausedBy === 'failures' ? html`<button class="btn btn-sm" onClick=${() => act(r.id, () => request('PATCH', `${base(memberId)}/${r.id}`, { enabled: true, pausedBy: null, failures: 0 }), tr.recovered)}>${tr.recover}</button>` : html`<button class="btn btn-sm" onClick=${() => toggle(r)}>${r.enabled ? tr.paused : tr.enabled}</button>`}
          <button class="btn btn-sm" onClick=${() => edit(r)}>${tr.edit}</button>
          <button class="btn btn-sm btn-danger" onClick=${() => remove(r)}>${tr.delete}</button>
          <a class="btn btn-sm" href=${`#/m/${memberId}/routines?routine=${r.id}`} onClick=${(e) => { e.preventDefault(); showDialog({ title: tr.history, content: html`<${RoutineHistory} memberId=${memberId} routine=${r} />` }).result }}>${tr.history}</a>
        </div>
      </article>`)}
    </div>`}
  </section>`
}

function RoutineForm({ memberId, routine, onSaved }) {
  const close = useDialogClose()
  const [form, setForm] = useState(() => routine ? JSON.parse(JSON.stringify(routine)) : {
    id: '', name: '', enabled: false, schedule: { type: 'cron', mode: 'daily', cron: '0 9 * * *', tz: Intl.DateTimeFormat().resolvedOptions().timeZone, catchUp: 'skip' },
    instruction: '', delivery: { kind: 'chat', chatId: '', fallbackChatId: null, delegate: null }, approval: 'inherit', limits: { maxTokens: null },
  })
  const [chats, setChats] = useState([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [token, setToken] = useState(null)
  useEffect(() => { request('GET', `/api/members/${memberId}/chats`).then((r) => setChats(r.chats || [])).catch(() => {}) }, [memberId])
  const set = (path, value) => setForm((f) => {
    const next = JSON.parse(JSON.stringify(f)); let cur = next
    for (const key of path.slice(0, -1)) cur = cur[key]
    cur[path.at(-1)] = value
    return next
  })
  const cronOf = (schedule) => {
    const modeValue = schedule.mode || 'daily'
    if (modeValue === 'advanced') return schedule.cron
    const n = Number(schedule.interval || 5)
    const [h, m] = (schedule.time || '09:00').split(':').map(Number)
    if (modeValue === 'minutes') return `*/${n} * * * *`
    if (modeValue === 'hours') return `0 */${n} * * *`
    if (modeValue === 'weekdays') return `${m} ${h} * * 1-5`
    return `${m} ${h} * * *`
  }
  const mode = (value) => {
    setForm((f) => {
      const schedule = { ...f.schedule, mode: value }
      return { ...f, schedule: { ...schedule, cron: cronOf(schedule) } }
    })
  }
  const setSchedule = (key, value) => {
    setForm((f) => {
      const schedule = { ...f.schedule, [key]: value }
      return { ...f, schedule: { ...schedule, cron: cronOf(schedule) } }
    })
  }
  const submit = async (e) => {
    e.preventDefault()
    const fields = [...e.currentTarget.querySelectorAll('[required]')]
    const invalid = fields.filter((field) => !field.checkValidity())
    if (invalid.length) {
      for (const field of invalid) {
        field.classList.remove('field-invalid')
        void field.offsetWidth
        field.classList.add('field-invalid')
        field.setAttribute('aria-invalid', 'true')
      }
      invalid[0].focus()
      return
    }
    for (const field of fields) {
      field.classList.remove('field-invalid')
      field.removeAttribute('aria-invalid')
    }
    setBusy(true); setError('')
    const payload = { ...form, schedule: { type: 'cron', cron: form.schedule.cron, tz: form.schedule.tz, catchUp: form.schedule.catchUp }, limits: { maxTokens: form.limits.maxTokens ? Number(form.limits.maxTokens) : null } }
    try {
      if (routine) await request('PATCH', `${base(memberId)}/${routine.id}`, payload)
      else await request('POST', base(memberId), payload)
      await onSaved(); close(true); toast(tr.saved, 'ok')
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  const rotate = async () => {
    try { setToken(await request('POST', `${base(memberId)}/${routine.id}/token`, {})); await onSaved(); toast(tr.tokenOnce) } catch (err) { setError(err.message) }
  }
  const port = location.port ? `:${location.port}` : ''
  return html`<form class="routine-form" noValidate onSubmit=${submit} onInput=${(e) => {
    if (!e.target.matches?.('[required]')) return
    e.target.classList.remove('field-invalid')
    e.target.removeAttribute('aria-invalid')
  }}>
    ${error ? html`<div class="field-error">${error}</div>` : null}
    <fieldset><legend>${tr.when}</legend><div class="muted">${summary({ schedule: form.schedule })}</div>
      <div class="form-grid"><label>${tr.when}<select class="input" value=${form.schedule.mode || 'daily'} onChange=${(e) => mode(e.target.value)}>
        <option value="minutes">${tr.minutes}</option><option value="hours">${tr.hours}</option><option value="daily">${tr.daily}</option><option value="weekdays">${tr.weekdays}</option><option value="advanced">${tr.advanced}</option>
      </select></label>
      ${['minutes', 'hours'].includes(form.schedule.mode) ? html`<label>${fieldLabel(tr.interval, true)}<input class="input" type="number" required min="5" max="60" value=${form.schedule.interval || 5} onInput=${(e) => setSchedule('interval', e.target.value)} /></label>` : html`<label>${fieldLabel(tr.time, true)}<input class="input" type="time" required value=${form.schedule.time || '09:00'} onInput=${(e) => setSchedule('time', e.target.value)} /></label>`}
      <label>${fieldLabel(tr.timezone, true)}<input class="input" required value=${form.schedule.tz} onInput=${(e) => set(['schedule', 'tz'], e.target.value)} /></label>
      ${form.schedule.mode === 'advanced' ? html`<label>${fieldLabel('cron', true)}<input class="input" required value=${form.schedule.cron} onInput=${(e) => set(['schedule', 'cron'], e.target.value)} /></label>` : null}
      <div class="field-label-row routine-catchup"><label class="row"><input type="checkbox" checked=${form.schedule.catchUp === 'once'} onChange=${(e) => set(['schedule', 'catchUp'], e.target.checked ? 'once' : 'skip')} />${tr.catchUp}</label><${Hint} text=${tr.catchUpHint} /></div></div>
    </fieldset>
    <fieldset><legend>${tr.what}</legend><div class="field-label-row"><label for="routine-name">${fieldLabel(tr.name, true)}</label><${Hint} text=${tr.nameHint} /></div>
      <input id="routine-name" class="input" required maxlength="80" value=${form.name} onInput=${(e) => set(['name'], e.target.value)} />
      ${!routine ? html`<div class="field-label-row"><label for="routine-id">${fieldLabel('ID', true)}</label><${Hint} text=${tr.idHint} /></div>
      <input id="routine-id" class="input" required pattern="[a-z0-9][a-z0-9-]{0,31}" value=${form.id} onInput=${(e) => set(['id'], e.target.value)} />` : null}
      <div class="field-label-row"><label for="routine-instruction">${fieldLabel(tr.instruction, true)}</label><${Hint} text=${tr.instructionHint} /></div>
      <textarea id="routine-instruction" class="input" required maxlength="4000" rows="6" value=${form.instruction} onInput=${(e) => set(['instruction'], e.target.value)}></textarea>
      <label>${tr.approval}<select class="input" value=${form.approval} onChange=${(e) => set(['approval'], e.target.value)}><option value="inherit">${tr.inherit}</option><option value="allow-all">${tr.allowAll}</option><option value="ask-all">${tr.askAll}</option></select></label>
      <label>${tr.maxTokens}<input class="input" type="number" min="1" value=${form.limits.maxTokens || ''} onInput=${(e) => set(['limits', 'maxTokens'], e.target.value)} /></label>
    </fieldset>
    <fieldset><legend>${tr.where}</legend><div class="form-grid"><label>${tr.where}<select class="input" value=${form.delivery.kind} onChange=${(e) => set(['delivery', 'kind'], e.target.value)}><option value="chat">${tr.chat}</option><option value="topic">${tr.topic}</option><option value="dm">${tr.dm}</option></select></label>
      ${form.delivery.kind !== 'dm' ? html`<label>${fieldLabel(tr.target, true)}<select class="input" required value=${form.delivery.chatId || ''} onChange=${(e) => set(['delivery', 'chatId'], e.target.value)}><option value="">—</option>${chats.map((c) => html`<option value=${c.chat_id || c.chatId}>${c.name || c.chat_id || c.chatId}</option>`)}</select></label>` : html`<label>${tr.fallback}<select class="input" value=${form.delivery.fallbackChatId || ''} onChange=${(e) => set(['delivery', 'fallbackChatId'], e.target.value || null)}><option value="">—</option>${chats.map((c) => html`<option value=${c.chat_id || c.chatId}>${c.name || c.chat_id || c.chatId}</option>`)}</select></label>`}
      <label>${tr.delegate}<input class="input" value=${form.delivery.delegate || ''} placeholder="ou_..." onInput=${(e) => set(['delivery', 'delegate'], e.target.value || null)} /></label></div>
      ${!form.delivery.delegate ? html`<div class="muted">${tr.delegateMissing} <a href=${`#/m/${memberId}/collaborate`}>${tr.bindDelegate}</a></div>` : null}
    </fieldset>
    ${routine ? html`<details><summary>${tr.manual}</summary><p>${tr.token}：${token ? html`<code>${token.token}</code>` : routine.tokenGenerated ? tr.generated : '—'}</p>
      ${token ? html`<button class="btn btn-sm" type="button" onClick=${() => copyText(token.token)}>${tr.copy}</button>` : null}
      <button class="btn btn-sm" type="button" onClick=${rotate}>${routine.tokenGenerated ? tr.rotate : tr.generate}</button>
      ${token ? html`<pre tabindex="0" role="region" aria-label=${tr.curl}><code>curl -X POST http://127.0.0.1${port}/api/routines/trigger -H "Authorization: Bearer ${token.token}" -H "Content-Type: application/json" -d '{"input":"本次检查"}'</code></pre>` : null}
    </details>` : null}
    <div class="dlg-actions"><button class="btn" type="button" onClick=${() => close(undefined)}>${t.common.cancel}</button><button class="btn btn-primary" type="submit" disabled=${busy}>${t.common.save}</button></div>
  </form>`
}

function RoutineHistory({ memberId, routine }) {
  const close = useDialogClose()
  const [data, setData] = useState(null)
  useEffect(() => { request('GET', `${base(memberId)}/${routine.id}/runs`).then(setData).catch((e) => toast(e.message, 'error')) }, [memberId, routine.id])
  if (!data) return html`<${StateBlock} kind="loading" />`
  return html`<div class="routine-history">${data.runs.length === 0 ? html`<p>${tr.noHistory}</p>` : data.runs.map((r) => html`<a class="routine-run" href=${runHref(memberId, r.runId)} key=${r.runId} onClick=${() => close?.()}><span>${new Date(r.startedAt).toLocaleString('zh-CN', { hour12: false })}</span><span class="tag">${r.outcome ? (tr[r.outcome] || r.outcome) : t.run.outcome.running}</span><span>${r.skippedReason || r.outcomeDetail || ''}</span></a>`)}</div>`
}
