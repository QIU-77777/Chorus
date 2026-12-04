/**
 * 新建 Bot 向导（docs/product/bot-admin.md §7）：身份 → 大脑 → 环境 → GitHub → 确认。
 * 先定身份，再定脑子，最后定在哪跑；名称在最后确认时才出现。
 *
 * 各步骤面板常驻、用 hidden 切换显示：面板里有进行中的扫码、创建 App 等流程，
 * 销毁重建会丢失进度。向导自身的状态都在这里，面板是受控组件。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, loadMembers, loadAgents, loadEnvironments, getAgent, getEnvironment } from '../core/store.js'
import { StateBlock, Avatar } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { confirmDialog } from '../ui/dialog.js'
import { useStore } from '../core/hooks.js'
import { AgentCard } from './agents.js'
import { FeishuSetup } from './feishu-setup.js'
import { GithubSetup } from './github-setup.js'
import { EnvVars } from './env-vars.js'
import { DirListField } from './dirs.js'
import { pathBase } from '../core/util.js'
import { thoughtName } from '../core/activity.js'

const STEPS = ['feishu', 'brain', 'environment', 'github', 'confirm']
const GITHUB_OFF = { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }

/** 第二步：本地智能体、模型、思考强度、角色与分工 */
function BrainStep({ value, onChange }) {
  const agentsSig = useStore(() => JSON.stringify(store.agents.map((a) => [a.registryId, a.state])))
  const [caps, setCaps] = useState(null)

  const ready = store.agents.filter((a) => a.state === 'ready')
  const registryId = value.registryId

  useEffect(() => {
    if (!store.agentsLoaded) loadAgents()
  }, [])

  // 还没选过就默认第一个可用的：进这一步就能直接往下走
  useEffect(() => {
    if (registryId || !agentsSig || !ready.length) return
    onChange({ ...value, registryId: ready[0].registryId })
  }, [agentsSig, registryId])

  useEffect(() => {
    if (!registryId) return
    let alive = true
    setCaps(null)
    api
      .agentModels(registryId)
      .then((r) => alive && setCaps(r))
      .catch(() => alive && setCaps({ models: [], thoughtLevel: null }))
    return () => {
      alive = false
    }
  }, [registryId])

  if (!store.agentsLoaded) return html`<${StateBlock} kind="loading" />`
  if (!ready.length) {
    return html`<${StateBlock}
      kind="empty"
      title=${t.agent.none}
      text=${t.agent.noneText}
      actions=${html`<a class="btn" href="#/agents">${t.agent.goAgents}</a>`}
    />`
  }

  const thought = caps?.thoughtLevel
  return html`<div class="stack">
    <div class="stack-sm">
      <span class="label">${t.agent.pick}</span>
      <div class="agents">
        ${ready.map(
          (a) => html`<${AgentCard}
            key=${a.registryId}
            agent=${a}
            selected=${a.registryId === registryId}
            onPick=${() => registryId !== a.registryId && onChange({ ...value, registryId: a.registryId, model: null, thoughtLevel: null })}
          />`,
        )}
      </div>
    </div>
    <div class="field">
      <label for="as-model">${t.profile.model}</label>
      <select
        id="as-model"
        class="input"
        value=${caps == null ? '' : value.model || ''}
        onChange=${(e) => onChange({ ...value, model: e.target.value || null })}
        disabled=${caps == null}
      >
        <option value="">${caps == null ? t.agent.modelLoading : t.profile.modelDefault}</option>
        ${(caps?.models || []).map((m) => html`<option key=${m.id} value=${m.id}>${m.name || m.id}</option>`)}
      </select>
    </div>
    ${thought
      ? html`<div class="field">
          <label for="as-thought">${t.profile.thoughtLevel}</label>
          <select id="as-thought" class="input" data-testid="wizard-thought" value=${value.thoughtLevel || thought.current || ''} onChange=${(e) => onChange({ ...value, thoughtLevel: e.target.value || null })}>
            ${thought.options.map((x) => html`<option key=${x.id} value=${x.id}>${x.name || x.id}</option>`)}
          </select>
        </div>`
      : null}
    <div class="field">
      <div class="row" style="gap:6px"><label for="as-role">${t.profile.role}</label><${Hint} text=${t.profile.roleHint} /></div>
      <input
        id="as-role"
        class="input"
        data-testid="wizard-role"
        maxlength="12"
        value=${value.role || ''}
        onInput=${(e) => onChange({ ...value, role: e.target.value })}
        placeholder=${t.profile.rolePlaceholder}
      />
    </div>
    <div class="field">
      <div class="row" style="gap:6px"><label for="as-instructions">${t.profile.instructions}</label><${Hint} text=${t.profile.instructionsHint} /></div>
      <textarea
        id="as-instructions"
        class="input"
        data-testid="wizard-instructions"
        rows="5"
        maxlength="4000"
        value=${value.instructions || ''}
        onInput=${(e) => onChange({ ...value, instructions: e.target.value })}
        placeholder=${t.profile.instructionsPlaceholder}
      ></textarea>
    </div>
  </div>`
}

