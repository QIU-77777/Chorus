/**
 * 守护进程 HTTP 层统一的错误与响应封装。各模块（agent / identity / feishu-hub / migrate）
 * 的路由处理函数只需要抛 ApiError 或返回 reply()/redirect()/html()，不接触 node:http。
 */

export class ApiError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code 稳定的机器可读错误码（snake_case），前端据此分支
   * @param {string} message 给用户看的简体中文说明
   * @param {object} [extra] 附加字段，合并进响应 JSON
   */
  constructor(status, code, message, extra = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.extra = extra
  }
  toJSON() {
    return { error: this.code, message: this.message, ...this.extra }
  }
}

/** 契约中已登记、但负责的任务尚未实现的功能 */
export class NotImplementedError extends ApiError {
  /** @param {string} owner 负责任务编号，如 'T1' */
  constructor(owner, what = '') {
    super(501, 'not_implemented', `功能尚未实现${what ? `：${what}` : ''}`, { owner })
    this.name = 'NotImplementedError'
    this.owner = owner
  }
}

export const badRequest = (code, message, extra) => new ApiError(400, code, message, extra)
export const notFound = (message = '资源不存在', extra) => new ApiError(404, 'not_found', message, extra)
export const conflict = (code, message, extra) => new ApiError(409, code, message, extra)

/** 处理函数返回它来控制状态码与响应头 */
export class Reply {
  constructor(status, body, headers = {}) {
    this.status = status
    this.body = body
    this.headers = headers
  }
}
export const reply = (status, body, headers) => new Reply(status, body, headers)
export const redirect = (location, headers = {}) => new Reply(302, undefined, { Location: location, ...headers })
export const html = (text, status = 200, headers = {}) =>
  new Reply(status, text, { 'Content-Type': 'text/html; charset=utf-8', ...headers })

/** 处理函数返回它直接接管 res（SSE 等长连接） */
export class RawResponse {
  /** @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} run */
  constructor(run) {
    this.run = run
  }
}

/** 路由占位：返回一个固定抛 501 的处理函数 */
export const notImplemented = (owner, what) => async () => {
  throw new NotImplementedError(owner, what)
}
