/**
 * 把一次智能体登录（driver.login）的进度整理成登录卡片（src/cards.js 的 loginCard）要的状态。
 * 状态形状：{phase, url, userCode, command, info[], result}；phase 取 starting / url / info / done。
 */
export class LoginSession {
  /** @param {{run:(o:{signal:AbortSignal,onInteraction:(i:object)=>void})=>Promise<any>, onState?:()=>void}} o */
  constructor({ run, onState = () => {} }) {
    this.runFn = run
    this.onState = onState
    this.abort = new AbortController()
    this.state = { phase: 'starting', url: '', userCode: '', command: '', info: [], result: null }
  }

  #set(patch) {
    Object.assign(this.state, patch)
    try {
      this.onState()
    } catch {
      /* 卡片更新失败不影响登录 */
    }
  }

  cancel() {
    this.abort.abort()
  }

  /** @returns {Promise<{kind:'logged_in'|'cancelled'|'failed'|'unsupported', reason?:string, detail?:string}>} */
  async start() {
    let result
    try {
      await this.runFn({
        signal: this.abort.signal,
        onInteraction: (i) => {
          const info = i.message ? [...this.state.info.filter((x) => x !== i.message), i.message] : this.state.info
          this.#set({ phase: i.url ? 'url' : 'info', url: i.url || this.state.url, userCode: i.code || this.state.userCode, command: i.command || this.state.command, info })
        },
      })
      result = { kind: 'logged_in' }
    } catch (err) {
      if (err.code === 'login_cancelled' || this.abort.signal.aborted) result = { kind: 'cancelled' }
      else if (err.code === 'login_unsupported') result = { kind: 'unsupported', detail: err.message }
      else result = { kind: 'failed', reason: err.code === 'login_timeout' ? '等待登录超时' : '登录失败', detail: err.message }
    }
    this.#set({ phase: 'done', result })
    return result
  }
}
