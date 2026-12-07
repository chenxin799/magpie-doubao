import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore } from '../tasks.mjs'
import { createGateway } from '../routes.mjs'

/**
 * 上游流中途报错时网关不能崩。
 *
 * `.pipe()` 不接错误：上游 body 报错会让 Readable 抛 'error' 事件，没人接，
 * 进程直接退出——同一账号上正在跑的 6 小时任务跟着丢。改成 `pipeline` 之后
 * 错误被回调吃掉，客户端拿到一段不完整的响应（那本来就是事实），进程活着。
 *
 * 这里起真实的 http 上游、真实的网关服务、走真实的 fetch。
 */

/** 上游：发完响应头和第一块数据之后，把响应流 destroy 掉。 */
function explodingUpstream() {
  return createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'transfer-encoding': 'chunked' })
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
    // 下一拍再断：先让网关把响应头和第一块转发出去，测到的才是「中途断开」。
    setTimeout(() => res.destroy(new Error('upstream exploded')), 20)
  })
}

async function gatewayOver(upstreamUrl) {
  const dir = await mkdtemp(join(tmpdir(), 'doubao-stream-error-'))
  const store = new TaskStore({ dir, run: async () => ({ content: 'ok' }) })
  await store.ready
  const load = {
    fetch: async () => fetch(upstreamUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  }
  const server = createServer(createGateway({
    store, load, account: { name: 't', uid: '1' }, models: async () => ({ object: 'list', data: [] }),
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, store, dir, base: `http://127.0.0.1:${server.address().port}` }
}

/**
 * 用原始 http 客户端读响应：fetch(undici) 遇到不完整的 chunked 响应会直接
 * 抛 `terminated`，那就拿不到「已经转发出去的半截正文」——而这正是要断言的东西。
 */
function readRaw(url, payload) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('aborted', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), aborted: true }))
      res.on('error', (error) => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), error: error.code }))
    })
    req.on('error', (error) => reject(error))
    req.end(payload)
    setTimeout(() => reject(new Error('客户端挂死：响应一直没有结束')), 5000)
  })
}

test('上游流中途报错：进程不崩、客户端拿到不完整响应、别的路由照常响应', async () => {
  const upstream = explodingUpstream()
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1/chat/completions`

  // 任何未捕获异常都记下来：修复前这一项会是 1（进程被带走）。
  const crashes = []
  const onUncaught = (error) => crashes.push(error)
  process.on('uncaughtException', onUncaught)

  const { server, dir, base } = await gatewayOver(upstreamUrl)
  try {
    const { status, body } = await readRaw(`${base}/v1/chat/completions`, JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }))
    assert.equal(status, 200, '响应头已经发出去了')
    assert.match(body, /partial/, '已经转发出去的那一块要留下')
    assert.ok(!body.includes('[DONE]'), '上游没发完，不该出现结束标记')

    // 给错误事件一个排队的余量再断言没崩。
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(crashes.length, 0, `网关进程不该因上游流错误而崩：${crashes.map((e) => e?.message).join('; ')}`)

    // 进程还活着：别的路由照常响应。
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)
  } finally {
    process.off('uncaughtException', onUncaught)
    server.close()
    upstream.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('上游流正常结束时行为不变：整段照原样转发', async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n')
    res.end('data: [DONE]\n\n')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1/chat/completions`
  const { server, dir, base } = await gatewayOver(upstreamUrl)
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    assert.match(body, /hello/)
    assert.match(body, /\[DONE\]/)
  } finally {
    server.close()
    upstream.close()
    await rm(dir, { recursive: true, force: true })
  }
})