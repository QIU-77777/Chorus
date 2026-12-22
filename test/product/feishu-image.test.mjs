import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeishuTransport, extractImageKeys } from '../../src/feishu.js'
import { buildPromptBlocks } from '../../src/agent/driver.js'

const ME = 'ou_me'
// 最小 PNG 文件头：只需过文件头识别与落盘，不需要是完整可渲染图片
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

function transport({ getResource, imageDir } = {}) {
  const messages = []
  const replies = []
  const requests = []
  const client = {
    im: {
      v1: {
        messageResource: {
          get: getResource || (async (payload) => {
            requests.push(payload)
            return { getReadableStream: () => Readable.from([PNG]) }
          }),
        },
      },
    },
  }
  const t = new FeishuTransport(
    {
      feishu: { appId: 'cli_test', appSecret: 'secret', botOpenId: ME, botName: 'Lil_P', requireMention: true },
      behavior: { topicContext: false },
    },
    {
      client,
      imageDir,
      logger: { info() {}, warn() {}, error() {} },
      onMessage: async (message) => messages.push(message),
    },
  )
  t.self = { open_id: ME, name: 'Lil_P' }
  t.resolveChatName = async () => '测试群'
  t.resolveSenderName = async () => '邱琪光'
  t.sendText = async (chatId, text, options) => replies.push({ chatId, text, options })
  return { t, messages, replies, requests }
}

function groupEvent({ type = 'image', content, id = 'om_img', chatType = 'group', mentions = [] }) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: id,
      chat_id: 'oc_chat',
      chat_type: chatType,
      message_type: type,
      content: JSON.stringify(content),
      create_time: String(Date.now()),
      mentions,
    },
  }
}

test('extractImageKeys：独立图片与 post 内图片按顺序去重取 key', () => {
  assert.deepEqual(extractImageKeys('image', JSON.stringify({ image_key: 'img_a' })), ['img_a'])
  const post = {
    content: [[
      { tag: 'img', image_key: 'img_a' },
      { tag: 'text', text: '说明' },
      { tag: 'img', image_key: 'img_b' },
      { tag: 'img', image_key: 'img_a' },
    ]],
  }
  assert.deepEqual(extractImageKeys('post', JSON.stringify(post)), ['img_a', 'img_b'])
  assert.deepEqual(extractImageKeys('text', JSON.stringify({ text: '普通消息' })), [])
  assert.deepEqual(extractImageKeys('image', '{坏 json'), [])
})

test('私聊独立 image 消息：下载落盘并把 images 交给处理层', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-img-test-'))
  try {
    const { t, messages, replies, requests } = transport({ imageDir: join(dir, 'images') })
    await t.handleImMessage(groupEvent({
      chatType: 'p2p',
      content: { image_key: 'img_p2p' },
    }))

    assert.equal(replies.length, 0)
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0], {
      path: { message_id: 'om_img', file_key: 'img_p2p' },
      params: { type: 'image' },
    })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].text, '')
    assert.equal(messages[0].images.length, 1)
    const img = messages[0].images[0]
    assert.equal(img.mimeType, 'image/png')
    assert.equal(img.size, PNG.length)
    assert.ok(existsSync(img.path), '图片应已落盘')
    assert.deepEqual(readFileSync(img.path), PNG)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群里 @ 我 的 post 内嵌图片：正文保留占位，同时下载图片', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-img-post-'))
  try {
    const { t, messages, requests } = transport({ imageDir: join(dir, 'images') })
    await t.handleImMessage(groupEvent({
      type: 'post',
      id: 'om_post_img',
      content: {
        content: [[
          { tag: 'at', user_id: ME },
          { tag: 'text', text: ' 看图' },
          { tag: 'img', image_key: 'img_post' },
        ]],
      },
      mentions: [{ id: { open_id: ME, user_id: ME }, key: '@_user_1', name: 'Lil_P' }],
    }))

    assert.equal(requests.length, 1)
    assert.equal(requests[0].path.file_key, 'img_post')
    assert.equal(messages.length, 1)
    assert.equal(messages[0].text, '@Lil_P 看图[图片]')
    assert.equal(messages[0].images.length, 1)
    assert.equal(messages[0].images[0].mimeType, 'image/png')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('图片读取失败且没有正文时给用户明确提示，不唤醒智能体', async () => {
  const { t, messages, replies } = transport({
    getResource: async () => {
      const err = new Error('permission denied')
      throw err
    },
  })
  await t.handleImMessage(groupEvent({ chatType: 'p2p', content: { image_key: 'img_denied' } }))

  assert.equal(messages.length, 0)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /图片读取失败：permission denied/)
})

test('非图片二进制（伪装成图片）被拒绝并提示', async () => {
  const { t, messages, replies } = transport({
    getResource: async () => ({ getReadableStream: () => Readable.from([Buffer.from('not an image')]) }),
  })
  await t.handleImMessage(groupEvent({ chatType: 'p2p', content: { image_key: 'img_bad' } }))

  assert.equal(messages.length, 0)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /不支持的图片格式/)
})

test('buildPromptBlocks：智能体声明图片能力时发送 ACP ImageContent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-prompt-blocks-'))
  try {
    const file = join(dir, 'a.png')
    writeFileSync(file, PNG)
    const blocks = await buildPromptBlocks('请看图', [{ path: file, mimeType: 'image/png' }], {
      promptCapabilities: { image: true },
    })
    assert.equal(blocks.length, 2)
    assert.deepEqual(blocks[0], { type: 'text', text: '请看图' })
    assert.equal(blocks[1].type, 'image')
    assert.equal(blocks[1].mimeType, 'image/png')
    assert.equal(blocks[1].data, PNG.toString('base64'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildPromptBlocks：智能体未声明图片能力时退化为本地路径提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-prompt-fallback-'))
  try {
    const file = join(dir, 'b.jpg')
    writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0x00]))
    const blocks = await buildPromptBlocks('看看', [{ path: file, mimeType: 'image/jpeg' }], {})
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    assert.match(blocks[0].text, /未声明图片输入能力/)
    assert.ok(blocks[0].text.includes(file))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildPromptBlocks：单张图片缺失不阻断请求，只在正文注明', async () => {
  const blocks = await buildPromptBlocks('正文', [{ path: join(tmpdir(), 'definitely-missing-image.png'), mimeType: 'image/png' }], {
    promptCapabilities: { image: true },
  })
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /图片读取失败/)
})
