/** 档案字段的通用取值规则。 */

/** 工具类别全集：权限策略按这个清单逐项设置。 */
export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']

/** 权限三态的取值：未出现的类别按放行。 */
export const kindValue = (permissions, kind) => permissions?.kinds?.[kind] || 'allow'

/**
 * 归一化档案，让「未保存的改动」的比对与后端一致。
 *
 * 权限类别缺失与显式写成 allow 是同一个意思（见 kindValue），但直接比对
 * 对象会把 `{ read: 'allow' }` 和 `{}` 判成不同 —— 表现为把权限点回「放行」
 * 后保存按钮仍然是亮的。这里把 kinds 展开成每个类别都有值，其余字段原样保留。
 */
export function normalizeProfile(profile) {
  if (!profile) return profile
  const kinds = {}
  for (const kind of TOOL_KINDS) kinds[kind] = kindValue(profile.permissions, kind)
  return { ...profile, permissions: { ...profile.permissions, kinds } }
}
