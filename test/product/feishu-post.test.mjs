import test from 'node:test'
import assert from 'node:assert/strict'
import { FeishuTransport } from '../../src/feishu.js'
import { TopicLog } from '../../src/topic-context.js'

const ME = 'ou_me'

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function transport() {
  const messages = []
  const replies = []
  const t = new FeishuTransport(
    {
      feishu: {
        appId: 'cli_test',
        appSecret: 'secret',
        botOpenId: ME,
        botName: 'Lil_P',
        requireMention: true,
      },
      behavior: { topicContext: false },
    },
    {
      client: {},
      logger: { info() {}, warn() {}, error() {} },
      onMessage: async (message) => messages.push(message),
    },
  )
  t.self = { open_id: ME, name: 'Lil_P' }
  t.resolveChatName = async () => '测试群'
  t.resolveSenderName = async () => '邱琪光'
  t.sendText = async (chatId, text, options) => replies.push({ chatId, text, options })
  return { t, messages, replies }
}

function event({ type = 'post', content, id = 'om_post', mentionName = 'Lil_P' }) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: id,
      chat_id: 'oc_chat',
      chat_type: 'group',
      message_type: type,
      content: JSON.stringify(content),
      create_time: String(Date.now()),
      mentions: [{ id: { open_id: ME, user_id: ME }, key: '@_user_1', name: mentionName }],
    },
  }
}

test('实时 post 富文本拉平成文本并交给智体', async () => {
  const { t, messages, replies } = transport()
  await t.handleImMessage(event({
    content: {
      content: [[
        { tag: 'text', text: '请' },
        { tag: 'at', user_id: ME },
        { tag: 'text', text: '看这个' },
        { tag: 'a', text: '文档', href: 'https://example.com/doc' },
      ]],
    },
  }))

  assert.equal(replies.length, 0)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, '请@Lil_P看这个文档')
  assert.equal(messages[0].cmdText, '请@Lil_P看这个文档')
})

test('post 中的图片只传递占位文本', async () => {
  const { t, messages, replies } = transport()
  await t.handleImMessage(event({
    content: {
      content: [[
        { tag: 'text', text: '如图' },
        { tag: 'img', image_key: 'img_test' },
      ]],
    },
  }))

  assert.equal(replies.length, 0)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, '如图[图片]')
})

test('空 post 不唤醒智体，也不回复', async () => {
  const { t, messages, replies } = transport()
  await t.handleImMessage(event({ content: { content: [] } }))

  assert.equal(messages.length, 0)
  assert.equal(replies.length, 0)
})

test('text 消息的命令仍剥离开头的 @ 占位符', async () => {
  const { t, messages } = transport()
  await t.handleImMessage(event({ type: 'text', content: { text: '@_user_1 /help' } }))

  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, '@Lil_P /help')
  assert.equal(messages[0].cmdText, '/help')
})

test('text 消息的命令能剥开带空格的 @ 姓名', async () => {
  const { t, messages } = transport()
  await t.handleImMessage(event({ type: 'text', content: { text: '@_user_1 /help' }, mentionName: 'Alice Bot' }))

  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, '@Alice Bot /help')
  assert.equal(messages[0].cmdText, '/help')
})

test('post 消息的命令能剥开带空格的 @ 姓名', async () => {
  const { t, messages } = transport()
  await t.handleImMessage(event({
    mentionName: 'Alice Bot',
    content: {
      content: [[
        { tag: 'at', user_id: ME },
        { tag: 'text', text: ' /help' },
      ]],
    },
  }))

  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, '@Alice Bot /help')
  assert.equal(messages[0].cmdText, '/help')
})

test('post 消息的命令剥离开头的 @ 姓名', async () => {
  const { t, messages } = transport()
  await t.handleImMessage(event({
    content: {
      content: [[
        { tag: 'at', user_id: ME },
        { tag: 'text', text: ' /help' },
      ]],
    },
  }))

  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, '@Lil_P /help')
  assert.equal(messages[0].cmdText, '/help')
})

