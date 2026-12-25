#!/usr/bin/env node
/**
 * 管理后台删除操作与桥接进程的状态同步（离线测试）。
 *   node scripts/test-state-sync.mjs
 *
 * 背景：state.json 的唯一写者是桥接进程（Store 全量内存 + 300ms 防抖落盘），
 * 管理后台直接删掉文件里的一个绑定，会被下一次落盘原样写回。同步规则是单向的：
 * 只把「磁盘上已不存在的绑定」从内存删掉，不把磁盘内容灌进内存——桥接自己的
 * 新增与 queue/inflight/sessionSeq 等运行时状态因此不会丢。
 *
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) {
    pass++
    console.log(`✅ ${name}`)
  } else {
    fail++
    console.log(`❌ ${name} ${extra}`)
  }
}

const REPO = fileURLToPath(new URL('..', import.meta.url))
const { Store } = await import(pathToFileURL(join(REPO, 'src', 'store.js')).href)

/** 写一份 state.json（模拟桥接自己的落盘或管理后台的修改）。
 *  传对象就序列化；传字符串就原样写（用来构造损坏文件） */
function writeState(path, data) {
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf8')
}

/** 等一个条件成立，最多 ms 毫秒。fs.watch 是异步的，集成用例靠它 */
async function waitFor(cond, ms = 3000) {
  const t0 = Date.now()
  for (;;) {
    if (cond()) return true
    if (Date.now() - t0 > ms) return false
    await new Promise((r) => setTimeout(r, 20))
  }
}

const baseChats = () => ({
  'oc_chat_a': { key: 'oc_chat_a', chatId: 'oc_chat_a', sessionId: 'ses_a', directory: '/tmp/a', updatedAt: 1 },
  'root:om_thread_b': { key: 'root:om_thread_b', chatId: 'oc_chat_b', replyTo: 'om_thread_b', sessionId: 'ses_b', directory: '/tmp/b', updatedAt: 2 },
})

try {
  // ---------- 1. Store 单向同步 ----------
  {
    const dir = mkdtempSync(join(tmpdir(), 'chorus-sync-'))
    const path = join(dir, 'state.json')
    writeState(path, { version: 1, chats: baseChats() })
    const st = new Store(path)
    // 单元断言不受异步监听干扰（监听触发后的行为在本节末尾单独测）
    st.watcher?.close()
    ok(Object.keys(st.data.chats).length === 2, 'Store 加载到两个绑定')

    // 外部（管理后台）删掉一个绑定：内存跟上
    writeState(path, { version: 1, chats: { 'oc_chat_a': baseChats()['oc_chat_a'] } })
    ok(st.syncExternalDeletes() === true, '磁盘上少的绑定被同步删除')
    ok(!('root:om_thread_b' in st.data.chats), '被删的绑定从内存消失')
    ok('oc_chat_a' in st.data.chats, '磁盘上还在的绑定保留')

    // 反向不传播：内存里有、还没落盘的（桥接刚建的绑定）保留。判据是
    // knownKeys——只用「磁盘上没有」区分会把桥接未落盘的新绑定误删
    st.set('oc_new', { sessionId: 'ses_new', directory: '/tmp/new' })
    writeState(path, { version: 1, chats: { 'oc_chat_a': baseChats()['oc_chat_a'] } })
    ok(st.syncExternalDeletes() === false, '没有新的外部删除时返回无变更')
    ok('oc_new' in st.data.chats, '桥接自己刚建、未落盘的绑定不被同步清掉')

    // 落盘后新绑定进入 knownKeys：此后它再被外部删掉，照样能同步
    st.flush()
    const flushed = JSON.parse(readFileSync(path, 'utf8'))
    ok('oc_new' in flushed.chats, 'flush 把新绑定写回磁盘')
    writeState(path, { version: 1, chats: { 'oc_chat_a': baseChats()['oc_chat_a'] } })
    ok(st.syncExternalDeletes() === true, '落盘后的绑定被外部删除同样同步')
    ok(!('oc_new' in st.data.chats), '落盘后被删的绑定从内存消失')

    // 磁盘读不到 / 解析失败 / 形状不对：不动内存
    const before = Object.keys(st.data.chats).join(',')
    rmSync(path)
    ok(st.syncExternalDeletes() === false, 'state.json 不存在时不做任何事')
    ok(Object.keys(st.data.chats).join(',') === before, '读不到磁盘时内存原样保留')
    writeState(path, '{ 坏掉的 json')
    ok(st.syncExternalDeletes() === false, 'state.json 解析失败时不做任何事')
    ok(Object.keys(st.data.chats).join(',') === before, '解析失败时内存原样保留')
    writeState(path, { version: 1, chats: 'not-an-object' })
    ok(st.syncExternalDeletes() === false, 'chats 形状不对时不做任何事')
    ok(Object.keys(st.data.chats).join(',') === before, '形状不对时内存原样保留')

    // flush 吸收外部删除：防抖窗口里后台删的 key，不能被子进程写回
    writeState(path, { version: 1, chats: baseChats() })
    const st2 = new Store(path)
    st2.watcher?.close()
    st2.set('oc_fresh', { sessionId: 'ses_fresh', directory: '/tmp/fresh' }) // 内存脏了
    const withoutB = { version: 1, chats: { 'oc_chat_a': baseChats()['oc_chat_a'] } }
    writeState(path, withoutB) // 后台同时删掉 root:om_thread_b
    st2.flush()
    const afterFlush = JSON.parse(readFileSync(path, 'utf8'))
    ok(!('root:om_thread_b' in afterFlush.chats), 'flush 先把外部删除吸收进内存再落盘，删除不被写回')
    ok('oc_fresh' in afterFlush.chats, 'flush 不丢桥接自己未落盘的新绑定')
    ok('oc_chat_a' in afterFlush.chats, 'flush 保留其余绑定')

    // 目录监听：外部改写文件后内存自动跟上（不显式调 syncExternalDeletes）
    writeState(path, { version: 1, chats: baseChats() })
    const st3 = new Store(path)
    ok(Object.keys(st3.data.chats).length === 2, '新 Store 读到两个绑定')
    // macOS 的 FSEvents 在 fs.watch 刚建立的几十毫秒里会漏掉事件（CI 运行器上实测 3 秒都等不到），
    // 所以先留出监听就绪的时间，并且在等待期间每 400ms 重写一次同样的内容再触发一轮事件。
    // 断言不变：只在没有显式调用 syncExternalDeletes 的前提下，内存必须自己跟上磁盘
    await new Promise((r) => setTimeout(r, 300))
    writeState(path, withoutB)
    let lastWrite = Date.now()
    ok(
      await waitFor(() => {
        if (Date.now() - lastWrite > 400) {
          writeState(path, withoutB)
          lastWrite = Date.now()
        }
        return !('root:om_thread_b' in st3.data.chats)
      }, 8000),
      '监听触发后内存同步删除',
    )
    ok('oc_chat_a' in st3.data.chats, '监听同步不误删其余绑定')

    rmSync(dir, { recursive: true, force: true })
  }
} catch (err) {
  fail++
  console.log(`❌ 测试本身出错: ${err.stack || err.message}`)
}

console.log()
if (fail) {
  console.log(`❌ 有失败：${pass} 通过 / ${fail} 失败`)
  process.exit(1)
} else {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
}
