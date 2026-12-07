import { createInterface } from 'node:readline'

const base = process.env.DOUBAO_GATEWAY_URL || `http://127.0.0.1:${process.env.PORT || 8080}`
const token = process.env.DOUBAO_GATEWAY_TOKEN

/** 每次请求都带上超时，网关卡死时 MCP 客户端不会跟着挂住。 */
async function call(path, options = {}) {
  // 网关设了 token 时，MCP 这条通道也要带；没设就保持原样。
  const headers = token ? { ...options.headers, authorization: `Bearer ${token}` } : options.headers
  const response = await fetch(`${base}${path}`, { ...options, headers, signal: AbortSignal.timeout(30_000) })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    // 透传网关的错误体：agent 需要知道是 400 incompatible_task_mode 还是别的。
    const detail = body?.error || {}
    const error = new Error(detail.message || `gateway request failed (${response.status})`)
    error.code = detail.code || detail.type
    error.status = response.status
    throw error
  }
  return body
}

const tools = [
  { name: 'doubao_submit_task', description: '异步提交豆包工作任务。', inputSchema: { type: 'object', properties: { model: { type: 'string' }, messages: { type: 'array' }, doubao_enable_sandbox: { type: 'boolean' }, doubao_task_input: { type: 'object' } }, required: ['model', 'messages'] } },
  { name: 'doubao_get_task', description: '查询异步任务状态与结果。', inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } },
  { name: 'doubao_cancel_task', description: '请求取消异步任务；运行中任务的上游停止状态未知。', inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } },
  { name: 'doubao_list_tasks', description: '按状态分页列出任务（丢了 id 时找回任务用）。', inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' }, cursor: { type: 'string' } } } },
  { name: 'doubao_wait_task', description: '轮询任务直到终态或超时；返回最后一次查询结果。', inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['task_id'] } },
]

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'clarification_required'])

async function waitTask(args) {
  const id = encodeURIComponent(String(args?.task_id || ''))
  if (!id) throw new Error('task_id is required')
  const timeoutMs = Math.max(1000, Math.min(600_000, Number(args?.timeout_ms) || 60_000))
  const deadline = Date.now() + timeoutMs
  let task = await call(`/v1/tasks/${id}`)
  while (!TERMINAL.has(task?.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    task = await call(`/v1/tasks/${id}`)
  }
  return task
}

async function toolCall(name, args) {
  if (name === 'doubao_submit_task') return call('/v1/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) })
  if (name === 'doubao_list_tasks') {
    const query = new URLSearchParams()
    if (args?.status) query.set('status', String(args.status))
    if (args?.limit !== undefined) query.set('limit', String(args.limit))
    if (args?.cursor) query.set('cursor', String(args.cursor))
    const suffix = query.toString()
    return call(`/v1/tasks${suffix ? `?${suffix}` : ''}`)
  }
  const id = encodeURIComponent(String(args?.task_id || ''))
  if (!id) throw new Error('task_id is required')
  if (name === 'doubao_get_task') return call(`/v1/tasks/${id}`)
  if (name === 'doubao_cancel_task') return call(`/v1/tasks/${id}`, { method: 'DELETE' })
  if (name === 'doubao_wait_task') return waitTask(args)
  throw new Error('unknown tool')
}

function reply(id, result, error) {
  process.stdout.write(`${JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result })}\n`)
}

const input = createInterface({ input: process.stdin })
input.on('line', async (line) => {
  let request
  try { request = JSON.parse(line) } catch { return }
  if (request.method === 'initialize') {
    reply(request.id, { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'doubao-task-gateway', version: '1.1.0' } })
  } else if (request.method === 'notifications/initialized') {
    // notification: no response
  } else if (request.method === 'ping') {
    reply(request.id, {})
  } else if (request.method === 'resources/list') {
    reply(request.id, { resources: [] })
  } else if (request.method === 'tools/list') {
    reply(request.id, { tools })
  } else if (request.method === 'tools/call') {
    try {
      const result = await toolCall(request.params?.name, request.params?.arguments || {})
      reply(request.id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false })
    } catch (error) {
      // 真实原因透传，不再换成固定字符串。
      reply(request.id, { content: [{ type: 'text', text: error?.message || 'gateway request failed' }], isError: true })
    }
  } else if (request.id !== undefined) {
    reply(request.id, undefined, { code: -32601, message: 'method not found' })
  }
})