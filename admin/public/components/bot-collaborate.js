/**
 * 协作（docs/product/bot-admin.md §6.6）：群（列表、群规则、默认接手人、邀请）、
 * 谁能派活（用户四档与创建者）、与其它 Bot（互通开关、黑名单、接力上限）。
 */
import { useEffect, useRef, useState } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { api } from '../core/api.js'
import { watchFlow } from '../core/flow.js'
import { getMember, setStatus } from '../core/store.js'
import { Avatar, Qr, StateBlock, ErrorBlock, Spinner } from '../ui/blocks.js'
import { Hint } from '../ui/hint.js'
import { Select } from '../ui/select.js'
import { showDialog, useDialogClose } from '../ui/dialog.js'
import { toast } from '../ui/toast.js'
import { useStore } from '../core/hooks.js'
import { shortId, chatAppLink } from '../core/util.js'

const running = (m) => m?.status?.state === 'running'

/** 保存 Bot 补丁；热生效以外的字段由头部提示重启 */
async function savePatch(id, patch, okText, onChanged) {
  const r = await api.patchMember(id, patch)
  if (r?.restartRequired) onChanged?.({ restartRequired: true })
  if (okText) toast(okText, 'ok')
  return r
}

const accessSig = (id) => {
  const m = getMember(id)
  return JSON.stringify([m?.feishu?.access, m?.feishu?.bots, m?.feishu?.ownerOpenId, m?.feishu?.domain, m?.channels, m?.status?.state])
}

