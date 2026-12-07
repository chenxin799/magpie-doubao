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

/**
 * 只有 loopback 页面能跨源调网关：带 Origin 且不是本机地址的请求一律拒绝。
 * 不带 Origin 的请求（curl、Node 客户端、MCP stdio）照常放行。
 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

function isLoopbackOrigin(origin) {
  let parsed
  try { parsed = new URL(origin) } catch { return false }
  return parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname)
}

/** POST 带 body 的路由只收 JSON；charset 之类的参数不看。 */
function contentTypeIsJson(req) {
  const raw = req.headers['content-type']
  return typeof raw === 'string' && raw.split(';', 1)[0].trim().toLowerCase() === 'application/json'
}

/** `Authorization: Bearer <token>`，scheme 按 HTTP 语义大小写不敏感。 */
function hasBearerToken(req, token) {
  const raw = req.headers.authorization
  if (typeof raw !== 'string') return false
  const match = /^Bearer (.+)$/i.exec(raw.trim())
  return match !== null && match[1] === token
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
  // 必填项在门口就校验：缺失 / 形状不对就回 400 并写清缺的是哪个字段，
  // 不把任务排进队列后才在上游失败。
  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw Object.assign(new Error('task request missing field: model'), { status: 400, code: 'invalid_request', field: 'model' })
  }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw Object.assign(new Error('task request missing field: messages'), { status: 400, code: 'invalid_request', field: 'messages' })
  }
  // 任务模式与 OpenAI tools / 非 text 的 response_format 互斥。插件在任务真正
  // 开跑时才拒绝，那时网关早已回了 202，调用方只能在任务记录里看到错误码——
  // 这里按插件的同一条规则提前拒，回同样的 400 与 code。
  const format = body.response_format
  if ((Array.isArray(body.tools) && body.tools.length) || (format && format.type && format.type !== 'text')) {
    throw Object.assign(
      new Error('豆包工作任务模式不能和 OpenAI tools 或 response_format 同时使用。'),
      { status: 400, code: 'incompatible_task_mode' },
    )
  }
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
      const origin = req.headers.origin
      if (origin !== undefined && !isLoopbackOrigin(origin)) {
        return sendJson(res, 403, { error: { message: 'origin not allowed', type: 'forbidden' } })
      }
      // 设了 token 才校验；不设时零配置可用，保持原样。MCP stdio 也走 /v1/*，同样带上。
      const token = process.env.DOUBAO_GATEWAY_TOKEN
      if (token && url.pathname.startsWith('/v1/') && !hasBearerToken(req, token)) {
        return sendJson(res, 401, { error: { message: 'unauthorized', type: 'unauthorized' } })
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        // 队列深度 / 在跑的任务 / 日志占用：agent 排队时能看出是网关忙还是上游慢。
        const overview = typeof store.overview === 'function' ? await store.overview() : {}
        return sendJson(res, 200, { ok: true, account: account.name, uid: account.uid, ...overview })
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return sendJson(res, 200, await models())
      }
      if (req.method === 'GET' && url.pathname === '/v1/tasks') {
        // 列表只回摘要，不回完整请求体；cursor 用任务 id，越界一律 400。
        const status = url.searchParams.get('status') || undefined
        const limit = url.searchParams.get('limit') ?? undefined
        const cursor = url.searchParams.get('cursor') || undefined
        return sendJson(res, 200, await store.list({ status, limit, cursor }))
      }
      if (req.method === 'POST' && url.pathname === '/v1/tasks') {
        if (!contentTypeIsJson(req)) return sendJson(res, 415, { error: { message: 'content-type must be application/json', type: 'unsupported_media_type' } })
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
        if (!contentTypeIsJson(req)) return sendJson(res, 415, { error: { message: 'content-type must be application/json', type: 'unsupported_media_type' } })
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
      // 透传上游的状态码与错误体：插件的 400 incompatible_task_mode 这类
      // 明确结论不能被压成 502 gateway request failed，否则调用方只能猜。
      // 409 / 429 没有自带 code 时保留运行时语义：幂等键冲突 / 队列满。
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502
      const code = error?.code || (status === 413 ? 'body_too_large' : status === 400 ? 'invalid_request' : status === 409 ? 'idempotency_conflict' : status === 429 ? 'queue_full' : 'gateway_error')
      const message = error?.message || 'gateway request failed'
      console.error(`[gateway] request failed: ${message}`)
      if (!res.headersSent) sendJson(res, status, { error: { message, type: error?.type || code, code, ...(error?.field && { field: error.field }) } })
      else res.end()
    }
  }
}