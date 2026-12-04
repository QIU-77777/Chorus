/**
 * 环境（docs/product/bot-admin.md §6.5）：列表与编辑。
 * 环境是共享对象：目录与共享变量配一次，多个 Bot 引用。改动列出受影响的 Bot 并要求重启；
 * 删除被引用的环境返回 409 env_in_use，把 Bot 列出来。
 */
import { useEffect, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, loadEnvironments, loadMembers, getMember, refreshMember } from '../core/store.js'
import { useStore } from '../core/hooks.js'
import { StateBlock, ErrorBlock } from '../ui/blocks.js'
import { IconBack } from '../ui/icons.js'
import { Hint } from '../ui/hint.js'
import { showDialog, useDialogClose, confirmDialog } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { botHref } from '../core/router.js'
import { pathBase } from '../core/util.js'
import { DirListField } from './dirs.js'
import { EnvVars } from './env-vars.js'

const listSig = () => JSON.stringify([store.envsLoaded, store.envsError?.message || null, store.environments.map((e) => [e.id, e.name, e.updatedAt, (e.dirs || []).length])])

export function EnvListPage() {
  useStore(listSig)
  useEffect(() => {
    loadEnvironments()
  }, [])

  const create = () =>
    showDialog({ title: t.envs.createTitle, wide: true, content: html`<${NewEnvDialog} />` }).result.then(async (ok) => {
      if (!ok) return
      await loadEnvironments()
      toast(t.envs.created, 'ok')
    })

  const head = html`<div class="page-head">
    <h1>${t.envs.title}</h1>
    <button class="btn btn-primary" onClick=${create} data-testid="env-new">${t.envs.add}</button>
  </div>`

  if (!store.envsLoaded) return html`<div class="page">${head}<${StateBlock} kind="loading" /></div>`
  if (store.envsError) return html`<div class="page">${head}<${ErrorBlock} error=${store.envsError} onRetry=${() => loadEnvironments()} /></div>`
  if (!store.environments.length) {
    return html`<div class="page">${head}<${StateBlock} kind="empty" icon="🗂" title=${t.envs.empty} text=${t.envs.emptyText} /></div>`
  }

  return html`<div class="page">
    ${head}
    <div class="list env-rows" data-testid="env-list">
      ${store.environments.map(
        (e) => html`<a class="env-row" href=${`#/envs/${encodeURIComponent(e.id)}`} data-id=${e.id}>
          <div class="env-row-main">
            <span class="env-row-name">${e.name}</span>
            <span class="tag mono">${e.id}</span>
          </div>
          <span class="env-row-dirs ellipsis mono">${(e.dirs || []).map((d) => pathBase(d.path)).join('、')}</span>
          <span class="muted env-row-count">${(e.env || []).length} ${t.envs.vars}</span>
          <span class="muted env-row-used">${(e.usedBy || []).length} ${t.envs.usedBy}</span>
        </a>`,
      )}
    </div>
  </div>`
}

const usedByNames = (ids) => ids.map((id) => getMember(id)?.name || id)

const accessOf = (id) => getMember(id)?.feishu?.access?.mode || 'owner'

