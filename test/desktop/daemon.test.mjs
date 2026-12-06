import test from 'node:test'
import assert from 'node:assert/strict'
import { createDaemonController } from '../../desktop/daemon.js'

function fixture({ status = { code: 0, stdout: '运行中  pid=42  端口=18733  版本=0.1.0\n' } } = {}) {
  const calls = []
  const controller = createDaemonController({
    cliPath: '/package/bin/chorus.js',
    runtime: { command: '/electron', env: { ELECTRON_RUN_AS_NODE: '1' } },
    env: { CHORUS_HOME: '/custom/chorus', PATH: '/usr/bin' },
    run: async (command, args, options) => {
      calls.push({ command, args, options })
      return status
    },
  })
  return { controller, calls }
}

test('start 复用 CLI 且不自动打开外部浏览器', async () => {
  const { controller, calls } = fixture({ status: { code: 0, stdout: 'Chorus 已启动，端口 18733\n' } })
  const result = await controller.start()
  assert.match(result.output, /已启动/)
  assert.deepEqual(calls[0].args, ['/package/bin/chorus.js', 'start', '--no-open'])
  assert.equal(calls[0].command, '/electron')
  assert.equal(calls[0].options.env.CHORUS_HOME, '/custom/chorus')
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(calls[0].options.windowsHide, true)
})

test('status 解析守护进程信息', async () => {
  const { controller } = fixture()
  assert.deepEqual(await controller.status(), {
    running: true,
    pid: 42,
    port: 18733,
    version: '0.1.0',
    output: '运行中  pid=42  端口=18733  版本=0.1.0',
  })
})

test('status 识别未运行状态', async () => {
  const { controller } = fixture({ status: { code: 3, stdout: '未运行\n' } })
  assert.deepEqual(await controller.status(), { running: false, output: '未运行' })
})

test('stop 复用 CLI', async () => {
  const { controller, calls } = fixture({ status: { code: 0, stdout: '已停止\n' } })
  assert.equal((await controller.stop()).output, '已停止')
  assert.deepEqual(calls[0].args, ['/package/bin/chorus.js', 'stop'])
})

test('open 返回 CLI 签发的一次性管理页链接', async () => {
  const { controller, calls } = fixture({ status: { code: 0, stdout: '管理页面（一次性链接，10 分钟内有效）：\nhttp://127.0.0.1:18733/auth/exchange?token=abc\n' } })
  assert.equal(await controller.open(), 'http://127.0.0.1:18733/auth/exchange?token=abc')
  assert.deepEqual(calls[0].args, ['/package/bin/chorus.js', 'open', '--no-open'])
})

test('CLI 非零退出码转为可展示的错误', async () => {
  const { controller } = fixture({ status: { code: 1, stdout: '', stderr: '启动失败' } })
  await assert.rejects(controller.start(), /启动失败/)
})

test('CLI 没有输出时保留进程错误详情和原因', async () => {
  const cause = new Error('spawn Chorus.exe ENOENT')
  const { controller } = fixture({ status: { code: 1, stdout: '', stderr: '', error: cause } })
  await assert.rejects(controller.start(), (error) => {
    assert.match(error.message, /spawn Chorus\.exe ENOENT/)
    assert.equal(error.cause, cause)
    return true
  })
})

test('未设置 CHORUS_HOME 时保留系统默认数据目录', async () => {
  const calls = []
  const controller = createDaemonController({
    cliPath: '/bin/chorus.js',
    runtime: { command: 'node', env: {} },
    env: { PATH: '/usr/bin' },
    run: async (command, args, options) => {
      calls.push(options.env)
      return { code: 3, stdout: '未运行' }
    },
  })
  await controller.status()
  assert.equal('CHORUS_HOME' in calls[0], false)
})
