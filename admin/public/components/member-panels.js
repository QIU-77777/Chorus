/**
 * 成员详情的各个标签页：身份、工作目录、权限、加入群聊、会话、日志。
 * 每个面板是独立元素，属性 memberId 指定成员。面板只在自己关心的字段变化时重绘，
 * 避免 SSE 状态推送冲掉正在编辑的表单。
 */
import { OcbElement, define, t } from '../core/base.js'
import { html, setHtml, relTime, clockTime, copyText, shortId, pathBase } from '../core/util.js'
import { api } from '../core/api.js'
import { store, subscribe, getMember, getAgent, refreshMember, setStatus } from '../core/store.js'
import { deriveStatus, isActive } from '../core/status.js'
import { avatar, hint, qr, spinner, stateBlock, errorBlock, showDialog, closeDialog, toast, confirmDialog } from './ui.js'
import './feishu-setup.js'
import './github-setup.js'
import './tool-accounts.js'
import './dirs.js'
import { UNMAPPED_AGENT as UNMAPPED } from '../core/status.js'

/** 面板基类：订阅成员数据，仅在 sig() 变化时重绘 */
class Panel extends OcbElement {
  get m() {
    return getMember(this.memberId)
  }
  get running() {
    return this.m?.status?.state === 'running'
  }
  sig() {
    const { status: _s, updatedAt: _u, ...rest } = this.m || {}
    return JSON.stringify(rest)
  }
  onSigChange() {
    this.update()
  }
  connectedCallback() {
    this._sig = this.sig()
    this.own(
      subscribe(() => {
        const s = this.sig()
        if (s !== this._sig) {
          this._sig = s
          this.onSigChange()
        }
      }),
    )
    super.connectedCallback()
  }
}

/** 保存成员补丁；热生效以外的字段由头部提示重启 */
async function savePatch(el, id, patch, okText = t.member.saved) {
  const r = await api.patchMember(id, patch)
  await refreshMember(id)
  el.dispatchEvent(new CustomEvent('member-changed', { bubbles: true, detail: { restartRequired: !!r.restartRequired } }))
  if (okText) toast(okText, 'ok')
  return r
}

/** 打开一个「配置组件 + 保存按钮」的对话框 */
function setupDialog({ title, tag, event, setup = {}, apply }) {
  const wrap = document.createElement('div')
  wrap.className = 'stack'
  const el = document.createElement(tag)
  Object.assign(el, setup)
  const err = document.createElement('div')
  const foot = document.createElement('div')
  foot.className = 'dlg-actions'
  const cancel = document.createElement('button')
  cancel.className = 'btn'
  cancel.textContent = t.common.cancel
  const save = document.createElement('button')
  save.className = 'btn btn-primary'
  save.textContent = t.common.save
  save.disabled = true
  save.dataset.testid = 'setup-save'
  foot.append(cancel, save)
  wrap.append(el, err, foot)
  let detail = null
  el.addEventListener(event, (e) => {
    detail = e.detail
    save.disabled = detail == null
  })
  const d = showDialog({ title, content: wrap, wide: true })
  cancel.addEventListener('click', () => d.close())
  save.addEventListener('click', async () => {
    save.disabled = true
    try {
      await apply(detail)
      d.close(true)
    } catch (e) {
      setHtml(err, html`<div class="banner banner-error">${e.message}</div>`)
      save.disabled = false
    }
  })
  return d.result
}

// 身份 ------------------------------------------------------------------

