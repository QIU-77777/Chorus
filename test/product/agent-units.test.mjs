import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEventTranslator } from '../../src/agent/events.js'
import { RunState } from '../../src/render.js'
import { SessionIndex } from '../../src/agent/sessions.js'
import { listSessions, listMessages } from '../../src/agent/sessions-view.js'
import { createLayout } from '../../src/layout.js'
import { Store } from '../../src/store.js'
import { AcpBackend } from '../../src/agent/backend.js'
import { EventEmitter } from 'node:events'
import { tempHome } from './helpers.mjs'

/** 把驱动事件序列翻译后喂给 RunState，返回最终运行态 */
function run(events) {
  const tr = createEventTranslator()
  const st = new RunState('s1')
  for (const e of events) for (const b of tr({ sessionId: 's1', ...e })) st.apply(b)
  return st
}

test('事件翻译：文本分段、思考、工具、用量、终态进入 RunState', () => {
  const st = run([
    { type: 'turn_started', data: {} },
    { type: 'text', data: { delta: '第一段', messageId: 'a' } },
    { type: 'tool_call', data: { id: 't', title: '读取 a.txt', kind: 'read', status: 'in_progress', input: { path: 'a.txt' } } },
    { type: 'tool_update', data: { id: 't', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '内容' } }] } },
    { type: 'text', data: { delta: '第二段', messageId: 'b' } },
    { type: 'thought', data: { delta: '想一想' } },
    { type: 'usage', data: { tokens: { input: 7, output: 3 }, cost: { amount: 0.5, currency: 'USD' } } },
    { type: 'done', data: { stopReason: 'end_turn' } },
  ])
  assert.equal(st.status, 'done')
  assert.equal(st.text, '第一段\n\n第二段')
  assert.equal(st.reasoning, '想一想')
  assert.equal(st.tools[0].status, 'ok')
  assert.equal(st.tools[0].output, '内容')
  assert.match(st.toolSummary(), /读取文件.*a\.txt/)
  assert.deepEqual([st.tokens.input, st.tokens.output, st.cost], [7, 3, 0.5])
})

test('事件翻译：终态映射（取消 / 拒绝 / 截断 / 错误）与工具失败', () => {
  assert.equal(run([{ type: 'done', data: { stopReason: 'cancelled' } }]).status, 'aborted')
  const refusal = run([{ type: 'done', data: { stopReason: 'refusal' } }])
  assert.equal(refusal.status, 'failed')
  const truncated = run([{ type: 'text', data: { delta: '半截' } }, { type: 'done', data: { stopReason: 'max_tokens' } }])
  assert.equal(truncated.status, 'done')
  assert.match(truncated.text, /不完整/)
  const failed = run([{ type: 'error', data: { message: '炸了' } }])
  assert.deepEqual([failed.status, failed.error.message], ['failed', '炸了'])
  const tool = run([{ type: 'tool_call', data: { id: 'x', title: 'curl', kind: 'fetch', status: 'in_progress' } }, { type: 'tool_update', data: { id: 'x', status: 'failed' } }])
  assert.equal(tool.tools[0].status, 'error')
  // 没有 tool_call 就收到 tool_update：补登记，不丢
  assert.equal(run([{ type: 'tool_update', data: { id: 'z', title: '孤儿', kind: 'edit', status: 'completed' } }]).tools[0].status, 'ok')
})

test('事件翻译：权限请求带上选项种类，卡片据此隐藏不存在的按钮', () => {
  const tr = createEventTranslator()
  const [ev] = tr({ type: 'permission_request', sessionId: 's', data: { id: 'p1', title: '写文件', locations: [{ path: '/a' }], options: [{ kind: 'allow_once' }, { kind: 'reject_once' }] } })
  assert.equal(ev.type, 'session.permission.asked')
  assert.deepEqual(ev.data.request.kinds, ['allow_once', 'reject_once'])
  assert.deepEqual(ev.data.request.resources, ['/a'])
})

test('会话索引：创建、追加消息、重新加载、删除', () => {
  const t = tempHome()
  try {
    const dir = join(t.dir, 'sessions')
    const idx = new SessionIndex(dir)
    const s = idx.create({ title: '标题', directory: '/tmp', model: 'p/m' })
    assert.deepEqual(s.model, { providerID: 'p', id: 'm' })
    idx.appendMessage(s.id, { role: 'user', text: '问', senderName: '张三' })
    idx.appendMessage(s.id, { role: 'assistant', text: '答', toolSummary: '读文件' })
    assert.equal(idx.appendMessage(s.id, { role: 'user', text: '' }), null, '空消息不记')
    const again = new SessionIndex(dir)
    assert.equal(again.get(s.id).messageCount, 2)
    assert.deepEqual(again.messages(s.id).map((m) => [m.role, m.text, m.senderName, m.toolSummary]), [['user', '问', '张三', null], ['assistant', '答', null, '读文件']])
    assert.equal(again.remove(s.id), true)
    assert.deepEqual(again.messages(s.id), [])
    writeFileSync(join(dir, 'index.json'), '{坏了')
    assert.deepEqual(new SessionIndex(dir).list(), [], '索引损坏时从空开始')
  } finally { t.cleanup() }
})

