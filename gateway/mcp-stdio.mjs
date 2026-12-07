import { createInterface } from 'node:readline'

const base = process.env.DOUBAO_GATEWAY_URL || `http://127.0.0.1:${process.env.PORT || 8080}`
const token = process.env.DOUBAO_GATEWAY_TOKEN

async function call(path, options = {}) {
  // 网关设了 token 时，MCP 这条通道也要带；没设就保持原样。
  const headers = token ? { ...options.headers, authorization: `Bearer ${token}` } : options.headers
  const response = await fetch(`${base}${path}`, { ...options, headers })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body?.error?.message || 'gateway request failed')
  return body
}

const tools = [
  { name: 'doubao_submit_task', description: '异步提交豆包工作任务。', inputSchema: { type: 'object', properties: { model: { type: 'string' }, messages: { type: 'array' }, doubao_enable_sandbox: { type: 'boolean' }, doubao_task_input: { type: 'object' } }, required: ['model', 'messages'] } },
  { name: 'doubao_get_task', description: '查询异步任务状态与结果。', inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } },
  { name: 'doubao_cancel_task', description: '请求取消异步任务；运行中任务的上游停止状态未知。', inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } },
]

async function toolCall(name, args) {
  if (name === 'doubao_submit_task') return call('/v1/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) })
  const id = encodeURIComponent(String(args?.task_id || ''))
  if (!id) throw new Error('task_id is required')
  if (name === 'doubao_get_task') return call(`/v1/tasks/${id}`)
  if (name === 'doubao_cancel_task') return call(`/v1/tasks/${id}`, { method: 'DELETE' })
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
    reply(request.id, { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'doubao-task-gateway', version: '1.0.0' } })
  } else if (request.method === 'notifications/initialized') {
    // notification: no response
  } else if (request.method === 'tools/list') {
    reply(request.id, { tools })
  } else if (request.method === 'tools/call') {
    try {
      const result = await toolCall(request.params?.name, request.params?.arguments || {})
      reply(request.id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false })
    } catch (error) {
      reply(request.id, { content: [{ type: 'text', text: 'task gateway request failed' }], isError: true })
    }
  } else if (request.id !== undefined) {
    reply(request.id, undefined, { code: -32601, message: 'method not found' })
  }
})
