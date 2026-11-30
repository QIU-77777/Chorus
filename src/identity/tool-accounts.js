/**
 * 工具账号：任意 CLI 的凭证，以环境变量注入成员子进程。
 * 密钥写入 secret://<成员>/tool.<name>，member.json 只存引用。
 */
import { ApiError } from '../daemon/api-error.js'
import { isReservedEnvKey } from '../daemon/member-schema.js'
import { makeSecretRef } from '../platform/common.js'

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/

const invalid = (field, message) => new ApiError(400, 'invalid_member', message, { field })

export const toolSecretKey = (name) => `tool.${name}`

/** 校验环境变量名：格式、保留名（保留名由 schema 同源判定，字段路径对应数组下标） */
function checkEnvKey(envKey, index, accounts, selfName) {
  const field = `toolAccounts[${index}].envKey`
  if (typeof envKey !== 'string' || !ENV_KEY_RE.test(envKey)) throw invalid(field, '环境变量名须为大写字母、数字、下划线，且不以数字开头')
  if (isReservedEnvKey(envKey)) throw invalid(field, `${envKey} 由身份层保留，不能作为工具账号`)
  const clash = accounts.find((t) => t.envKey === envKey && t.name !== selfName)
  if (clash) throw new ApiError(409, 'env_key_conflict', `环境变量 ${envKey} 已被工具账号「${clash.name}」使用`, { field, conflictWith: clash.name })
}

function checkValue(value) {
  if (typeof value !== 'string' || !value.length) throw new ApiError(400, 'invalid_request', '值不能为空', { field: 'value' })
  if (/[\0]/.test(value)) throw new ApiError(400, 'invalid_request', '值含有不可用的字符', { field: 'value' })
}

/**
 * @param {import('../daemon/context.js').DaemonContext} ctx
 * @param {{secrets: ReturnType<typeof import('./secrets.js').createSecretsApi>}} deps
 */
export function createToolAccounts(ctx, { secrets }) {
  const restartRequired = (id) => ctx.supervisor?.isRunning?.(id) === true

  async function add(memberId, body) {
    const member = ctx.members.require(memberId)
    const name = String(body?.name ?? '').trim()
    if (!NAME_RE.test(name)) throw invalid(`toolAccounts[${member.toolAccounts.length}].name`, '工具账号名只能包含小写字母、数字和连字符')
    if (member.toolAccounts.some((t) => t.name === name)) throw new ApiError(409, 'tool_account_exists', `工具账号已存在：${name}`, { field: 'name' })
    checkEnvKey(body?.envKey, member.toolAccounts.length, member.toolAccounts, null)
    checkValue(body?.value)
    const valueRef = makeSecretRef(memberId, toolSecretKey(name))
    // 先写密钥再改配置；配置写入失败时回收刚写入的密钥，不留孤儿
    await secrets.set(valueRef, body.value)
    try {
      ctx.members.update(memberId, { toolAccounts: [...member.toolAccounts, { name, envKey: body.envKey, valueRef }] })
    } catch (err) {
      await secrets.delete(valueRef).catch(() => {})
      throw err
    }
    return { name, envKey: body.envKey, valueRef, restartRequired: restartRequired(memberId) }
  }

  async function update(memberId, name, body) {
    const member = ctx.members.require(memberId)
    const index = member.toolAccounts.findIndex((t) => t.name === name)
    if (index < 0) throw new ApiError(404, 'tool_account_not_found', `工具账号不存在：${name}`)
    const cur = member.toolAccounts[index]
    const envKey = body?.envKey ?? cur.envKey
    if (body?.envKey !== undefined) checkEnvKey(envKey, index, member.toolAccounts, name)
    if (body?.value !== undefined) checkValue(body.value)
    if (body?.envKey === undefined && body?.value === undefined) throw new ApiError(400, 'invalid_request', '没有可更新的内容')
    if (envKey !== cur.envKey) {
      ctx.members.update(memberId, { toolAccounts: member.toolAccounts.map((t, i) => (i === index ? { ...t, envKey } : t)) })
    }
    if (body?.value !== undefined) await secrets.set(cur.valueRef, body.value)
    return { name, envKey, valueRef: cur.valueRef, restartRequired: restartRequired(memberId) }
  }

  async function remove(memberId, name) {
    const member = ctx.members.require(memberId)
    const cur = member.toolAccounts.find((t) => t.name === name)
    if (!cur) throw new ApiError(404, 'tool_account_not_found', `工具账号不存在：${name}`)
    ctx.members.update(memberId, { toolAccounts: member.toolAccounts.filter((t) => t.name !== name) })
    await secrets.delete(cur.valueRef).catch((err) => ctx.logger?.warn?.(`删除工具账号密钥失败 ${cur.valueRef}: ${err.message}`))
    return { ok: true, restartRequired: restartRequired(memberId) }
  }

  return { add, update, remove }
}