/** 第三步：选一个已有环境，或新建（目录 + 共享变量） */
function EnvStep({ value, onChange }) {
  const sig = useStore(() => JSON.stringify(store.environments.map((e) => [e.id, e.name, e.updatedAt])))
  useEffect(() => {
    if (!store.envsLoaded) loadEnvironments()
  }, [])

  if (!store.envsLoaded) return html`<${StateBlock} kind="loading" />`
  const existing = store.environments
  const mode = value.mode || (existing.length ? 'pick' : 'new')
  const env = value.environmentId ? getEnvironment(value.environmentId) : null

  // 默认选中第一个环境：下拉框显示的就是将要用的那个。mode 也写回向导，确认页与创建载荷都用它
  useEffect(() => {
    if (value.mode) return
    onChange({ ...value, mode: existing.length ? 'pick' : 'new', environmentId: existing.length ? existing[0].id : null })
  }, [value.mode, existing.map((e) => e.id).join(',')])

  return html`<div class="stack">
    ${existing.length
      ? html`<div class="seg" role="group" aria-label=${t.wizard.envPick}>
          <button type="button" aria-pressed=${String(mode === 'pick')} onClick=${() => onChange({ ...value, mode: 'pick', environmentId: value.environmentId || existing[0].id })}>${t.wizard.envPick}</button>
          <button type="button" aria-pressed=${String(mode === 'new')} onClick=${() => onChange({ ...value, mode: 'new' })}>${t.wizard.envNew}</button>
        </div>`
      : null}
    ${mode === 'pick'
      ? html`<div class="field">
          <label for="wz-env">${t.wizard.envPick}</label>
          <select id="wz-env" class="input" data-testid="wizard-env" value=${value.environmentId || ''} onChange=${(e) => onChange({ ...value, environmentId: e.target.value })}>
            ${existing.map((e) => html`<option key=${e.id} value=${e.id}>${e.name}</option>`)}
          </select>
        </div>
        ${env
          ? html`<div class="stack-sm" data-testid="wizard-env-dirs">
              <span class="label">${t.wizard.envDirs}</span>
              ${env.dirs.map((d) => html`<div class="mono muted" key=${d.path}>${d.path}${d.primary ? `（${t.envs.primary}）` : ''}</div>`)}
              ${(env.env || []).length ? html`<div class="chips">${env.env.map((x) => html`<span class="chip" key=${x.key}>${x.key}</span>`)}</div>` : null}
            </div>`
          : null}`
      : html`<div class="stack">
          <div class="field">
            <label for="wz-env-name">${t.wizard.envName}</label>
            <input
              id="wz-env-name"
              class="input"
              data-testid="wizard-env-name"
              value=${value.newEnv?.name || ''}
              onInput=${(e) => onChange({ ...value, newEnv: { ...(value.newEnv || {}), name: e.target.value } })}
              placeholder=${t.wizard.envNamePlaceholder}
            />
          </div>
          <div class="field">
            <span class="label">${t.wizard.envDirs}</span>
            <${DirListField} value=${value.newEnv?.dirs || []} onChange=${(dirs) => onChange({ ...value, newEnv: { ...(value.newEnv || {}), dirs } })} />
          </div>
          <${EnvVars} title=${t.wizard.envVars} hint=${t.wizard.envVarsHint} value=${value.newEnv?.env || []} onChange=${(env2) => onChange({ ...value, newEnv: { ...(value.newEnv || {}), env: env2 } })} />
        </div>`}
  </div>`
}

