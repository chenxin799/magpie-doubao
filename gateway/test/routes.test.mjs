import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore } from '../tasks.mjs'
import { createGateway } from '../routes.mjs'

/**
 * 路由层：/v1/tasks/:id/stream 真的挂在网关的路由表里。
 *
 * 路由表单独放在 routes.mjs 就是为了这里——server.mjs 一 import 就要读保管库、
 * 开监听，不适合拿来测。这里用同一份 createGateway，配上自己的 store。
 */

test('网关路由表挂了 SSE 端点，且 404 / 事件头都正确', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubao-route-test-'))
  const store = new TaskStore({ dir, run: async () => ({ content: 'ok' }) })
  await store.ready
  const server = createServer(createGateway({ store, load: { fetch: async () => Response.json({}) }, account: { name: 't', uid: '1' }, models: async () => ({ object: 'list', data: [] }) }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // 不存在的任务：404 且立刻结束，不会挂住。
    const missing = await fetch(`${base}/v1/tasks/66666666-6666-4666-8666-666666666666/stream`)
    assert.equal(missing.status, 404)
    await missing.text()

    // 真的任务：SSE 头正确，并且能读到终态。
    const task = await store.submit({})
    const response = await fetch(`${base}/v1/tasks/${task.id}/stream`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    assert.equal(response.headers.get('cache-control'), 'no-cache')
    assert.equal(response.headers.get('x-accel-buffering'), 'no')
    const text = await response.text()
    const events = text.split('\n\n').filter((frame) => frame.startsWith('event: task'))
      .map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data:')).slice(5).trim()))
    assert.ok(events.some((event) => event.type === 'status'))
    assert.ok(events.some((event) => event.type === 'terminal' && event.status === 'succeeded'))
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('普通 GET /v1/tasks/:id 没有被 SSE 路由吃掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doubao-route-test2-'))
  const store = new TaskStore({ dir, run: async () => ({ content: 'ok' }) })
  await store.ready
  const server = createServer(createGateway({ store, load: { fetch: async () => Response.json({}) }, account: { name: 't', uid: '1' }, models: async () => ({ object: 'list', data: [] }) }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  let task
  try {
    task = await store.submit({})
    const response = await fetch(`${base}/v1/tasks/${task.id}`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /application\/json/)
    const body = await response.json()
    assert.equal(body.id, task.id)
  } finally {
    server.close()
    // 等这次运行真的收完尾再删目录：pump() 还在写事件，删了目录会和它抢。
    // 判据是终态事件已落日志，而不是只看状态——状态先变、事件后写。按截止时间轮询。
    const until = Date.now() + 10000
    while (Date.now() < until) {
      const events = await store.replay(task.id).catch(() => [])
      if (events.some((event) => event.type === 'terminal')) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await settleRemove(dir)
  }
})

/**
 * 删临时目录，被在途写重建了就重删。
 * 递归删除正在被写的目录树时，删除期间出现的目录项会让 rm 报 ENOTEMPTY；
 * 有界重试让它不至于掩盖真正的断言失败。
 */
async function settleRemove(dir) {
  for (let i = 0; i < 20; i++) {
    try { await rm(dir, { recursive: true, force: true }); return }
    catch { await new Promise((resolve) => setTimeout(resolve, 10)) }
  }
  await rm(dir, { recursive: true, force: true })
}