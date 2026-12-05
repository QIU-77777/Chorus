/** 权限策略三态：放行 / 确认 / 拒绝。契约 §3.4、§15（permissions-kinds.test.mjs 的验收项） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { AcpBackend } from '../../src/agent/backend.js'
import { SessionIndex } from '../../src/agent/sessions.js'
import { normalizePermissions } from '../../src/daemon/profiles.js'
import { TOOL_KINDS } from '../../src/daemon/member-schema.js'
import { startTestDaemon, tempHome } from './helpers.mjs'

function backendWith(kinds) {
  const t = tempHome()
  const answers = []
  const asked = []
  const driver = { events: new EventEmitter(), answerPermission: (id, option) => { answers.push([id, option]); return true }, cancel: async () => true }
  let current = { kinds }
  const backend = new AcpBackend({ driver, sessions: new SessionIndex(join(t.dir, 's')), defaultDirectory: '/tmp', registryId: 'x', label: 'X', getPermissions: () => current })
  const off = backend.subscribe((ev) => { if (ev.type === 'session.permission.asked') asked.push(ev.data.request.id) }, () => {})
  const request = (id, kind, options) => driver.events.emit('event', { type: 'permission_request', sessionId: 's', data: { id, kind, options } })
  return { answers, asked, request, set: (k) => { current = { kinds: k } }, close: () => { off(); t.cleanup() }, backend }
}

const ALL = [
  { optionId: 'once', kind: 'allow_once' },
  { optionId: 'always', kind: 'allow_always' },
  { optionId: 'no', kind: 'reject_once' },
  { optionId: 'never', kind: 'reject_always' },
]

test('三态生效：allow 自动允许一次，ask 发卡片，deny 走 ACP 的拒绝选项', () => {
  const b = backendWith({ edit: 'ask', delete: 'deny' })
  try {
    b.request('r1', 'read', ALL)
    b.request('e1', 'edit', ALL)
    b.request('d1', 'delete', ALL)
    assert.deepEqual(b.answers, [['r1', 'once'], ['d1', 'no']], '未出现的类别按放行；拒绝选 reject_once')
    assert.deepEqual(b.asked, ['e1'])
  } finally { b.close() }
})

test('例行任务全部放行与全部先问只作用于当前会话', () => {
  const b = backendWith({ execute: 'deny' })
  try {
    b.backend.routineApprovals.set('s', 'allow-all')
    b.request('a1', 'execute', ALL)
    assert.deepEqual(b.answers, [['a1', 'once']])
    b.backend.routineApprovals.set('s', 'ask-all')
    b.request('a2', 'read', ALL)
    assert.deepEqual(b.asked, ['a2'])
    b.backend.routineApprovals.delete('s')
    b.request('a3', 'read', ALL)
    assert.deepEqual(b.answers.at(-1), ['a3', 'once'])
  } finally { b.close() }
})

test('deny：没有 reject_once 时用 reject_always；连拒绝选项都没有就按取消回答', () => {
  const b = backendWith({ execute: 'deny' })
  try {
    b.request('x1', 'execute', [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'never', kind: 'reject_always' }])
    b.request('x2', 'execute', [{ optionId: 'once', kind: 'allow_once' }])
    assert.deepEqual(b.answers, [['x1', 'never'], ['x2', null]])
    assert.deepEqual(b.asked, [])
  } finally { b.close() }
})

test('allow 但智能体只给 allow_always：不替用户做永久授权，仍然发卡片；认不出的类别按 other', () => {
  const b = backendWith({ other: 'deny' })
  try {
    b.request('a1', 'read', [{ optionId: 'always', kind: 'allow_always' }])
    b.request('o1', 'custom_operation', ALL)
    b.request('o2', undefined, ALL)
    assert.deepEqual(b.asked, ['a1'])
    assert.deepEqual(b.answers, [['o1', 'no'], ['o2', 'no']])
    // 热生效：策略改了，下一次申请就按新的来
    b.set({})
    b.request('o3', 'custom_operation', ALL)
    assert.deepEqual(b.answers.at(-1), ['o3', 'once'])
  } finally { b.close() }
})

test('读盘换算：askKinds → ask，autoAllowKinds 与 mode:ask 的旧语义保留；接口里旧字段一律拒绝', () => {
  assert.deepEqual(normalizePermissions({ askKinds: ['edit', 'execute'] }, { legacy: true }), { kinds: { edit: 'ask', execute: 'ask' } })
  const auto = normalizePermissions({ autoAllowKinds: ['read', 'search'] }, { legacy: true }).kinds
  assert.deepEqual(Object.keys(auto), TOOL_KINDS.filter((k) => !['read', 'search', 'other'].includes(k)))
  assert.ok(Object.values(auto).every((v) => v === 'ask'))
  assert.equal(Object.keys(normalizePermissions({ mode: 'ask' }, { legacy: true }).kinds).length, TOOL_KINDS.length)
  assert.deepEqual(normalizePermissions({}, { legacy: true }), { kinds: {} })
  for (const pm of [{ askKinds: [] }, { autoAllowKinds: [] }, { mode: 'ask' }]) {
    assert.throws(() => normalizePermissions(pm), (e) => e.code === 'invalid_member' && e.extra.field === 'permissions.kinds', JSON.stringify(pm))
  }
  assert.throws(() => normalizePermissions({ kinds: { read: 'maybe' } }), (e) => e.extra.field === 'permissions.kinds.read')
  assert.throws(() => normalizePermissions({ kinds: { yolo: 'allow' } }), (e) => e.extra.field === 'permissions.kinds.yolo')
})

test('接口：PATCH 里的 agent / permissions 返回 field_moved；PUT /profile 里的 askKinds 返回 invalid_member', async () => {
  const h = await startTestDaemon()
  try {
    const cwd = h.mkdir('work')
    const staged = await h.api('POST', '/api/secrets/stage', { key: 'feishu.appSecret', value: 's' })
    const c = await h.api('POST', '/api/members', {
      id: 'alice', name: 'Alice', start: false,
      environment: { name: 'Work', dirs: [{ path: cwd }] },
      profile: { agent: { registryId: 'claude-acp' }, permissions: { kinds: { execute: 'ask', delete: 'deny' } }, mcpServers: [] },
      feishu: { appId: 'cli_a', appSecretRef: staged.json.ref },
    })
    assert.equal(c.status, 201, c.text)
    for (const field of ['permissions', 'agent']) {
      const r = await h.api('PATCH', '/api/members/alice', { [field]: {} })
      assert.equal(r.status, 400)
      assert.deepEqual([r.json.error, r.json.field], ['field_moved', field])
      assert.match(r.json.message, /PUT \/api\/members\/:id\/profile/)
    }
    const legacy = await h.api('PUT', '/api/members/alice/profile', { profile: { agent: { registryId: 'claude-acp' }, permissions: { askKinds: ['edit'] }, mcpServers: [] } })
    assert.equal(legacy.status, 400)
    assert.deepEqual([legacy.json.error, legacy.json.field], ['invalid_member', 'permissions.kinds'])
    const p = await h.api('GET', '/api/members/alice/profile')
    assert.deepEqual(p.json.profile.permissions, { kinds: { delete: 'deny', execute: 'ask' } }, '按 ToolKind 固定顺序')
    const bad = await h.api('POST', '/api/members', {
      id: 'bob', name: 'Bob', start: false, environmentId: c.json.environmentId,
      profile: { agent: { registryId: 'claude-acp' }, permissions: { kinds: { execute: 'sometimes' } } },
      feishu: { appId: 'cli_b', appSecretRef: 'secret://bob/feishu.appSecret' },
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.field, 'permissions.kinds.execute')
    assert.equal((await h.api('GET', '/api/members/bob')).status, 404, '校验失败不留下成员')
  } finally { await h.close() }
})
