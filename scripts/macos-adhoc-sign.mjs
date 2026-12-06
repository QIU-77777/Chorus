import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const entitlements = fileURLToPath(new URL('../build/entitlements.mac.plist', import.meta.url))

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 执行失败，退出码 ${result.status}`)
  }
}

export function signAdHoc(appPath) {
  run('/usr/bin/xattr', ['-cr', appPath])
  run('/usr/bin/codesign', [
    '--force', '--deep', '--sign', '-',
    '--options', 'runtime',
    '--entitlements', entitlements,
    appPath,
  ])
  verifyAdHoc(appPath)
}

export function verifyAdHoc(appPath) {
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath])
  const signature = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', appPath], { encoding: 'utf8' })
  if (signature.error) throw signature.error
  if (signature.status !== 0) {
    throw new Error(`无法读取 ad-hoc 签名: ${appPath}`)
  }
  if (!signature.stderr.includes('Signature=adhoc')) {
    throw new Error(`应用缺少 ad-hoc 签名: ${appPath}`)
  }
}

export default function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  if (context.packager.platformSpecificBuildOptions.identity !== null) return
  signAdHoc(`${context.appOutDir}/${context.packager.appInfo.productFilename}.app`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, appPath] = process.argv.slice(2)
  if (!appPath) throw new Error('用法: node scripts/macos-adhoc-sign.mjs <sign|verify> <app路径>')
  if (command === 'sign') signAdHoc(appPath)
  else if (command === 'verify') verifyAdHoc(appPath)
  else throw new Error(`未知命令: ${command}`)
}
