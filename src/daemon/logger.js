/**
 * 守护进程日志：写 logs/daemon.log，超过 5MB 轮转一份 .1。
 * 日志里不得出现密钥；调用方只记录引用与错误信息。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const MAX_BYTES = 5 * 1024 * 1024

export function createLogger({ file, level = 'info', echo = false } = {}) {
  let size = 0
  if (file) {
    mkdirSync(dirname(file), { recursive: true })
    try {
      size = statSync(file).size
    } catch {
      size = 0
    }
  }
  const threshold = () => LEVELS[typeof level === 'function' ? level() : level] ?? 20
  const write = (lvl, args) => {
    if (LEVELS[lvl] < threshold()) return
    const msg = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${msg}\n`
    if (echo) (lvl === 'error' || lvl === 'warn' ? process.stderr : process.stdout).write(line)
    if (!file) return
    try {
      if (size > MAX_BYTES) {
        renameSync(file, `${file}.1`)
        size = 0
      }
      appendFileSync(file, line)
      size += Buffer.byteLength(line)
    } catch {
      /* 日志写失败不能影响主流程 */
    }
  }
  return {
    debug: (...a) => write('debug', a),
    info: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a),
    log: (...a) => write('info', a),
  }
}
