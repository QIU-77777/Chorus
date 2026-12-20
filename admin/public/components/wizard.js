/**
 * 新建 Bot 向导（docs/product/bot-admin.md §7）：
 * Bot 身份 → 大脑 → 环境 → 连接 → 确认并启动。
 *
 * 各步骤面板常驻、用 hidden 切换显示，保留扫码与创建 App 的进度。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, loadMembers, loadAgents, loadEnvironments, getAgent, getEnvironment } from '../core/store.js'
import { StateBlock, Avatar, avatarPresets } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { Select } from '../ui/select.js'
import { confirmDialog } from '../ui/dialog.js'
import { useStore } from '../core/hooks.js'
import { IdentityFields } from './bot-identity.js'
import { AgentCard } from './agents.js'
import { FeishuSetup } from './feishu-setup.js'
import { GithubSetup } from './github-setup.js'
import { EnvVars } from './env-vars.js'
import { DirListField } from './dirs.js'
import { pathBase, thoughtLabel } from '../core/util.js'
import { thoughtName } from '../core/activity.js'

const STEPS = ['identity', 'brain', 'environment', 'connections', 'confirm']
const GITHUB_OFF = { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }

/** 把后端返回的密钥字段路径翻译成用户看得懂的密钥名称和向导步骤 */
function expiredInfo(field) {
  const p = String(field || '').replace(/^(member|environment)\./, '')
  if (p === 'feishu.appSecretRef') return { label: t.wizard.secretFeishu, step: 'connections' }
  if (p === 'github.app.privateKeyRef') return { label: t.wizard.secretGithubKey, step: 'connections' }
  if (p === 'github.pat.tokenRef') return { label: t.wizard.secretGithubToken, step: 'connections' }
  if (/^env\[\d+\]\.valueRef$/.test(p)) return { label: t.wizard.secretEnv, step: 'environment' }
  return { label: p || t.wizard.secretUnknown, step: null }
}

/** 第一步：决定 Bot 的名称与头像（内置预设或本地智能体品牌头像）。 */
function IdentityStep({ name, onName, avatar, onAvatar }) {
  return html`<${IdentityFields} name=${name} onName=${onName} avatar=${avatar} onAvatar=${onAvatar} />`
}

/** 第二步：本地智能体、模型、思考强度、角色与要求。 */
function BrainStep({ value, onChange }) {
  const agentsSig = useStore(() => JSON.stringify(store.agents.map((agent) => [agent.registryId, agent.state])))
  const [caps, setCaps] = useState(null)

  const ready = store.agents.filter((agent) => agent.state === 'ready')
  const registryId = value.registryId

  useEffect(() => {
    if (!store.agentsLoaded) loadAgents()
  }, [])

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
      .then((result) => alive && setCaps(result))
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
          (agent) => html`<${AgentCard}
            key=${agent.registryId}
            agent=${agent}
            selected=${agent.registryId === registryId}
            onPick=${() => registryId !== agent.registryId && onChange({ ...value, registryId: agent.registryId, model: null, thoughtLevel: null })}
          />`,
        )}
      </div>
    </div>
    <div class="field">
      <label for="as-model">${t.profile.model}</label>
      <${Select}
        id="as-model"
        value=${caps == null ? '' : value.model || ''}
        disabled=${caps == null}
        options=${[
          { value: '', label: caps == null ? t.agent.modelLoading : t.profile.modelDefault },
          ...(caps?.models || []).map((model) => ({ value: model.id, label: model.name || model.id })),
        ]}
        onChange=${(next) => onChange({ ...value, model: next || null })}
      />
    </div>
    ${thought
      ? html`<div class="field">
          <label for="as-thought">${t.profile.thoughtLevel}</label>
          <${Select}
            id="as-thought"
            testId="wizard-thought"
            value=${value.thoughtLevel || thought.current || ''}
            options=${thought.options.map((option) => ({ value: option.id, label: thoughtLabel(option) }))}
            onChange=${(next) => onChange({ ...value, thoughtLevel: next || null })}
          />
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
        onInput=${(event) => onChange({ ...value, role: event.target.value })}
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
        onInput=${(event) => onChange({ ...value, instructions: event.target.value })}
        placeholder=${t.profile.instructionsPlaceholder}
      ></textarea>
    </div>
  </div>`
}

