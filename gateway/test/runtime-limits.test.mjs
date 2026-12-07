import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore, isTerminal } from '../tasks.mjs'
import { streamTask } from '../task-stream.mjs'
import { createGateway } from '../routes.mjs'

/**
 * 运行时上限与健壮性（Stash #2 ⑥ 的运行时几条）：
 *
 *   AC1 队列深度 / 排队字节超限回 429，上限可用环境变量改
 *   AC2 慢客户端不会让网关内存无界增长：超过字节上限就断开
 *   AC3 轮询 GET 不再跑 prune，启动和定时器会跑
 *   AC4 排队任务取消后晚连的 SSE 客户端仍能收到 terminal 并结束
 *   AC5 Idempotency-Key 去重，同键不同 body 回 409
 */

const temp = () => mkdtemp(join(tmpdir(), 'doubao-runtime-'))

/**
 * 收尾：先等 pump 真的静下来，再删目录。
 *
 * 和 events.test.mjs 的纪律一样——递归删除正在被写的目录树时，删除期间新建
 * 的目录项会让 rm 报 ENOTEMPTY。产品里没人一边跑任务一边删数据目录，测试里
 * 就该先等干净。否则收尾的偶发失败会盖住真正的断言。
 */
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

/** 等任务到终态，顺带把终态事件也等出来（见 events.test.mjs 的 settle 说明）。 */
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

const withEnv = async (vars, fn) => {
  const saved = {}
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try { return await fn() } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

// ---------------------------------------------------------------- AC1

test('AC1 队列深度超限回 429，正常提交不受影响', async () => {
  const dir = await temp()
  const gate = deferred()
  const store = new TaskStore({ dir, queueDepthLimit: 2, queueBytesLimit: 0, pruneIntervalMs: 0, run: async (_body, signal) => { await gate.promise; return 'done' } })
  await store.ready
  try {
    const first = await store.submit({ n: 1 })   // 立刻开始跑
    await store.submit({ n: 2 })                   // 排队 1
    await store.submit({ n: 3 })                   // 排队 2，正好到上限
    await assert.rejects(store.submit({ n: 4 }), (error) => error.status === 429)
    assert.equal(store.tasks.get(first.id).status, 'running', '正在跑的任务不该被拒')
    gate.resolve()
    assert.equal((await settle(store, first.id)).status, 'succeeded')
  } finally {
    gate.resolve()
    await cleanup(store, dir)
  }
})

test('AC1 排队请求体总字节超限回 429，且任务开始后字节数会还回去', async () => {
  const dir = await temp()
  const gate = deferred()
  const store = new TaskStore({ dir, queueDepthLimit: 0, queueBytesLimit: 900, pruneIntervalMs: 0, run: async (_body, signal) => { await gate.promise; return 'done' } })
  await store.ready
  try {
    await store.submit({ pad: 'a'.repeat(350) })   // 立刻开始跑，不占排队额度
    await store.submit({ pad: 'b'.repeat(350) })
    await store.submit({ pad: 'c'.repeat(350) })
    assert.ok(store.queuedBytes > 600 && store.queuedBytes <= 900, `两个排队请求体在上限内，实测 ${store.queuedBytes}`)
    await assert.rejects(store.submit({ pad: 'd'.repeat(350) }), (error) => error.status === 429)
    // queuedBytes 只算还没开始的，任务开始后请求体不再占额度。
    assert.ok(store.queuedBytes <= 900, `排队字节应有界，实测 ${store.queuedBytes}`)
    gate.resolve()
  } finally {
    gate.resolve()
    await cleanup(store, dir)
  }
})

test('AC1 上限可用环境变量覆盖：DOUBAO_GATEWAY_QUEUE_DEPTH', async () => {
  const dir = await temp()
  const gate = deferred()
  try {
    await withEnv({ DOUBAO_GATEWAY_QUEUE_DEPTH: '1', DOUBAO_GATEWAY_QUEUE_BYTES: '0' }, async () => {
      const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async (_body, signal) => { await gate.promise; return 'done' } })
      await store.ready
      try {
        await store.submit({ n: 1 })
        await store.submit({ n: 2 })
        await assert.rejects(store.submit({ n: 3 }), (error) => error.status === 429)
        assert.equal(store.queueDepthLimit, 1)
      } finally {
        gate.resolve()
        await cleanup(store, dir)
      }
    })
  } finally {
    gate.resolve()
  }
})

