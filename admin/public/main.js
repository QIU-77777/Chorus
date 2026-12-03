/**
 * 入口：把根组件挂到 #app 上，并接上两条全局钩子。
 * 没有构建步骤：浏览器直接加载这里的 ESM，框架产物在 vendor/ 下。
 */
import { render } from './vendor/preact.module.mjs'
import { html } from './ui/html.js'
import { toast } from './ui/toast.js'

import { App } from './components/app.js'

render(html`<${App} />`, document.getElementById('app'))

// 品牌头像加载失败（图标没生成、文件缺失）就隐藏图片，露出容器底色，不让浏览器显示破图图标
document.addEventListener(
  'error',
  (e) => {
    const el = e.target
    if (!(el instanceof HTMLImageElement)) return
    if (el.classList.contains('avatar-img')) el.classList.add('is-broken')
  },
  true,
)

// 没人接住的 Promise 拒绝至少让用户看到，而不是只留在控制台里
window.addEventListener('unhandledrejection', (e) => {
  const msg = e.reason?.message || String(e.reason || '')
  if (msg) toast(msg, 'error')
})
