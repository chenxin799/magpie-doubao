import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore, isTerminal } from '../tasks.mjs'
import { streamTask } from '../task-stream.mjs'

/**
 * 任务进度的 SSE 推送（GET /v1/tasks/:id/stream）。
 *
 * 这里起一个真的 HTTP 服务、用真的 fetch 连上，而不是直接调 streamTask
 * 传一个假 res——断连、响应结束、事件分帧这些行为只有走真实连接才测得准。
 */

async function temp() { return mkdtemp(join(tmpdir(), 'doubao-sse-test-')) }

/** 一个能一边慢跑一边报进度的任务：每 30ms 报一步，共 steps 步。 */
function progressRun({ steps = 3, delay = 30, final = 'done' } = {}) {
  return async (_body, signal, onUpdate) => {
    for (let i = 1; i <= steps; i++) {
      if (signal.aborted) break
      await onUpdate({ progress: [`步骤 ${i}`], artifacts: i === steps ? [{ key: 'f', name: 'report.csv', url: 'https://x/y.csv' }] : [] })
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    signal.throwIfAborted?.()
    return { content: final, progress: Array.from({ length: steps }, (_, i) => `步骤 ${i + 1}`), artifacts: [{ key: 'f', name: 'report.csv', url: 'https://x/y.csv' }] }
  }
}

/** 起一个只挂任务相关路由的服务，形状与 server.mjs 一致。 */
async function serve(store) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const stream = /^\/v1\/tasks\/([0-9a-f-]+)\/stream$/.exec(url.pathname)
      if (stream && req.method === 'GET') {
        if (!(await store.get(stream[1]))) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'not found' } }))
          return
        }
        streamTask({ store, id: stream[1], res, keepaliveMs: 50 })
        return
      }
      const one = /^\/v1\/tasks\/([0-9a-f-]+)$/.exec(url.pathname)
      if (one && req.method === 'GET') {
        const task = await store.get(one[1])
        res.writeHead(task ? 200 : 404, { 'content-type': 'application/json' })
        res.end(JSON.stringify(task ?? {}))
        return
      }
      if (one && req.method === 'DELETE') {
        const task = await store.cancel(one[1])
        res.writeHead(task ? 200 : 404, { 'content-type': 'application/json' })
        res.end(JSON.stringify(task ?? {}))
        return
      }
      res.writeHead(404); res.end()
    } catch (error) {
      if (!res.headersSent) { res.writeHead(502); res.end() }
      else res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/** 读 SSE，直到连接结束或超时；返回解析后的事件列表。 */
async function readEvents(response, { timeoutMs = 5000 } = {}) {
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
        if (!data) continue
        events.push(JSON.parse(data))
      }
    }
  } finally {
    clearTimeout(timer)
  }
  return events
}

const settle = async (store, id, ms = 4000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const task = await store.get(id)
    if (task && isTerminal(task.status)) return task
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('task did not reach a terminal state in time')
}

test('SSE 把进度实时推到客户端，终态后服务端主动关连接', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, run: progressRun({ steps: 3, delay: 40 }) })
  await store.ready
  const { server, base } = await serve(store)
  try {
    const task = await store.submit({})
    const started = Date.now()
    const response = await fetch(`${base}/v1/tasks/${task.id}/stream`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)

    // 客户端还在读的时候，任务就已经在跑了：进度是边跑边推过来的。
    const events = await readEvents(response)
    const elapsed = Date.now() - started

    const types = events.map((event) => event.type)
    assert.ok(types.includes('status'), '应推送状态变化')
    assert.ok(types.includes('progress'), '应推送进度增量')
    assert.ok(types.includes('terminal'), '应推送终态')

    // 进度真的到过客户端，并且是逐步来的（不是最后一次性补齐）
    const steps = events.filter((event) => event.type === 'progress').map((event) => event.progress.at(-1))
    assert.deepEqual(steps, ['步骤 1', '步骤 2', '步骤 3'])

    const terminal = events.at(-1)
    assert.equal(terminal.type, 'terminal')
    assert.equal(terminal.status, 'succeeded')
    assert.equal(terminal.result.content, 'done')
    assert.equal(terminal.result.artifacts[0].name, 'report.csv')

    // 终态之后响应确实结束了（readEvents 靠 done 才返回），且没等到超时。
    assert.ok(elapsed < 4000, `终态后应立刻结束，实测 ${elapsed}ms`)
    // seq 单调递增：回放 + 实时推送不会乱序或重号。
    const seqs = events.map((event) => event.seq)
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
    assert.equal(new Set(seqs).size, seqs.length, '同一事件不应重复推送')
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('建连时先补发已经发生的事件（晚连也能拿到前面几步）', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, run: progressRun({ steps: 3, delay: 60 }) })
  await store.ready
  const { server, base } = await serve(store)
  try {
    const task = await store.submit({})
    // 等进度走了一部分再连：这些步骤只能从回放里来。
    await new Promise((resolve) => setTimeout(resolve, 150))
    const response = await fetch(`${base}/v1/tasks/${task.id}/stream`)
    const events = await readEvents(response)
    const steps = events.filter((event) => event.type === 'progress').map((event) => event.progress.at(-1))
    assert.deepEqual(steps, ['步骤 1', '步骤 2', '步骤 3'], '回放 + 实时推送应拼成完整序列，不重不漏')
    assert.equal(events.at(-1).status, 'succeeded')
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('客户端断开不会取消任务：任务照常跑完', async () => {
  const dir = await temp()
  let body
  let finished
  const done = new Promise((resolve) => { finished = resolve })
  const store = new TaskStore({
    dir,
    run: async (_body, signal, onUpdate) => {
      body = _body
      assert.equal(signal.aborted, false, '断开 SSE 不能 abort 任务')
      for (let i = 1; i <= 4; i++) {
        await onUpdate({ progress: [`步骤 ${i}`] })
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      finished()
      return { content: 'finished anyway' }
    },
  })
  await store.ready
  const { server, base } = await serve(store)
  try {
    const task = await store.submit({ model: 'm' })
    const controller = new AbortController()
    const response = await fetch(`${base}/v1/tasks/${task.id}/stream`, { signal: controller.signal })
    // 读一条就断，模拟客户端拿到一点进度就关页面。
    const reader = response.body.getReader()
    await reader.read()
    controller.abort()
    await reader.cancel().catch(() => {})

    // 任务必须继续跑完，而不是被这次断开连带取消。
    await done
    const final = await settle(store, task.id)
    assert.equal(final.status, 'succeeded', 'SSE 断开不能把任务变成 interrupted/cancelled')
    assert.equal(final.result.content, 'finished anyway')
    assert.equal(final.cancellation, undefined, '断开不应写入取消标记')
    // 断开也把订阅摘掉了。
    assert.equal(store.listeners.get(task.id)?.size ?? 0, 0, '断开后不应留下订阅者')
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('不存在的任务返回 404，且不会挂住连接', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, run: async () => 'x' })
  await store.ready
  const { server, base } = await serve(store)
  try {
    const response = await fetch(`${base}/v1/tasks/22222222-2222-4222-8222-222222222222/stream`)
    assert.equal(response.status, 404)
    await response.text()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})