export function EnvEditPage({ route }) {
  const envId = route.params.envId
  const [env, setEnv] = useState(null)
  const [error, setError] = useState(null)
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [restartList, setRestartList] = useState(null)

  const load = async () => {
    try {
      const e = await api.environment(envId)
      setEnv(e)
      setDraft({ name: e.name, dirs: JSON.parse(JSON.stringify(e.dirs || [])) })
      setError(null)
    } catch (err) {
      setError(err)
    }
  }

  useEffect(() => {
    load()
    if (!store.envsLoaded) loadEnvironments()
    if (!store.membersLoaded) loadMembers()
  }, [envId])

  if (error) {
    return html`<div class="page">
      <p style="margin-bottom:12px"><a class="back-link" href="#/envs"><${IconBack} /> ${t.envs.back}</a></p>
      <${StateBlock} kind="empty" title=${err404(error) ? t.envs.notFound : error.message} />
    </div>`
  }
  if (!env || !draft) {
    return html`<div class="page">
      <p style="margin-bottom:12px"><a class="back-link" href="#/envs"><${IconBack} /> ${t.envs.back}</a></p>
      <${StateBlock} kind="loading" />
    </div>`
  }

  const users = env.usedBy || []
  const dirty = draft.name !== env.name || JSON.stringify(draft.dirs) !== JSON.stringify(env.dirs || [])
  // 共享环境等于共享密钥：引用它的 Bot 派活范围不同时，保存前让用户看清
  const modes = [...new Set(users.map(accessOf))]
  const audienceWarning = (env.env || []).length > 0 && modes.length > 1

  const save = async () => {
    setBusy(true)
    try {
      const r = await api.patchEnvironment(envId, { name: draft.name.trim(), dirs: draft.dirs })
      setEnv(r.environment || env)
      setDraft({ name: (r.environment || env).name, dirs: JSON.parse(JSON.stringify((r.environment || env).dirs || [])) })
      setRestartList(r.restartRequired || [])
      toast(t.envs.saved, 'ok')
      loadEnvironments()
    } catch (err) {
      toast(`${t.envs.saveFailed}：${err.message}`, 'error')
    }
    setBusy(false)
  }

  const restartAll = async () => {
    setBusy(true)
    const failed = []
    for (const id of restartList || []) {
      try {
        await api.restartMember(id)
        await refreshMember(id)
      } catch {
        failed.push(id)
      }
    }
    setRestartList(failed.length ? failed : null)
    toast(t.envs.restarted, 'ok')
    setBusy(false)
  }

  const remove = async () => {
    if (!(await confirmDialog({ title: `${t.envs.delete} · ${env.name}`, text: t.envs.deleteConfirm, okText: t.envs.delete, danger: true }))) return
    try {
      await api.deleteEnvironment(envId)
      await loadEnvironments()
      toast(t.envs.deleteOk, 'ok')
      location.hash = '#/envs'
    } catch (err) {
      if (err.code === 'env_in_use') {
        const ids = err.data?.usedBy || []
        showDialog({
          title: t.envs.delete,
          content: html`<${DeleteBlocked} ids=${ids} />`,
        })
        return
      }
      toast(err.message, 'error')
    }
  }

  return html`<div class="page form-page">
    <p style="margin-bottom:12px"><a class="back-link" href="#/envs"><${IconBack} /> ${t.envs.back}</a></p>
    <div class="page-head">
      <h1>${env.name}</h1>
      <button class="btn btn-sm btn-ghost" style="color:var(--danger)" onClick=${remove} data-testid="env-delete">${t.envs.delete}</button>
    </div>
    <div class="card">
      <div class="section">
        <div class="field">
          <label for="env-name">${t.envs.name}</label>
          <input id="env-name" class="input" value=${draft.name} onInput=${(e) => setDraft({ ...draft, name: e.target.value })} data-testid="env-name" />
        </div>
        <div class="field">
          <div class="row" style="gap:6px"><span class="label">${t.envs.dirs}</span><${Hint} text=${t.envs.primary} /></div>
          <${DirListField} value=${draft.dirs} onChange=${(dirs) => setDraft({ ...draft, dirs })} />
        </div>
        <div class="row">
          <button class="btn btn-primary" onClick=${save} disabled=${busy || !dirty} data-testid="env-save">${t.envs.save}</button>
        </div>
        ${restartList && restartList.length
          ? html`<div class="banner banner-warn" data-testid="env-restart">
              <span class="grow">${t.envs.restartList}${usedByNames(restartList).join('、')}</span>
              <button class="btn btn-sm" onClick=${restartAll} disabled=${busy} data-testid="env-restart-all">${t.envs.restartAll}</button>
            </div>`
          : null}
      </div>
      <div class="section">
        <div class="row">
          <span class="grow muted">${t.envs.usedBy}</span>
          <${Hint} text=${t.envs.audienceHint} />
        </div>
        ${users.length
          ? html`<div class="people" data-testid="env-used-by">
              ${users.map((id) => html`<a class="person" key=${id} href=${botHref(id, 'environment')}>${getMember(id)?.name || id}</a>`)}
            </div>`
          : html`<div class="muted">${t.envs.usedByNone}</div>`}
        ${audienceWarning
          ? html`<div class="banner banner-warn" data-testid="env-audience">
              <span class="grow">${t.envs.audience}</span>
            </div>
            <div class="stack-sm">
              ${users.map(
                (id) => html`<div class="row" key=${id}>
                  <a href=${botHref(id, 'collaborate')} class="grow">${getMember(id)?.name || id}</a>
                  <span class="muted">${t.collab.modes[accessOf(id)] || accessOf(id)}</span>
                </div>`,
              )}
            </div>`
          : null}
      </div>
      <div class="section">
        <${EnvVars} envId=${envId} value=${env.env || []} title=${t.envs.vars} restartText=${t.envs.varsRestart} />
      </div>
    </div>
  </div>`
}

const err404 = (e) => e?.status === 404 || e?.code === 'env_not_found'

/** 删除被引用的环境：列出还在用它的 Bot，先让用户把它们挪走 */
function DeleteBlocked({ ids }) {
  const close = useDialogClose()
  return html`<div class="stack-sm">
    <div>${t.envs.deleteInUse}</div>
    <div class="people">${ids.map((id) => html`<a class="person" key=${id} href=${botHref(id, 'environment')}>${getMember(id)?.name || id}</a>`)}</div>
    <div class="dlg-actions"><button class="btn" onClick=${() => close(undefined)}>${t.common.close}</button></div>
  </div>`
}

function NewEnvDialog() {
  const close = useDialogClose()
  const [name, setName] = useState('')
  const [dirs, setDirs] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const create = async () => {
    setBusy(true)
    try {
      const e = await api.createEnvironment({ name: name.trim(), dirs })
      close(true)
      location.hash = `#/envs/${encodeURIComponent(e.id)}`
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }
  return html`<div class="stack">
    <div class="field">
      <label for="new-env-name">${t.envs.name}</label>
      <input id="new-env-name" class="input" value=${name} onInput=${(e) => setName(e.target.value)} placeholder=${t.envs.namePlaceholder} data-testid="new-env-name" />
    </div>
    <div class="field">
      <span class="label">${t.envs.dirs}</span>
      <${DirListField} value=${dirs} onChange=${setDirs} />
    </div>
    ${error ? html`<div class="banner banner-error">${error}</div>` : null}
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(false)}>${t.common.cancel}</button>
      <button class="btn btn-primary" onClick=${create} disabled=${busy || !name.trim() || !dirs.length} data-testid="new-env-save">${t.common.save}</button>
    </div>
  </div>`
}