/** 第三步：选一个已有环境，或新建环境。 */
function EnvStep({ value, onChange }) {
  const sig = useStore(() => JSON.stringify(store.environments.map((environment) => [environment.id, environment.name, environment.updatedAt])))
  useEffect(() => {
    if (!store.envsLoaded) loadEnvironments()
  }, [])

  useEffect(() => {
    if (value.mode) return
    onChange({ ...value, mode: store.environments.length ? 'pick' : 'new', environmentId: store.environments.length ? store.environments[0].id : null })
  }, [sig, value.mode])

  if (!store.envsLoaded) return html`<${StateBlock} kind="loading" />`
  const existing = store.environments
  const mode = value.mode || (existing.length ? 'pick' : 'new')
  const env = value.environmentId ? getEnvironment(value.environmentId) : null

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
          <${Select}
            id="wz-env"
            testId="wizard-env"
            value=${value.environmentId || ''}
            options=${existing.map((environment) => ({ value: environment.id, label: environment.name }))}
            onChange=${(next) => onChange({ ...value, environmentId: next })}
          />
        </div>
        ${env
          ? html`<div class="stack-sm" data-testid="wizard-env-dirs">
              <span class="label">${t.wizard.envDirs}</span>
              ${env.dirs.map((dir) => html`<div class="mono muted" key=${dir.path}>${dir.path}${dir.primary ? `（${t.envs.primary}）` : ''}</div>`)}
              ${(env.env || []).length ? html`<div class="chips">${env.env.map((item) => html`<span class="chip" key=${item.key}>${item.key}</span>`)}</div>` : null}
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
              onInput=${(event) => onChange({ ...value, newEnv: { ...(value.newEnv || {}), name: event.target.value } })}
              placeholder=${t.wizard.envNamePlaceholder}
            />
          </div>
          <div class="field">
            <span class="label">${t.wizard.envDirs}</span>
            <${DirListField} value=${value.newEnv?.dirs || []} onChange=${(dirs) => onChange({ ...value, newEnv: { ...(value.newEnv || {}), dirs } })} />
          </div>
          <${EnvVars} title=${t.wizard.envVars} hint=${t.wizard.envVarsHint} value=${value.newEnv?.env || []} onChange=${(envValue) => onChange({ ...value, newEnv: { ...(value.newEnv || {}), env: envValue } })} />
        </div>`}
  </div>`
}

/** 第四步：飞书与 GitHub 都是可选连接。 */
function ConnectionsStep({ name, feishu, onFeishu, github, onGithub }) {
  const [feishuSkipped, setFeishuSkipped] = useState(false)
  return html`<div class="stack">
    <section class="card">
      <div class="section">
        <div class="section-head">
          <h2>${t.account.feishu}</h2>
          <button class="btn btn-sm" data-testid="skip-feishu" onClick=${() => { setFeishuSkipped(true); onFeishu(null) }}>${t.wizard.skipFeishu}</button>
        </div>
        ${feishuSkipped && !feishu
          ? html`<div class="banner" data-testid="feishu-skipped">${t.wizard.feishuSkipped}</div>`
          : html`<${FeishuSetup} autoStart=${false} value=${feishu} onResult=${onFeishu} />`}
      </div>
    </section>
    <section class="card">
      <div class="section">
        <div class="section-head">
          <h2>${t.account.github}</h2>
          <button class="btn btn-sm" data-testid="skip-github" onClick=${() => onGithub(GITHUB_OFF)}>${t.wizard.skipGithub}</button>
        </div>
        <${GithubSetup} defaultName=${name} onChange=${onGithub} />
      </div>
    </section>
  </div>`
}

export function Wizard({ route }) {
  const query = useRef(route.query || {}).current
  const [step, setStep] = useState(0)
  const [feishu, setFeishu] = useState(null)
  const [brain, setBrain] = useState({ registryId: query.agent || null, model: null, thoughtLevel: null, role: '', instructions: '' })
  const [env, setEnv] = useState({ mode: null, environmentId: null, newEnv: { name: '', dirs: [], env: [] } })
  const [github, setGithub] = useState(GITHUB_OFF)
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState(avatarPresets[0] ? { preset: avatarPresets[0].preset, background: avatarPresets[0].background } : null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState(null)

  const key = STEPS[step]
  const envReady = env.mode === 'pick' ? !!env.environmentId : !!(env.newEnv?.name?.trim() && (env.newEnv?.dirs || []).length && env.newEnv.dirs.some((dir) => dir.primary))
  const canNext = key === 'identity' ? !!name.trim() : key === 'brain' ? !!brain.registryId : key === 'environment' ? envReady : true

  const go = (next) => {
    setError(null)
    setStep(Math.max(0, Math.min(STEPS.length - 1, next)))
  }

  const create = async () => {
    setCreating(true)
    setError(null)
    const profile = {
      agent: { registryId: brain.registryId, model: brain.model || null, thoughtLevel: brain.thoughtLevel || null, role: brain.role.trim(), instructions: brain.instructions || '' },
      permissions: { kinds: {} },
      mcpServers: [],
    }
    const body = { name: name.trim(), avatar, profile, feishu: feishu || null, github, start: true }
    if (env.mode === 'pick') body.environmentId = env.environmentId
    else body.environment = { name: env.newEnv.name.trim(), dirs: env.newEnv.dirs, env: env.newEnv.env || [] }
    try {
      const member = await api.createMember(body)
      await Promise.all([loadMembers(), loadEnvironments()])
      sessionStorage.setItem('chorus.skipWelcome', '1')
      navigate(`/m/${encodeURIComponent(member.id)}`)
    } catch (err) {
      setCreating(false)
      if (err.code === 'secret_ref_expired') {
        const info = expiredInfo(err.data?.field)
        const stepName = info.step ? t.wizard.steps[info.step] : ''
        setError({
          text: stepName
            ? t.wizard.expiredStep.replace('{name}', info.label).replace('{step}', stepName)
            : err.message || t.wizard.expired,
          step: info.step,
        })
      } else setError({ text: `${t.wizard.createFailed}：${err.message}` })
    }
  }

  const leave = async () => {
    if ((feishu || github?.mode !== 'off') && !(await confirmDialog({ title: t.wizard.leave, text: t.wizard.leaveConfirm, okText: t.wizard.leave, danger: true }))) return
    navigate(store.members.length ? '/' : '/welcome')
  }

  return html`<div class="page wizard-page">
    <div class="page-head">
      <h1>${t.wizard.title}</h1>
    </div>
    <div class="wizard">
      <ol class="stepper" aria-label=${t.wizard.title}>
        ${STEPS.map(
          (item, index) => html`<li key=${item} aria-current=${index === step ? 'step' : undefined} class=${index < step ? 'done' : ''} data-step=${item}>
            <span class="n">${index < step ? '✓' : index + 1}</span>${t.wizard.steps[item]}
          </li>`,
        )}
      </ol>
      <div class="wizard-main card">
        <div class="wizard-body">
          <h2 id="wz-title">${t.wizard.steps[key]}</h2>
          <div id="wz-panes">
            <div data-pane="identity" hidden=${key !== 'identity'}><${IdentityStep} name=${name} onName=${setName} avatar=${avatar} onAvatar=${setAvatar} /></div>
            <div data-pane="brain" hidden=${key !== 'brain'}><${BrainStep} value=${brain} onChange=${setBrain} /></div>
            <div data-pane="environment" hidden=${key !== 'environment'}><${EnvStep} value=${env} onChange=${setEnv} /></div>
            <div data-pane="connections" hidden=${key !== 'connections'}><${ConnectionsStep} name=${name} feishu=${feishu} onFeishu=${setFeishu} github=${github} onGithub=${setGithub} /></div>
            <div data-pane="confirm" hidden=${key !== 'confirm'}>
              <${ConfirmView} name=${name} avatar=${avatar} feishu=${feishu} brain=${brain} env=${env} github=${github} />
            </div>
          </div>
          <div id="wz-error">${error ? html`<div class="banner banner-error" role="alert">
            <span>${typeof error === 'string' ? error : error.text}</span>
            ${typeof error === 'object' && error.step ? html`<button class="btn btn-sm" type="button" onClick=${() => go(STEPS.indexOf(error.step))}>${t.wizard.expiredGo.replace('{step}', t.wizard.steps[error.step])}</button>` : null}
          </div>` : null}</div>
        </div>
        <div class="wizard-foot">
          <button class="btn btn-ghost" onClick=${leave}>${t.wizard.leave}</button>
          <span class="grow"></span>
          ${key === 'connections' ? html`<span class="muted">${t.wizard.optional}</span>` : null}
          ${step > 0 ? html`<button class="btn" onClick=${() => go(step - 1)} data-testid="wizard-prev">${t.wizard.prev}</button>` : null}
          ${key === 'confirm'
            ? html`<button class="btn btn-primary" onClick=${create} data-testid="wizard-create" disabled=${creating || !canNext}>
                ${creating ? t.wizard.creating : t.wizard.create}
              </button>`
            : html`<button class="btn btn-primary" onClick=${() => canNext && go(step + 1)} data-testid="wizard-next" disabled=${!canNext}>${t.wizard.next}</button>`}
        </div>
      </div>
    </div>
  </div>`
}

/** 第五步：显示身份、大脑、环境与连接的摘要。 */
function ConfirmView({ name, avatar, feishu, brain, env, github }) {
  const picked = getAgent(brain.registryId)
  const envName = env.mode === 'pick' ? getEnvironment(env.environmentId)?.name : env.newEnv?.name
  const dirs = env.mode === 'pick' ? getEnvironment(env.environmentId)?.dirs || [] : env.newEnv?.dirs || []
  const ghText = github?.mode === 'app'
    ? `${t.github.modeApp} · ${github.app?.botLogin || github.app?.appId}`
    : github?.mode === 'pat'
      ? `${t.github.modePat}${github.pat?.login ? ` · ${github.pat.login}` : ''}`
      : t.github.noneChosen
  const row = (label, value) => html`<div class="summary-row"><span class="k">${label}</span><span class="grow ellipsis">${value}</span></div>`
  return html`<div class="stack">
    <div class="summary">
      ${row(t.wizard.name, html`<span class="row"><${Avatar} name=${name} avatar=${avatar} size=${28} />${name}</span>`)}
      ${row(t.wizard.summary.feishu, feishu ? `${feishu.botName || feishu.appId}` : t.wizard.feishuSkippedShort)}
      ${row(t.wizard.summary.agent, picked?.name || brain.registryId)}
      ${row(t.wizard.summary.model, brain.model || t.profile.modelDefault)}
      ${brain.thoughtLevel ? row(t.wizard.summary.thoughtLevel, thoughtName(brain.registryId, brain.thoughtLevel)) : null}
      ${row(t.profile.role, brain.role || '—')}
      ${row(t.wizard.summary.environment, envName || '—')}
      ${row(t.wizard.summary.dirs, dirs.length ? dirs.map((dir) => pathBase(dir.path)).join('、') : '—')}
      ${row(t.wizard.summary.github, ghText)}
    </div>
    ${feishu && !feishu.ownerOpenId ? html`<div class="banner banner-warn" data-testid="wizard-owner-hint">${t.feishu.existingOwnerHint}</div>` : null}
  </div>`
}
