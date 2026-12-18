/**
 * 模拟层头像校验：与 src/daemon/member-schema.js 的 normalizeAvatar 保持一致。
 * 旧预设 { preset, background }、品牌头像 { preset: 'brand', brand }、null 都能保存并原样读回。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

test('模拟层：Bot 头像校验与保存', async () => {
  globalThis.window ??= {}
  const { createMock } = await import('../../admin/public/mock/mock-server.js')
  const mock = createMock({ scenario: '1', params: new URLSearchParams('latency=0') })

  // 品牌头像：PATCH 保存并立即反映在返回的成员视图里（左侧列表/头部据此重绘）
  const brand = await mock.request('PATCH', '/api/members/atlas', { avatar: { preset: 'brand', brand: 'codex-acp' } })
  assert.equal(brand.status, 200)
  assert.deepEqual(brand.json.avatar, { preset: 'brand', brand: 'codex-acp' })
  assert.equal(brand.json.restartRequired, false)

  // 内置预设保持旧结构；多余字段被规范化掉
  const preset = await mock.request('PATCH', '/api/members/atlas', { avatar: { preset: 'cat-blue', background: '#DCEBFF', brand: 'codex-acp' } })
  assert.equal(preset.status, 200)
  assert.deepEqual(preset.json.avatar, { preset: 'cat-blue', background: '#DCEBFF' })

  // null 仍表示跟随当前本地智能体
  const cleared = await mock.request('PATCH', '/api/members/atlas', { avatar: null })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.avatar, null)

  // 非法值拒绝，不污染已存数据
  for (const [avatar, field] of [
    [{ preset: 'brand' }, 'avatar.brand'],
    [{ preset: 'brand', brand: 'Bad' }, 'avatar.brand'],
    [{ preset: 'Bad', background: '#DCEBFF' }, 'avatar'],
    [{ preset: 'cat', background: 'DCEBFF' }, 'avatar'],
  ]) {
    const bad = await mock.request('PATCH', '/api/members/atlas', { avatar })
    assert.equal(bad.status, 400, JSON.stringify(avatar))
    assert.equal(bad.json.error, 'invalid_member')
    assert.equal(bad.json.field, field, JSON.stringify(avatar))
  }
  const unchanged = await mock.request('GET', '/api/members/atlas')
  assert.equal(unchanged.json.avatar, null)

  // 创建时也接受品牌头像
  const created = await mock.request('POST', '/api/members', {
    name: 'Branded',
    start: false,
    environment: { name: 'Work', dirs: [{ path: '/tmp/work', primary: true }] },
    profile: { agent: { registryId: 'claude-acp' } },
    avatar: { preset: 'brand', brand: 'claude-acp' },
  })
  assert.equal(created.status, 201)
  assert.deepEqual(created.json.avatar, { preset: 'brand', brand: 'claude-acp' })
})