export function CollaboratePanel({ memberId, onChanged }) {
  useStore(() => accessSig(memberId))
  const m = getMember(memberId)
  const feishuConnected = m?.channels ? m.channels.feishu === true : !!m?.feishu
  const [names, setNames] = useState({})
  const [ext, setExt] = useState([])
  const [chats, setChats] = useState(null)
  const [chatError, setChatError] = useState(null)
  const [rules, setRules] = useState({})
  const [invite, setInvite] = useState(null)
  const [busy, setBusy] = useState(false)
  const [chain, setChain] = useState(String(m?.feishu?.bots?.maxChain ?? 5))
  const [groupMsgMissing, setGroupMsgMissing] = useState(false)

  const isRunning = feishuConnected && running(m)

  // 名字只能在运行时可读：先拿群列表，再取前几个群的成员名
  useEffect(() => {
    if (!isRunning) return
    let alive = true
    ;(async () => {
      try {
        const { chats: list } = await api.memberChats(memberId)
        const found = {}
        await Promise.all(
          list.slice(0, 6).map(async (c) => {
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
        // Bot 没在运行时没有群列表，不影响其他设置
      }
    })()
    return () => {
      alive = false
    }
  }, [isRunning])

  useEffect(() => {
    if (!feishuConnected) return
    let alive = true
    api
      .botCandidates(memberId)
      .then((r) => alive && setExt(r.bots || []))
      .catch(() => {
        // Bot 没在运行时没有已识别列表，不影响其他设置
      })
    api
      .memberGroupRules(memberId)
      .then((r) => alive && setRules(r.rules || {}))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [memberId])

  // 群列表与邀请指引：Bot 运行时才有
  const loadChats = async () => {
    if (!feishuConnected || !running(getMember(memberId))) {
      setChats([])
      return
    }
    setChatError(null)
    try {
      const [c, i] = await Promise.allSettled([api.memberChats(memberId), api.memberInvite(memberId)])
      setChats(c.value?.chats || [])
      setInvite(i.value || null)
      if (c.status === 'rejected') setChatError(c.reason)
    } catch (err) {
      setChatError(err)
    }
  }
  useEffect(() => {
    loadChats()
  }, [isRunning])

  if (!m) return null
  if (!feishuConnected) {
    return html`<section class="card" data-testid="collaborate-connection">
      <div class="section">
        <h2>${t.connection.feishuOff}</h2>
        <p class="muted">${t.connection.feishuOffText}</p>
        <a class="btn btn-primary" href=${`#/m/${encodeURIComponent(memberId)}/account`}>${t.connection.connectFeishu}</a>
      </div>
    </section>`
  }
  const access = m.feishu?.access || { mode: 'owner', allowFrom: [] }
  const bots = m.feishu?.bots || { enabled: true, blockedAppIds: [], maxChain: 5 }
  const list = access.allowFrom || []
  const only = list.length <= 1
  const nameOf = (id) => names[id] || `${t.collab.unknownPerson} ${shortId(id)}`
  /** 当前不响应的 Bot：处理事件时现读，避免与刚保存的配置错开 */
  const blocked = () => m.feishu.bots?.blockedAppIds || []

  const savePeople = async (next) => {
    setBusy(true)
    try {
      await savePatch(memberId, { feishu: { access: { ...access, mode: 'custom', allowFrom: next } } }, t.collab.savedPeople, onChanged)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }
  /** 派活范围与 Bot 开关：都是热生效字段，改完下一次消息即按新规则判 */
  const saveFeishu = async (patch, okText = t.collab.savedAccess) => {
    setBusy(true)
    try {
      await savePatch(memberId, { feishu: patch }, okText, onChanged)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }

  const saveChain = async () => {
    const n = Math.max(1, Math.min(20, Number(chain) || 5))
    setChain(String(n))
    if (n === (bots.maxChain ?? 5)) return
    await saveFeishu({ bots: { enabled: bots.enabled !== false, blockedAppIds: blocked(), maxChain: n } }, t.collab.chainSaved)
  }

  /** 指定创建者：从群成员里单选一人。创建者为空时「仅创建者」没有任何人能派活 */
  const pickOwner = async () => {
    const picked = await showDialog({
      title: t.collab.ownerPickTitle,
      wide: true,
      content: html`<${PeoplePicker} memberId=${memberId} exclude=${[]} single />`,
    }).result
    if (!picked?.length) return
    setNames((prev) => ({ ...prev, [picked[0].openId]: picked[0].name }))
    await saveFeishu({ ownerOpenId: picked[0].openId })
  }
  const openPicker = async () => {
    const picked = await showDialog({
      title: t.collab.pickTitle,
      wide: true,
      content: html`<${PeoplePicker} memberId=${memberId} exclude=${access.allowFrom || []} />`,
    }).result
    if (!picked?.length) return
    const add = {}
    for (const p of picked) add[p.openId] = p.name
    setNames((prev) => ({ ...prev, ...add }))
    await savePeople([...(access.allowFrom || []), ...picked.map((p) => p.openId)])
  }

  /** 群规则对话框：这个 Bot 在这个群里多一段约束，保存后下一条消息就生效；清空 = 删除 */
  const editRules = async (chatId, name) => {
    const current = rules[chatId] || ''
    const saved = await showDialog({
      title: `${t.collab.rules} · ${name || chatId}`,
      wide: true,
      content: html`<${RulesDialog} memberId=${memberId} chatId=${chatId} name=${name || chatId} current=${current} />`,
    }).result
    if (saved) setRules((r) => ({ ...r, [chatId]: saved.text }))
  }

  /** 权限检测：同一个 flow 拉起一个对话框，边检测边显示缺什么 */
  const checkPermissions = async () => {
    try {
      const flow = await api.feishuPermissionCheck({ memberId })
      showDialog({ title: t.feishu.permTitle, wide: true, content: html`<${PermissionCheck} flow=${flow} onMissing=${(missing) => setGroupMsgMissing(missing.includes('im:message.group_msg'))} />` })
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const inviteBlock = () => {
    const iv = invite
    if (!iv) return html`<div class="muted">${t.collab.inviteNone}</div>`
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
          ? html`<div><a class="btn" href=${iv.deepLink} target="_blank" rel="noopener noreferrer">${t.collab.inviteOpen}</a></div>`
          : null}
      </div>
    </div>`
  }

  return html`<div class="stack">
    <section class="card">
      <div class="section" data-testid="chats-section">
        <div class="row">
          <div class="grow row" style="gap:8px"><h2>${t.collab.chats}</h2><${Hint} text=${t.collab.handoffHint} /></div>
          <button class="btn btn-sm" onClick=${checkPermissions} data-testid="check-group-msg">${t.collab.groupMsgOpen}</button>
          <button class="btn btn-sm btn-ghost" onClick=${loadChats}>${t.common.refresh}</button>
        </div>
        ${groupMsgMissing ? html`<div class="banner banner-warn" data-testid="group-msg-hint">${t.collab.needGroupMsg}</div>` : null}
        ${!isRunning
          ? html`<div class="banner banner-warn">
              <span class="grow">${t.collab.needRun}</span
              ><button class="btn btn-sm" onClick=${async () => setStatus(memberId, await api.startMember(memberId))}>${t.bot.startNow}</button>
            </div>`
          : chatError
            ? html`<${ErrorBlock} error=${chatError} onRetry=${loadChats} />`
            : chats == null
              ? html`<${StateBlock} kind="loading" />`
              : chats.length
                ? html`<div class="list" data-testid="chat-list">
                    ${chats.map(
                      (c) => html`<div class="list-item" key=${c.chatId}>
                        <${Avatar} name=${c.name} size=${36} />
                        <div class="grow">
                          <div class="row" style="gap:8px"><strong class="ellipsis">${c.name}</strong></div>
                          <div class="muted ellipsis">
                            ${t.collab.handoff}：${c.defaultHandoff
                              ? `${c.defaultHandoff.name}${c.defaultHandoff.local ? `（${t.collab.handoffLocal}）` : `（${t.collab.handoffRemote}）`}`
                              : t.collab.handoffNone}
                            ${rules[c.chatId] ? ` · ${t.collab.rules} ✓` : ''}
                          </div>
                        </div>
                        <a class="btn btn-sm btn-ghost" href=${chatAppLink(c.chatId, m.feishu.domain) || '#'} target="_blank" rel="noopener noreferrer">${t.common.open}</a>
                        <button class="btn btn-sm" onClick=${() => editRules(c.chatId, c.name)} data-testid=${`chat-rules-${c.chatId}`}>${t.collab.rules}</button>
                      </div>`,
                    )}
                  </div>`
                : html`<${StateBlock} kind="empty" title=${t.collab.chatsEmpty} text=${t.collab.chatsEmptyText} />`}
      </div>
      <div class="section">
        <h2>${t.collab.inviteTitle}</h2>
        ${isRunning ? inviteBlock() : html`<div class="muted">${t.collab.needRun}</div>`}
      </div>
    </section>

    <section class="card">
      <div class="section" data-testid="access-section">
        <div class="section-head"><h2>${t.collab.who}</h2><${Hint} text=${t.collab.whoHint} /></div>
        <div class="seg-modes stack-sm">
          ${['owner', 'custom', 'chat', 'all'].map(
            (k) => html`<label class="row" title=${t.collab.modeHints[k]} key=${k}
              ><input
                type="radio"
                name="access-mode"
                value=${k}
                data-testid=${`access-mode-${k}`}
                checked=${access.mode === k}
                disabled=${busy}
                onChange=${() => saveFeishu({ access: { ...access, mode: k } })}
              />
              ${t.collab.modes[k]}<span class="muted">${t.collab.modeHints[k]}</span></label
            >`,
          )}
        </div>
        ${access.mode === 'owner'
          ? html`<div class="stack-sm" style="margin-top:6px" data-testid="owner-block">
              ${m.feishu.ownerOpenId
                ? html`<div class="row">
                    <span class="muted">${t.collab.ownerLabel}</span>
                    <span class="person"
                      ><${Avatar} name=${nameOf(m.feishu.ownerOpenId)} size=${26} /><span data-testid="owner-name">${nameOf(m.feishu.ownerOpenId)}</span></span
                    >
                    <button class="btn btn-sm" onClick=${pickOwner} data-testid="owner-change" disabled=${!isRunning || busy}>${t.collab.ownerChange}</button>
                  </div>`
                : html`<div class="banner banner-warn" data-testid="owner-empty">
                    <span class="grow">${t.collab.ownerEmpty}</span
                    ><button class="btn btn-sm" onClick=${pickOwner} data-testid="owner-bind" disabled=${!isRunning || busy}>${t.collab.ownerBind}</button>
                  </div>`}
            </div>`
          : null}
        ${access.mode === 'custom'
          ? html`<div class="stack-sm">
              <div class="section-head">
                <h3 class="grow">${t.collab.customList}</h3>
                <button class="btn btn-sm" onClick=${openPicker} data-testid="people-add" disabled=${!isRunning}>${t.collab.addPeople}</button>
              </div>
              ${list.length ? null : html`<div class="banner banner-warn" data-testid="custom-empty"><span class="grow">${t.collab.customEmpty}</span></div>`}
              <div class="people" data-testid="people">
                ${list.map(
                  (id) => html`<span class="person" key=${id}
                    ><${Avatar} name=${nameOf(id)} size=${26} /><span>${nameOf(id)}</span>${id === m.feishu.ownerOpenId
                      ? html`<span class="tag">${t.collab.owner}</span>`
                      : null}<button
                      class="x"
                      onClick=${() => savePeople(list.filter((x) => x !== id))}
                      disabled=${only || busy}
                      title=${only ? t.collab.removeLast : t.common.remove}
                      aria-label=${`${t.common.remove} ${nameOf(id)}`}
                    >
                      ✕
                    </button></span
                  >`,
                )}
              </div>
            </div>`
          : null}
      </div>
    </section>

    <section class="card">
      <div class="section" data-testid="bots-section">
        <div class="section-head"><h2>${t.collab.bots}</h2><${Hint} text=${t.collab.botsHint} /></div>
        <label class="row"
          ><input
            type="checkbox"
            data-testid="bots-enabled"
            checked=${bots.enabled !== false}
            disabled=${busy}
            onChange=${(e) => saveFeishu({ bots: { enabled: e.target.checked, blockedAppIds: blocked(), maxChain: bots.maxChain ?? 5 } })}
          />
          ${t.collab.botsEnabled}<span class="muted">${t.collab.botsEnabledHint}</span></label
        >
        <div class="row" style="align-items:flex-start">
          <div class="grow row" style="gap:8px">
            <label for="chain-max">${t.collab.chain}</label>
            <${Hint} text=${t.collab.chainHint} />
          </div>
          <input
            id="chain-max"
            class="input"
            type="number"
            min="1"
            max="20"
            value=${chain}
            disabled=${busy}
            data-testid="chain-max"
            style="width:88px"
            onInput=${(e) => setChain(e.target.value)}
            onChange=${saveChain}
          />
        </div>
        <div class="stack-sm" data-testid="ext-bots">
          <div class="row"><strong class="grow">${t.collab.listTitle}</strong><span class="muted">${t.collab.listNote}</span></div>
          ${ext.length
            ? html`<div class="check-list">
                ${ext.map(
                  (b) => html`<label key=${b.appId}
                    ><span class="grow">${b.name || t.collab.unknownBot}${b.appId ? html`<span class="muted"> ${b.appId}</span>` : null}</span
                    ><input
                      type="checkbox"
                      checked=${(bots.blockedAppIds || []).includes(b.appId)}
                      disabled=${busy}
                      onChange=${(e) => {
                        const set = new Set(blocked())
                        if (e.target.checked) set.add(b.appId)
                        else set.delete(b.appId)
                        saveFeishu({ bots: { enabled: m.feishu.bots?.enabled !== false, blockedAppIds: [...set], maxChain: bots.maxChain ?? 5 } })
                      }}
                    />
                  </label>`,
                )}
              </div>`
            : html`<div class="muted">${t.collab.extEmpty}</div>`}
        </div>
      </div>
    </section>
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
      toast(t.collab.rulesSaved, 'ok')
      close({ text: text.trim() })
    } catch (err) {
      setBusy(false)
      toast(err.message, 'error')
    }
  }
  return html`<div class="stack">
    <div class="field">
      <div class="row" style="gap:6px">
        <label for="rules-text">${t.collab.rulesTitle}</label><${Hint} text=${t.collab.rulesHint.replace('{chat}', name || chatId)} />
      </div>
      <textarea
        id="rules-text"
        class="input"
        rows="6"
        maxlength="4000"
        data-testid="rules-text"
        placeholder=${t.collab.rulesPlaceholder}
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

/** 从群成员里挑人（对话框内容）；保存时把所选人员作为关闭值返回 */
export function PeoplePicker({ memberId, exclude = [], single = false }) {
  const close = useDialogClose()
  const [chats, setChats] = useState(null)
  const [chatId, setChatId] = useState('')
  const [people, setPeople] = useState(null)
  const [picked, setPicked] = useState([])
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const pickedRef = useRef(picked)
  pickedRef.current = picked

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
  if (!chats.length) return html`<${StateBlock} kind="empty" title=${t.collab.pickNoChats} />`

  return html`<div class="stack">
    <div class="field">
      <label for="pp-chat">${t.collab.pickChat}</label>
      <${Select}
        id="pp-chat"
        testId="pp-chat"
        value=${chatId}
        options=${chats.map((c) => ({ value: c.chatId, label: c.name }))}
        onChange=${pickChat}
      />
    </div>
    <div class="field">
      <span class="label">${t.collab.pickPeople}</span>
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
          : html`<div class="muted">${t.collab.pickEmpty}</div>`}
    </div>
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.cancel}</button>
      <button class="btn btn-primary" data-testid="pp-ok" disabled=${!picked.length} onClick=${() => close(picked)}>
        ${single ? t.common.confirm : t.common.add}
      </button>
    </div>
  </div>`
}

/** 权限检测结果：跟着 flow 走，检测完把缺的权限列出来 */
function PermissionCheck({ flow: initial, onMissing }) {
  const close = useDialogClose()
  const [flow, setFlow] = useState(initial)
  const [busy, setBusy] = useState(false)
  const watch = useRef(null)

  useEffect(() => {
    watch.current = watchFlow(initial, (next) => setFlow(next))
    return () => watch.current?.stop()
  }, [])

  useEffect(() => {
    const result = flow?.result || flow?.data
    if (result) onMissing?.([...(result.missingScopes || []), ...(result.missingEvents || [])])
  }, [flow?.updatedAt])

  const missing = [...(flow?.result?.missingScopes || flow?.data?.missingScopes || []), ...(flow?.result?.missingEvents || flow?.data?.missingEvents || [])]
  const recheck = async () => {
    setBusy(true)
    await watch.current?.recheck()
    setBusy(false)
  }
  return html`<div class="stack">
    ${flow.state === 'failed' ? html`<div class="banner banner-error">${flow.error?.message || t.feishu.failed}</div>` : null}
    ${flow.state !== 'failed' && !missing.length && ['done'].includes(flow.state)
      ? html`<div class="banner banner-ok" data-testid="perm-ok">${t.feishu.ready}</div>`
      : null}
    ${missing.length
      ? html`<div class="stack-sm">
          <div class="chips">${missing.map((x) => html`<span class="chip" key=${x}>${x}</span>`)}</div>
          <div class="muted">${t.feishu.permText}</div>
        </div>`
      : null}
    ${!missing.length && flow.state !== 'done' && flow.state !== 'failed' ? html`<div class="progress-line"><${Spinner} /><span>${t.feishu.verifying}</span></div>` : null}
    <div class="dlg-actions">
      <button class="btn" onClick=${() => close(undefined)}>${t.common.close}</button>
      <button class="btn btn-primary" onClick=${recheck} disabled=${busy} data-testid="perm-recheck">${t.feishu.permRecheck}</button>
    </div>
  </div>`
}
