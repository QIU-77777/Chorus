/**
 * 页面文案出口。
 *
 * 仍然转出 copy.zh.js 的 copy：缺失键返回 ⟦键名⟧ 占位并告警，端到端测试据此发现遗漏。
 * 组件只从这里取文案，换语言时只改这一行。
 */
import { copy } from '../copy.zh.js'

export const t = copy
