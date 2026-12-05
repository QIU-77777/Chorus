import { envValue } from '../src/brand.js'

/** 选择运行 CLI 的 Node。开发环境使用系统 Node，打包环境复用 Electron。 */
export function resolveNodeRuntime({ packaged, execPath, env = process.env }) {
  if (packaged) {
    return {
      command: execPath,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    }
  }
  return { command: envValue('DESKTOP_NODE', env) || 'node', env: { ...env } }
}
