/**
 * 端到端测试用的浏览器启动器。
 * @playwright/test 不在依赖里；使用 playwright-core 驱动本机已有的 Chromium 系浏览器：
 * 依次尝试 CHORUS_TEST_BROWSER、playwright-core 自带下载、ms-playwright 缓存、系统 Chrome。
 */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function cachedExecutables() {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), 'Library', 'Caches', 'ms-playwright'), join(homedir(), '.cache', 'ms-playwright'), join(process.env.LOCALAPPDATA || '', 'ms-playwright')].filter(Boolean)
  const out = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const d of readdirSync(root).sort().reverse()) {
      if (/^chromium_headless_shell-/.test(d)) {
        for (const sub of readdirSync(join(root, d))) {
          for (const bin of ['chrome-headless-shell', 'chrome-headless-shell.exe']) out.push(join(root, d, sub, bin))
        }
      } else if (/^chromium-/.test(d)) {
        for (const sub of readdirSync(join(root, d))) {
          out.push(join(root, d, sub, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'))
          out.push(join(root, d, sub, 'chrome.exe'), join(root, d, sub, 'chrome'))
        }
      }
    }
  }
  return out.filter((p) => existsSync(p))
}

export async function launchBrowser() {
  // 延迟加载：只装生产依赖时不至于整个测试文件在 import 阶段就挂掉，由调用方标记跳过
  let chromium
  try {
    ;({ chromium } = await import('playwright-core'))
  } catch (err) {
    const e = new Error(`没有安装 playwright-core：${err.message}`)
    e.code = 'no_browser'
    throw e
  }
  const tries = []
  if (process.env.CHORUS_TEST_BROWSER) tries.push({ executablePath: process.env.CHORUS_TEST_BROWSER })
  tries.push({})
  for (const p of cachedExecutables()) tries.push({ executablePath: p })
  tries.push({ channel: 'chrome' }, { channel: 'msedge' })
  let last
  for (const opts of tries) {
    try {
      return await chromium.launch({ headless: true, ...opts })
    } catch (err) {
      last = err
    }
  }
  const e = new Error(`找不到可用的浏览器：${last?.message?.split('\n')[0]}`)
  e.code = 'no_browser'
  throw e
}
