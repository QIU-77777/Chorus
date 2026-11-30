#!/usr/bin/env node
/**
 * stdio MCP 转发脚本：由不支持 http 类型 MCP 的智能体拉起，把每行 JSON-RPC 请求转发到守护进程内的宿主工具服务。
 * 地址经环境变量 OCB_HOST_MCP_URL 传入。
 */
import { createInterface } from 'node:readline'

const url = process.env.OCB_HOST_MCP_URL
if (!url) {
  process.stderr.write('缺少 OCB_HOST_MCP_URL\n')
  process.exit(1)
}

const rl = createInterface({ input: process.stdin })
let chain = Promise.resolve()
rl.on('line', (line) => {
  if (!line.trim()) return
  // 串行处理，保证响应顺序与请求顺序一致
  chain = chain.then(async () => {
    let id = null
    try {
      id = JSON.parse(line).id ?? null
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: line })
      if (res.status === 202) return
      process.stdout.write((await res.text()).trim() + '\n')
    } catch (e) {
      if (id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message) } }) + '\n')
    }
  })
})
rl.on('close', () => chain.finally(() => process.exit(0)))
