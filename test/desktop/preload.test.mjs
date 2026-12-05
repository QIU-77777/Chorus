import test from 'node:test'
import assert from 'node:assert/strict'
import { createPreload } from '../../desktop/preload-api.js'

test('preload 暴露受限的桌面 API', () => {
  const invocations = []
  let exposed
  createPreload({
    contextBridge: { exposeInMainWorld: (name, api) => { exposed = { name, api } } },
    ipcRenderer: {
      invoke: (channel, ...args) => { invocations.push([channel, ...args]); return Promise.resolve('ok') },
      on: () => {},
    },
  })
  assert.equal(exposed.name, 'ocb')
  assert.deepEqual(Object.keys(exposed.api).sort(), [
    'getAutostart', 'getState', 'onStateChanged', 'openAdmin', 'openLogs', 'quit', 'setAutostart', 'startDaemon', 'status', 'stopDaemon',
  ])
})

test('preload 只调用允许的 IPC 通道', async () => {
  const calls = []
  let api
  createPreload({
    contextBridge: { exposeInMainWorld: (name, value) => { api = value } },
    ipcRenderer: {
      invoke: (channel, payload) => { calls.push([channel, payload]); return Promise.resolve() },
      on: () => () => {},
      removeListener: () => {},
    },
  })
  await api.startDaemon()
  await api.stopDaemon()
  await api.status()
  await api.openAdmin()
  await api.openLogs()
  await api.getAutostart()
  await api.setAutostart(true)
  await api.getState()
  await api.quit()
  assert.deepEqual(calls.map(([channel]) => channel), [
    'ocb:daemon:start', 'ocb:daemon:stop', 'ocb:daemon:status', 'ocb:admin:open', 'ocb:logs:open',
    'ocb:autostart:get', 'ocb:autostart:set', 'ocb:state:get', 'ocb:app:quit',
  ])
  assert.deepEqual(calls[6][1], true)
})

test('preload 状态订阅返回取消订阅函数', () => {
  let listener
  let removeListener
  let unsubscribed = false
  let api
  createPreload({
    contextBridge: { exposeInMainWorld: (name, value) => { api = value } },
    ipcRenderer: {
      invoke: async () => {},
      on: (channel, callback) => {
        assert.equal(channel, 'ocb:state-changed')
        listener = callback
      },
      removeListener: (channel, callback) => {
        removeListener = [channel, callback]
        unsubscribed = true
      },
    },
  })
  const states = []
  const stop = api.onStateChanged((state) => states.push(state))
  listener({}, { running: true })
  assert.deepEqual(states, [{ running: true }])
  stop()
  assert.equal(unsubscribed, true)
  assert.deepEqual(removeListener, ['ocb:state-changed', listener])
})
