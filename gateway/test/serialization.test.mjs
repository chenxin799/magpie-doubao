import test from 'node:test'
import assert from 'node:assert/strict'
import { createTaskRunner } from '../task-runner.mjs'

function response() {
  const frames = [
    ['SSE_ACK', { ack_client_meta: { conversation_id: '55' } }],
    ['STREAM_MSG_NOTIFY', { meta: { message_id: 'm', user_type: 2 }, content: { content_block: [{ block_id: 'b', block_type: 10000, content: { text_block: { text: 'done' } } }] } }],
    ['SSE_REPLY_END', { end_type: 3 }],
  ]
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done' } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

test('regular chat and async task use one fake provider session exclusive queue', async () => {
  let queue = Promise.resolve()
  let active = 0
  let maxActive = 0
  let arrivals = 0
  let firstRequest
  const firstStarted = new Promise((resolve) => { firstRequest = resolve })
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  const calls = []

  // Mirrors the provider loader: fetch and the gateway's chat entry both bind the
  // same per-account session object and its exclusive() implementation.
  const session = {
    async exclusive(fn) {
      const run = queue.then(async () => {
        active++
        maxActive = Math.max(maxActive, active)
        try { return await fn() } finally { active-- }
      })
      queue = run.catch(() => {})
      return run
    },
  }
  async function providerChat(_url, init) {
    const body = JSON.parse(init.body)
    calls.push(body)
    const responsePromise = session.exclusive(async () => {
      arrivals++
      if (arrivals === 1) { firstRequest(); await gate }
      return response()
    })
    return responsePromise
  }
  const loader = { chat: providerChat, fetch: providerChat }

  const normal = loader.fetch('https://www.doubao.com/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'normal' }], stream: true }),
  })
  await firstStarted
  const task = createTaskRunner(loader)({ model: 'm', messages: [{ role: 'user', content: 'task' }] })
  // 等第二个调用真的发出来再断言它在排队：固定 10ms 在机器忙时连调用都等不到。
  const arrivedUntil = Date.now() + 10000
  while (Date.now() < arrivedUntil) {
    if (calls.length >= 2) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(maxActive, 1)
  assert.equal(arrivals, 1, 'second call must wait in the same provider queue')
  releaseFirst()
  const [normalResponse, result] = await Promise.all([normal, task])
  assert.equal(normalResponse.status, 200)
  assert.equal(result.content, 'done')
  assert.equal(maxActive, 1)
  assert.equal(calls.length, 2)
  assert.ok(calls.some((body) => body.doubao_office_task === true))
})