class OcbIdentity extends Panel {
  sig() {
    const m = this.m
    return JSON.stringify([m?.feishu, m?.github])
  }
  mount() {
    this.state = { gh: null, inst: null }
    this.loadGithub()
  }
  async loadGithub() {
    if (!this.m || this.m.github.mode === 'off') return this.setState({ gh: null, inst: null })
    const [g, i] = await Promise.allSettled([api.memberGithub(this.memberId), api.memberGithubInstallations(this.memberId)])
    this.setState({ gh: g.value || null, inst: i.value?.installations || null })
  }
  afterRender() {
    const slot = this.querySelector('[data-slot="tools"]')
    if (slot && !slot.firstChild) {
      const el = document.createElement('ocb-tool-accounts')
      el.memberId = this.memberId
      el.value = this.m.toolAccounts || []
      slot.append(el)
    }
  }
  render() {
    const m = this.m
    if (!m) return ''
    const f = m.feishu
    const g = m.github
    const { gh, inst } = this.state
    const repos = (inst || []).flatMap((i) => i.repositories || [])
    return html`<div class="card">
      <section class="section">
        <div class="section-head"><h2>${t.member.feishu}</h2><button class="btn btn-sm" data-act="replace-feishu" data-testid="replace-feishu">${t.feishu.replace}</button></div>
        <dl class="kv">
          <dt>${t.feishu.botName}</dt><dd class="row">${avatar(f.botName || m.name, { size: 24 })}${f.botName || '—'}</dd>
          <dt>${t.feishu.appId}</dt><dd class="mono">${f.appId}</dd>
          <dt>${t.feishu.domain}</dt><dd>${f.domain === 'lark' ? t.feishu.domainLark : t.feishu.domainFeishu}</dd>
          <dt>${t.feishu.secret}</dt><dd>${t.feishu.secretStored}</dd>
        </dl>
      </section>
      <section class="section">
        <div class="section-head"><h2>${t.member.github}</h2><button class="btn btn-sm" data-act="replace-github" data-testid="replace-github">${t.github.replace}</button></div>
        ${g.mode === 'off'
          ? html`<div class="muted">${t.github.off}</div>`
          : html`<dl class="kv">
              <dt>${t.github.title}</dt><dd>${g.mode === 'app' ? t.github.modeApp : t.github.modePat}</dd>
              <dt>${t.github.login}</dt><dd>${gh?.botLogin || g.app?.botLogin || g.pat?.login || '—'}</dd>
              ${gh && gh.tokenValid != null ? html`<dt>${t.github.tokenState}</dt><dd><span class="pill ${gh.tokenValid ? 'pill-running' : 'pill-error'}"><i class="dot"></i>${gh.tokenValid ? t.github.tokenOk : t.github.tokenBad}</span></dd>` : ''}
              ${repos.length ? html`<dt>${t.github.repos}</dt><dd class="chips">${repos.map((r) => html`<span class="chip">${r.fullName}</span>`)}</dd>` : ''}
            </dl>`}
      </section>
      <section class="section"><div data-slot="tools"></div></section>
    </div>`
  }
  actions = {
    'replace-feishu': async () => {
      const ok = await setupDialog({
        title: t.feishu.replaceTitle,
        tag: 'ocb-feishu-setup',
        event: 'feishu-result',
        apply: (r) => savePatch(this, this.memberId, { feishu: { appId: r.appId, domain: r.domain || 'feishu', appSecretRef: r.appSecretRef, botOpenId: r.botOpenId || null, botName: r.botName || null } }, t.feishu.replaceDone),
      })
      if (ok) this.update()
    },
    'replace-github': async () => {
      const ok = await setupDialog({
        title: t.github.replace,
        tag: 'ocb-github-setup',
        event: 'github-change',
        setup: { defaultName: this.m?.name },
        apply: (p) => savePatch(this, this.memberId, { github: p }, t.github.replaceDone),
      })
      if (ok) this.loadGithub()
    },
  }
}
define('ocb-member-identity', OcbIdentity)

// 工作目录 ---------------------------------------------------------------

