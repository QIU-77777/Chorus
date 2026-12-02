/**
 * 智体创建向导：飞书身份 → 本地智能体 → GitHub 身份 → 环境变量 → 确认并启动。
 *
 * 各步骤面板常驻、用 hidden 切换显示：面板里有进行中的扫码、创建 App 等流程，
 * 销毁重建会丢失进度。向导自身的状态都在这里，面板是受控组件。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { navigate } from '../core/router.js'
import { store, loadMembers, loadAgents, getAgent } from '../core/store.js'
import { StateBlock, Avatar } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { confirmDialog } from '../ui/dialog.js'
import { useStore } from '../core/hooks.js'
import { AgentCard } from './agents.js'
import { FeishuSetup } from './feishu-setup.js'
import { GithubSetup } from './github-setup.js'
import { EnvVars } from './env-vars.js'
import { DirField } from './dirs.js'
import { pathBase } from '../core/util.js'

const STEPS = ['feishu', 'agent', 'github', 'env', 'confirm']
const GITHUB_OFF = { mode: 'off', gitName: null, gitEmail: null, app: null, pat: null }

/** 第二步：选择本地智能体、模型、工作目录 */
function AgentStep({ value, onChange }) {
  const agents = useStore(() => JSON.stringify(store.agents.map((a) => [a.registryId, a.state])))
  const [models, setModels] = useState(null)

  const ready = store.agents.filter((a) => a.state === 'ready')
  const registryId = value.registryId

  useEffect(() => {
    if (!store.agentsLoaded) loadAgents()
  }, [])

  // 还没选过就默认第一个可用的：进这一步就能直接往下走
  useEffect(() => {
    if (registryId || !agents || !ready.length) return
    onChange({ ...value, registryId: ready[0].registryId })
  }, [agents, registryId])

  useEffect(() => {
    if (!registryId) return
    let alive = true
    setModels(null)
    api
      .agentModels(registryId)
      .then((r) => alive && setModels(r.models || []))
      .catch(() => alive && setModels([]))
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
      actions=${html`<a class="btn" href="#/welcome">${t.agent.goWelcome}</a>`}
    />`
  }

  return html`<div class="stack">
    <div class="stack-sm">
      <span class="label">${t.agent.pick}</span>
      <div class="agents">
        ${ready.map(
          (a) => html`<${AgentCard}
            key=${a.registryId}
            agent=${a}
            selected=${a.registryId === registryId}
            onPick=${() => registryId !== a.registryId && onChange({ ...value, registryId: a.registryId, model: null })}
          />`,
        )}
      </div>
    </div>
    <div class="field">
      <label for="as-model">${t.agent.model}</label>
      <select
        id="as-model"
        class="input"
        value=${models == null ? '' : value.model || ''}
        onChange=${(e) => onChange({ ...value, model: e.target.value || null })}
        disabled=${models == null}
      >
        <option value="">${models == null ? t.agent.modelLoading : t.agent.modelDefault}</option>
        ${(models || []).map((m) => html`<option key=${m.id} value=${m.id}>${m.name || m.id}</option>`)}
      </select>
    </div>
    <div class="field">
      <span class="label">${t.agent.dir}<${Hint} text=${t.agent.dirHint} /></span>
      <${DirField} value=${value.cwd || ''} onChange=${(cwd) => onChange({ ...value, cwd })} />
    </div>
  </div>`
}

export function Wizard({ route }) {
  // 欢迎页带过来的 ?agent= 只在挂载时读一次，之后换 query 不重建向导
  const query = useRef(route.query || {}).current
  const [step, setStep] = useState(0)
  const [feishu, setFeishu] = useState(null)
  const [agent, setAgent] = useState({ registryId: query.agent || null, model: null, cwd: '' })
  const [github, setGithub] = useState(GITHUB_OFF)
  const [env, setEnv] = useState([])
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState(null)

  const key = STEPS[step]
  const optional = key === 'github' || key === 'env'
  const empty = key === 'github' ? github?.mode === 'off' : key === 'env' ? !env.length : false

  const canNext = key === 'feishu' ? !!feishu : key === 'agent' ? !!(agent.registryId && agent.cwd) : key === 'github' ? github != null : true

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
    const body = {
      name: name.trim(),
      agent: { registryId: agent.registryId, model: agent.model, cwd: agent.cwd },
      feishu: {
        appId: feishu.appId,
        domain: feishu.domain || 'feishu',
        appSecretRef: feishu.appSecretRef,
        botOpenId: feishu.botOpenId || null,
        botName: feishu.botName || null,
        ownerOpenId: feishu.ownerOpenId || null,
      },
      github,
      env,
      start: true,
    }
    try {
      const m = await api.createMember(body)
      await loadMembers()
      sessionStorage.setItem('ocb.skipWelcome', '1')
      navigate(`/m/${encodeURIComponent(m.id)}/chats`)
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
            <div data-pane="agent" hidden=${key !== 'agent'}>
              <${AgentStep} value=${agent} onChange=${setAgent} />
            </div>
            <div data-pane="github" hidden=${key !== 'github'}>
              <${GithubSetup} defaultName=${name} onChange=${setGithub} />
            </div>
            <div data-pane="env" hidden=${key !== 'env'}>
              <${EnvVars} hideTitle value=${env} onChange=${setEnv} />
            </div>
            <div data-pane="confirm" hidden=${key !== 'confirm'}>
              <${ConfirmView} name=${name} onName=${(v) => { setName(v); setNameTouched(true) }} feishu=${feishu} agent=${agent} github=${github} env=${env} />
            </div>
          </div>
          <div id="wz-error">${error ? html`<div class="banner banner-error" role="alert">${error}</div>` : null}</div>
        </div>
        <div class="wizard-foot">
          ${step > 0 ? html`<button class="btn" onClick=${() => go(step - 1)}>${t.common.back}</button>` : null}
          <span class="grow"></span>
          ${key === 'confirm'
            ? html`<button
                class="btn btn-primary"
                onClick=${create}
                data-testid="wizard-create"
                disabled=${creating || !name.trim()}
                >${creating ? t.wizard.creating : t.wizard.create}</button
              >`
            : html`${optional ? html`<span class="muted">${t.wizard.optional}</span>` : null}<button
                class="btn btn-primary"
                onClick=${() => canNext && go(step + 1)}
                data-testid="wizard-next"
                disabled=${!canNext}
                >${optional && empty ? t.common.skip : t.common.next}</button
              >`}
        </div>
      </div>
    </div>
  </div>`
}

/** 第五步：名称与确认摘要 */
function ConfirmView({ name, onName, feishu, agent, github, env }) {
  const picked = getAgent(agent.registryId)
  const gh = github
  const ghText =
    gh?.mode === 'app'
      ? `${t.github.modeApp} · ${gh.app?.botLogin || gh.app?.appId}`
      : gh?.mode === 'pat'
        ? `${t.github.modePat}${gh.pat?.login ? ` · ${gh.pat.login}` : ''}`
        : t.github.noneChosen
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
      ${row(
        t.wizard.summary.feishu,
        html`<span class="row"><${Avatar} name=${feishu?.botName || '?'} size=${24} />${feishu?.botName || feishu?.appId}</span>`,
      )}
      ${row(t.wizard.summary.agent, picked?.name || agent.registryId)}
      ${row(t.wizard.summary.model, agent.model || t.agent.modelDefault)}
      ${row(t.wizard.summary.dir, html`<span class="mono" title=${agent.cwd}>${pathBase(agent.cwd)}</span>`)}
      ${row(t.wizard.summary.github, ghText)}
      ${row(t.wizard.summary.env, env.length ? env.map((x) => x.key).join('、') : t.common.none)}
    </div>
  </div>`
}
