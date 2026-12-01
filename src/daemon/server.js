/**
 * HTTP 服务：只监听 127.0.0.1。负责路由分发、认证、请求体解析、统一错误响应与静态文件。
 *
 * 安全要点（决策 1）：
 *  - 只绑定 127.0.0.1；
 *  - Host 头必须是 127.0.0.1:<port> 或 localhost:<port>，挡 DNS rebinding；
 *  - 写操作（非 GET/HEAD）要求 Origin 缺省或与本服务同源，挡跨站请求（Cookie 另有 SameSite=Strict）；
 *  - 除 public 与 state 路由外一律要有效会话 Cookie。
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { BRAND } from '../brand.js'
import { ApiError, NotImplementedError, RawResponse, Reply } from './api-error.js'
import { parseCookies } from './auth.js'
import { readIcon } from '../agent/icons.js'
import { OWNER_MODULE, ROUTES, compileRoute, matchRoute } from './routes.js'
import { coreHandlers } from './handlers-core.js'

const MAX_BODY = 1024 * 1024
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new ApiError(413, 'body_too_large', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!size) return resolve(undefined)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new ApiError(400, 'invalid_json', '请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function send(res, status, body, headers = {}) {
  const isStr = typeof body === 'string'
  const payload = body === undefined ? '' : isStr ? body : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(payload)
}

/**
 * @param {import('./context.js').DaemonContext} ctx
 * @param {{publicDir?: string}} [opts]
 */
export function createDaemonServer(ctx, { publicDir } = {}) {
  const compiled = ROUTES.map(compileRoute)

  /** 合并 T0 处理函数与各模块的路由表；模块缺键时回 501 */
  const handlers = { ...coreHandlers }
  for (const [owner, key] of Object.entries(OWNER_MODULE)) {
    const mod = ctx.modules[key]
    for (const r of ROUTES.filter((x) => x.owner === owner)) {
      handlers[r.key] = mod?.routes?.[r.key] || (async () => { throw new NotImplementedError(owner) })
    }
  }

  const server = createServer(async (req, res) => {
    const origin = ctx.origin()
    try {
      const url = new URL(req.url, origin)
      const method = req.method || 'GET'

      const host = String(req.headers.host || '')
      const port = ctx.port()
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new ApiError(403, 'bad_host', '不允许的 Host')

      const m = matchRoute(compiled, method === 'HEAD' ? 'GET' : method, url.pathname)
      if (!m) return serveStatic(req, res, url, publicDir, ctx)
      if (m.methodNotAllowed) throw new ApiError(405, 'method_not_allowed', '不支持的请求方法')

      const { route, params } = m
      if (method !== 'GET' && method !== 'HEAD') {
        const o = req.headers.origin
        if (o && o !== origin && o !== `http://localhost:${port}`) throw new ApiError(403, 'bad_origin', '跨站请求被拒绝')
      }
      if (route.auth === 'session') {
        const sid = parseCookies(req.headers.cookie)[BRAND.cookieName]
        if (!ctx.auth.verifySession(sid)) throw new ApiError(401, 'unauthorized', '未登录：请用 ' + BRAND.command + ' open 打开页面')
      }

      const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req)
      const out = await handlers[route.key]({ params, query: url.searchParams, body, raw: req, server: { origin } }, ctx)

      if (out instanceof RawResponse) return out.run(req, res)
      if (out instanceof Reply) {
        if (out.status === 302) {
          res.writeHead(302, { 'Cache-Control': 'no-store', ...out.headers })
          return res.end()
        }
        return send(res, out.status, out.body, out.headers)
      }
      send(res, 200, out ?? { ok: true })
    } catch (err) {
      if (res.headersSent) return res.end()
      if (err instanceof ApiError) return send(res, err.status, err.toJSON())
      ctx.logger.error(`${req.method} ${req.url} 未处理的错误`, err)
      send(res, 500, { error: 'internal_error', message: '内部错误' })
    }
  })

  return {
    server,
    /** @param {number} port 0 表示由系统分配 @returns {Promise<number>} 实际端口 */
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve(server.address().port)
        })
      })
    },
    close() {
      return new Promise((resolve) => {
        ctx.events.closeAll()
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

/** 静态文件（admin/public，T4 填充）。未登录也可取静态页，页面里再调 /api/session 判断 */
function serveStatic(req, res, url, publicDir, ctx) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 404, { error: 'not_found', message: '路径不存在' })
  if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not_found', message: '接口不存在' })
  // 智能体品牌图标：本地缓存文件，不经 publicDir，也不会去外面现取
  if (url.pathname.startsWith('/icons/agents/')) return serveAgentIcon(req, res, url, ctx)
  if (!publicDir) return send(res, 404, { error: 'not_found', message: '路径不存在' })
  let rel
  try {
    rel = decodeURIComponent(url.pathname)
  } catch {
    return send(res, 400, { error: 'bad_path', message: '路径不合法' })
  }
  let file = normalize(join(publicDir, rel))
  if (file !== publicDir && !file.startsWith(publicDir + sep)) return send(res, 403, { error: 'forbidden', message: '禁止访问' })
  try {
    if (statSync(file).isDirectory()) file = join(file, 'index.html')
  } catch {
    // 无扩展名的路径回退到 index.html，交给前端路由
    if (!extname(file)) file = join(publicDir, 'index.html')
  }
  if (!existsSync(file)) return send(res, 404, { error: 'not_found', message: '路径不存在' })
  const type = MIME[extname(file)] || 'application/octet-stream'
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
  if (req.method === 'HEAD') return res.end()
  res.end(readFileSync(file))
  void ctx
}

/**
 * GET /icons/agents/<registryId>。<id> 可带任意扩展名后缀，实际类型以缓存文件为准。
 * 没有缓存时 404：页面据此回退到首字头像，不当成错误。
 */
function serveAgentIcon(req, res, url, ctx) {
  const rest = url.pathname.slice('/icons/agents/'.length)
  if (!rest) return send(res, 404, { error: 'not_found', message: '缺少智能体 id' })
  let id
  try {
    id = decodeURIComponent(rest)
  } catch {
    return send(res, 400, { error: 'bad_path', message: '路径不合法' })
  }
  const dot = id.lastIndexOf('.')
  if (dot > 0) id = id.slice(0, dot)
  const hit = readIcon(ctx.layout, id)
  if (!hit) return send(res, 404, { error: 'not_found', message: '没有缓存图标' })
  res.writeHead(200, {
    'Content-Type': MIME[`.${hit.ext}`] || 'application/octet-stream',
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method === 'HEAD') return res.end()
  res.end(hit.data)
}
