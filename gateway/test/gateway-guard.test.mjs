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
 * 入口守卫：Origin、content-type、可选 bearer token。
 *
 * 用真实的 http 服务测，断言的是客户端真正拿到什么，以及被拒的请求
 * 有没有碰到上游（store.run / load.fetch）。
 */

async function startGateway({ dir, onRun, fetchImpl } = {}) {
  dir = dir || (await mkdtemp(join(tmpdir(), 'doubao-guard-test-')))
  const runCalls = []
  const fetchCalls = []
  const store = new TaskStore({
    dir,
    run: async (...args) => {
      runCalls.push(args)
      return onRun ? onRun(...args) : { content: 'ok' }
    },
  })
  await store.ready
  const load = {
    fetch: async (url, options) => {
      fetchCalls.push({ url, options })
      return fetchImpl ? fetchImpl(url, options) : Response.json({ ok: true })
    },
  }
  const server = createServer(createGateway({
    store, load, account: { name: 't', uid: '1' }, models: async () => ({ object: 'list', data: [] }),
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, store, dir, runCalls, fetchCalls, base: `http://127.0.0.1:${server.address().port}` }
}

async function closeAll({ server, dir }) {
  server.close()
  // 提交过的任务还在队列里写事件日志；递归删正在被写的目录会报 ENOTEMPTY，
  // 有界重试让它不至于掩盖真正的断言失败（同 routes.test.mjs）。
  for (let i = 0; i < 40; i++) {
    try { await rm(dir, { recursive: true, force: true }); return }
    catch { await new Promise((resolve) => setTimeout(resolve, 10)) }
  }
  await rm(dir, { recursive: true, force: true })
}

function post(url, headers, body = '{"model":"m","messages":[{"role":"user","content":"hi"}]}') {
  return fetch(url, { method: 'POST', headers, body })
}

/** TaskStore 的 run 在队列里异步跑，等它真的被排到再断言（按截止时间轮询）。 */
async function waitFor(predicate, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('等待条件超时')
}

async function errorBody(response) {
  const body = await response.json()
  assert.equal(typeof body.error, 'object')
  assert.equal(typeof body.error.message, 'string')
  assert.equal(typeof body.error.type, 'string')
  return body
}

test('AC1 非 loopback Origin 的 POST 被 403 拒绝，且不触发上游', async () => {
  const gw = await startGateway()
  try {
    const tasks = await post(`${gw.base}/v1/tasks`, { origin: 'http://evil.example', 'content-type': 'application/json' })
    assert.equal(tasks.status, 403)
    assert.match(tasks.headers.get('content-type'), /application\/json/)
    await errorBody(tasks)

    const chat = await post(`${gw.base}/v1/chat/completions`, { origin: 'https://evil.example', 'content-type': 'application/json' })
    assert.equal(chat.status, 403)
    await errorBody(chat)

    // GET 也不能从外站页面跨源读。
    const models = await fetch(`${gw.base}/v1/models`, { headers: { origin: 'http://evil.example' } })
    assert.equal(models.status, 403)

    // 被拒的请求不能碰上游：没有 run、没有 fetch。
    assert.equal(gw.runCalls.length, 0)
    assert.equal(gw.fetchCalls.length, 0)
  } finally {
    await closeAll(gw)
  }
})

test('AC2 无 Origin 行为不变；loopback Origin 放行', async () => {
  const gw = await startGateway()
  try {
    const noOrigin = await post(`${gw.base}/v1/tasks`, { 'content-type': 'application/json' })
    assert.equal(noOrigin.status, 202)
    const task = await noOrigin.json()
    assert.ok(task.id)
    assert.ok(['queued', 'running'].includes(task.status), '任务要真的被收下')

    for (const origin of ['http://127.0.0.1', 'http://127.0.0.1:5173', 'http://localhost:3000', 'http://[::1]:8080']) {
      const ok = await post(`${gw.base}/v1/tasks`, { origin, 'content-type': 'application/json' })
      assert.equal(ok.status, 202, `${origin} 应放行`)
      await ok.json()
    }

    const chat = await post(`${gw.base}/v1/chat/completions`, { origin: 'http://localhost:3000', 'content-type': 'application/json' })
    assert.equal(chat.status, 200)
    assert.equal(gw.fetchCalls.length, 1)
    // 5 个任务都进了串行队列：等到至少 4 个跑起来（=== 4 是会被跳过的瞬时值）。
    await waitFor(() => gw.runCalls.length >= 4)
  } finally {
    await closeAll(gw)
  }
})

test('AC3 POST 的 content-type 非 JSON 回 415，JSON（含 charset）照常', async () => {
  const gw = await startGateway()
  try {
    for (const route of ['/v1/tasks', '/v1/chat/completions']) {
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/json2', '']) {
        const response = await post(`${gw.base}${route}`, { 'content-type': type })
        assert.equal(response.status, 415, `${route} ${type || '(none)'} 应回 415`)
        assert.match(response.headers.get('content-type'), /application\/json/)
      }
    }
    const missing = await post(`${gw.base}/v1/tasks`, {})
    assert.equal(missing.status, 415)

    const json = await post(`${gw.base}/v1/tasks`, { 'content-type': 'application/json; charset=utf-8' })
    assert.equal(json.status, 202)
    await json.json()

    const chat = await post(`${gw.base}/v1/chat/completions`, { 'content-type': 'Application/JSON' })
    assert.equal(chat.status, 200)
    await chat.text()

    // 415 的请求同样没有碰上游。
    await waitFor(() => gw.runCalls.length === 1)
    assert.equal(gw.fetchCalls.length, 1)
  } finally {
    await closeAll(gw)
  }
})

test('AC4 DOUBAO_GATEWAY_TOKEN：缺/错 token 401，对的放行；/health 不受影响；不设全部放行', async () => {
  const gw = await startGateway()
  const previous = process.env.DOUBAO_GATEWAY_TOKEN
  try {
    const open = await fetch(`${gw.base}/v1/models`)
    assert.equal(open.status, 200, '不设 token 时照常放行')

    process.env.DOUBAO_GATEWAY_TOKEN = 'secret-token'
    try {
      const missing = await post(`${gw.base}/v1/tasks`, { 'content-type': 'application/json' })
      assert.equal(missing.status, 401)
      await errorBody(missing)

      const wrong = await post(`${gw.base}/v1/tasks`, { 'content-type': 'application/json', authorization: 'Bearer nope' })
      assert.equal(wrong.status, 401)
      await errorBody(wrong)

      const lower = await fetch(`${gw.base}/v1/models`, { headers: { authorization: 'bearer secret-token' } })
      assert.equal(lower.status, 200, 'scheme 大小写不敏感')

      const wrongScheme = await fetch(`${gw.base}/v1/models`, { headers: { authorization: 'Basic secret-token' } })
      assert.equal(wrongScheme.status, 401, '别的 scheme 不算数')

      const ok = await post(`${gw.base}/v1/tasks`, { 'content-type': 'application/json', authorization: 'Bearer secret-token' })
      assert.equal(ok.status, 202)
      await ok.json()

      const models = await fetch(`${gw.base}/v1/models`, { headers: { authorization: 'Bearer secret-token' } })
      assert.equal(models.status, 200)

      const health = await fetch(`${gw.base}/health`)
      assert.equal(health.status, 200)
      assert.equal((await health.json()).ok, true)

      await waitFor(() => gw.runCalls.length === 1)
    } finally {
      if (previous === undefined) delete process.env.DOUBAO_GATEWAY_TOKEN
      else process.env.DOUBAO_GATEWAY_TOKEN = previous
    }
  } finally {
    await closeAll(gw)
  }
})