export function Wizard({ route }) {
  // 目录页带过来的 ?agent= 只在挂载时读一次，之后换 query 不重建向导
  const query = useRef(route.query || {}).current
  const [step, setStep] = useState(0)
  const [feishu, setFeishu] = useState(null)
  const [brain, setBrain] = useState({ registryId: query.agent || null, model: null, thoughtLevel: null, role: '', instructions: '' })
  const [env, setEnv] = useState({ mode: null, environmentId: null, newEnv: { name: '', dirs: [], env: [] } })
  const [github, setGithub] = useState(GITHUB_OFF)
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState(null)

  const key = STEPS[step]
  const optional = key === 'github'
  const envReady = env.mode === 'pick' ? !!env.environmentId : !!(env.newEnv?.name?.trim() && (env.newEnv?.dirs || []).length && (env.newEnv.dirs || []).some((d) => d.primary))
  const canNext = key === 'feishu' ? !!feishu : key === 'brain' ? !!brain.registryId : key === 'environment' ? envReady : key === 'github' ? github != null : true

  const go = (next) => {
    setError(null)
    setStep(Math.max(0, Math.min(STEPS.length - 1, next)))
  }

  const onFeishu = (result) => {
    setFeishu(result)
    if (!nameTouched) setName(result?.botName || '')
  }

  const create = async () => {
    setCreating(true)
    setError(null)
    const profile = {
      agent: { registryId: brain.registryId, model: brain.model || null, thoughtLevel: brain.thoughtLevel || null, role: brain.role.trim(), instructions: brain.instructions || '' },
      permissions: { kinds: {} },
      mcpServers: [],
    }
    const body = {
      name: name.trim(),
      feishu: {
        appId: feishu.appId,
        domain: feishu.domain || 'feishu',
        appSecretRef: feishu.appSecretRef,
        botOpenId: feishu.botOpenId || null,
        botName: feishu.botName || null,
        ownerOpenId: feishu.ownerOpenId || null,
      },
      github,
      profile,
      start: true,
    }
    if (env.mode === 'pick') body.environmentId = env.environmentId
    else body.environment = { name: env.newEnv.name.trim(), dirs: env.newEnv.dirs, env: env.newEnv.env || [] }
    try {
      const m = await api.createMember(body)
      await Promise.all([loadMembers(), loadEnvironments()])
      sessionStorage.setItem('ocb.skipWelcome', '1')
      navigate(`/m/${encodeURIComponent(m.id)}`)
    } catch (err) {
      setCreating(false)
      setError(err.code === 'secret_ref_expired' ? t.wizard.expired : `${t.wizard.createFailed}：${err.message}`)
    }
  }

  const leave = async () => {
    if (feishu && !(await confirmDialog({ title: t.wizard.leave, text: t.wizard.leaveConfirm, okText: t.wizard.leave, danger: true }))) return
    navigate(store.members.length ? '/' : '/welcome')
  }

  return html`<div class="page">
    <div class="page-head">
      <h1>${t.wizard.title}</h1>
      <button class="btn btn-ghost" onClick=${leave}>${t.wizard.leave}</button>
    </div>
    <div class="wizard">
      <ol class="stepper" aria-label=${t.wizard.title}>
        ${STEPS.map(
          (k, i) => html`<li key=${k} aria-current=${i === step ? 'step' : undefined} class=${i < step ? 'done' : ''} data-step=${k}>
            <span class="n">${i < step ? '✓' : i + 1}</span>${t.wizard.steps[k]}
          </li>`,
        )}
      </ol>
      <div class="wizard-main card">
        <div class="wizard-body">
          <h2 id="wz-title">${t.wizard.steps[key]}</h2>
          <div id="wz-panes">
            <div data-pane="feishu" hidden=${key !== 'feishu'}><${FeishuSetup} value=${feishu} onResult=${onFeishu} /></div>
            <div data-pane="brain" hidden=${key !== 'brain'}><${BrainStep} value=${brain} onChange=${setBrain} /></div>
            <div data-pane="environment" hidden=${key !== 'environment'}><${EnvStep} value=${env} onChange=${setEnv} /></div>
            <div data-pane="github" hidden=${key !== 'github'}><${GithubSetup} defaultName=${name} onChange=${setGithub} /></div>
            <div data-pane="confirm" hidden=${key !== 'confirm'}>
              <${ConfirmView} name=${name} onName=${(v) => { setName(v); setNameTouched(true) }} feishu=${feishu} brain=${brain} env=${env} github=${github} />
            </div>
          </div>
          <div id="wz-error">${error ? html`<div class="banner banner-error" role="alert">${error}</div>` : null}</div>
        </div>
        <div class="wizard-foot">
          ${step > 0 ? html`<button class="btn" onClick=${() => go(step - 1)}>${t.common.back}</button>` : null}
          <span class="grow"></span>
          ${key === 'confirm'
            ? html`<button class="btn btn-primary" onClick=${create} data-testid="wizard-create" disabled=${creating || !name.trim() || !canNext}>
                ${creating ? t.wizard.creating : t.wizard.create}
              </button>`
            : html`${optional ? html`<span class="muted">${t.wizard.optional}</span>` : null}<button
                class="btn btn-primary"
                onClick=${() => canNext && go(step + 1)}
                data-testid="wizard-next"
                disabled=${!canNext}
                >${t.common.next}</button
              >`}
        </div>
      </div>
    </div>
  </div>`
}