class OcbDirectory extends Panel {
  sig() {
    return JSON.stringify(this.m?.agent)
  }
  mount() {
    this.state = { models: null, model: this.m?.agent.model || '', cwd: this.m?.agent.cwd || '', registryId: this.m?.agent.registryId || '', busy: false }
    this.loadModels(this.state.registryId)
    this.listen(this, 'dir-change', (e) => {
      this.state.cwd = e.detail
      this.updateSave()
    })
  }
  loadModels(registryId) {
    this.state.models = null
    if (!registryId || registryId === UNMAPPED) {
      this.state.models = []
      return
    }
    api.agentModels(registryId).then((r) => this.setState({ models: r.models || [] })).catch(() => this.setState({ models: [] }))
  }
  dirty() {
    return this.state.cwd !== this.m.agent.cwd || (this.state.model || '') !== (this.m.agent.model || '') || this.state.registryId !== this.m.agent.registryId
  }
  updateSave() {
    const b = this.querySelector('[data-act="save"]')
    if (b) b.disabled = this.state.busy || !this.dirty()
  }
  render() {
    const { models, model, cwd, busy, registryId } = this.state
    // 可选的智能体：已装且可用或待登录的，加上成员当前正在用的（即使已不可用也要能看到）
    const agents = store.agents.filter((a) => a.state === 'ready' || a.state === 'needs_login' || a.registryId === this.m.agent.registryId)
    return html`<div class="card"><section class="section">
      <div class="field"><label for="dr-agent">${t.agent.pickCurrent}</label>${hint(t.agent.pickAgentHint)}
        <select id="dr-agent" class="input" data-bind="registryId" data-testid="agent-select">
          ${registryId === UNMAPPED ? html`<option value="${UNMAPPED}" selected disabled>${t.agent.pickUnmapped}</option>` : ''}
          ${agents.map((a) => html`<option value="${a.registryId}" ${a.registryId === registryId ? 'selected' : ''}>${a.name}${a.state === 'ready' ? '' : t.agent.pickNotReady}</option>`)}
        </select></div>
      <div class="field"><span class="label">${t.agent.dir}${hint(t.agent.dirHint)}</span><ocb-dir-field value="${cwd}"></ocb-dir-field></div>
      <div class="field"><label for="dr-model">${t.agent.model}</label>
        <select id="dr-model" class="input" data-bind="model" ${models == null ? 'disabled' : ''}>
          <option value="">${t.agent.modelDefault}</option>
          ${(models || []).map((x) => html`<option value="${x.id}" ${x.id === model ? 'selected' : ''}>${x.name || x.id}</option>`)}
        </select></div>
      <div><button class="btn btn-primary" data-act="save" data-testid="dir-save" ${busy || !this.dirty() || registryId === UNMAPPED ? 'disabled' : ''}>${t.common.save}</button></div>
    </section></div>`
  }
  onBind(path) {
    if (path === 'registryId') {
      // 换了智能体，原来选的模型不一定存在
      this.state.model = ''
      this.loadModels(this.state.registryId)
      this.update()
      return
    }
    this.updateSave()
  }
  actions = {
    save: async () => {
      this.setState({ busy: true })
      try {
        const agent = { cwd: this.state.cwd, model: this.state.model || null }
        if (this.state.registryId !== UNMAPPED) agent.registryId = this.state.registryId
        await savePatch(this, this.memberId, { agent }, t.dir.saved)
      } catch (err) {
        toast(err.message, 'error')
      }
      this.setState({ busy: false })
    },
  }
}
define('ocb-member-directory', OcbDirectory)

// 权限 -------------------------------------------------------------------

/** 可自动放行的操作类别（契约 §3.2「权限模式」）；执行命令、删除、移动永远发卡片 */
const AUTO_KINDS = ['read', 'search', 'fetch', 'think', 'edit']
const DEFAULT_AUTO_KINDS = ['read', 'search', 'fetch', 'think']

