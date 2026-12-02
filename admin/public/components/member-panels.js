/**
 * 成员详情的各个标签页：身份、工作目录、权限、加入群聊、会话、日志。
 *
 * 每个面板自己订阅 store 里它关心的字段（签名变了才重绘），
 * 所以 SSE 推送状态不会冲掉正在编辑的表单。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { store, getMember, setStatus, refreshMember } from '../core/store.js'
import { UNMAPPED_AGENT as UNMAPPED } from '../core/status.js'
import { Avatar, Qr, StateBlock, ErrorBlock } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { relTime, clockTime, copyText, shortId } from '../core/util.js'
import { FeishuSetup } from './feishu-setup.js'
import { GithubSetup } from './github-setup.js'
import { EnvVars } from './env-vars.js'
import { DirField } from './dirs.js'

const running = (m) => m?.status?.state === 'running'

/** 保存成员补丁；热生效以外的字段由头部提示重启 */
async function savePatch(id, patch, okText = t.member.saved, onChanged) {
  const r = await api.patchMember(id, patch)
  await refreshMember(id)
  if (r?.restartRequired) onChanged?.({ restartRequired: true })
  if (okText) toast(okText, 'ok')
  return r
}

/** 「配置组件 + 保存按钮」的对话框：配置组件有可用结果后才能保存 */
function SetupDialog({ render, apply }) {
  const close = useDialogClose()
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await apply(detail)
      close(true)
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }
  return html`<div class="stack">
    ${render((v) => {
      setDetail(v)
      setError(null)
    })}
    ${error ? html`<div class="banner banner-error">${error}</div>` : null}
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" data-testid="setup-save" disabled=${detail == null || busy} onClick=${save}>${t.common.save}</button>
    </div>
  </div>`
}

// 身份 ------------------------------------------------------------------

const identitySig = (id) => {
  const m = getMember(id)
  return JSON.stringify([m?.feishu, m?.github, m?.agent?.role, m?.agent?.instructions])
}