test('群消息元数据并行获取，避免串行阻塞接收', async () => {
  const messages = []
  const t = new FeishuTransport(
    { feishu: { appId: 'cli_test', appSecret: 'secret', botOpenId: ME, requireMention: true }, behavior: { topicContext: true } },
    { client: {}, logger: { info() {}, warn() {}, error() {} }, onMessage: async (message) => messages.push(message) },
  )
  t.self = { open_id: ME, name: 'Lil_P' }
  const started = []
  const gates = [deferred(), deferred(), deferred()]
  t.resolveChatName = async () => { started.push('chat'); await gates[0].promise; return '测试群' }
  t.resolveSenderName = async () => { started.push('sender'); await gates[1].promise; return '邱琪光' }
  t.backfillTopic = async () => { started.push('history'); await gates[2].promise }
  const handling = t.handleImMessage(event({ content: { content: [[{ tag: 'text', text: '并行测试' }]] } }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started, ['chat', 'sender', 'history'], '群名、发送者与历史应同时开始获取')
  assert.equal(messages.length, 0, '元数据就绪前不交付消息')
  for (const gate of gates) gate.resolve()
  await handling
  assert.equal(messages.length, 1)
})

test('独立 image 消息仍返回暂不支持提示', async () => {
  const { t, messages, replies } = transport()
  await t.handleImMessage(event({ type: 'image', content: { image_key: 'img_test' } }))

  assert.equal(messages.length, 0)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /暂不支持 image 类型消息/)
})

test('话题近况：发言人优先显示名字（nameOf 与预解析 memo），解析不到退回 id', () => {
  const { t } = transport()
  t.behaviorCfg = { topicContext: true, topicContextMessages: 10, topicContextChars: 2000 }
  t.topicLog = new TopicLog()
  t.nameOf = (id) => (id === 'cli_b1' ? 'BobBot' : '')
  t.topicNames = new Map([['ou_u1', '张三']])
  const key = 'root:om_r'
  const push = (id, senderId, senderType, text) =>
    t.topicLog.push(key, { messageId: id, ts: Date.now(), senderId, senderType, kind: 'text', text })
  push('om_1', 'ou_u1', 'user', '第一句')
  push('om_2', 'cli_b1', 'app', '机器人说的')
  push('om_4', 'ou_u9', 'user', '陌生人说的')

  const { lines } = t.topicContextParts({ message_id: 'om_now', chat_id: 'oc_1', root_id: 'om_r', thread_id: 'omt_1' })
  assert.match(lines, /张三: 第一句/, '用户名来自预解析 memo')
  assert.match(lines, /BobBot（机器人）: 机器人说的/, '机器人名来自 nameOf（含 app_id 反查）')
  assert.match(lines, /ou_u9: 陌生人说的/, '解析不到退回完整 id')
})

test('resolveTopicNames：只解析 nameOf 不认识的 id；成功记 memo，失败不记、下次重试', async () => {
  const { t } = transport()
  t.behaviorCfg = { topicContext: true, topicContextMessages: 10 }
  t.topicLog = new TopicLog()
  t.topicNames = new Map()
  t.nameOf = (id) => (id === 'cli_b1' ? 'BobBot' : '')
  const calls = []
  t.resolveSenderName = async (chatId, id) => {
    void chatId
    calls.push(id)
    return id === 'ou_u1' ? '张三' : ''
  }
  t.topicLog.push('root:om_r', { messageId: 'om_1', ts: Date.now(), senderId: 'cli_b1', senderType: 'app', kind: 'text', text: 'a' })
  t.topicLog.push('root:om_r', { messageId: 'om_2', ts: Date.now(), senderId: 'ou_u1', senderType: 'user', kind: 'text', text: 'b' })
  t.topicLog.push('root:om_r', { messageId: 'om_3', ts: Date.now(), senderId: 'ou_u9', senderType: 'user', kind: 'text', text: 'c' })
  const m = { message_id: 'om_now', chat_id: 'oc_1', root_id: 'om_r', thread_id: 'omt_1' }

  await t.resolveTopicNames(m)
  assert.deepEqual(calls.sort(), ['ou_u1', 'ou_u9'], 'nameOf 已知的 cli_b1 不再解析')
  assert.equal(t.topicNames.get('ou_u1'), '张三')
  assert.equal(t.topicNames.has('ou_u9'), false, '失败不记 memo')

  await t.resolveTopicNames(m)
  assert.deepEqual(calls.sort(), ['ou_u1', 'ou_u9', 'ou_u9'], 'memo 命中不重试，失败的下条消息再试')
})