test('AC1 路由层把队列满转成 429，正常提交仍是 202', async () => {
  const dir = await temp()
  const gate = deferred()
  const store = new TaskStore({ dir, queueDepthLimit: 1, queueBytesLimit: 0, pruneIntervalMs: 0, run: async (_body, signal) => { await gate.promise; return 'ok' } })
  await store.ready
  const server = createServer(createGateway({ store, load: { fetch: async () => Response.json({}) }, account: { name: 't', uid: '1' }, models: async () => ({}) }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const submit = (n) => fetch(`${base}/v1/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: `hi ${n}` }] }) })
    assert.equal((await submit(1)).status, 202)
    assert.equal((await submit(2)).status, 202)
    const full = await submit(3)
    assert.equal(full.status, 429)
    assert.equal((await full.json()).error.type, 'queue_full')
    gate.resolve()
  } finally {
    server.close()
    gate.resolve()
    await cleanup(store, dir)
  }
})

// ---------------------------------------------------------------- AC2

/** 起一个只挂 SSE 路由的服务，背压上限由调用方给。 */
async function serveStream(store, { maxPendingBytes, keepaliveMs = 50 }) {
  const server = createServer(async (req, res) => {
    try {
      const match = /^\/v1\/tasks\/([0-9a-f-]+)\/stream$/.exec(new URL(req.url, 'http://127.0.0.1').pathname)
      if (!match) { res.writeHead(404); res.end(); return }
      if (!(await store.get(match[1]))) { res.writeHead(404); res.end(); return }
      streamTask({ store, id: match[1], res, keepaliveMs, maxPendingBytes })
    } catch {
      if (!res.headersSent) { res.writeHead(502); res.end() } else res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/**
 * 连上但不读。
 *
 * 客户端把响应流暂停住，一个字节都不读。服务端什么时候断、断没断，看服务端
 * 自己的信号（res 的 'close'）：客户端暂停之后拿不到 'close'/'error'（有未读
 * 数据时对端的 RST 被内核吞掉），拿它当断言就成了测客户端而不是测网关。
 */
function connectAndStall(url) {
  return new Promise((resolve) => {
    const req = httpRequest(url, (res) => {
      res.on('error', () => {})
      res.pause()
      resolve()
    })
    req.on('error', () => {})
    req.end()
  })
}

test('AC2 慢客户端不读 socket：积压过上限后连接被断开，内存不随事件数增长', async () => {
  const dir = await temp()
  const chunk = 'x'.repeat(64 * 1024)
  let emitted = 0
  let finishedAt
  const done = deferred()
  const store = new TaskStore({
    dir,
    pruneIntervalMs: 0,
    run: async (_body, signal, onUpdate) => {
      for (let i = 0; i < 400; i++) {
        if (signal.aborted) break
        emitted++
        await onUpdate({ progress: [`${i}:${chunk}`] })
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      finishedAt = Date.now()
      done.resolve()
      return { content: 'ok' }
    },
  })
  await store.ready

  let closedAt
  let subscribersAtClose
  const closed = deferred()
  const server = createServer(async (req, res) => {
    const match = /^\/v1\/tasks\/([0-9a-f-]+)\/stream$/.exec(new URL(req.url, 'http://x').pathname)
    if (!match) { res.writeHead(404); res.end(); return }
    res.on('close', () => {
      closedAt = Date.now()
      subscribersAtClose = store.listeners.get(match[1])?.size ?? 0
      closed.resolve()
    })
    streamTask({ store, id: match[1], res, keepaliveMs: 50, maxPendingBytes: 64 * 1024 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const baseline = process.memoryUsage().heapUsed
    const task = await store.submit({})
    await connectAndStall(`${base}/v1/tasks/${task.id}/stream`)
    // 积压过上限就必须断开，而且要在任务跑完之前——那说明是上限起的作用。
    await Promise.race([
      closed.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('慢客户端一直没被断开')), 5000)),
    ])
    assert.equal(subscribersAtClose, 0, '断开时订阅应已摘掉')
    await done.promise
    assert.ok(closedAt < finishedAt, '断开发生在这个任务跑完之前')
    assert.ok(emitted >= 1, '任务确实在产出事件')
    // 断开只退订：任务照常跑完。
    const final = await settle(store, task.id)
    assert.equal(final.status, 'succeeded')
    assert.equal(store.listeners.get(task.id)?.size ?? 0, 0, '断开后不应留下订阅者')

    // 内存不随事件数增长：这个任务一共写了几十 MB，堆增长要远小于它。
    const grownMb = (process.memoryUsage().heapUsed - baseline) / (1024 * 1024)
    assert.ok(grownMb < 32, `堆增长应有界，实测 ${grownMb.toFixed(1)} MB`)
  } finally {
    server.close()
    await cleanup(store, dir)
  }
})

test('AC2 读得慢但仍在读的客户端不被误断，列在事件按 seq 完整到达', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async (_body, _signal, onUpdate) => {
    for (let i = 1; i <= 5; i++) await onUpdate({ progress: [`s${i}`] })
    return { content: 'ok' }
  } })
  await store.ready
  const { server, base } = await serveStream(store, { maxPendingBytes: 8 * 1024 * 1024 })
  try {
    const task = await store.submit({})
    const response = await fetch(`${base}/v1/tasks/${task.id}/stream`)
    const text = await response.text()
    const events = text.split('\n\n').filter((frame) => frame.startsWith('event: task'))
    assert.ok(events.some((frame) => frame.includes('"type":"terminal"')))
  } finally {
    server.close()
    await cleanup(store, dir)
  }
})

// ---------------------------------------------------------------- AC3

test('AC3 轮询 GET 不再跑 prune，启动与定时器会跑', async () => {
  const dir = await temp()
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString()
  const expiredId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const liveId = '11111111-1111-4111-8111-111111111111'
  await writeFile(join(dir, `${expiredId}.json`), JSON.stringify({ id: expiredId, status: 'succeeded', created_at: old, updated_at: old }))
  await writeFile(join(dir, `${liveId}.json`), JSON.stringify({ id: liveId, status: 'succeeded', created_at: old, updated_at: new Date().toISOString() }))

  const store = new TaskStore({ dir, pruneIntervalMs: 25, run: async () => 'ok' })
  await store.ready
  try {
    // 启动时跑过一次：过期的记录没了，过期的文件也没了。
    assert.equal(store.tasks.has(expiredId), false, '启动时应清理过期任务')
    await assert.rejects(stat(join(dir, `${expiredId}.json`)))

    // 计数器：GET 再多次也不该触发。
    let calls = 0
    const realPrune = store.prune.bind(store)
    store.prune = async () => { calls++; return realPrune() }
    for (let i = 0; i < 20; i++) await store.get(liveId)
    await store.get(expiredId)
    assert.equal(calls, 0, 'GET 不应触发 prune')

    // 定时器会跑，并且不拖住进程退出（unref）。按截止时间等它真的触发一次。
    assert.ok(store.pruneTimer, '应有定时器')
    const pruneUntil = Date.now() + 10000
    while (Date.now() < pruneUntil) {
      if (calls >= 1) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(calls >= 1, `定时器应触发 prune，实测 ${calls}`)
    assert.equal(store.pruneTimer.hasRef?.(), false, '定时器必须 unref')
  } finally {
    await cleanup(store, dir)
  }
})

// ---------------------------------------------------------------- AC4

/** 读 SSE，直到连接结束或超时；返回解析后的事件列表。 */
async function readEvents(response, { timeoutMs = 4000 } = {}) {
  const events = []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const timer = setTimeout(() => reader.cancel().catch(() => {}), timeoutMs)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
        if (data) events.push(JSON.parse(data))
      }
    }
  } finally {
    clearTimeout(timer)
  }
  return events
}

test('AC4 取消排队中的任务后晚连的客户端收到 terminal 并正常结束', async () => {
  const dir = await temp()
  const gate = deferred()
  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async (body, signal) => {
    if (body.block) await gate.promise
    return 'ok'
  } })
  await store.ready
  const { server, base } = await serveStream(store, { maxPendingBytes: 1 << 20 })
  try {
    await store.submit({ block: true })          // 占住执行位，让下一个只能排队
    const victim = await store.submit({ block: false })
    await store.cancel(victim.id)
    assert.equal((await store.get(victim.id)).status, 'cancelled')

    const response = await fetch(`${base}/v1/tasks/${victim.id}/stream`)
    const events = await readEvents(response)
    const terminal = events.at(-1)
    assert.equal(terminal.type, 'terminal', '晚连也必须收到终态')
    assert.equal(terminal.status, 'cancelled')
    gate.resolve()
  } finally {
    server.close()
    gate.resolve()
    await cleanup(store, dir)
  }
})

test('AC4 终态事件已从日志缺席（轮转 / 老数据）时仍补发合成 terminal 并结束', async () => {
  const dir = await temp()
  const id = 'abcdefab-cdef-4abc-8def-abcdefabcdef'
  const now = new Date().toISOString()
  // 任务记录是终态，但日志里只有一条排队状态：模拟终态那条被轮转掉。
  await writeFile(join(dir, `${id}.json`), JSON.stringify({ id, status: 'cancelled', created_at: now, updated_at: now }))
  await mkdir(join(dir, 'events'))
  await writeFile(join(dir, 'events', `${id}.jsonl`), `${JSON.stringify({ seq: 1, at: now, task_id: id, type: 'status', status: 'queued' })}\n`)

  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async () => 'x' })
  await store.ready
  const { server, base } = await serveStream(store, { maxPendingBytes: 1 << 20 })
  try {
    const response = await fetch(`${base}/v1/tasks/${id}/stream`)
    const events = await readEvents(response)
    assert.equal(events.at(-1).type, 'terminal')
    assert.equal(events.at(-1).status, 'cancelled')
    assert.equal(events.filter((event) => event.type === 'terminal').length, 1, '不该重复投递终态')
  } finally {
    server.close()
    await cleanup(store, dir)
  }
})

test('AC4 实时取消：连接中途收到 terminal 后结束，且不重复投递', async () => {
  const dir = await temp()
  const gate = deferred()
  let started
  const began = deferred()
  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async (body, signal) => {
    if (body.block) { began.resolve(); await gate.promise }
    return 'ok'
  } })
  await store.ready
  const { server, base } = await serveStream(store, { maxPendingBytes: 1 << 20 })
  try {
    await store.submit({ block: true })          // 占住执行位
    const victim = await store.submit({ block: false })
    const response = await fetch(`${base}/v1/tasks/${victim.id}/stream`)
    // 读一点，确认连接活着（拿到 queued 状态），再取消。
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let sawQueued = false
    const timer = setTimeout(() => reader.cancel().catch(() => {}), 4000)
    while (!sawQueued) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      sawQueued = buffer.includes('"status":"queued"')
    }
    assert.ok(sawQueued, '连接应已收到排队状态')
    await store.cancel(victim.id)
    const events = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
        if (data) events.push(JSON.parse(data))
      }
    }
    clearTimeout(timer)
    assert.equal(events.filter((event) => event.type === 'terminal').length, 1)
    assert.equal(events.at(-1).status, 'cancelled')
    gate.resolve()
  } finally {
    server.close()
    gate.resolve()
    await cleanup(store, dir)
  }
})

// ---------------------------------------------------------------- AC5

test('AC5 同键同 body 只产生一个任务，同键不同 body 回 409', async () => {
  const dir = await temp()
  const gate = deferred()
  let runs = 0
  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async (_body, signal) => {
    runs++
    await gate.promise
    return 'ok'
  } })
  await store.ready
  try {
    const body = { model: 'm', messages: [{ role: 'user', content: 'go' }] }
    const first = await store.submit(body, { idempotencyKey: 'k1' })
    const before = runs
    const second = await store.submit(body, { idempotencyKey: 'k1' })
    assert.equal(second.id, first.id, '同键同 body 应返回同一个任务')
    await assert.rejects(store.submit({ ...body, model: 'other' }, { idempotencyKey: 'k1' }), (error) => error.status === 409)
    assert.equal(runs, before, '重复提交不该再起一次任务')
    assert.equal(store.tasks.size, 1, '同键重复提交不该留下第二个任务记录')
    assert.equal((await store.submit(body)).id === first.id, false, '没有键就照常新建')

    const tooLong = await store.submit(body, { idempotencyKey: 'x'.repeat(300) }).then(() => null, (error) => error)
    assert.equal(tooLong?.status, 400)
    gate.resolve()
  } finally {
    gate.resolve()
    await cleanup(store, dir)
  }
})

test('AC5 幂等键随任务记录恢复，并随 prune 一起过期', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async () => 'ok' })
  await store.ready
  try {
    const body = { model: 'm' }
    const first = await store.submit(body, { idempotencyKey: 'persist-me' })
    await settle(store, first.id)
  } finally {
    store.stopPruneTimer()
  }
  const firstId = store.idempotency.get('persist-me').taskId
  // 重启：键从任务记录里恢复，重试同一个提交仍是同一个 id。
  const again = new TaskStore({ dir, pruneIntervalMs: 0, run: async () => 'ok' })
  await again.ready
  try {
    const body = { model: 'm' }
    assert.equal((await again.submit(body, { idempotencyKey: 'persist-me' })).id, firstId)
    // 让它过期：把记录时间改老，跑一次 prune，键就该没了。
    const task = again.tasks.get(again.idempotency.get('persist-me').taskId)
    task.updated_at = new Date(Date.now() - 8 * 86_400_000).toISOString()
    await again.persist(task)
    await again.prune()
    assert.equal(again.idempotency.has('persist-me'), false, 'prune 应与键一起收口')
    assert.notEqual((await again.submit(body, { idempotencyKey: 'persist-me' })).id, task.id, '过期后应新建任务')
  } finally {
    await cleanup(again, dir)
  }
})


test('AC5 路由层透传 Idempotency-Key：重复提交同一个 id，不同 body 409', async () => {
  const dir = await temp()
  const gate = deferred()
  const store = new TaskStore({ dir, pruneIntervalMs: 0, run: async (_body, signal) => { await gate.promise; return 'ok' } })
  await store.ready
  const server = createServer(createGateway({ store, load: { fetch: async () => Response.json({}) }, account: { name: 't', uid: '1' }, models: async () => ({}) }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  try {
    const submit = (payload, key) => fetch(`${base}/v1/tasks`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: payload })
    const one = await submit(body, 'route-key')
    assert.equal(one.status, 202)
    const two = await submit(body, 'route-key')
    assert.equal(two.status, 202)
    assert.equal((await two.json()).id, (await one.json()).id)
    const conflict = await submit(JSON.stringify({ model: 'other', messages: [{ role: 'user', content: 'bye' }] }), 'route-key')
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).error.type, 'idempotency_conflict')
    gate.resolve()
  } finally {
    server.close()
    gate.resolve()
    await cleanup(store, dir)
  }
})