export function IdentityPanel({ memberId, onChanged }) {
  useStore(() => identitySig(memberId))
  const m = getMember(memberId)
  const [gh, setGh] = useState(null)
  const [inst, setInst] = useState(null)
  const [role, setRole] = useState(m?.agent?.role || '')
  const [instructions, setInstructions] = useState(m?.agent?.instructions || '')
  const mode = m?.github?.mode

  const loadGithub = async () => {
    if (!getMember(memberId) || getMember(memberId).github.mode === 'off') {
      setGh(null)
      setInst(null)
      return
    }
    const [g, i] = await Promise.allSettled([api.memberGithub(memberId), api.memberGithubInstallations(memberId)])
    setGh(g.value || null)
    setInst(i.value?.installations || null)
  }

  useEffect(() => {
    loadGithub()
  }, [mode])

  const savePersona = async () => {
    try {
      // 分工随每回合现读：保存即生效，不讲重启
      await savePatch(memberId, { agent: { role: role.trim(), instructions } }, t.persona.saved, onChanged)
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const replaceFeishu = async () => {
    await showDialog({
      title: t.feishu.replaceTitle,
      wide: true,
      content: html`<${SetupDialog}
        render=${(onChange) => html`<${FeishuSetup} compact onResult=${onChange} />`}
        apply=${(r) =>
          savePatch(
            memberId,
            { feishu: { appId: r.appId, domain: r.domain || 'feishu', appSecretRef: r.appSecretRef, botOpenId: r.botOpenId || null, botName: r.botName || null } },
            t.feishu.replaceDone,
            onChanged,
          )}
      />`,
    }).result
  }

  const replaceGithub = async () => {
    const ok = await showDialog({
      title: t.github.replace,
      wide: true,
      content: html`<${SetupDialog}
        render=${(onChange) => html`<${GithubSetup} quiet defaultName=${m?.name} onChange=${onChange} />`}
        apply=${(p) => savePatch(memberId, { github: p }, t.github.replaceDone, onChanged)}
      />`,
    }).result
    if (ok) loadGithub()
  }

  if (!m) return null
  const f = m.feishu
  const g = m.github
  const repos = (inst || []).flatMap((i) => i.repositories || [])
  // 身份句对用户只读：它由成员名与飞书应用拼成，文案在 copy.zh.js
  const identityLine = f.appId ? t.persona.identityLine.replace('{name}', m.name).replace('{appId}', f.appId) : ''

  return html`<div class="card">
    <div class="group-head">${t.persona.credential}</div>
    <section class="section">
      <div class="section-head">
        <h2>${t.member.feishu}</h2>
        <button class="btn btn-sm" onClick=${replaceFeishu} data-testid="replace-feishu">${t.feishu.replace}</button>
      </div>
      <dl class="kv">
        <dt>${t.feishu.botName}</dt>
        <dd class="row"><${Avatar} name=${f.botName || m.name} size=${24} />${f.botName || '—'}</dd>
        <dt>${t.feishu.appId}</dt>
        <dd class="mono">${f.appId}</dd>
        <dt>${t.feishu.domain}</dt>
        <dd>${f.domain === 'lark' ? t.feishu.domainLark : t.feishu.domainFeishu}</dd>
        <dt>${t.feishu.secret}</dt>
        <dd>${t.feishu.secretStored}</dd>
      </dl>
    </section>
    <section class="section">
      <div class="section-head">
        <h2>${t.member.github}</h2>
        <button class="btn btn-sm" onClick=${replaceGithub} data-testid="replace-github">${t.github.replace}</button>
      </div>
      ${g.mode === 'off'
        ? html`<div class="muted">${t.github.off}</div>`
        : html`<dl class="kv">
            <dt>${t.github.title}</dt>
            <dd>${g.mode === 'app' ? t.github.modeApp : t.github.modePat}</dd>
            <dt>${t.github.login}</dt>
            <dd>${gh?.botLogin || g.app?.botLogin || g.pat?.login || '—'}</dd>
            ${gh && gh.tokenValid != null
              ? html`<dt>${t.github.tokenState}</dt>
                  <dd>
                    <span class=${`pill ${gh.tokenValid ? 'pill-running' : 'pill-error'}`}
                      ><i class="dot"></i>${gh.tokenValid ? t.github.tokenOk : t.github.tokenBad}</span
                    >
                  </dd>`
              : null}
            ${repos.length
              ? html`<dt>${t.github.repos}</dt>
                  <dd class="chips">${repos.map((r) => html`<span class="chip" key=${r.fullName}>${r.fullName}</span>`)}</dd>`
              : null}
          </dl>`}
    </section>
    <section class="section"><${EnvVars} memberId=${memberId} value=${m.env || []} onChanged=${onChanged} /></section>
    <div class="group-head">${t.persona.duty}<${Hint} text=${t.persona.dutyHint} /></div>
    <section class="section" data-testid="persona-section">
      <div class="field">
        <div class="row" style="gap:6px">
          <label for="persona-role">${t.persona.role}</label><${Hint} text=${t.persona.roleHint} />
        </div>
        <input
          id="persona-role"
          class="input"
          data-testid="persona-role"
          maxlength="12"
          value=${role}
          onInput=${(e) => setRole(e.target.value)}
          placeholder=${t.persona.rolePlaceholder}
        />
      </div>
      <div class="field">
        <div class="row" style="gap:6px">
          <label for="persona-instructions">${t.persona.instructions}</label><${Hint} text=${t.persona.instructionsHint} />
        </div>
        <textarea
          id="persona-instructions"
          class="input"
          data-testid="persona-instructions"
          rows="6"
          maxlength="4000"
          value=${instructions}
          onInput=${(e) => setInstructions(e.target.value)}
          placeholder=${t.persona.instructionsPlaceholder}
        ></textarea>
      </div>
      ${identityLine
        ? html`<div class="field">
            <span class="label">${t.persona.identity}</span>
            <div class="muted" data-testid="persona-identity">${identityLine}</div>
            <${Hint} text=${t.persona.identityLocked} />
          </div>`
        : null}
      <div><button class="btn btn-primary" onClick=${savePersona} data-testid="persona-save">${t.persona.save}</button></div>
    </section>
  </div>`
}

// 工作目录 ---------------------------------------------------------------

const dirSig = (id) => JSON.stringify([getMember(id)?.agent, store.agents.map((a) => [a.registryId, a.state])])

export function DirPanel({ memberId, onChanged }) {
  useStore(() => dirSig(memberId))
  const m = getMember(memberId)
  const [registryId, setRegistryId] = useState(m?.agent?.registryId || '')
  const [model, setModel] = useState(m?.agent?.model || '')
  const [cwd, setCwd] = useState(m?.agent?.cwd || '')
  const [models, setModels] = useState(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!registryId || registryId === UNMAPPED) {
      setModels([])
      return
    }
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

  if (!m) return null
  const dirty = cwd !== m.agent.cwd || (model || '') !== (m.agent.model || '') || registryId !== m.agent.registryId
  // 可选的智能体：已装且可用或待登录的，加上成员当前正在用的（即使已不可用也要能看到）
  const agents = store.agents.filter((a) => a.state === 'ready' || a.state === 'needs_login' || a.registryId === m.agent.registryId)

  const save = async () => {
    setBusy(true)
    try {
      const agent = { cwd, model: model || null }
      if (registryId !== UNMAPPED) agent.registryId = registryId
      await savePatch(memberId, { agent }, t.dir.saved, onChanged)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }

  const pickAgent = (value) => {
    setRegistryId(value)
    // 换了智能体，原来选的模型不一定存在
    setModel('')
  }

  return html`<div class="card">
    <section class="section">
      <div class="field">
        <label for="dr-agent">${t.agent.pickCurrent}</label><${Hint} text=${t.agent.pickAgentHint} />
        <select id="dr-agent" class="input" data-testid="agent-select" value=${registryId} onChange=${(e) => pickAgent(e.target.value)}>
          ${registryId === UNMAPPED ? html`<option value=${UNMAPPED} disabled>${t.agent.pickUnmapped}</option>` : null}
          ${agents.map(
            (a) => html`<option key=${a.registryId} value=${a.registryId}>${a.name}${a.state === 'ready' ? '' : t.agent.pickNotReady}</option>`,
          )}
        </select>
      </div>
      <div class="field">
        <span class="label">${t.agent.dir}<${Hint} text=${t.agent.dirHint} /></span>
        <${DirField} value=${cwd} onChange=${setCwd} />
      </div>
      <div class="field">
        <label for="dr-model">${t.agent.model}</label>
        <select id="dr-model" class="input" value=${model} onChange=${(e) => setModel(e.target.value)} disabled=${models == null}>
          <option value="">${t.agent.modelDefault}</option>
          ${(models || []).map((x) => html`<option key=${x.id} value=${x.id}>${x.name || x.id}</option>`)}
        </select>
      </div>
      <div>
        <button class="btn btn-primary" onClick=${save} data-testid="dir-save" disabled=${busy || !dirty || registryId === UNMAPPED}>
          ${t.common.save}
        </button>
      </div>
    </section>
  </div>`
}

// 权限 -------------------------------------------------------------------

/** 类别直接用 ACP 的 ToolKind 取值，界面上照原样显示 */
const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']

const accessSig = (id) => {
  const m = getMember(id)
  return JSON.stringify([m?.feishu?.access, m?.feishu?.bots, m?.feishu?.ownerOpenId, m?.status?.state, m?.permissions])
}

export function AccessPanel({ memberId }) {
  useStore(() => accessSig(memberId))
  const m = getMember(memberId)
  const [names, setNames] = useState({})
  const [ext, setExt] = useState([])
  const [busy, setBusy] = useState(false)

  // 名字只在运行时可读：先拿群列表，再取前几个群的成员名
  useEffect(() => {
    if (!running(m)) return
    let alive = true
    ;(async () => {
      try {
        const { chats } = await api.memberChats(memberId)
        const found = {}
        await Promise.all(
          chats.slice(0, 6).map(async (c) => {
            try {
              const r = await api.chatMembers(memberId, c.chatId)
              for (const p of r.users || []) found[p.openId] = p.name
            } catch {
              // 单个群读取失败不影响其他群的名字解析
            }
            return null
          }),
        )
        if (alive) setNames((prev) => ({ ...prev, ...found }))
      } catch {
        // 成员没在运行时没有群列表，不影响其他设置
      }
    })()
    return () => {
      alive = false
    }
  }, [running(m)])

  useEffect(() => {
    let alive = true
    api
      .botCandidates(memberId)
      .then((r) => alive && setExt(r.bots || []))
      .catch(() => {
        // 成员没在运行时没有已识别列表，不影响其他设置
      })
    return () => {
      alive = false
    }
  }, [])

  if (!m) return null
  const access = m.feishu.access || { mode: 'owner', allowFrom: [] }
  const bots = m.feishu.bots || { enabled: true, blockedAppIds: [] }
  const list = access.allowFrom || []
  const only = list.length <= 1
  const askKinds = m.permissions?.askKinds || []
  const nameOf = (id) => names[id] || `${t.access.unknownPerson} ${shortId(id)}`
  /** 当前不响应的智体：处理事件时现读，避免与刚保存的配置错开 */
  const blocked = () => m.feishu.bots?.blockedAppIds || []

  const savePeople = async (next) => {
    setBusy(true)
    try {
      await savePatch(memberId, { feishu: { access: { ...access, mode: 'custom', allowFrom: next } } }, t.access.savedPeople)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }
  /** 派活范围与机器人开关：都是热生效字段，改完下一次消息即按新规则判 */
  const saveFeishu = async (patch) => {
    setBusy(true)
    try {
      await savePatch(memberId, { feishu: patch }, t.access.savedAccess)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }
  /** 需要确认的类别：热生效，保存后立即用于下一次权限申请 */
  const savePermissions = async (kind, checked) => {
    const set = new Set(askKinds)
    if (checked) set.add(kind)
    else set.delete(kind)
    setBusy(true)
    try {
      await savePatch(memberId, { permissions: { askKinds: TOOL_KINDS.filter((k) => set.has(k)) } }, t.access.permissionSaved)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }
  /** 指定创建者：从群成员里单选一人。创建者为空时「仅创建者」没有任何人能派活 */
  const pickOwner = async () => {
    const picked = await showDialog({
      title: t.access.ownerPickTitle,
      wide: true,
      content: html`<${PeoplePicker} memberId=${memberId} exclude=${[]} single />`,
    }).result
    if (!picked?.length) return
    setNames((prev) => ({ ...prev, [picked[0].openId]: picked[0].name }))
    await saveFeishu({ ownerOpenId: picked[0].openId })
  }
  const openPicker = async () => {
    const picked = await showDialog({
      title: t.access.pickTitle,
      wide: true,
      content: html`<${PeoplePicker} memberId=${memberId} exclude=${access.allowFrom || []} />`,
    }).result
    if (!picked?.length) return
    const add = {}
    for (const p of picked) add[p.openId] = p.name
    setNames((prev) => ({ ...prev, ...add }))
    await savePeople([...(access.allowFrom || []), ...picked.map((p) => p.openId)])
  }

  return html`<div class="card">
    <section class="section" data-testid="access-section">
      <div class="section-head"><h2>${t.access.who}</h2><${Hint} text=${t.access.whoHint} /></div>
      ${running(m)
        ? null
        : html`<div class="banner banner-warn">
            <span class="grow">${t.chats.needRun}</span
            ><button class="btn btn-sm" onClick=${async () => setStatus(memberId, await api.startMember(memberId))}>${t.member.startNow}</button>
          </div>`}
      <div class="stack-sm">
        ${['owner', 'custom', 'chat', 'all'].map(
          (k) => html`<label class="row" title=${t.access.modeHints[k]} key=${k}
            ><input
              type="radio"
              name="access-mode"
              value=${k}
              data-testid=${`access-mode-${k}`}
              checked=${access.mode === k}
              disabled=${busy}
              onChange=${() => saveFeishu({ access: { ...access, mode: k } })}
            />
            ${t.access.modes[k]}<span class="muted">${t.access.modeHints[k]}</span></label
          >`,
        )}
      </div>
      ${access.mode === 'owner'
        ? html`<div class="stack-sm" style="margin-top:14px" data-testid="owner-block">
            ${m.feishu.ownerOpenId
              ? html`<div class="row">
                  <span class="muted">${t.access.ownerLabel}</span>
                  <span class="person"
                    ><${Avatar} name=${nameOf(m.feishu.ownerOpenId)} size=${26} /><span data-testid="owner-name"
                      >${nameOf(m.feishu.ownerOpenId)}</span
                    ></span
                  >
                  <button class="btn btn-sm" onClick=${pickOwner} data-testid="owner-change" disabled=${!running(m) || busy}>${t.access.ownerChange}</button>
                </div>`
              : html`<div class="banner banner-warn" data-testid="owner-empty">
                  <span class="grow">${t.access.ownerEmpty}</span
                  ><button class="btn btn-sm" onClick=${pickOwner} data-testid="owner-bind" disabled=${!running(m) || busy}>${t.access.ownerBind}</button>
                </div>`}
          </div>`
        : null}
      ${access.mode === 'custom'
        ? html`<div class="section-head" style="margin-top:14px">
              <h2>${t.access.customList}</h2>
              <button class="btn btn-sm" onClick=${openPicker} data-testid="people-add" disabled=${!running(m)}>${t.access.add}</button>
            </div>
            ${list.length ? null : html`<div class="banner banner-warn" data-testid="custom-empty"><span class="grow">${t.access.customEmpty}</span></div>`}
            <div class="people" data-testid="people">
              ${list.map(
                (id) => html`<span class="person" key=${id}
                  ><${Avatar} name=${nameOf(id)} size=${26} /><span>${nameOf(id)}</span>${id === m.feishu.ownerOpenId
                    ? html`<span class="tag">${t.access.owner}</span>`
                    : null}<button
                    class="x"
                    onClick=${() => savePeople(list.filter((x) => x !== id))}
                    disabled=${only || busy}
                    title=${only ? t.access.removeLast : t.common.remove}
                    aria-label=${`${t.common.remove} ${nameOf(id)}`}
                  >
                    ✕
                  </button></span
                >`,
              )}
            </div>`
        : null}
    </section>
    <section class="section" data-testid="bots-section">
      <div class="section-head"><h2>${t.access.bots}</h2><${Hint} text=${t.access.botsHint} /></div>
      <label class="row"
        ><input
          type="checkbox"
          data-testid="bots-enabled"
          checked=${bots.enabled !== false}
          disabled=${busy}
          onChange=${(e) => saveFeishu({ bots: { enabled: e.target.checked, blockedAppIds: blocked() } })}
        />
        ${t.access.botsEnabled}<span class="muted">${t.access.botsEnabledHint}</span></label
      >
      <div class="stack-sm" style="margin-top:14px" data-testid="ext-bots">
        <div class="row"><strong class="grow">${t.access.listTitle}</strong><span class="muted">${t.access.listNote}</span></div>
        ${ext.length
          ? html`<div class="check-list">
              ${ext.map(
                (b) => html`<label key=${b.appId}
                  ><span class="grow">${b.name || t.access.unknownBot}${b.appId ? html`<span class="muted"> ${b.appId}</span>` : null}</span
                  ><input
                    type="checkbox"
                    checked=${(bots.blockedAppIds || []).includes(b.appId)}
                    disabled=${busy}
                    onChange=${(e) => {
                      const set = new Set(blocked())
                      if (e.target.checked) set.add(b.appId)
                      else set.delete(b.appId)
                      saveFeishu({ bots: { enabled: m.feishu.bots?.enabled !== false, blockedAppIds: [...set] } })
                    }}
                  />
                </label>`,
              )}
            </div>`
          : html`<div class="muted">${t.access.extEmpty}</div>`}
      </div>
    </section>
    <section class="section" data-testid="permission-section">
      <div class="section-head"><h2>${t.access.permission}</h2><${Hint} text=${t.access.permissionHint} /></div>
      <div class="row" style="margin-bottom:8px">
        <strong class="grow">${t.access.permissionList}</strong><span class="muted">${t.access.permissionNote}</span>
      </div>
      <div class="chips">
        ${TOOL_KINDS.map(
          (k) => html`<label class="dir-chip" key=${k}
            ><input
              type="checkbox"
              value=${k}
              data-testid=${`perm-kind-${k}`}
              checked=${askKinds.includes(k)}
              disabled=${busy}
              onChange=${(e) => savePermissions(k, e.target.checked)}
            />
            <code>${k}</code></label
          >`,
        )}
      </div>
    </section>
  </div>`
}

/** 从群成员里挑人（对话框内容）；保存时把所选人员作为关闭值返回 */
export function PeoplePicker({ memberId, exclude = [], single = false }) {
  const close = useDialogClose()
  const [chats, setChats] = useState(null)
  const [chatId, setChatId] = useState('')
  const [people, setPeople] = useState(null)
  const [picked, setPicked] = useState([])
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)

  const pickChat = async (id) => {
    setChatId(id)
    setPeople(null)
    try {
      const { users } = await api.chatMembers(memberId, id)
      setPeople((users || []).filter((p) => !exclude.includes(p.openId)))
    } catch (err) {
      setError(err)
    }
  }

  const reload = async () => {
    setLoading(true)
    setError(null)
    try {
      const { chats: list } = await api.memberChats(memberId)
      setChats(list)
      setLoading(false)
      if (list.length) pickChat(list[0].chatId)
    } catch (err) {
      setError(err)
      setLoading(false)
    }
  }

  useEffect(() => {
    reload()
  }, [])

  const toggle = (p) => setPicked((cur) => (cur.some((x) => x.openId === p.openId) ? cur.filter((x) => x.openId !== p.openId) : single ? [p] : [...cur, p]))

  if (loading) return html`<${StateBlock} kind="loading" />`
  if (error && !chats) return html`<${ErrorBlock} error=${error} onRetry=${reload} />`
  if (!chats.length) return html`<${StateBlock} kind="empty" title=${t.access.pickNoChats} />`

  return html`<div class="stack">
    <div class="field">
      <label for="pp-chat">${t.access.pickChat}</label>
      <select id="pp-chat" class="input" data-testid="pp-chat" value=${chatId} onChange=${(e) => pickChat(e.target.value)}>
        ${chats.map((c) => html`<option key=${c.chatId} value=${c.chatId}>${c.name}</option>`)}
      </select>
    </div>
    <div class="field">
      <span class="label">${t.access.pickPeople}</span>
      ${people == null
        ? html`<${StateBlock} kind="loading" />`
        : people.length
          ? html`<div class="check-list">
              ${people.map(
                (p) => html`<label key=${p.openId}
                  ><${Avatar} name=${p.name} size=${26} /><span class="grow">${p.name}</span
                  ><input type="checkbox" checked=${picked.some((x) => x.openId === p.openId)} onChange=${() => toggle(p)} />
                </label>`,
              )}
            </div>`
          : html`<div class="muted">${t.access.pickEmpty}</div>`}
    </div>
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" data-testid="pp-ok" disabled=${!picked.length} onClick=${() => close(picked)}>
        ${single ? t.common.confirm : t.common.add}
      </button>
    </div>
  </div>`
}

// 加入群聊 ---------------------------------------------------------------

export function ChatsPanel({ memberId }) {
  useStore(() => JSON.stringify(getMember(memberId)?.status?.state))
  const m = getMember(memberId)
  const [loading, setLoading] = useState(true)
  const [chats, setChats] = useState(null)
  const [invite, setInvite] = useState(null)
  const [error, setError] = useState(null)
  const isRunning = running(m)

  const load = async () => {
    if (!running(getMember(memberId))) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    const [c, i] = await Promise.allSettled([api.memberChats(memberId), api.memberInvite(memberId)])
    setLoading(false)
    setChats(c.value?.chats || null)
    setInvite(i.value || null)
    setError(c.reason || null)
  }

  // 状态切换（启动/停止）后重新加载
  useEffect(() => {
    load()
  }, [isRunning])

  /**
   * 群规则对话框：这个智体在这个群里多一段约束，保存后下一条消息就生效。
   * 清空并保存 = 删掉这条规则。
   */
  const editRules = async (chatId, name) => {
    let current = ''
    try {
      current = (await api.memberGroupRules(memberId)).rules?.[chatId] || ''
    } catch (err) {
      toast(err.message, 'error')
      return
    }
    showDialog({
      title: `${t.chats.rules} · ${name || chatId}`,
      wide: true,
      content: html`<${RulesDialog} memberId=${memberId} chatId=${chatId} name=${name || chatId} current=${current} />`,
    })
  }

  const inviteBlock = () => {
    const iv = invite
    if (!iv) return html`<div class="muted">${t.chats.inviteNone}</div>`
    const code =
      iv.qr && String(iv.qr).startsWith('data:image/')
        ? html`<img src=${iv.qr} alt=${t.common.qrLabel} width="180" height="180" style="background:#fff;border-radius:12px;padding:8px" />`
        : html`<${Qr} text=${iv.qr || iv.deepLink} />`
    return html`<div class="scan-box">
      ${iv.qr || iv.deepLink ? code : null}
      <div class="scan-side">
        <ol style="margin:0;padding-left:20px" class="stack-sm">
          ${(iv.steps || []).map((s, i) => html`<li key=${i}>${s}</li>`)}
        </ol>
        ${iv.deepLink
          ? html`<div><a class="btn" href=${iv.deepLink} target="_blank" rel="noopener noreferrer">${t.chats.inviteOpen}</a></div>`
          : null}
      </div>
    </div>`
  }

  if (!isRunning) {
    return html`<div class="card">
      <${StateBlock}
        kind="empty"
        icon="💬"
        title=${t.member.stopped}
        text=${t.chats.needRun}
        actions=${html`<button class="btn btn-primary" onClick=${async () => setStatus(memberId, await api.startMember(memberId))}>${t.member.startNow}</button>`}
      />
    </div>`
  }
  if (loading && !chats) return html`<${StateBlock} kind="loading" />`
  if (error && !chats) return html`<${ErrorBlock} error=${error} onRetry=${load} />`
  const list = chats || []
  return html`<div class="card">
    <section class="section">
      <div class="section-head">
        <h2>${t.chats.title}</h2>
        <button class="btn btn-sm btn-ghost" onClick=${load}>${t.common.refresh}</button>
      </div>
      ${list.length
        ? html`<div class="list" data-testid="chat-list">
            ${list.map(
              (c) => html`<div class="list-item" key=${c.chatId}
                ><${Avatar} name=${c.name} size=${36} />
                <div class="grow">
                  <div style="font-weight:600">${c.name}</div>
                  <div class="muted">
                    ${c.memberCount != null ? `${c.memberCount} ${t.chats.members}` : ''}${c.joinedAt
                      ? ` · ${t.chats.joined} ${relTime(c.joinedAt)}`
                      : ''}
                  </div>
                </div>
                <button class="btn btn-sm" onClick=${() => editRules(c.chatId, c.name)} data-testid=${`chat-rules-${c.chatId}`}>${t.chats.rules}</button></div
              >`,
            )}
          </div>`
        : html`<${StateBlock} kind="empty" title=${t.chats.empty} text=${t.chats.emptyText} />`}
    </section>
    <section class="section"><h2>${t.chats.inviteTitle}</h2>${inviteBlock()}</section>
  </div>`
}

function RulesDialog({ memberId, chatId, name, current }) {
  const close = useDialogClose()
  const [text, setText] = useState(current)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await api.putGroupRule(memberId, chatId, text)
      toast(t.chats.rulesSaved, 'ok')
      close(true)
    } catch (err) {
      setBusy(false)
      toast(err.message, 'error')
    }
  }
  return html`<div class="stack">
    <div class="field">
      <div class="row" style="gap:6px">
        <label for="rules-text">${t.chats.rulesTitle}</label><${Hint} text=${t.chats.rulesHint.replace('{chat}', name || chatId)} />
      </div>
      <textarea
        id="rules-text"
        class="input"
        rows="6"
        maxlength="4000"
        data-testid="rules-text"
        placeholder=${t.chats.rulesPlaceholder}
        value=${text}
        onInput=${(e) => setText(e.target.value)}
      ></textarea>
    </div>
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" data-testid="rules-save" onClick=${save} disabled=${busy}>${t.common.save}</button>
    </div>
  </div>`
}

// 会话 -------------------------------------------------------------------

export function SessionsPanel({ memberId }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [sessions, setSessions] = useState([])
  const [next, setNext] = useState(null)
  const [sel, setSel] = useState(null)
  const [msgs, setMsgs] = useState(null)
  const [msgError, setMsgError] = useState(null)
  const [nextBefore, setNextBefore] = useState(null)

  const load = async (more = false) => {
    setLoading(true)
    setError(null)
    try {
      const r = await api.sessions(memberId, more ? next : undefined)
      setSessions(more ? (cur) => [...cur, ...r.sessions] : r.sessions)
      setNext(r.nextCursor || null)
      setLoading(false)
    } catch (err) {
      setError(err)
      setLoading(false)
    }
  }

  const open = async (key, older = false) => {
    const prev = older ? msgs || [] : []
    if (!older) {
      setSel(key)
      setMsgs(null)
      setMsgError(null)
      setNextBefore(null)
    }
    try {
      const r = await api.sessionMessages(memberId, key, older ? nextBefore : undefined)
      setMsgs([...r.messages, ...prev])
      setNextBefore(r.nextBefore || null)
    } catch (err) {
      setMsgError(err)
    }
  }

  useEffect(() => {
    load()
  }, [])

  const messagesView = () => {
    const s = sessions.find((x) => x.key === sel)
    if (!sel) return html`<${StateBlock} kind="empty" text=${t.sessions.pick} />`
    if (msgError) return html`<${ErrorBlock} error=${msgError} onRetry=${() => open(sel)} />`
    if (!msgs) return html`<${StateBlock} kind="loading" />`
    return html`<div>
      ${s?.readonly
        ? html`<div class="banner" style="margin:14px 18px 0">
            <span class="tag">${t.sessions.readonly}</span><span>${t.sessions.readonlyHint}</span>
          </div>`
        : null}
      <div class="messages" data-testid="messages">
        ${nextBefore ? html`<button class="btn btn-sm" onClick=${() => open(sel, true)}>${t.sessions.older}</button>` : null}
        ${msgs.length
          ? msgs.map(
              (msg) => html`<div class=${`msg ${msg.role}`} key=${msg.id}
                ><span class="who"
                  >${msg.role === 'user' ? msg.senderName || '' : msg.role === 'system' ? t.sessions.system : getMember(memberId)?.name} ·
                  ${clockTime(msg.at)}</span
                ><div class="bubble">${msg.text}</div>${msg.toolSummary ? html`<span class="tool">${msg.toolSummary}</span>` : null}</div
              >`,
            )
          : html`<div class="muted">${t.sessions.noMessages}</div>`}
      </div>
    </div>`
  }

  if (loading && !sessions.length) return html`<${StateBlock} kind="loading" />`
  if (error && !sessions.length) return html`<${ErrorBlock} error=${error} onRetry=${() => load()} />`
  if (!sessions.length) {
    return html`<div class="card"><${StateBlock} kind="empty" icon="🗂" title=${t.sessions.empty} text=${t.sessions.emptyText} /></div>`
  }
  return html`<div class="split">
    <div class="card session-list" data-testid="session-list">
      ${sessions.map(
        (s) => html`<button class="session-item" key=${s.key} onClick=${() => open(s.key)} aria-current=${sel === s.key ? 'true' : undefined}>
          <span class="row"
            ><strong class="grow ellipsis">${s.title || s.chatName || t.sessions.untitled}</strong>${s.readonly
              ? html`<span class="tag" title=${t.sessions.readonlyHint}>${t.sessions.readonly}</span>`
              : null}</span
          >
          <span class="muted ellipsis"
            >${s.chatName || ''}${s.kind === 'thread' ? ` · ${t.sessions.thread}` : ''} · ${s.messageCount} ${t.sessions.messages} ·
            ${relTime(s.updatedAt)}</span
          >
        </button>`,
      )}
      ${next ? html`<button class="btn btn-sm btn-ghost" onClick=${() => load(true)} style="margin:8px">${t.sessions.olderSessions}</button>` : null}
    </div>
    <div class="card">${messagesView()}</div>
  </div>`
}

// 日志 -------------------------------------------------------------------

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

  // 新日志追加后停在最底部，和迁移前一样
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

export { relTime, shortId }
