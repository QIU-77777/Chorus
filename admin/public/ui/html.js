/**
 * 模板函数：htm 绑定到 preact 的 h。
 *
 * 写法和以前的 html`` 一样，但返回的是虚节点而不是字符串：插值不再拼进 HTML，
 * 也就不存在「已经转义的片段和未转义的对象混着拼」这类漏转义问题。
 * 产物全部是纯 ESM，浏览器直接加载，没有构建步骤。
 */
import { h } from '../vendor/preact.module.mjs'
import htm from '../vendor/htm.module.mjs'

export const html = htm.bind(h)
