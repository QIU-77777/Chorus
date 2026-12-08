/**
 * 测试预载：把 /usr/bin/security 的 generic-password 读写重定向到临时 JSON 文件。
 * 只在设置 CHORUS_TEST_KEYCHAIN_FILE 时生效，避免测试访问真实登录钥匙串。
 */
const childProcess = require('node:child_process')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { readFileSync, writeFileSync } = require('node:fs')

const originalSpawn = childProcess.spawn
const fileEnv = 'CHORUS_TEST_KEYCHAIN_FILE'

function keychainFile(env) {
  const file = env?.[fileEnv] || process.env[fileEnv]
  if (!file) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return { file, items: parsed.items || {} }
  } catch {
    return { file, items: {} }
  }
}

function saveKeychain(state) {
  writeFileSync(state.file, JSON.stringify({ version: 1, items: state.items }))
}

function argValue(args, flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : ''
}

function fakeSecurity(args, options = {}) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.pid = 0
  child.kill = () => true
  child.stdin.on('error', () => {})

  const state = keychainFile(options.env || process.env)
  let input = ''
  child.stdin.on('data', (chunk) => { input += chunk.toString('utf8') })

  const finish = (code, stdout = '', stderr = '') => {
    process.nextTick(() => {
      if (stdout) child.stdout.write(stdout)
      if (stderr) child.stderr.write(stderr)
      child.stdout.end()
      child.stderr.end()
      child.emit('close', code)
    })
  }

  if (!state) {
    finish(1, '', 'fake-security: CHORUS_TEST_KEYCHAIN_FILE is required\n')
    return child
  }

  if (args[0] === '-i') {
    child.stdin.on('end', () => {
      const match = /^add-generic-password\s+-U\s+-s\s+"([^"]*)"\s+-a\s+"([^"]*)"\s+-w\s+"([^"]*)"\s*$/m.exec(input.trim())
      if (!match) {
        finish(2, '', 'fake-security: invalid add-generic-password input\n')
        return
      }
      state.items[`${match[1]}\n${match[2]}`] = match[3]
      saveKeychain(state)
      finish(0)
    })
    return child
  }

  if (args[0] === 'find-generic-password') {
    const key = `${argValue(args, '-s')}\n${argValue(args, '-a')}`
    const value = state.items[key]
    if (value == null) finish(44, '', 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n')
    else finish(0, `${value}\n`)
    return child
  }

  if (args[0] === 'delete-generic-password') {
    const key = `${argValue(args, '-s')}\n${argValue(args, '-a')}`
    if (state.items[key] == null) finish(44, '', 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n')
    else {
      delete state.items[key]
      saveKeychain(state)
      finish(0)
    }
    return child
  }

  finish(2, '', `fake-security: unsupported command ${args[0]}\n`)
}

childProcess.spawn = function patchedSpawn(file, args, options) {
  if (file === '/usr/bin/security' && (options?.env?.[fileEnv] || process.env[fileEnv])) {
    return fakeSecurity(args || [], options)
  }
  return originalSpawn.call(this, file, args, options)
}
