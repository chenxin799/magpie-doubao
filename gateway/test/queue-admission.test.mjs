import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore, isTerminal } from '../tasks.mjs'

/**
 * 队列准入竞态的确定性回归（不依赖机器负载）：
 *
 * 1. 排队字节在任务离队瞬间同步归还。旧代码里 pump 先 shift 再 await 两次
 *    （persist、emit），到 run(takeInput()) 才还字节；用门控把 pump 卡在
 *    shift 之后的那次 persist 上，就能稳定复现「已离队但字节未还」窗口。
 * 2. 队列深度检查与准入原子。旧代码里 submit 先查 queue.length、两次 await
 *    之后才 push；用门控把并发提交都挤在这个窗口里，深度上限就会被绕过。
 */

const temp = () => mkdtemp(join(tmpdir(), 'doubao-queue-admission-'))

async function cleanup(store, dir) {
  store.stopPruneTimer()
  const until = Date.now() + 5000
  while (Date.now() < until) {
    const busy = store.running || store.queue.length > 0 || store.persists.size > 0
    if (!busy) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) {
    try { await rm(dir, { recursive: true, force: true }); return }
    catch { await new Promise((resolve) => setTimeout(resolve, 10)) }
  }
  await rm(dir, { recursive: true, force: true })
}

async function settle(store, id, ms = 5000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const task = await store.get(id)
    if (task && isTerminal(task.status)) return task
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('task did not settle')
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('排队字节在任务离队瞬间同步归还：在 pump 被卡住时第 3 次提交仍被收下', async () => {
  const dir = await temp()
  const runGate = deferred()
  const store = new TaskStore({
    dir, queueDepthLimit: 0, queueBytesLimit: 900, pruneIntervalMs: 0,
    run: async () => { await runGate.promise; return 'done' },
  })
  await store.ready
  // 把 pump 在 shift 之后的那次 persist 卡住：窗口期内 t1 已离队（status 已是
  // running、queue 已空），旧代码的字节要到 run(takeInput()) 才还，新代码在
  // shift 处已经还了。
  const realPersist = store.persist.bind(store)
  const pumpGate = deferred()
  let pumpHeld = false
  store.persist = (task) => {
    if (!pumpHeld && task.status === 'running') {
      pumpHeld = true
      return pumpGate.promise.then(() => realPersist(task))
    }
    return realPersist(task)
  }
  const body = (c) => ({ pad: c.repeat(350) }) // 单个请求体 360 字节
  try {
    const first = await store.submit(body('a'))
    const until = Date.now() + 5000
    while (store.tasks.get(first.id).status !== 'running' && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(store.tasks.get(first.id).status, 'running', 'pump 应已把 t1 shift 出队列')
    assert.equal(store.queue.length, 0, 't1 离队后队列应为空')
    assert.equal(store.queuedBytes, 0, `离队任务的字节应已归还，实测 ${store.queuedBytes}`)
    await store.submit(body('b'))
    await store.submit(body('c'))
    assert.ok(store.queuedBytes > 600 && store.queuedBytes <= 900, `两个排队请求体在上限内，实测 ${store.queuedBytes}`)
    await assert.rejects(store.submit(body('d')), (error) => error.status === 429)
    runGate.resolve()
    pumpGate.resolve()
    assert.equal((await settle(store, first.id)).status, 'succeeded')
  } finally {
    runGate.resolve()
    pumpGate.resolve()
    await cleanup(store, dir)
  }
})

test('并发提交受深度上限原子约束：上限 1 时三个并发提交恰好收下一个', async () => {
  const dir = await temp()
  const runGate = deferred()
  const store = new TaskStore({
    dir, queueDepthLimit: 1, queueBytesLimit: 0, pruneIntervalMs: 0,
    run: async () => { await runGate.promise; return 'done' },
  })
  await store.ready
  // 卡住提交路径的 persist，让三个并发提交都挤在「检查完、push 前」的窗口里。
  // 旧代码下三者看到的 queue.length 都是 0，全被收下；新代码下预留计数器让
  // 后两个在检查处就被拒。
  const realPersist = store.persist.bind(store)
  const submitGate = deferred()
  store.persist = (task) => {
    if (task.status === 'queued') return submitGate.promise.then(() => realPersist(task))
    return realPersist(task)
  }
  try {
    const pending = [store.submit({ n: 1 }), store.submit({ n: 2 }), store.submit({ n: 3 })]
      .map((p) => p.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error })))
    await new Promise((resolve) => setTimeout(resolve, 100))
    submitGate.resolve()
    const results = await Promise.all(pending)
    assert.equal(results.filter((r) => r.ok).length, 1, `恰好一个被收下，实测 ${JSON.stringify(results.map((r) => r.ok))}`)
    assert.equal(results.filter((r) => !r.ok && r.error?.status === 429).length, 2, '其余两个应回 429')
    assert.equal(store.queueReserved, 0, '准入预留应已全部归还')
    runGate.resolve()
    const admitted = results.find((r) => r.ok).value
    assert.equal((await settle(store, admitted.id)).status, 'succeeded')
  } finally {
    submitGate.resolve()
    runGate.resolve()
    await cleanup(store, dir)
  }
})