class OcbAccess extends Panel {
  sig() {
    const m = this.m
    return JSON.stringify([m?.feishu?.access, m?.feishu?.bots, m?.feishu?.ownerOpenId, m?.status?.state, m?.permissions, this.state?.ext?.length])
  }
  mount() {
    this.state = { names: {}, ext: [], busy: false }
    this.loadNames()
    this.loadExternalBots()
  }
  async loadNames() {
    if (!this.running) return
    try {
      const { chats } = await api.memberChats(this.memberId)
      const names = { ...this.state.names }
      await Promise.all(
        chats.slice(0, 6).map(async (c) => {
          try {
            const r = await api.chatMembers(this.memberId, c.chatId)
            for (const p of r.users || []) names[p.openId] = p.name
          } catch {
            // 单个群读取失败不影响其他群的名字解析
          }
          return null
        }),
      )
      this.setState({ names })
    } catch {}
  }
  async loadExternalBots() {
    try {
      const { bots } = await api.externalBots(this.memberId)
      this.setState({ ext: bots || [] })
    } catch {
      // 成员没在运行时没有已识别列表，不影响其他设置
    }
  }
  nameOf(id) {
    return this.state.names[id] || `${t.access.unknownPerson} ${shortId(id)}`
  }
  async savePeople(list) {
    const access = this.m.feishu.access || { mode: 'custom', allowFrom: [] }
    this.setState({ busy: true })
    try {
      await savePatch(this, this.memberId, { feishu: { access: { ...access, mode: 'custom', allowFrom: list } } }, t.access.savedPeople)
    } catch (err) {
      toast(err.message, 'error')
    }
    this.setState({ busy: false })
  }
  /** 派活范围与机器人开关：都是热生效字段，改完下一次消息即按新规则判 */
  async saveFeishu(patch) {
    this.setState({ busy: true })
    try {
      await savePatch(this, this.memberId, { feishu: patch }, t.access.savedAccess)
    } catch (err) {
      toast(err.message, 'error')
    }
    this.setState({ busy: false })
    this.update()
  }
  /** 权限模式与自动放行的类别：热生效，保存后立即用于下一次权限申请 */
  async savePermissions(target) {
    const cur = this.m.permissions || { mode: 'ask', autoAllowKinds: [] }
    let next
    if (target.dataset.act === 'perm-mode') {
      // 首次切到自动放行时预选只读类，避免出现「已开启却什么都不放行」
      next = { mode: target.value, autoAllowKinds: target.value === 'auto' && !cur.autoAllowKinds.length ? DEFAULT_AUTO_KINDS : cur.autoAllowKinds }
    } else {
      const set = new Set(cur.autoAllowKinds)
      if (target.checked) set.add(target.value)
      else set.delete(target.value)
      next = { mode: 'auto', autoAllowKinds: AUTO_KINDS.filter((k) => set.has(k)) }
    }
    this.setState({ busy: true })
    try {
      await savePatch(this, this.memberId, { permissions: next }, t.access.permissionSaved)
    } catch (err) {
      toast(err.message, 'error')
    }
    this.setState({ busy: false })
    this.update()
  }
  async openPicker() {
    const access = this.m.feishu.access || { mode: 'custom', allowFrom: [] }
    const el = document.createElement('ocb-people-picker')
    el.memberId = this.memberId
    el.exclude = access.allowFrom || []
    const picked = await showDialog({ title: t.access.pickTitle, content: el, wide: true }).result
    if (picked?.length) {
      for (const p of picked) this.state.names[p.openId] = p.name
      await this.savePeople([...(access.allowFrom || []), ...picked.map((p) => p.openId)])
    }
  }
  render() {
    const m = this.m
    const access = m.feishu.access || { mode: 'owner', allowFrom: [] }
    const bots = m.feishu.bots || { members: 'allow', external: 'block', allowAppIds: [] }
    const list = access.allowFrom || []
    const only = list.length <= 1
    const pm = { mode: m.permissions?.mode || 'ask', autoAllowKinds: m.permissions?.autoAllowKinds || [] }
    const disabled = this.state.busy ? 'disabled' : ''
    return html`<div class="card">
      <section class="section" data-testid="access-section">
        <div class="section-head"><h2>${t.access.who}</h2>${hint(t.access.whoHint)}</div>
        ${this.running ? '' : html`<div class="banner banner-warn"><span class="grow">${t.chats.needRun}</span><button class="btn btn-sm" data-act="start">${t.member.startNow}</button></div>`}
        <div class="stack-sm">
          ${['owner', 'custom', 'chat', 'all'].map(
            (k) => html`<label class="row" title="${t.access.modeHints[k]}"><input type="radio" name="access-mode" data-act="access-mode" value="${k}" data-testid="access-mode-${k}" ${access.mode === k ? 'checked' : ''} ${disabled}> ${t.access.modes[k]}<span class="muted">${t.access.modeHints[k]}</span></label>`,
          )}
        </div>
        ${access.mode === 'custom'
          ? html`<div class="section-head" style="margin-top:14px"><h2>${t.access.customList}</h2><button class="btn btn-sm" data-act="add" data-testid="people-add" ${this.running ? '' : 'disabled'}>${t.access.add}</button></div>
              <div class="people" data-testid="people">${list.map((id) => html`<span class="person">${avatar(this.nameOf(id), { size: 26 })}<span>${this.nameOf(id)}</span>${id === m.feishu.ownerOpenId ? html`<span class="tag">${t.access.owner}</span>` : ''}<button class="x" data-act="remove" data-id="${id}" ${only || this.state.busy ? 'disabled' : ''} title="${only ? t.access.removeLast : t.common.remove}" aria-label="${t.common.remove} ${this.nameOf(id)}">✕</button></span>`)}</div>`
          : ''}
      </section>
      <section class="section" data-testid="bots-section">
        <div class="section-head"><h2>${t.access.bots}</h2></div>
        <div class="row"><div class="grow row"><strong>${t.access.botsMembers}</strong>${hint(t.access.botsMembersHint)}</div>
          <label class="switch"><input type="checkbox" data-act="bots-members" data-testid="bots-members" aria-label="${t.access.botsMembers}" ${bots.members === 'allow' ? 'checked' : ''} ${disabled}></label></div>
        <div class="row" style="margin-top:12px"><div class="grow row"><strong>${t.access.botsExternal}</strong>${hint(t.access.botsExternalHint)}</div>
          <select class="input" style="width:auto" data-act="bots-external" data-testid="bots-external" ${disabled}>
            ${['block', 'listed', 'allow'].map((k) => html`<option value="${k}" ${bots.external === k ? 'selected' : ''}>${t.access.extModes[k]}</option>`)}
          </select></div>
        ${bots.external === 'listed'
          ? html`<div class="check-list" style="margin-top:12px" data-testid="ext-bots">${this.state.ext.length
              ? this.state.ext.map((b) => html`<label><span class="grow">${b.name || b.appId}<span class="muted"> ${b.appId}</span></span><input type="checkbox" data-act="ext-bot" data-id="${b.appId}" ${(bots.allowAppIds || []).includes(b.appId) ? 'checked' : ''} ${disabled}></label>`)
              : html`<div class="muted">${t.access.extEmpty}</div>`}</div>`
          : ''}
      </section>
      <section class="section" data-testid="permission-section">
        <div class="section-head"><h2>${t.access.permission}</h2>${hint(t.access.permissionHint)}</div>
        <div class="stack-sm">
          <label class="row"><input type="radio" name="perm-mode" data-act="perm-mode" value="ask" data-testid="perm-ask" ${pm.mode === 'ask' ? 'checked' : ''} ${disabled}> ${t.access.permissionAsk}</label>
          <label class="row"><input type="radio" name="perm-mode" data-act="perm-mode" value="auto" data-testid="perm-auto" ${pm.mode === 'auto' ? 'checked' : ''} ${disabled}> ${t.access.permissionAuto}</label>
          <div class="chips" style="margin-left:24px">${AUTO_KINDS.map((k) => html`<label class="dir-chip"><input type="checkbox" data-act="perm-kind" value="${k}" data-testid="perm-kind-${k}" ${pm.autoAllowKinds.includes(k) ? 'checked' : ''} ${pm.mode === 'auto' && !this.state.busy ? '' : 'disabled'}> ${t.access.kinds[k]}</label>`)}</div>
        </div>
      </section>
    </div>`
  }
  connectedCallback() {
    super.connectedCallback()
    this.addEventListener('change', async (e) => {
      const act = e.target.dataset?.act
      if (act === 'perm-mode' || act === 'perm-kind') return this.savePermissions(e.target)
      if (act === 'access-mode') {
        const access = this.m.feishu.access || { mode: 'owner', allowFrom: [] }
        return this.saveFeishu({ access: { ...access, mode: e.target.value } })
      }
      if (act === 'bots-members') return this.saveFeishu({ bots: { ...(this.m.feishu.bots ?? {}), members: e.target.checked ? 'allow' : 'block' } })
      if (act === 'bots-external') return this.saveFeishu({ bots: { ...(this.m.feishu.bots ?? {}), external: e.target.value } })
      if (act === 'ext-bot') {
        const cur = this.m.feishu.bots || { members: 'allow', external: 'listed', allowAppIds: [] }
        const set = new Set(cur.allowAppIds || [])
        if (e.target.checked) set.add(e.target.dataset.id)
        else set.delete(e.target.dataset.id)
        return this.saveFeishu({ bots: { ...cur, allowAppIds: [...set] } })
      }
    })
  }
  actions = {
    add: () => this.openPicker(),
    remove: (_e, el) => this.savePeople((this.m.feishu.access?.allowFrom || []).filter((x) => x !== el.dataset.id)),
    start: async () => setStatus(this.memberId, await api.startMember(this.memberId)),
  }
}
define('ocb-member-access', OcbAccess)