test('会话视图：成员停止时从磁盘读绑定，话题与私聊分别呈现', () => {
  const t = tempHome()
  try {
    const layout = createLayout(join(t.dir, 'home'))
    const id = 'bob'
    mkdirSync(layout.memberDir(id), { recursive: true })
    const idx = new SessionIndex(layout.memberSessionsDir(id))
    const s = idx.create({ title: '现役会话', directory: '/tmp' })
    idx.appendMessage(s.id, { role: 'user', text: '你好' })
    idx.appendMessage(s.id, { role: 'assistant', text: '收到', events: [{ at: new Date().toISOString(), type: 'text', text: '收到' }] })
    const p2p = idx.create({ title: '私聊会话', directory: '/tmp' })
    const store = new Store(layout.memberStateJson(id))
    store.set('root:om_1', { sessionId: s.id, chatId: 'oc_g', replyTo: 'om_1', chatName: '开发群' })
    store.set('oc_p2p', { sessionId: p2p.id, chatId: 'oc_p2p' })
    store.flush()
    const out = listSessions({ layout, live: null }, id)
    assert.equal(out.sessions.length, 2)
    const cur = out.sessions.find((x) => x.key === 'root:om_1')
    assert.deepEqual([cur.kind, cur.threadId, cur.chatName, cur.messageCount], ['thread', 'om_1', '开发群', 2])
    const chat = out.sessions.find((x) => x.key === 'oc_p2p')
    assert.deepEqual([chat.kind, chat.threadId, chat.title, chat.messageCount], ['chat', null, '私聊会话', 0])
    assert.equal(out.nextCursor, null)
    assert.equal(listSessions({ layout, live: null }, id, { limit: 1 }).nextCursor, '1')
    assert.equal(listMessages({ layout, live: null }, id, 'root:om_1').messages[0].text, '你好')
    // 会话详情要事件时间线；admin 对话不要
    assert.ok(listMessages({ layout, live: null }, id, 'root:om_1').messages.every((x) => !('events' in x)))
    assert.equal(listMessages({ layout, live: null }, id, 'root:om_1', { withEvents: true }).messages[1].events.length, 1)
    assert.equal(listMessages({ layout, live: null }, id, 'root:zzz'), null)
    store.watcher?.close()
  } finally { t.cleanup() }
})

test('AcpBackend：权限决定映射到 ACP 选项；拒绝但无拒绝选项时按取消处理', async () => {
  const answers = []
  const driver = { events: new EventEmitter(), answerPermission: (id, opt) => { answers.push([id, opt]); return true }, cancel: async () => true }
  const t = tempHome()
  try {
    // execute 要确认：不自动应答，这类申请都变成卡片
    const b = new AcpBackend({ driver, sessions: new SessionIndex(join(t.dir, 's')), defaultDirectory: '/tmp', registryId: 'x', label: 'X', getPermissions: () => ({ kinds: { execute: 'ask' } }) })
    const ask = (id, kinds) => driver.events.emit('event', { type: 'permission_request', sessionId: 's', data: { id, kind: 'execute', options: kinds.map((k) => ({ optionId: `o-${k}`, kind: k })) } })
    b.subscribe(() => {}, () => {})
    ask('p1', ['allow_once', 'allow_always', 'reject_once'])
    await b.replyPermission('s', 'p1', 'always')
    ask('p2', ['allow_once'])
    await b.replyPermission('s', 'p2', 'always')
    ask('p3', ['allow_once'])
    await b.replyPermission('s', 'p3', 'reject')
    assert.deepEqual(answers, [['p1', 'o-allow_always'], ['p2', 'o-allow_once'], ['p3', null]])
  } finally { t.cleanup() }
})

test('AcpBackend：other 确认覆盖缺失与扩展类别，其余类别仍自动允许一次', async () => {
  const t = tempHome()
  const answers = [], asked = []
  const driver = { events: new EventEmitter(), answerPermission: (id, option) => { answers.push([id, option]); return true } }
  let permissions = { kinds: { other: 'ask' } }
  const backend = new AcpBackend({ driver, sessions: new SessionIndex(join(t.dir, 's')), defaultDirectory: '/tmp', registryId: 'x', label: 'X', getPermissions: () => permissions })
  const unsubscribe = backend.subscribe((event) => { if (event.type === 'session.permission.asked') asked.push(event.data.request.id) }, () => {})
  const request = (id, kind) => driver.events.emit('event', { type: 'permission_request', sessionId: 's', data: { id, kind, options: [{ kind: 'allow_once', optionId: 'once' }] } })
  try {
    request('custom', 'custom_operation')
    request('missing', undefined)
    request('read', 'read')
    assert.deepEqual(asked, ['custom', 'missing'])
    assert.deepEqual(answers, [['read', 'once']])
    permissions = { kinds: {} }
    request('default', 'custom_operation')
    assert.deepEqual(answers, [['read', 'once'], ['default', 'once']])
  } finally { unsubscribe(); t.cleanup() }
})
