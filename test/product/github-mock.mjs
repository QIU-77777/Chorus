/** 本地 mock GitHub 服务：离线测试用。只实现身份层用到的接口，并记录调用。 */
import { createServer } from 'node:http'
import { generateKeyPairSync, createVerify, createPublicKey } from 'node:crypto'

export async function startMockGithub({ repos = ['acme/app'], installations = [] } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const state = {
    pem, calls: [], installations: [...installations], repos: [...repos], tokenSeq: 0,
    app: { id: 4242, slug: 'chorus-test-app', pem },
    pat: 'ghp_goodtoken',
    ttlMs: 3600_000,
  }
  const jwtOk = (auth) => {
    const t = String(auth || '').replace(/^Bearer /, '')
    const [h, p, s] = t.split('.')
    if (!s) return false
    const v = createVerify('RSA-SHA256'); v.update(`${h}.${p}`)
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString())
    return v.verify(createPublicKey(pubPem), Buffer.from(s, 'base64url')) && String(payload.iss) === String(state.app.id)
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    state.calls.push(`${req.method} ${url.pathname}`)
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    const auth = req.headers.authorization
    const p = url.pathname
    let m
    if (req.method === 'POST' && (m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(p))) {
      if (m[1] !== 'good-code') return send(404, { message: 'Not Found' })
      return send(201, { id: state.app.id, slug: state.app.slug, pem, client_secret: 'cs_secret_value', webhook_secret: 'wh_secret_value' })
    }
    if (p === '/user') {
      if (auth !== `Bearer ${state.pat}`) return send(401, { message: 'Bad credentials' })
      return send(200, { login: 'octo', id: 7, name: 'Octo Cat' })
    }
    if (p === '/app') return jwtOk(auth) ? send(200, { id: state.app.id, slug: state.app.slug }) : send(401, { message: 'bad jwt' })
    if (p === '/app/installations') return jwtOk(auth) ? send(200, state.installations) : send(401, { message: 'bad jwt' })
    if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p))) {
      if (!jwtOk(auth)) return send(401, { message: 'bad jwt' })
      state.tokenSeq++
      return send(201, { token: `ghs_token_${state.tokenSeq}`, expires_at: new Date(Date.now() + state.ttlMs).toISOString() })
    }
    if (p === '/installation/repositories') {
      if (!/^Bearer ghs_token_/.test(auth || '')) return send(401, { message: 'bad token' })
      return send(200, { total_count: state.repos.length, repositories: state.repos.map((full_name) => ({ full_name })) })
    }
    if ((m = /^\/users\/(.+)$/.exec(p))) {
      if (state.userLookupFails) return send(500, { message: 'user lookup failed' })
      return send(200, { login: decodeURIComponent(m[1]), id: 9001 })
    }
    send(404, { message: 'Not Found' })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    state,
    base: `http://127.0.0.1:${server.address().port}`,
    addInstallation: (id = 555, login = 'octo') => state.installations.push({ id, account: { login }, repository_selection: 'selected' }),
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.() }),
  }
}