/** 从群成员里挑人（对话框内容）；点击保存时通过关闭值返回所选人员 */
class OcbPeoplePicker extends OcbElement {
  mount() {
    this.state = { chats: null, chatId: '', people: null, picked: new Map(), error: null, loading: true }
    this.load()
  }
  async load() {
    try {
      const { chats } = await api.memberChats(this.memberId)
      this.setState({ chats, loading: false })
      if (chats.length) this.pickChat(chats[0].chatId)
    } catch (err) {
      this.setState({ error: err, loading: false })
    }
  }
  async pickChat(chatId) {
    this.setState({ chatId, people: null })
    try {
      const { users } = await api.chatMembers(this.memberId, chatId)
      if (this.state.chatId === chatId) this.setState({ people: (users || []).filter((p) => !this.exclude.includes(p.openId)) })
    } catch (err) {
      this.setState({ error: err })
    }
  }
  render() {
    const { chats, chatId, people, picked, error, loading } = this.state
    if (loading) return stateBlock('loading')
    if (error && !chats) return errorBlock(error, 'reload')
    if (!chats.length) return stateBlock('empty', { title: t.access.pickNoChats })
    return html`<div class="stack">
      <div class="field"><label for="pp-chat">${t.access.pickChat}</label><select id="pp-chat" class="input" data-bind="chatId" data-testid="pp-chat">${chats.map((c) => html`<option value="${c.chatId}" ${c.chatId === chatId ? 'selected' : ''}>${c.name}</option>`)}</select></div>
      <div class="field"><span class="label">${t.access.pickPeople}</span>
        ${people == null ? stateBlock('loading') : people.length
          ? html`<div class="check-list">${people.map((p) => html`<label>${avatar(p.name, { size: 26 })}<span class="grow">${p.name}</span><input type="checkbox" data-act="toggle" data-id="${p.openId}" ${picked.has(p.openId) ? 'checked' : ''}></label>`)}</div>`
          : html`<div class="muted">${t.access.pickEmpty}</div>`}</div>
      <div class="dlg-actions"><button class="btn" data-act="cancel">${t.common.cancel}</button><button class="btn btn-primary" data-act="ok" data-testid="pp-ok" ${picked.size ? '' : 'disabled'}>${t.common.add}</button></div>
    </div>`
  }
  onBind(path, v) {
    if (path === 'chatId') this.pickChat(v)
  }
  connectedCallback() {
    super.connectedCallback()
    this.addEventListener('change', (e) => {
      const el = e.target
      if (el.dataset?.act !== 'toggle') return
      const p = this.state.people.find((x) => x.openId === el.dataset.id)
      if (el.checked) this.state.picked.set(p.openId, p)
      else this.state.picked.delete(p.openId)
      this.update()
    })
  }
  actions = {
    reload: () => this.load(),
    toggle: () => {},
    cancel: () => closeDialog(this, undefined),
    ok: () => closeDialog(this, [...this.state.picked.values()]),
  }
}
define('ocb-people-picker', OcbPeoplePicker)

