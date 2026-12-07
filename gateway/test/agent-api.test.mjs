import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore } from '../tasks.mjs'
import { createGateway } from '../routes.mjs'

/**
 * agent 会撞的缺口：任务列表、/health 运行态、错误透传、MCP 工具。
 *
 * 这里起真的网关服务、真的 fetch；MCP 用真的子进程走 stdio，
 * 因为它的问题（错误字符串、方法分派、超时）只有跨进程才测得准。
 */

async function temp() { return mkdtemp(join(tmpdir(), 'doubao-agent-api-')) }

 /** 起一个挂在指定 store 上的网关；overrides 用来注入会抛错的 store / load。 */
async function serveGateway({ store, load, models } = {}) {
  const server = createServer(createGateway({
    store,
    load: load ?? { fetch: async () => Response.json({}) },
    account: { name: 't', uid: '1' },
    models: models ?? (async () => ({ object: 'list', data: [] })),
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/** 一个可控放行的任务：任务卡在 gate 上，好让排队 / 在跑的状态稳定可断言。 */
function gatedRun() {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const run = async () => { await gate; return { content: 'ok' } }
  return { run, release }
}

const settle = async (store, ids, ms = 10000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const tasks = await Promise.all(ids.map((id) => store.get(id)))
    if (tasks.every((task) => ['succeeded', 'failed', 'cancelled', 'interrupted', 'clarification_required'].includes(task.status))) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('GET /v1/tasks 分页、按状态过滤、limit 上限、非法 cursor 回 400', async () => {
  const dir = await temp()
  const { run, release } = gatedRun()
  const store = new TaskStore({ dir, run })
  await store.ready
  const { server, base } = await serveGateway({ store })
  const ids = []
  try {
    const first = await store.submit({ model: 'm1', messages: [{ role: 'user', content: '第一件任务' }] })
    ids.push(first.id)
    for (const text of ['第二件任务', '第三件任务']) {
      const submitted = await store.submit({ model: 'm2', messages: [{ role: 'user', content: text }] })
      ids.push(submitted.id)
    }

    // 默认 limit 20，返回任务摘要字段，不返回完整 messages。
    const all = await (await fetch(`${base}/v1/tasks`)).json()
    assert.equal(all.object, 'list')
    assert.equal(all.data.length, 3)
    assert.equal(all.limit, 20)
    assert.equal(all.next_cursor, null)
    for (const item of all.data) {
      assert.ok(item.id && item.status && item.created_at)
      assert.ok(['m1', 'm2'].includes(item.model))
      assert.match(item.summary, /件任务/)
      assert.equal(item.messages, undefined)
    }

    // limit 上限 100：请求 1000 也只按 100 算。
    const capped = await (await fetch(`${base}/v1/tasks?limit=1000`)).json()
    assert.equal(capped.limit, 100)

    // 分页：cursor 是上一页最后一条的 id，跨页不重不漏。
    const page1 = await (await fetch(`${base}/v1/tasks?limit=2`)).json()
    assert.equal(page1.data.length, 2)
    assert.equal(page1.next_cursor, page1.data[1].id)
    const page2 = await (await fetch(`${base}/v1/tasks?limit=2&cursor=${page1.next_cursor}`)).json()
    assert.equal(page2.data.length, 1)
    assert.equal(page2.next_cursor, null)
    assert.deepEqual(
      [...page1.data, ...page2.data].map((item) => item.id).sort(),
      [...ids].sort(),
    )

    // 按状态过滤：一个在跑，两个排队。
    const queued = await (await fetch(`${base}/v1/tasks?status=queued`)).json()
    assert.equal(queued.data.length, 2)
    assert.ok(queued.data.every((item) => item.status === 'queued'))
    const running = await (await fetch(`${base}/v1/tasks?status=running`)).json()
    assert.equal(running.data.length, 1)
    assert.equal(running.data[0].id, ids[0])

    // 越界 cursor 选了 400（不静默当从头开始）。
    const bad = await fetch(`${base}/v1/tasks?cursor=not-a-task-id`)
    assert.equal(bad.status, 400)
    const badBody = await bad.json()
    assert.equal(badBody.error.code, 'invalid_cursor')
    assert.equal(badBody.error.field, 'cursor')

    release()
    await settle(store, ids)
    const done = await (await fetch(`${base}/v1/tasks?status=succeeded`)).json()
    assert.equal(done.data.length, 3)
    assert.ok(done.data.every((item) => Boolean(item.completed_at)))
  } finally {
    release()
    server.close()
    await settle(store, ids)
    await rm(dir, { recursive: true, force: true })
  }
})

test('/health 带上队列深度、在跑任务、日志字节数，且不含凭据或完整请求体', async () => {
  const dir = await temp()
  const { run, release } = gatedRun()
  const store = new TaskStore({ dir, run })
  await store.ready
  const { server, base } = await serveGateway({ store })
  const ids = []
  try {
    ids.push((await store.submit({ model: 'm', messages: [{ role: 'user', content: '你好' }] })).id)
    ids.push((await store.submit({ model: 'm', messages: [{ role: 'user', content: '第二件' }] })).id)

    const response = await fetch(`${base}/health`)
    assert.equal(response.status, 200)
    const raw = await response.text()
    const health = JSON.parse(raw)
    assert.equal(health.ok, true)
    assert.equal(health.queue_depth, 1)
    assert.equal(health.running, 1)
    assert.deepEqual(health.running_ids, [ids[0]])
    assert.equal(typeof health.log_bytes, 'number')
    assert.ok(health.log_bytes > 0, '事件已经落过日志')

    // 只回运行态：完整请求体、cookie、authorization 都不能出现。
    assert.doesNotMatch(raw, /cookie/i)
    assert.doesNotMatch(raw, /authorization/i)
    assert.doesNotMatch(raw, /"messages"/)
    assert.doesNotMatch(raw, /你好/)
  } finally {
    release()
    server.close()
    await settle(store, ids)
    await rm(dir, { recursive: true, force: true })
  }
})

test('插件错误原样透传：400 incompatible_task_mode 的状态码与错误码都在', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, run: async () => 'ok' })
  await store.ready
  // 真实链路里插件在任务提交阶段拒绝时，网关拿到的是带 status / code 的错误。
  const rejecting = {
    submit: async () => {
      throw Object.assign(
        new Error('豆包工作任务模式不能和 OpenAI tools 或 response_format 同时使用。'),
        { status: 400, code: 'incompatible_task_mode' },
      )
    },
    get: async () => undefined,
    cancel: async () => undefined,
    overview: store.overview.bind(store),
    list: async () => ({ object: 'list', data: [], next_cursor: null, limit: 20 }),
  }
  const { server, base } = await serveGateway({ store: rejecting })
  try {
    const response = await fetch(`${base}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{}] }),
    })
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error.code, 'incompatible_task_mode')
    assert.equal(body.error.type, 'incompatible_task_mode')
    assert.match(body.error.message, /incompatible_task_mode|tools/i)
    assert.doesNotMatch(body.error.message, /gateway request failed/)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('真实请求带 tools 时同步回 400 incompatible_task_mode，不进队列', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, run: async () => 'ok' })
  await store.ready
  const { server, base } = await serveGateway({ store })
  try {
    const response = await fetch(`${base}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function' }] }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'incompatible_task_mode')
    // 被拒的请求不该留下任务。
    assert.equal((await (await fetch(`${base}/v1/tasks`)).json()).data.length, 0)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('POST /v1/tasks 缺 model 或 messages 回 400 并指明字段', async () => {
  const dir = await temp()
  const store = new TaskStore({ dir, run: async () => 'ok' })
  await store.ready
  const { server, base } = await serveGateway({ store })
  try {
    const noModel = await fetch(`${base}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(noModel.status, 400)
    const modelBody = await noModel.json()
    assert.equal(modelBody.error.field, 'model')
    assert.match(modelBody.error.message, /model/)

    const noMessages = await fetch(`${base}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm' }),
    })
    assert.equal(noMessages.status, 400)
    const messagesBody = await noMessages.json()
    assert.equal(messagesBody.error.field, 'messages')
    assert.match(messagesBody.error.message, /messages/)

    // 校验失败不该在 store 里留下任务。
    assert.equal((await fetch(`${base}/v1/tasks`)).status, 200)
    assert.equal((await (await fetch(`${base}/v1/tasks`)).json()).data.length, 0)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

/** 假网关：只实现 MCP 需要的几个接口，并记录调用次数制造「先 running 后 succeeded」。 */
async function fakeGateway() {
  let polls = 0
  const server = createServer(async (req, res) => {
    req.resume()
    const url = new URL(req.url, 'http://127.0.0.1')
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.method === 'GET' && url.pathname === '/v1/tasks') {
      return send(200, { object: 'list', data: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'succeeded' }], next_cursor: null, limit: 20 })
    }
    if (req.method === 'POST' && url.pathname === '/v1/tasks') {
      return send(400, { error: { message: '豆包工作任务模式不能和 OpenAI tools 或 response_format 同时使用。', type: 'incompatible_task_mode', code: 'incompatible_task_mode' } })
    }
    const one = /^\/v1\/tasks\/([0-9a-z-]+)$/.exec(url.pathname)
    if (one && req.method === 'GET') {
      polls += 1
      return send(200, { id: one[1], status: polls < 3 ? 'running' : 'succeeded', result: { content: 'done' } })
    }
    if (one && req.method === 'DELETE') return send(200, { id: one[1], status: 'cancelled' })
    send(404, { error: { message: 'not found', code: 'not_found' } })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/** 起 MCP stdio 子进程，按 id 收发 JSON-RPC。 */
async function mcpClient(gatewayUrl) {
  const child = spawn(process.execPath, [new URL('../mcp-stdio.mjs', import.meta.url).pathname], {
    env: { ...process.env, DOUBAO_GATEWAY_URL: gatewayUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  let nextId = 1
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} 超时`)) }, 15_000)
    pending.set(id, (message) => { clearTimeout(timer); resolve(message) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  await request('initialize', { protocolVersion: '2024-11-05' })
  return { child, request, close: () => { child.stdin.end(); child.kill() } }
}

test('MCP：tools/list 五个工具、list / wait 可用、ping 与 resources/list 不报错', async () => {
  const gateway = await fakeGateway()
  const client = await mcpClient(gateway.base)
  try {
    assert.deepEqual((await client.request('ping', {})).result, {})
    assert.deepEqual((await client.request('resources/list', {})).result, { resources: [] })

    const listed = await client.request('tools/list', {})
    const names = listed.result.tools.map((tool) => tool.name)
    assert.deepEqual(names.sort(), [
      'doubao_cancel_task',
      'doubao_get_task',
      'doubao_list_tasks',
      'doubao_submit_task',
      'doubao_wait_task',
    ])

    const list = await client.request('tools/call', { name: 'doubao_list_tasks', arguments: { status: 'succeeded', limit: 5 } })
    assert.equal(list.result.isError, false)
    const listPayload = JSON.parse(list.result.content[0].text)
    assert.equal(listPayload.object, 'list')
    assert.equal(listPayload.data[0].status, 'succeeded')

    const waited = await client.request('tools/call', { name: 'doubao_wait_task', arguments: { task_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', timeout_ms: 10000 } })
    assert.equal(waited.result.isError, false)
    const waitedPayload = JSON.parse(waited.result.content[0].text)
    assert.equal(waitedPayload.status, 'succeeded')
    assert.equal(waitedPayload.result.content, 'done')
  } finally {
    client.close()
    gateway.server.close()
  }
})

test('MCP：tools/call 出错时透传网关真实错误消息', async () => {
  const gateway = await fakeGateway()
  const client = await mcpClient(gateway.base)
  try {
    const failed = await client.request('tools/call', { name: 'doubao_submit_task', arguments: { model: 'm', messages: [] } })
    assert.equal(failed.result.isError, true)
    assert.match(failed.result.content[0].text, /incompatible_task_mode|tools/)
    assert.doesNotMatch(failed.result.content[0].text, /^task gateway request failed$/)
  } finally {
    client.close()
    gateway.server.close()
  }
})