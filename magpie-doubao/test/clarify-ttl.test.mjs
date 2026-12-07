import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 409 澄清暂存的 rawBlock 必须有有效期。
 *
 * 以前只按数量淘汰（上限 64），savedAt 记了不读：几小时前的 block 还能拿去
 * 回填，POST 回 ok:true 但那条任务早就没人接续了。现在超过 TTL 回 410
 * clarify_expired，TTL 内的照常回填。
 */

const cache = await mkdtemp(join(tmpdir(), 'clarify-ttl-cache-'))
process.env.DOUBAO_WORK_CACHE = cache
const { chat, CLARIFY_TTL_MS, _internal } = await import('../lib/chat.mjs')

function sse(events) {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
}

/** 够 chat() 走到 409 的最小 session；回填接口单独记账。 */
function sessionFor(stream, posted) {
  return {
    uid: 'u1', profile: 'p', bot: '999', readyAt: Date.now(),
    challengeLeft: () => 0,
    async ready() {},
    async models() {
      return new Map([['k', { key: 'k', name: 'K', itemId: 11, agentMode: 1, modeId: '3', extraParams: {}, levels: { high: 5 }, defaultEffort: 'high' }]])
    },
    async exclusive(task) { return task() },
    async request(path, body) {
      if (path.includes('upload_ask_human_result')) {
        posted.push({ path, body })
        return Response.json({ data: null, code: 0, msg: '', message: '' })
      }
      if (path.includes('chat/completion')) {
        const localId = body.client_meta.local_conversation_id
        return new Response(sse([
          { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '77' } } },
          { event: 'STREAM_CHUNK', data: { message_id: 'm', patch_op: [{ patch_object: 1, patch_type: 2, patch_value: {
            content_block: [{
              block_type: 10082, block_id: 'a-ttl',
              content: { interaction_ask_block: { clarify_id: clarifyId, questions: [{
                question_id: 'q1', title: '风格？', required: true,
                options: [{ label: '复古', option_id: 'option_2' }], answer: { status: 1 },
              }] } },
            }],
          } }] } },
          { event: 'SSE_REPLY_END', data: { end_type: 3 } },
        ]), { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`未预期请求 ${path}`)
    },
  }
}

let clarifyId

async function seed() {
  clarifyId = `cid-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const posted = []
  const session = sessionFor(null, posted)
  const r409 = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做图' }], doubao_office_task: true }),
  })
  assert.equal(r409.status, 409)
  assert.equal((await r409.json()).error.clarify_id, clarifyId)
  return posted
}

test('TTL 内按 clarify_id 回填照常成功', async () => {
  const posted = await seed()
  const session = sessionFor(null, posted)
  const r = await chat(session, 'https://www.doubao.com/v1/doubao/ask_human', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clarify_id: clarifyId, answers: [{ questionId: 'q1', optionIds: ['option_2'] }] }),
  })
  assert.equal(r.status, 200)
  assert.equal(posted.length, 1)
  assert.equal((await r.json()).ok, true)
})

test('超过 TTL 的 clarify_id 回 410 clarify_expired，且不再打回填接口', async () => {
  const posted = await seed()
  // 把那一条的 savedAt 推回 TTL 之外：等价于放了半小时以上
  const entry = _internal.pendingClarifications.get(clarifyId)
  assert.ok(entry, 'seed 后应已暂存')
  entry.savedAt = Date.now() - CLARIFY_TTL_MS - 1

  const session = sessionFor(null, posted)
  const r = await chat(session, 'https://www.doubao.com/v1/doubao/ask_human', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clarify_id: clarifyId, answers: [{ questionId: 'q1', optionIds: ['option_2'] }] }),
  })
  assert.equal(r.status, 410)
  assert.equal((await r.json()).error.code, 'clarify_expired')
  assert.equal(posted.length, 0, '过期的 block 不该再发回填请求')
  assert.equal(_internal.pendingClarifications.has(clarifyId), false, '过期条目应顺手清掉')
})

test('调用方自带 raw_block 时不查暂存，不受 TTL 影响', async () => {
  const posted = []
  const rawBlock = { clarify_id: 'inline', questions: [{ question_id: 'q1', required: false, options: [] }] }
  const session = sessionFor(null, posted)
  const r = await chat(session, 'https://www.doubao.com/v1/doubao/ask_human', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw_block: rawBlock, answers: [] }),
  })
  assert.equal(r.status, 200)
  assert.equal(posted.length, 1)
})

test('未知 clarify_id 仍是 400 missing_clarify_block，不误报过期', async () => {
  const session = sessionFor(null, [])
  const r = await chat(session, 'https://www.doubao.com/v1/doubao/ask_human', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clarify_id: 'never-seen', answers: [] }),
  })
  assert.equal(r.status, 400)
  assert.equal((await r.json()).error.code, 'missing_clarify_block')
})

test('清理', async () => {
  await rm(cache, { recursive: true, force: true })
})