// 加入群聊 ---------------------------------------------------------------

class OcbChats extends Panel {
  sig() {
    return JSON.stringify([this.m?.status?.state])
  }
  mount() {
    this.state = { loading: true, chats: null, invite: null, error: null }
    this.load()
  }
  async load() {
    if (!this.running) return this.setState({ loading: false })
    this.setState({ loading: true, error: null })
    const [c, i] = await Promise.allSettled([api.memberChats(this.memberId), api.memberInvite(this.memberId)])
    this.setState({ loading: false, chats: c.value?.chats || null, invite: i.value || null, error: c.reason || null })
  }
  onSigChange() {
    // 状态切换（启动/停止）后重新加载
    this.load()
  }
  inviteBlock() {
    const iv = this.state.invite
    if (!iv) return html`<div class="muted">${t.chats.inviteNone}</div>`
    const code = iv.qr && String(iv.qr).startsWith('data:image/') ? html`<img src="${iv.qr}" alt="${t.common.qrLabel}" width="180" height="180" style="background:#fff;border-radius:12px;padding:8px">` : qr(iv.qr || iv.deepLink)
    return html`<div class="scan-box">
      ${iv.qr || iv.deepLink ? code : ''}
      <div class="scan-side">
        <ol style="margin:0;padding-left:20px" class="stack-sm">${(iv.steps || []).map((s) => html`<li>${s}</li>`)}</ol>
        ${iv.deepLink ? html`<div><a class="btn" href="${iv.deepLink}" target="_blank" rel="noopener noreferrer">${t.chats.inviteOpen}</a></div>` : ''}
      </div>
    </div>`
  }
  render() {
    if (!this.running) return html`<div class="card">${stateBlock('empty', { icon: '💬', title: t.member.stopped, text: t.chats.needRun, actions: html`<button class="btn btn-primary" data-act="start">${t.member.startNow}</button>` })}</div>`
    if (this.state.loading && !this.state.chats) return stateBlock('loading')
    if (this.state.error && !this.state.chats) return errorBlock(this.state.error)
    const chats = this.state.chats || []
    return html`<div class="card">
      <section class="section"><div class="section-head"><h2>${t.chats.title}</h2><button class="btn btn-sm btn-ghost" data-act="reload">${t.common.refresh}</button></div>
        ${chats.length
          ? html`<div class="list" data-testid="chat-list">${chats.map((c) => html`<div class="list-item">${avatar(c.name, { size: 36 })}<div class="grow"><div style="font-weight:600">${c.name}</div><div class="muted">${c.memberCount != null ? `${c.memberCount} ${t.chats.members}` : ''}${c.joinedAt ? ` · ${t.chats.joined} ${relTime(c.joinedAt)}` : ''}</div></div></div>`)}</div>`
          : stateBlock('empty', { title: t.chats.empty, text: t.chats.emptyText })}
      </section>
      <section class="section"><h2>${t.chats.inviteTitle}</h2>${this.inviteBlock()}</section>
    </div>`
  }
  actions = {
    reload: () => this.load(),
    start: async () => setStatus(this.memberId, await api.startMember(this.memberId)),
  }
}
define('ocb-member-chats', OcbChats)

