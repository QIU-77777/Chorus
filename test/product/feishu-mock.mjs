/**
 * 离线 mock：飞书开放平台 HTTP（REST、扫码注册、长连接地址探测）与长连接工厂。
 * 长连接用假的 WSClient：测试把事件信封直接交给真实的 EventDispatcher，
 * 覆盖 hub 的解码、闸门与回调；SDK 自带的 WS 二进制协议不在这里重复测。
 */
import { createServer } from 'node:http'
import * as Lark from '@larksuiteoapi/node-sdk'

export async function startFeishuMock(over = {}) {
  const state = {
    // 凭证
    apps: { cli_a1: 'secret-a1', cli_b2: 'secret-b2', cli_c3: 'secret-c3' },
    bots: { cli_a1: { open_id: 'ou_bot_a', app_name: 'Alice Bot' }, cli_b2: { open_id: 'ou_bot_b', app_name: 'Bob Bot' }, cli_c3: null },
    // 租户已开通的权限（按应用）；null = 接口不可用
    scopes: { cli_a1: null, cli_b2: null, cli_c3: null },
    wsReady: { cli_a1: true, cli_b2: true, cli_c3: true },
    // 注册流程
    registration: { pendingPolls: 1, result: { client_id: 'cli_new', client_secret: 'secret-new', user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' } }, failWith: null, beginFails: false },
    chats: [{ chat_id: 'oc_1', name: '研发群', avatar: 'a1' }, { chat_id: 'oc_2', name: '运营群', avatar: '' }],
    members: { oc_1: [{ member_id: 'ou_u1', name: '张三' }, { member_id: 'ou_u2', name: '李四' }], oc_2: [] },
    // 飞书的用户桶不含机器人，机器人走 /members/bots
    chatBots: { oc_1: [{ bot_id: 'ou_bot_ops', bot_name: '值班助手' }], oc_2: [] },
    threadMessages: [],
    messageSenders: {},
    // 群 Pin 列表：chat_id -> [{message_id, create_time}]，按接口口径从新到旧
    pins: {},
    patchFailOnce: 0,
    failures: {},
    reactions: [],
    sentByUuid: {},
    ...over,
  }
  const log = []
  let msgSeq = 0
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url, 'http://x')
    const auth = req.headers.authorization || ''
    let body = null
    try {
      body = raw ? (req.headers['content-type']?.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : null
    } catch {
      body = null
    }
    const rec = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth }
    log.push(rec)
    state.onRequest?.(rec)
    if (state.beforeResponse) await state.beforeResponse(rec)
    const send = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    const appOfToken = () => auth.replace('Bearer ', '').replace('t-', '')

    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      const { app_id: id, app_secret: sec } = body || {}
      if (state.apps[id] && state.apps[id] === sec) return send({ code: 0, msg: 'ok', tenant_access_token: `t-${id}`, expire: 7200 })
      return send({ code: 10014, msg: 'app secret invalid' })
    }
    if (url.pathname === '/open-apis/auth/v3/app_access_token/internal') return send({ code: 0, app_access_token: 'a-x', expire: 7200 })
    if (url.pathname === '/open-apis/bot/v3/info') {
      const bot = state.bots[appOfToken()]
      return bot ? send({ code: 0, msg: 'ok', bot }) : send({ code: 0, msg: 'ok', bot: {} })
    }
    if (url.pathname === '/open-apis/application/v6/scopes') {
      const list = state.scopes[appOfToken()]
      if (!list) return send({ code: 99991672, msg: 'no permission' })
      return send({ code: 0, data: { scopes: list.map((s) => ({ scope_name: s, scope_type: 'tenant', grant_status: 1 })) } })
    }
    if (url.pathname === '/callback/ws/endpoint') {
      return send(state.wsReady[body?.AppID] ? { code: 0, data: { URL: 'wss://mock' } } : { code: 1000040345, msg: 'not long connection' })
    }
    if (url.pathname === '/oauth/v1/app/registration') {
      if (body?.action === 'begin') {
        if (state.registration.beginFails) return send({ error: 'server_error' }, 500)
        return send({ device_code: 'dc-1', user_code: 'ABCD-1234', verification_uri: 'https://open.feishu.cn/page/launcher', verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=ABCD-1234', expires_in: 3600, interval: 0.01 })
      }
      if (body?.action === 'poll') {
        if (state.registration.failWith) return send({ error: state.registration.failWith }, 400)
        if (state.registration.pendingPolls > 0) {
          state.registration.pendingPolls--
          return send({ error: 'authorization_pending' }, 400)
        }
        return send(state.registration.result)
      }
    }
    // IM：仅网络协议使用替身，交付与状态规则由真实业务类执行。
    const op = url.pathname.endsWith('/reactions') ? (req.method === 'POST' ? 'reactionAdd' : 'reactionList')
      : /\/reactions\//.test(url.pathname) ? 'reactionDelete'
      : /\/reply$/.test(url.pathname) ? 'reply'
      : url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST' ? 'send' : null
    const failure = state.failures[op]?.shift()
    if (failure) {
      if (failure.delay) await new Promise((r) => setTimeout(r, failure.delay))
      return send(failure.response || { code: 99991672, msg: 'no permission' }, failure.status || 200)
    }
    const sent = () => {
      const key = body?.uuid && `${appOfToken()}:${body.uuid}`
      const message_id = (key && state.sentByUuid[key]) || `om_${++msgSeq}`
      if (key) state.sentByUuid[key] = message_id
      return send({ code: 0, data: { message_id } })
    }
    if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') return sent()
    let m
    if ((m = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions(?:\/([^/]+))?$/.exec(url.pathname))) {
      const owner = appOfToken()
      if (req.method === 'POST') {
        let reaction = state.reactions.find((x) => x.message_id === m[1] && x.operator.operator_id === owner && x.reaction_type.emoji_type === body.reaction_type.emoji_type)
        if (!reaction) {
          reaction = { message_id: m[1], reaction_id: `r_${++msgSeq}`, operator: { operator_id: owner, operator_type: 'app' }, reaction_type: body.reaction_type }
          state.reactions.push(reaction)
        }
        return send({ code: 0, data: reaction })
      }
      if (req.method === 'DELETE') {
        state.reactions = state.reactions.filter((x) => !(x.reaction_id === m[2] && x.operator.operator_id === owner))
        return send({ code: 0, data: { reaction_id: m[2] } })
      }
      if (Number(url.searchParams.get('page_size') || 20) > 50) {
        return send({ code: 99992402, msg: 'field validation failed: page_size must not exceed 50' })
      }
      return send({ code: 0, data: { items: state.reactions.filter((x) => x.message_id === m[1] && (!url.searchParams.get('reaction_type') || x.reaction_type.emoji_type === url.searchParams.get('reaction_type'))), has_more: false } })
    }
    if ((m = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname))) return sent()
    if ((m = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname))) {
      if (req.method === 'PATCH') {
        if (state.patchFailOnce > 0) {
          state.patchFailOnce--
          return send({ code: 230020, msg: 'rate limit' }, 400)
        }
        return send({ code: 0, msg: 'ok' })
      }
      if (req.method === 'GET') {
        const s = state.messageSenders[m[1]]
        return s ? send({ code: 0, data: { items: [{ message_id: m[1], sender: s }] } }) : send({ code: 230002, msg: 'not found' })
      }
    }
    if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'GET') {
      return send({ code: 0, data: { items: state.threadMessages, has_more: false } })
    }
    if (url.pathname === '/open-apis/im/v1/pins' && req.method === 'GET') {
      const failure = state.failures.pins?.shift()
      if (failure) return send(failure.response || { code: 99991672, msg: 'no permission' }, failure.status || 200)
      if (Number(url.searchParams.get('page_size') || 20) > 50) {
        return send({ code: 99992402, msg: 'field validation failed: page_size must not exceed 50' })
      }
      return send({ code: 0, data: { items: state.pins[url.searchParams.get('chat_id')] || [], has_more: false } })
    }
    if (url.pathname === '/open-apis/im/v1/chats') return send({ code: 0, data: { items: state.chats, has_more: false } })
    if ((m = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members\/bots$/.exec(url.pathname))) {
      const bots = state.chatBots[m[1]]
      return bots ? send({ code: 0, data: { items: bots, has_more: false } }) : send({ code: 230002, msg: 'bot not in chat' }, 400)
    }
    if ((m = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(url.pathname))) {
      const list = state.members[m[1]]
      return list ? send({ code: 0, data: { items: list, has_more: false } }) : send({ code: 230002, msg: 'bot not in chat' }, 400)
    }
    if ((m = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(url.pathname))) {
      const c = state.chats.find((x) => x.chat_id === m[1])
      return c ? send({ code: 0, data: { name: c.name } }) : send({ code: 230002 }, 400)
    }
    send({ code: 404, msg: `mock: ${req.method} ${url.pathname}` }, 404)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    state,
    log,
    base,
    calls: (method, path) => log.filter((x) => x.method === method && x.path === path),
    deps: {
      openBase: () => base,
      accountsBase: () => base,
      fetch: globalThis.fetch,
      clientFactory: ({ appId, appSecret }) => new Lark.Client({ appId, appSecret, domain: base, loggerLevel: Lark.LoggerLevel.fatal }),
    },
    close: () => new Promise((r) => server.close(r)),
  }
}

