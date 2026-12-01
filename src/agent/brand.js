/**
 * 品牌映射表：注册表条目 id → 展示名、LobeHub 图标 id。
 *
 * 为什么需要：注册表里的名字是「适配器包名」，不是用户认识的软件名。
 * `pi-acp` 会被原样显示成「pi ACP」，用户对着本机 `pi --version` 找不到对应物。
 * 这里只做两件事：给用户看得懂的名字，给页面一个可查的品牌图标。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAP_PATH = join(dirname(fileURLToPath(import.meta.url)), 'brand-map.json')

let cache = null

export function loadBrandMap() {
  if (cache) return cache
  try {
    const raw = JSON.parse(readFileSync(MAP_PATH, 'utf8'))
    cache = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')))
  } catch {
    cache = {}
  }
  return cache
}

/** 展示名：映射表优先，否则用注册表原名 */
export function displayNameOf(registryId, fallback) {
  return loadBrandMap()[registryId]?.displayName || fallback || registryId
}