// 会话 -------------------------------------------------------------------

class OcbSessions extends Panel {
  sig() {
    return ''
  }
  mount() {
    this.state = { loading: true, error: null, sessions: [], next: null, sel: null, msgs: null, msgError: null, nextBefore: null }
    this.load()
  }
  async load(more = false) {
    this.setState({ loading: true, error: null })
    try {
      const r = await api.sessions(this.memberId, more ? this.state.next : undefined)
      this.setState({ sessions: more ? [...this.state.sessions, ...r.sessions] : r.sessions, next: r.nextCursor || null, loading: false })
    } catch (err) {
      this.setState({ error: err, loading: false })
    }
  }
  async open(key, older = false) {
    const prev = older ? this.state.msgs || [] : []
    if (!older) this.setState({ sel: key, msgs: null, msgError: null, nextBefore: null })
    try {
      const r = await api.sessionMessages(this.memberId, key, older ? this.state.nextBefore : undefined)
      this.setState({ msgs: [...r.messages, ...prev], nextBefore: r.nextBefore || null })
    } catch (err) {
      this.setState({ msgError: err })
    }
  }
  messagesView() {
    const { sel, msgs, msgError, nextBefore } = this.state
    const s = this.state.sessions.find((x) => x.key === sel)
    if (!sel) return stateBlock('empty', { text: t.sessions.pick })
    if (msgError) return errorBlock(msgError, 'retry-msgs')
    if (!msgs) return stateBlock('loading')
    return html`<div>
      ${s?.readonly ? html`<div class="banner" style="margin:14px 18px 0"><span class="tag">${t.sessions.readonly}</span><span>${t.sessions.readonlyHint}</span></div>` : ''}
      <div class="messages" data-testid="messages">
        ${nextBefore ? html`<button class="btn btn-sm" data-act="older">${t.sessions.older}</button>` : ''}
        ${msgs.length ? msgs.map((m) => html`<div class="msg ${m.role}"><span class="who">${m.role === 'user' ? m.senderName || '' : m.role === 'system' ? t.sessions.system : this.m?.name} · ${clockTime(m.at)}</span><div class="bubble">${m.text}</div>${m.toolSummary ? html`<span class="tool">${m.toolSummary}</span>` : ''}</div>`) : html`<div class="muted">${t.sessions.noMessages}</div>`}
      </div></div>`
  }
  render() {
    const { loading, error, sessions, next, sel } = this.state
    if (loading && !sessions.length) return stateBlock('loading')
    if (error && !sessions.length) return errorBlock(error)
    if (!sessions.length) return html`<div class="card">${stateBlock('empty', { icon: '🗂', title: t.sessions.empty, text: t.sessions.emptyText })}</div>`
    return html`<div class="split">
      <div class="card session-list" data-testid="session-list">${sessions.map((s) => html`<button class="session-item" data-act="open" data-key="${s.key}" ${sel === s.key ? 'aria-current="true"' : ''}>
        <span class="row"><strong class="grow ellipsis">${s.title || s.chatName || t.sessions.untitled}</strong>${s.readonly ? html`<span class="tag" title="${t.sessions.readonlyHint}">${t.sessions.readonly}</span>` : ''}</span>
        <span class="muted ellipsis">${s.chatName || ''}${s.kind === 'thread' ? ` · ${t.sessions.thread}` : ''} · ${s.messageCount} ${t.sessions.messages} · ${relTime(s.updatedAt)}</span></button>`)}
        ${next ? html`<button class="btn btn-sm btn-ghost" data-act="more" style="margin:8px">${t.sessions.olderSessions}</button>` : ''}</div>
      <div class="card">${this.messagesView()}</div>
    </div>`
  }
  actions = {
    retry: () => this.load(),
    'retry-msgs': () => this.open(this.state.sel),
    open: (_e, el) => this.open(el.dataset.key),
    more: () => this.load(true),
    older: () => this.open(this.state.sel, true),
  }
}
define('ocb-member-sessions', OcbSessions)

