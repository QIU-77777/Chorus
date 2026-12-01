// 入口：加载全部组件并启动外壳。组件各自注册自定义元素。
import './components/ui.js'
import './components/app.js'
import './components/welcome.js'
import './components/wall.js'
import './components/wizard.js'
import './components/member.js'
import './components/settings.js'

// 品牌头像加载失败（图标没生成、文件缺失）就隐藏图片，露出容器底色，不让浏览器显示破图图标
document.addEventListener(
  'error',
  (e) => {
    const el = e.target
    if (!(el instanceof HTMLImageElement)) return
    // 品牌头像取不到：藏起图片，露出容器底色，不留破图图标
    if (el.classList.contains('avatar-img')) el.classList.add('is-broken')
  },
  true,
)
