/**
 * Agent 统一执行轨迹 API（docs/product/trace.md §6）。
 * 运行详情与会话详情共用同一套数据结构，页面组件不直接拼接请求地址。
 */
import { request } from './api.js'

const enc = encodeURIComponent

export function getRunTrace(memberId, runId) {
  return request('GET', `/api/members/${enc(memberId)}/runs/${enc(runId)}/trace`)
}

export function getSessionTrace(memberId, sessionKey, { limit = 20, before } = {}) {
  const query = new URLSearchParams()
  if (limit != null) query.set('limit', String(limit))
  if (before != null && before !== '') query.set('before', before)
  const suffix = query.toString()
  return request('GET', `/api/members/${enc(memberId)}/sessions/${enc(sessionKey)}/trace${suffix ? `?${suffix}` : ''}`)
}

export const traceApi = {
  run: getRunTrace,
  session: getSessionTrace,
}
