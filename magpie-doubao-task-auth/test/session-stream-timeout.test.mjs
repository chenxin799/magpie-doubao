import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { request as httpRequest } from 'node:http'
import { DesktopSession } from '../lib/session.mjs'
import { readDoubao } from '../lib/stream.mjs'

/**
 * 回归：流式补全（/chat/completion）的响应体不能被传输层自己掐断。
 *
 * 线上缺陷：session.request() 用全局 fetch（undici），拿响应头后读响应体这段由
 * undici 的 bodyTimeout（默认 300s）管。豆包办公任务的服务端沙箱可能几分钟、甚至
 * 抓包里声明的 70 分钟都不吐一个 chunk，undici 会在 300s 抛 TypeError: terminated，
 * 而插件自己的 6 小时超时根本没机会生效。
 *
 * 全部测试只打本地 node:http 服务器，不触碰真实豆包。
 */

function sseChunk(text) {
  return `data: ${JSON.stringify({ text })}\n\n`
}

/** 起一个只写一个 chunk 然后永远静默、也不主动关闭的 SSE 服务器 */
async function silentAfterFirstChunk() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sseChunk('首块'))
    // 之后不再写、也不关闭——模拟服务端任务长时间无输出
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { server, url: `http://127.0.0.1:${port}/chat/completion?x=1` }
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

/** 一个不注入 fetcher 的会话：request() 的 /chat/completion 分支走默认 node:https 传输 */
function localSession(baseUrl) {
  const s = new DesktopSession({})
  s.jar = { headerFor: () => '', absorb: () => {} }
  // 把上游指向本地服务器，但保留 request() 的真实分发/错误/吸收逻辑
  s.buildUrl = () => new URL(baseUrl)
  return s
}

/**
 * 模拟「旧的全局 fetch 路径」：真读本地服务器，但给响应体加一层 undici 式 bodyTimeout —
 * 静默超过 bodyTimeoutMs 就把 body 以 TypeError: terminated 结束。
 * 用它注入 fetcher，就能在几百毫秒内复现「旧路径会死、新路径能活」的对照，
 * 且不需要等 300s，也不需要真的 import undici。
 */
function undiciLikeFetcher(serverUrl, bodyTimeoutMs) {
  return async () => {
    const real = await new Promise((resolve, reject) => {
      const req = httpRequest(serverUrl.href, (res) => resolve(res))
      req.on('error', reject)
      req.end()
    })
    let timer
    const stream = new ReadableStream({
      start(controller) {
        const arm = () => {
          clearTimeout(timer)
          timer = setTimeout(() => {
            try { controller.error(new TypeError('terminated')) } catch { /* 已结束 */ }
          }, bodyTimeoutMs)
        }
        arm()
        real.on('data', (chunk) => { arm(); try { controller.enqueue(Buffer.from(chunk)) } catch { /* 已结束 */ } })
        real.on('end', () => { clearTimeout(timer); try { controller.close() } catch { /* 已结束 */ } })
        real.on('error', (error) => { clearTimeout(timer); try { controller.error(error) } catch { /* 已结束 */ } })
      },
      cancel() { clearTimeout(timer); real.destroy() },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
}

test('同一静默服务器：旧传输（undici 式体超时）在短预算内就死，新传输能活过同一预算', async () => {
  const { server, url } = await silentAfterFirstChunk()
  try {
    // ---- 旧路径：注入模拟 undici bodyTimeout=300ms 的 fetcher ----
    {
      const old = localSession(url)
      old.fetcher = undiciLikeFetcher(new URL(url), 300)
      old.fetcherInjected = true // 与线上全局 fetch 的体超时行为一致，走 fetcher 分支

      const resp = await old.request('/chat/completion', undefined, AbortSignal.timeout(3000))
      const reader = resp.body.getReader()
      const first = await reader.read()
      assert.equal(first.done, false, '旧路径也应先拿到首块')

      await new Promise((r) => setTimeout(r, 400)) // 静默超过 300ms 预算
      const raced = await Promise.race([
        reader.read().then(() => ({ kind: 'read' }), (error) => ({ kind: 'error', error })),
        new Promise((r) => setTimeout(() => r({ kind: 'timeout' }), 1500)),
      ])
      assert.equal(raced.kind, 'error', '旧路径（undici 式体超时）本应被静默击杀')
      assert.equal(raced.error?.name, 'TypeError')
      await reader.cancel().catch(() => {})
    }

    // ---- 新路径：默认传输，同一服务器、同一 400ms 静默，必须还活着 ----
    {
      const s = localSession(url)
      const resp = await s.request('/chat/completion', undefined, AbortSignal.timeout(3000))
      const reader = resp.body.getReader()
      const first = await reader.read()
      assert.equal(first.done, false)

      await new Promise((r) => setTimeout(r, 400)) // 同样的 400ms 静默
      const raced = await Promise.race([
        reader.read().then(() => ({ kind: 'read' }), (error) => ({ kind: 'error', error })),
        new Promise((r) => setTimeout(() => r({ kind: 'timeout' }), 200)),
      ])
      assert.equal(raced.kind, 'timeout', `新路径不该因静默自己结束，却得到 ${raced.kind}: ${raced.error?.message}`)
      await reader.cancel().catch(() => {})
    }
  } finally {
    await closeServer(server)
  }
})

test('调用方 signal 是唯一权威：中止后 body 立即以 AbortError 结束', async () => {
  const { server, url } = await silentAfterFirstChunk()
  const controller = new AbortController()
  try {
    const s = localSession(url)
    const resp = await s.request('/chat/completion', undefined, controller.signal)
    const reader = resp.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)

    controller.abort()
    const raced = await Promise.race([
      reader.read().then(() => ({ kind: 'read' }), (error) => ({ kind: 'error', error })),
      new Promise((r) => setTimeout(() => r({ kind: 'timeout' }), 1000)),
    ])
    assert.equal(raced.kind, 'error', '中止后读取应以错误结束')
    assert.equal(raced.error.name, 'AbortError')
  } finally {
    await closeServer(server)
  }
})

test('readDoubao 能跨过静默继续等后续事件（端到端走 request()）', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`event: STREAM_MSG_NOTIFY\ndata: ${JSON.stringify({
      meta: { message_id: 'm' },
      content: { content_block: [{ block_id: 'b', block_type: 10000, content: { text_block: { text: '跨过静默' } } }] },
    })}\n\n`)
    setTimeout(() => {
      res.write(`event: SSE_REPLY_END\ndata: ${JSON.stringify({ end_type: 3 })}\n\n`)
      res.end()
    }, 350)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const signal = AbortSignal.timeout(3000)
  try {
    const s = localSession(`http://127.0.0.1:${port}/chat/completion`)
    const resp = await s.request('/chat/completion', undefined, signal)
    let text = ''
    for await (const delta of readDoubao(resp, signal)) text += delta.content ?? ''
    assert.equal(text, '跨过静默')
  } finally {
    await closeServer(server)
  }
})