// 日志 -------------------------------------------------------------------

class OcbLogs extends Panel {
  sig() {
    return ''
  }
  mount() {
    this.state = { lines: null, error: null, follow: true }
    this.load()
    this.every(3000, () => this.state.follow && this.load(true))
  }
  async load(silent = false) {
    try {
      const r = await api.memberLogs(this.memberId, 200)
      this.state.error = null
      this.setState({ lines: r.lines || [] })
    } catch (err) {
      if (!silent || !this.state.lines) this.setState({ error: err })
    }
  }
  afterRender() {
    const box = this.querySelector('.log-box')
    if (box) box.scrollTop = box.scrollHeight
  }
  render() {
    const { lines, error, follow } = this.state
    if (error && !lines) return errorBlock(error)
    if (!lines) return stateBlock('loading')
    return html`<div class="stack-sm">
      <div class="row"><h2 class="grow">${t.logs.title}</h2>
        <label class="row" style="gap:6px"><input type="checkbox" data-bind="follow" data-rerender ${follow ? 'checked' : ''}> ${t.logs.follow}</label>
        <button class="btn btn-sm" data-act="reload">${t.common.refresh}</button><button class="btn btn-sm" data-act="copy">${t.logs.copy}</button></div>
      ${lines.length ? html`<pre class="log-box" data-testid="log-box">${lines.join('\n')}</pre>` : stateBlock('empty', { title: t.logs.empty })}
    </div>`
  }
  actions = {
    reload: () => this.load(),
    retry: () => this.load(),
    copy: async () => {
      if (await copyText((this.state.lines || []).join('\n'))) toast(t.common.copied)
    },
  }
}
define('ocb-member-logs', OcbLogs)

export { deriveStatus, isActive, getAgent, pathBase, spinner, confirmDialog }