/** 假长连接：start 后保存 dispatcher，测试用 emit 注入事件信封 */
export function fakeWs() {
  const sessions = []
  const factory = (opts) => {
    const s = {
      opts,
      closed: false,
      dispatcher: null,
      failStart: factory.failStart,
      async start({ eventDispatcher }) {
        if (this.failStart) throw new Error('mock ws start failed')
        this.dispatcher = eventDispatcher
        opts.onReady?.()
      },
      close() {
        this.closed = true
      },
    }
    sessions.push(s)
    return s
  }
  factory.sessions = sessions
  factory.last = () => sessions[sessions.length - 1]
  /** 注入一条 im.message.receive_v1 */
  factory.emitMessage = async (ev, s = factory.last()) => {
    await s.dispatcher.invoke({ schema: '2.0', header: { event_id: `e${Math.random()}`, event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 't', app_id: 'x', tenant_key: 'tk' }, event: ev })
  }
  factory.emitCard = async (ev, s = factory.last()) =>
    s.dispatcher.invoke({ schema: '2.0', header: { event_id: `e${Math.random()}`, event_type: 'card.action.trigger', create_time: String(Date.now()), token: 't', app_id: 'x', tenant_key: 'tk' }, event: ev })
  return factory
}

/** 构造一条群消息事件 */
export function groupMsg({ id, from = 'ou_u1', senderType = 'user', text, mentions = [], chat = 'oc_1', root = null, thread = null, type = 'text' }) {
  const keyed = mentions.map((m, i) => ({ key: `@_user_${i + 1}`, id: { open_id: m.openId }, name: m.name }))
  const content = type === 'text' ? JSON.stringify({ text: keyed.map((k) => k.key).join(' ') + (keyed.length ? ' ' : '') + text }) : JSON.stringify({})
  return {
    sender: { sender_id: { open_id: from }, sender_type: senderType },
    message: { message_id: id, chat_id: chat, chat_type: 'group', message_type: type, content, mentions: keyed, create_time: String(Date.now()), ...(root ? { root_id: root } : {}), ...(thread ? { thread_id: thread } : {}) },
  }
}
export function privateMsg({ id, from = 'ou_u1', text, chat = 'oc_p1' }) {
  return {
    sender: { sender_id: { open_id: from }, sender_type: 'user' },
    message: { message_id: id, chat_id: chat, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }), mentions: [], create_time: String(Date.now()) },
  }
}
