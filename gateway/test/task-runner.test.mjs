import test from 'node:test'
import assert from 'node:assert/strict'
import { createTaskRunner } from '../task-runner.mjs'

function chatResponse(chunks) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
    controller.enqueue(encoder.encode('data: [DONE]\n\n'))
    controller.close()
  } }))
}

const delta = (content) => ({ choices: [{ delta: { content } }] })
const taskBlocks = [{ block_id: 'p', block_type: 10019, content: { file_operation_block: { header: { summary: '正在生成文件' } } } },
  { block_id: 'f', block_type: 10020, content: { file_block: { name: 'report.csv', path: '/out/report.csv', uri: 'tos://artifact/1', url: 'https://files.example/report.csv?X-Tos-Signature=abc', size: 12 } } }]

test('provider-bound task runner retains decoded body, progress, and 10020 metadata', async () => {
  let call
  const run = createTaskRunner({ chat: async (...args) => {
    call = args
    await args[1].onTaskEvent('STREAM_CHUNK', { patch_op: [{ patch_object: 1, patch_value: { content_block: taskBlocks } }] })
    return chatResponse([delta('任务完成\n\n---\n## 任务执行记录\n### 进度\n- 正在生成文件\n### 产物文件\n- report.csv')])
  } })
  const result = await run({ model: 'm', messages: [{ role: 'user', content: 'do it' }] })
  assert.equal(call[1].method, 'POST')
  assert.equal(JSON.parse(call[1].body).stream, true)
  assert.equal(JSON.parse(call[1].body).doubao_office_task, true)
  assert.match(result.content, /^任务完成/)
  assert.match(result.content, /任务执行记录/)
  assert.deepEqual(result.progress, ['正在生成文件'])
  assert.equal(result.artifacts[0].name, 'report.csv')
  assert.match(result.artifacts[0].url, /REDACTED/)
})

test('long task streams are incrementally consumed, and clarification is explicit', async () => {
  const run = createTaskRunner({ chat: async () => chatResponse(Array.from({ length: 20 }, () => delta('x'.repeat(100)))) })
  assert.equal((await run({})).content.length, 2000)
  const clarification = new Response(JSON.stringify({ error: { code: 'task_interaction_required', clarify_id: 'c1', questions: [{ question_id: 'q1', title: 'Which?' }] } }), { status: 409 })
  const errorRun = createTaskRunner({ chat: async () => clarification })
  await assert.rejects(() => errorRun({}), (error) => error.code === 'task_interaction_required' && error.clarify_id === 'c1' && error.questions.length === 1)
})

test('cancellation before provider response returns does not await the upstream', async () => {
  const controller = new AbortController()
  const run = createTaskRunner({ chat: async () => new Promise(() => {}) })
  const pending = run({}, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})
