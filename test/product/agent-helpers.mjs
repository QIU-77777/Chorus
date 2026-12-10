/** T1 测试公共件：假注册表、假身份层、假飞书层，以及指向假 ACP 智能体的目录。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestDaemon } from './helpers.mjs'
import { createAgentModule } from '../../src/agent/index.js'
import { AgentCatalog } from '../../src/agent/catalog.js'
import { RegistryStore } from '../../src/agent/registry.js'
import * as cards from '../../src/cards.js'

export const FAKE_AGENT = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-acp-agent.mjs')

export const FAKE_ENTRY = {
  id: 'fake-acp',
  name: 'Fake Agent',
  version: '1.0.0',
  description: '测试用智能体',
  website: 'https://example.invalid/fake',
  distribution: { npx: { package: 'fake-acp-agent@1.0.0', args: [] } },
}
export const OTHER_ENTRY = {
  id: 'other-bin',
  name: 'Other',
  version: '1.0.0',
  description: '未安装的二进制分发智能体',
  website: 'https://example.invalid/other',
  distribution: { binary: { 'darwin-aarch64': { archive: 'https://example.invalid/o.tgz', cmd: './other-bin', args: ['acp'] }, 'darwin-x86_64': { archive: 'https://example.invalid/o.tgz', cmd: './other-bin', args: ['acp'] }, 'windows-x86_64': { archive: 'https://example.invalid/o.zip', cmd: './other-bin.exe', args: ['acp'] } } },
}

export function fakeRegistry(layout, agents = [FAKE_ENTRY, OTHER_ENTRY]) {
  const reg = new RegistryStore({ layout, settings: { get: () => ({ registryUrl: 'https://registry.invalid/r.json' }) }, fetchImpl: async () => { throw new Error('离线') } })
  reg.data = { registry: { version: '1', agents }, fetchedAt: Date.now(), source: 'cache' }
  return reg
}

/** @param {{env?:Record<string,string>, bins?:Record<string,string>}} o 假智能体的环境变量；which 能找到的程序 */
export function fakeCatalog(ctx, registry, { env = {}, bins = { 'fake-acp-agent': FAKE_AGENT } } = {}) {
  const catalog = new AgentCatalog({
    registry,
    platform: ctx.platform,
    layout: ctx.layout,
    events: ctx.events,
    logger: ctx.logger,
    baseEnv: () => ({ ...process.env, ...env }),
    hints: {},
  })
  catalog.which = (bin) => bins[bin] || ''
  return catalog
}

/** 假飞书层：记录出站卡片与文本，保存 connect 时拿到的 handlers */
export function fakeHub() {
  const connections = new Map()
  const out = { cards: [], patches: [], texts: [], reactions: [], seq: 0 }
  const transport = {
    workspace: 'feishu',
    label: '飞书',
    cards,
    nameOf: () => '',
    sendCard: async (chatId, card, o = {}) => {
      const id = `card-${++out.seq}`
      out.cards.push({ id, chatId, card, replyTo: o.replyTo || null })
      return id
    },
    patchCard: async (id, card) => {
      out.patches.push({ id, card })
      return true
    },
    sendText: async (chatId, text, o = {}) => {
      const id = `text-${++out.seq}`
      out.texts.push({ id, chatId, text, replyTo: o.replyTo || null, final: Boolean(o.requireMessageId) })
      return id
    },
    setTaskStatus: async (messageId, status) => {
      const id = `reaction-${++out.seq}`
      out.reactions.push({ id, messageId, status })
      return id
    },
    clearTaskStatus: async (messageId, id) => { out.reactions.push({ id, messageId, status: 'cleared' }) },
    findTaskStatus: async (messageId, status) => out.reactions.find((item) => item.messageId === messageId && item.status === status)?.id || null,
  }
  return {
    out,
    transport,
    connections,
    hub: {
      async connect(member, handlers) {
        connections.set(member.id, handlers)
      },
      async disconnect(id) {
        connections.delete(id)
      },
      transport: () => transport,
      status: () => ({ connected: true, state: 'connected', error: null }),
      listChats: async () => [],
      listChatMembers: async () => [],
    },
  }
}

/** 启动带假身份层与假飞书层的守护进程。fakeEnv 传给假智能体进程 */
export async function startAgentDaemon({ fakeEnv: fakeEnvIn = {}, catalogBins, driverOptions } = {}) {
  // 登录状态文件放在所有成员与目录探测共享的位置，与真实智能体的登录目录一致
  const fakeEnv = { FAKE_AUTH_FILE: join(mkdtempSync(join(tmpdir(), 'chorus-fakeauth-')), 'authed'), ...fakeEnvIn }
  const hubs = fakeHub()
  let service
  const d = await startTestDaemon({
    modules: {
      agent: (ctx) => {
        const registry = fakeRegistry(ctx.layout)
        const catalog = fakeCatalog(ctx, registry, { env: fakeEnv, ...(catalogBins ? { bins: catalogBins } : {}) })
        const mod = createAgentModule(ctx, { registry, catalog, driverOptions })
        service = mod.service
        return mod
      },
      identity: () => ({
        routes: {},
        identity: {
          prepareSandbox: async () => ({ home: '', created: [] }),
          // 真实实现由 T2 提供；这里只需要把假智能体的环境变量带进去
          buildEnv: async (member) => ({ env: { ...process.env, ...fakeEnv, FAKE_STATE_DIR: join(d.home, 'fake-state', member.id) }, redactions: [] }),
          describe: async () => ({}),
          secrets: {},
        },
        async start() {},
        async stop() {},
      }),
      feishuHub: () => ({ routes: {}, hub: hubs.hub, async start() {}, async stop() {} }),
    },
  })
  return { ...d, ...hubs, service: () => service }
}

export async function waitFor(fn, { timeout = 10_000, step = 25, what = '条件' } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeout) throw new Error(`等待超时：${what}`)
    await new Promise((r) => setTimeout(r, step))
  }
}

/** 取卡片标题 */
export const titleOf = (card) => card?.header?.title?.content || ''
/** 把卡片拍平成文本，便于断言 */
export const cardText = (card) => JSON.stringify(card)