test('连接在读 body 中途被关闭时 body 流以错误/结束收尾，不会永久挂起', async () => {
  const { server, url } = await silentAfterFirstChunk()
  try {
    const s = localSession(url)
    const resp = await s.request('/chat/completion', undefined, new AbortController().signal)
    const reader = resp.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)

    server.closeAllConnections?.()
    const raced = await Promise.race([
      reader.read().then(() => ({ kind: 'read' }), (error) => ({ kind: 'error', error })),
      new Promise((r) => setTimeout(() => r({ kind: 'timeout' }), 1000)),
    ])
    assert.notEqual(raced.kind, 'timeout', '连接断开后 body 流必须结束（done 或 error），而不是永久挂起')
  } finally {
    await closeServer(server).catch(() => {})
  }
})

test('原契约不变：POST、JSON body、URL 查询参数、Cookie 头、Set-Cookie 吸收、extraHeaders', async () => {
  const seen = {}
  const server = createServer((req, res) => {
    seen.url = req.url
    seen.method = req.method
    seen.cookie = req.headers.cookie
    seen.extra = req.headers['x-extra']
    seen.ctype = req.headers['content-type']
    seen.ua = req.headers['user-agent']
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => { seen.body = body })
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Set-Cookie': ['a=1; Path=/', 'b=2; Path=/'],
    })
    res.write(sseChunk('hi'))
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const url = `http://127.0.0.1:${port}/chat/completion?aid=497858&x=y`
  try {
    const s = new DesktopSession({})
    const absorbed = []
    s.jar = { headerFor: () => 'SID=fromjar', absorb: (href, cookies) => absorbed.push(...cookies) }
    s.buildUrl = () => new URL(url)

    const resp = await s.request('/chat/completion', { hello: 'world' }, AbortSignal.timeout(3000), {}, { 'X-Extra': 'yes' })
    assert.equal(resp.status, 200)
    assert.equal(resp.headers.get('content-type'), 'text/event-stream')
    await resp.text() // 释放连接、触发 req end 记录

    assert.match(seen.url, /aid=497858/)
    assert.match(seen.url, /x=y/)
    assert.equal(seen.method, 'POST')
    assert.equal(seen.cookie, 'SID=fromjar')
    assert.equal(seen.extra, 'yes')
    assert.equal(seen.ctype, 'application/json')
    assert.match(seen.ua, /Mozilla\/5\.0/)
    assert.equal(seen.body, JSON.stringify({ hello: 'world' }))
    // getSetCookie 完整暴露两条，供 jar 吸收（request():370 的依赖）
    assert.deepEqual(resp.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/'])
    assert.deepEqual(absorbed, ['a=1; Path=/', 'b=2; Path=/'])
  } finally {
    await closeServer(server)
  }
})

test('非 ok 状态码仍走 request() 的错误路径：抛出 upstreamError 并带 upstreamCode', async () => {
  const server = createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 710012001, message: '登录已过期' } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const s = localSession(`http://127.0.0.1:${port}/chat/completion`)
    await assert.rejects(
      s.request('/chat/completion', { a: 1 }, AbortSignal.timeout(3000)),
      (error) => {
        assert.equal(error.status, 401)
        assert.equal(error.upstreamCode, 710012001)
        return true
      },
    )
  } finally {
    await closeServer(server)
  }
})
