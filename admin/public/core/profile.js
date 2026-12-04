/** 档案字段的通用取值规则。 */

/** 权限三态的取值：未出现的类别按放行。 */
export const kindValue = (permissions, kind) => permissions?.kinds?.[kind] || 'allow'
