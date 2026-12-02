/**
 * 环境变量：API 密钥、基础 URL 与其他 CLI 设置，注入智体的本地 agent 子进程。
 * 值写入 secret://<智体>/env.<KEY>，member.json 只存引用。
 */
import { ApiError } from '../daemon/api-error.js'
import { ENV_KEY_RE, isReservedEnvKey } from '../daemon/member-schema.js'
import { makeSecretRef } from '../platform/common.js'

const invalid = (field, message) => new ApiError(400, 'invalid_member', message, { field })

export const envSecretKey = (key) => `env.${key}`

/** 校验变量名：格式与保留名（保留名与 schema 同源判定） */
function checkKey(key, index) {
  const field = `env[${index}].key`
  if (typeof key !== 'string' || !ENV_KEY_RE.test(key)) throw invalid(field, '变量名须为大写字母、数字、下划线，且不以数字开头')
  if (isReservedEnvKey(key)) throw invalid(field, `${key} 由身份层保留，不能使用`)
}

function checkValue(value) {
  if (typeof value !== 'string' || !value.length) throw new ApiError(400, 'invalid_request', '值不能为空', { field: 'value' })
  if (/[\0]/.test(value)) throw new ApiError(400, 'invalid_request', '值含有不可用的字符', { field: 'value' })
}

/**
 * @param {import('../daemon/context.js').DaemonContext} ctx
 * @param {{secrets: ReturnType<typeof import('./secrets.js').createSecretsApi>}} deps
 */
export function createEnvVars(ctx, { secrets }) {
  const restartRequired = (id) => ctx.supervisor?.isRunning?.(id) === true

  async function add(memberId, body) {
    const member = ctx.members.require(memberId)
    const key = String(body?.key ?? '').trim()
    checkKey(key, member.env.length)
    if (member.env.some((v) => v.key === key)) throw new ApiError(409, 'env_key_exists', `环境变量已存在：${key}`, { field: 'key' })
    checkValue(body?.value)
    const valueRef = makeSecretRef(memberId, envSecretKey(key))
    // 先写密钥再改配置；配置写入失败时回收刚写入的密钥，不留孤儿
    await secrets.set(valueRef, body.value)
    try {
      ctx.members.update(memberId, { env: [...member.env, { key, valueRef }] })
    } catch (err) {
      await secrets.delete(valueRef).catch(() => {})
      throw err
    }
    return { key, valueRef, restartRequired: restartRequired(memberId) }
  }

  async function update(memberId, key, body) {
    const member = ctx.members.require(memberId)
    const cur = member.env.find((v) => v.key === key)
    if (!cur) throw new ApiError(404, 'env_not_found', `环境变量不存在：${key}`)
    checkValue(body?.value)
    await secrets.set(cur.valueRef, body.value)
    return { key, valueRef: cur.valueRef, restartRequired: restartRequired(memberId) }
  }

  async function remove(memberId, key) {
    const member = ctx.members.require(memberId)
    const cur = member.env.find((v) => v.key === key)
    if (!cur) throw new ApiError(404, 'env_not_found', `环境变量不存在：${key}`)
    ctx.members.update(memberId, { env: member.env.filter((v) => v.key !== key) })
    await secrets.delete(cur.valueRef).catch((err) => ctx.logger?.warn?.(`删除环境变量密钥失败 ${cur.valueRef}: ${err.message}`))
    return { ok: true, restartRequired: restartRequired(memberId) }
  }

  return { add, update, remove }
}
