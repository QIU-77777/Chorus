/**
 * 安全重启助手：由 chorus restart 提前启动，等待旧守护进程退出后再执行 start。
 * 助手必须脱离旧守护进程的进程组，否则 stop 会把它一起终止。
 */
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { envName } from '../brand.js'

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * @param {{waitPid:number, home:string, port:number, scriptPath:string, timeoutMs?:number, out?:(line:string)=>void}} o
 * @returns {Promise<number>}
 */
export async function runRestartHelper({ waitPid, home, port, scriptPath, timeoutMs = 30_000, out = console.log }) {
  const deadline = Date.now() + timeoutMs
  while (alive(waitPid)) {
    if (Date.now() >= deadline) {
      out(`安全重启失败：旧守护进程 pid=${waitPid} 未在 ${Math.round(timeoutMs / 1000)} 秒内退出`)
      return 1
    }
    await sleep(200)
  }
  out(`旧守护进程已退出，正在启动新守护进程（端口 ${port}）`)
  const child = spawn(process.execPath, [scriptPath, 'start', '--no-open', '--home', home, '--port', String(port)], {
    stdio: 'inherit',
    env: { ...process.env, [envName('HOME')]: home },
    windowsHide: true,
  })
  return new Promise((resolve) => {
    child.once('error', (err) => {
      out(`安全重启失败：${err.message}`)
      resolve(1)
    })
    child.once('close', (code) => resolve(code ?? 1))
  })
}
