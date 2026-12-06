import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chat } from '../../magpie-doubao/lib/chat.mjs'
import { TASK_LANE } from '../../magpie-doubao/lib/session.mjs'

/**
 * AC1 的接线部分：chat.mjs 必须把任务请求交给 task 域，普通对话交给默认域。
 *
 * 这条不能只靠「两个域本身不互相阻塞」来证明——域不阻塞而调用方压根没用上
 * 第二个域，行为仍然是把对话堵在任务后面。所以这里跑真身 chat()，只把
 * session 换成一个记录 lane 的假对象。
 */

function streamFor(localId) {
  return [
    { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '55' } } },
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm', user_type: 2 }, content: { content_block: [{ block_id: 'b', block_type: 10000, content: { text_block: { text: 'done' } } }] } } },
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ].map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
}

function recordingSession(lanes) {
  return {
    uid: 'u1', profile: 'p', bot: '999', readyAt: Date.now(),
    challengeLeft: () => 0,
    async ready() {},
    async models() {
      return new Map([['k', { key: 'k', name: 'K', itemId: 11, agentMode: 1, modeId: '3', extraParams: {}, levels: { high: 5 }, defaultEffort: 'high' }]])
    },
    // 真身 exclusive 的第二个参数就是排队域；记下来即可判定接线对不对。
    async exclusive(task, lane) {
      lanes.push(lane)
      return task()
    },
    async request(path, body) {
      if (path.includes('chat/completion')) {
        const localId = body.client_meta.local_conversation_id
        const parts = streamFor(localId).split('\n\n').filter(Boolean).map((raw) => {
          const lines = raw.split('\n')
          const name = lines.find((l) => l.startsWith('event:'))?.slice(6).trim()
          if (name !== 'SSE_ACK') return raw + '\n\n'
          const data = JSON.parse(lines.find((l) => l.startsWith('data:'))?.slice(5).trim() ?? '{}')
          data.ack_client_meta = { ...data.ack_client_meta, conversation_id: '55' }
          return `event: SSE_ACK\ndata: ${JSON.stringify(data)}\n\n`
        })
        return new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } })
      }
      if (path.includes('batch_del_user_conv')) {
        return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: {} } } })
      }
      return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
    },
  }
}

async function runChat({ taskMode, lanes }) {
  const response = await chat(recordingSession(lanes), 'https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'k',
      messages: [{ role: 'user', content: taskMode ? '做任务' : '你好' }],
      ...(taskMode ? { doubao_office_task: true } : {}),
    }),
  })
  // 读完响应体，让 lease 的收尾（删除会话）跑完再返回。
  await response.text()
  return response
}

test('任务请求走 task 域，普通对话走默认域', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lane-wiring-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const taskLanes = []
    const chatLanes = []
    await runChat({ taskMode: true, lanes: taskLanes })
    await runChat({ taskMode: false, lanes: chatLanes })

    assert.deepEqual(taskLanes, [TASK_LANE], '任务必须进 task 域')
    assert.deepEqual(chatLanes, [undefined], '普通对话必须留在默认域（不传 lane）')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})