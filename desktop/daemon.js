import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DEFAULT_CLI_PATH = fileURLToPath(new URL('../bin/chorus.js', import.meta.url))

function execute(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error,
      })
    })
  })
}

/** 通过现有 CLI 管理守护进程；应用只消费命令结果，不读写用户配置。 */
export function createDaemonController({
  cliPath = DEFAULT_CLI_PATH,
  runtime,
  env = process.env,
  run = execute,
}) {
  if (!runtime?.command) throw new TypeError('缺少 Node 运行时')

  async function invoke(args, timeout = 30_000) {
    const result = await run(runtime.command, [cliPath, ...args], {
      env: { ...env, ...runtime.env },
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
    })
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    if (result.code !== 0) {
      throw new Error(output || result.error?.message || `CLI 退出码 ${result.code}`, { cause: result.error })
    }
    return { ...result, output }
  }

  return {
    async start() {
      return invoke(['start', '--no-open'], 45_000)
    },
    async stop() {
      return invoke(['stop'], 30_000)
    },
    async status() {
      try {
        const result = await invoke(['status'])
        const match = /pid=(\d+)\s+端口=(\d+)\s+版本=(\S+)/.exec(result.output)
        if (!match) throw new Error(`无法识别守护进程状态：${result.output}`)
        return { running: true, pid: Number(match[1]), port: Number(match[2]), version: match[3], output: result.output }
      } catch (error) {
        if (/^未运行$/m.test(error.message)) return { running: false, output: '未运行' }
        throw error
      }
    },
    async open() {
      const result = await invoke(['open', '--no-open'])
      const match = /https?:\/\/\S+\/auth\/exchange\?token=\S+/.exec(result.output)
      if (!match) throw new Error(`无法取得管理页面链接：${result.output}`)
      return match[0]
    },
  }
}
