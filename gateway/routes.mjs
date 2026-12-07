/**
 * 网关的路由表。
 *
 * 单独一个模块是为了可测：server.mjs 一 import 就要读保管库、开监听，
 * 测试不该为了一个路由正则去碰这些。这里只拿现成的 store / loader / catalog，
 * 不碰凭据也不监听端口。
 *
 * 端点：
 *   GET    /health
 *   GET    /v1/models
 *   POST   /v1/chat/completions
 *   POST   /v1/tasks
 *   GET    /v1/tasks/:id
 *   DELETE /v1/tasks/:id
 *   GET    /v1/tasks/:id/stream   任务事件 SSE（见 task-stream.mjs）
 */
import { Readable, pipeline } from 'node:stream'
import { streamTask } from './task-stream.mjs'

const MAX_BODY_BYTES = Math.max(1, Math.min(20 * 1024 * 1024, Number(process.env.DOUBAO_GATEWAY_MAX_BODY_BYTES || 2 * 1024 * 1024)))

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    const error = new Error('request body too large')
    error.status = 413
    throw error
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      req.resume()
      const error = new Error('request body too large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try { return text ? JSON.parse(text) : {} }
  catch {
    const error = new Error('invalid JSON')
    error.status = 400
    throw error
  }
}

function taskRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('task body must be an object'), { status: 400 })
  const request = { ...body, stream: false }
  request.doubao_office_task = true
  return request
}

/**
 * 造一个请求处理函数。store / load / account / models 都由调用方给，
 * 所以测试能注入自己的实现，生产由 server.mjs 传入真实的那几个。
 */
export function createGateway({ store, load, account, models }) {
  return async function handle(req, res) {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`)
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, account: account.name, uid: account.uid })
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return sendJson(res, 200, await models())
      }
      if (req.method === 'POST' && url.pathname === '/v1/tasks') {
        // Idempotency-Key：重试同一个提交不该再跑一遍任务（见 TaskStore.submit）。
        const key = req.headers['idempotency-key']
        const task = await store.submit(taskRequest(await readBody(req)), { idempotencyKey: typeof key === 'string' && key ? key.trim() : undefined })
        return sendJson(res, 202, task)
      }
      const streamMatch = /^\/v1\/tasks\/([0-9a-f-]+)\/stream$/.exec(url.pathname)
      if (streamMatch && req.method === 'GET') {
        const id = streamMatch[1]
        if (!(await store.get(id))) return sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } })
        // 断开连接只退订，不取消任务；要停任务走 DELETE。
        streamTask({ store, id, res })
        return
      }
      const taskMatch = /^\/v1\/tasks\/([0-9a-f-]+)$/.exec(url.pathname)
      if (taskMatch && req.method === 'GET') {
        const task = await store.get(taskMatch[1])
        return task ? sendJson(res, 200, task) : sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } })
      }
      if (taskMatch && req.method === 'DELETE') {
        const task = await store.cancel(taskMatch[1])
        return task ? sendJson(res, 200, task) : sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } })
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = await readBody(req)
        const upstream = await load.fetch('https://www.doubao.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const headers = { 'content-type': upstream.headers.get('content-type') || 'application/json' }
        res.writeHead(upstream.status, headers)
        if (upstream.body) {
          // Stream the upstream body through (SSE or JSON alike).
          // pipeline（而不是 .pipe）负责错误处理：上游流中途报错时，.pipe 不会
          // 销毁目标也不接住错误，进程会被这个未处理的 'error' 事件直接带走，
          // 同一个账号上正在跑的 6 小时任务跟着丢。pipeline 的回调吃掉错误即可，
          // 客户端拿到的是一段不完整的响应——那是事实，任务本身不受影响。
          pipeline(Readable.fromWeb(upstream.body), res, () => {})
        } else {
          res.end()
        }
        return
      }
      return sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } })
    } catch (error) {
      // 400 / 413 / 429 / 409 是调用方的问题，照实回；其余才算网关失败。
      const known = [400, 409, 413, 429].includes(error?.status) ? error.status : 502
      console.error('[gateway] request failed')
      if (res.headersSent) return res.end()
      const message = known === 502 ? 'gateway request failed' : String(error?.message ?? 'invalid request')
      const type = known === 502 ? 'gateway_error' : known === 400 ? 'invalid_request' : known === 413 ? 'body_too_large' : known === 409 ? 'idempotency_conflict' : 'queue_full'
      sendJson(res, known, { error: { message, type } })
    }
  }
}