import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveMentionText } from '../../src/mention-resolution.js'
import { PeerBook } from '../../src/feishu-hub/peers.js'

const at = (id, name = '同伴') => `<at user_id="${id}"></at>`

test('纯文本 mention：支持多个同伴，按空白 token 精确匹配', () => {
  const warnings = []
  const text = resolveMentionText('@新 Bot 2 请检查 @Lil_O 的 PR', [
    { name: '新', openId: 'ou_new' },
    { name: '新 Bot', openId: 'ou_new_bot' },
    { name: '新 Bot 2', openId: 'ou_new_bot_2' },
    { name: 'Lil_O', openId: 'ou_lil' },
  ], (warning) => warnings.push(warning))
  assert.equal(text, `${at('ou_new')} Bot 2 请检查 ${at('ou_lil')} 的 PR`)
  assert.deepEqual(warnings, [])
})

test('纯文本 mention：路径与标点属于整个 token，不做前缀匹配', () => {
  const warnings = []
  const text = resolveMentionText('@docs/guide.md @Docs @Bob, @Bob', [
    { name: 'Docs', openId: 'ou_docs' },
    { name: 'Bob', openId: 'ou_bob' },
  ], (warning) => warnings.push(warning))
  assert.equal(text, `@docs/guide.md ${at('ou_docs')} @Bob, ${at('ou_bob')}`)
  assert.deepEqual(warnings, [
    { name: 'docs/guide.md', reason: 'unknown_mention' },
    { name: 'Bob,', reason: 'unknown_mention' },
  ])
})

test('纯文本 mention：邮箱、网址、连续 @ 与紧邻单词的 @ 不解析', () => {
  const warnings = []
  const text = resolveMentionText('603976986@qq.com https://example.com/@Known @@Known word@Known 中文@Known', [
    { name: 'Known', openId: 'ou_known' },
  ], (warning) => warnings.push(warning))
  assert.equal(text, `603976986@qq.com https://example.com/@Known @@Known word@Known 中文@Known`)
  assert.deepEqual(warnings, [])
})

test('纯文本 mention：名称后必须是空白或结尾，大小写敏感', () => {
  const warnings = []
  const text = resolveMentionText('@Bob,@bob @Bobby @Bob', [
    { name: 'Bob', openId: 'ou_bob' },
  ], (warning) => warnings.push(warning))
  assert.equal(text, `@Bob,@bob @Bobby ${at('ou_bob')}`)
  assert.deepEqual(warnings.map((x) => x.name), ['Bob,@bob', 'Bobby'])
})

test('纯文本 mention：未知或歧义保留原文，可解析项继续转换', () => {
  const warnings = []
  const text = resolveMentionText('@Known 好 @Unknown 保留 @Same 歧义', [
    { name: 'Known', openId: 'ou_known' },
    { name: 'Same', openId: 'ou_same_1' },
    { name: 'Same', openId: 'ou_same_2' },
  ], (warning) => warnings.push(warning))
  assert.equal(text, `${at('ou_known')} 好 @Unknown 保留 @Same 歧义`)
  assert.deepEqual(warnings, [
    { name: 'Unknown', reason: 'unknown_mention' },
    { name: 'Same', reason: 'ambiguous_mention' },
  ])
})

test('纯文本 mention：已有 at 标签保持原样且不解析标签内部', () => {
  const existing = '<at user_id="ou_old">@Known</at>'
  const text = resolveMentionText(`${existing} @Known`, [{ name: 'Known', openId: 'ou_new' }], () => {
    assert.fail('不应产生告警')
  })
  assert.equal(text, `${existing} ${at('ou_new')}`)
})

test('纯文本 mention：代码、Markdown 链接、图片与自动链接区域全部排除', () => {
  const source = [
    '`@Known` 和 ``@Known ` @Known``',
    '```js',
    '@Known',
    '```',
    '~~~',
    '@Known',
    '~~~',
    '[@Known](https://example.com/@Known "@Known") ![Known](image.png)',
    '<https://example.com/@Known> <mailto:user@example.com>',
    '@Known',
  ].join('\n')
  const warnings = []
  const text = resolveMentionText(source, [{ name: 'Known', openId: 'ou_known' }], (warning) => warnings.push(warning))
  assert.equal(text, source.replace(/@Known$/, at('ou_known')))
  assert.deepEqual(warnings, [])
})

test('纯文本 mention：邮箱地址不解析、不告警', () => {
  const warnings = []
  const text = resolveMentionText('联系 user@example.com，@Known 请检查', [{ name: 'Known', openId: 'ou_known' }], (warning) => warnings.push(warning))
  assert.equal(text, `联系 user@example.com，${at('ou_known')} 请检查`)
  assert.deepEqual(warnings, [])
})

test('PeerBook：chatId 去重持久化，旧记录兼容且可按群查询', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-peers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'peers.json')
  const book = new PeerBook({ file })
  book.learn('ou_bob', 'bob', 'Bob Bot', 'oc_1')
  book.learn('ou_bob', 'bob', 'Bob Bot', 'oc_1')
  book.learn('ou_bob', 'bob', 'Bob Bot', 'oc_2')
  assert.deepEqual(book.get('ou_bob').chatIds, ['oc_1', 'oc_2'])
  assert.deepEqual(book.idsInChat('oc_1'), ['ou_bob'])

  const disk = JSON.parse(readFileSync(file, 'utf8'))
  disk.peers.ou_legacy = { memberId: 'legacy', name: 'Legacy' }
  writeFileSync(file, JSON.stringify(disk))
  const reloaded = new PeerBook({ file })
  assert.equal(reloaded.get('ou_legacy').memberId, 'legacy')
  assert.deepEqual(reloaded.idsInChat('oc_1'), ['ou_bob'])
  assert.equal(reloaded.idOf('bob'), 'ou_bob')
})
