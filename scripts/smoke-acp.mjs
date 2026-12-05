#!/usr/bin/env node
/**
 * 真实 ACP 冒烟（手动运行，不属于离线测试）：用临时 CHORUS_HOME 扫描本机智能体，
 * 再对指定智能体发一条纯本地提示词，打印事件。
 *
 *   node scripts/smoke-acp.mjs [registryId] [提示词]
 *
 * 只读取本机 PATH 与智能体自己的登录目录；不碰真实 ~/.chorus，不联网以外的任何东西。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLayout } from '../src/layout.js'
import { createPlatform } from '../src/platform/index.js'
import { AgentCatalog } from '../src/agent/catalog.js'
import { RegistryStore } from '../src/agent/registry.js'
import { createAcpDriver } from '../src/agent/driver.js'

const [, , target, ...rest] = process.argv
const prompt = rest.join(' ') || '只回复两个字：收到。不要使用任何工具。'
const home = mkdtempSync(join(tmpdir(), 'chorus-smoke-'))
const layout = createLayout(home)
const platform = createPlatform({ env: { ...process.env, CHORUS_HOME: home }, chorusHome: home })
const registry = new RegistryStore({ layout, settings: { get: () => ({ registryUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json' }) } })
console.log('注册表刷新:', await registry.refresh({ force: true }), `来源 ${registry.data.source}，${registry.agents().length} 个条目`)
const catalog = new AgentCatalog({ registry, platform, layout, logger: { warn: console.warn } })
await catalog.scan({ force: true })
for (const a of catalog.list().filter((x) => x.installed)) {
  console.log(`${a.group.padEnd(9)} ${a.registryId.padEnd(14)} ${a.state.padEnd(11)} v${a.version || '?'} login=${a.loggedIn} methods=${a.authMethods.map((m) => `${m.id}:${m.type}`).join(',')} ${a.binPath}`)
}
try {
  if (target) {
    const launch = catalog.launchOf(target)
    if (!launch) throw new Error(`${target} 本机不可启动`)
    const driver = createAcpDriver({ registryId: target, resolveLaunch: () => launch, probeCwd: catalog.probeCwd, platform })
    driver.events.on('event', (e) => {
      if (e.type === 'text' || e.type === 'thought') process.stdout.write(e.data.delta)
      else console.log(`\n[${e.type}]`, JSON.stringify(e.data).slice(0, 200))
    })
    await driver.start({ id: 'smoke', agent: { registryId: target, cwd: tmpdir(), extraArgs: [] } }, { env: { ...process.env } })
    console.log('\n--- 发送:', prompt)
    console.log('\n结果:', await driver.prompt({ sessionKey: 'smoke', text: prompt, cwd: tmpdir() }))
    await driver.stop()
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