/** 第五步：名称与确认摘要（含环境与思考强度） */
function ConfirmView({ name, onName, feishu, brain, env, github }) {
  const picked = getAgent(brain.registryId)
  const envName = env.mode === 'pick' ? getEnvironment(env.environmentId)?.name : env.newEnv?.name
  const dirs = env.mode === 'pick' ? getEnvironment(env.environmentId)?.dirs || [] : env.newEnv?.dirs || []
  const gh = github
  const ghText =
    gh?.mode === 'app' ? `${t.github.modeApp} · ${gh.app?.botLogin || gh.app?.appId}` : gh?.mode === 'pat' ? `${t.github.modePat}${gh.pat?.login ? ` · ${gh.pat.login}` : ''}` : t.github.noneChosen
  const row = (k, v) => html`<div class="summary-row"><span class="k">${k}</span><span class="grow ellipsis">${v}</span></div>`
  return html`<div class="stack">
    <div class="field">
      <label for="wz-name">${t.wizard.name}</label>
      <input
        id="wz-name"
        class="input"
        value=${name}
        onInput=${(e) => onName(e.target.value)}
        placeholder=${t.wizard.namePlaceholder}
        maxlength="40"
        autocomplete="off"
      />
    </div>
    <div class="summary">
      ${row(t.wizard.summary.feishu, html`<span class="row"><${Avatar} name=${feishu?.botName || '?'} size=${24} />${feishu?.botName || feishu?.appId}</span>`)}
      ${row(t.wizard.summary.agent, picked?.name || brain.registryId)}
      ${row(t.wizard.summary.model, brain.model || t.profile.modelDefault)}
      ${brain.thoughtLevel ? row(t.wizard.summary.thoughtLevel, thoughtName(brain.registryId, brain.thoughtLevel)) : null}
      ${row(t.profile.role, brain.role || '—')}
      ${row(t.wizard.summary.environment, envName || '—')}
      ${row(t.wizard.summary.dirs, dirs.length ? dirs.map((d) => pathBase(d.path)).join('、') : '—')}
      ${row(t.wizard.summary.github, ghText)}
    </div>
  </div>`
}
