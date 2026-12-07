import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareRequest } from '../lib/protocol.mjs'
import { conversationKey, nextRoundKey, ConversationRegistry } from '../lib/context.mjs'

/**
 * 会话复用的「双写下一轮键」。
 *
 * 复用的前提是：本轮结束时就把「下一轮要查的那把键」存好。之前只在 SSE_ACK 时
 * 按「本轮键」存一次，而那一把永远对不上下轮查询用的键，导致命中率恒为 0。
 */

const selected = { key: 'doubao-qwen4-max', modeId: '3', agentMode: 1, level: 5, extraParams: {} }
const MODEL = { key: 'k', modeId: '3', agentMode: 1, itemId: 11, extraParams: {}, levels: { high: 5 }, defaultEffort: 'high', name: 'K' }

/** 跑完要恢复的全局量，避免污染同进程里其它测试。 */
async function withCache(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'conv-reuse-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    return await fn(dir)
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

/** 假的账号会话：profile/uid 决定注册表目录，两者固定即固定目录。 */
const fakeAccount = { profile: 'p', uid: 'u1' }

const REPLY = '这是助手的第一轮回答'

/** put/prune 是 fire-and-forget，等落盘完成再断言下一轮，避免竞态。 */
async function waitForAnyRecord(dir, predicate, timeoutMs = 2000) {
  const sub = join(dir, 'contexts')
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      for (const account of await readdir(sub)) {
        const names = (await readdir(join(sub, account))).filter((n) => /^[a-f0-9]{32}\.json$/.test(n))
        if (predicate(names)) return
      }
    } catch { /* 目录还没建出来 */ }
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('等待会话记录超时')
}

// --------------------------------------------------------------------- AC3.1 键链

test('键链：第 N 轮存的 next 键等于第 N+1 轮查的键，首轮查 empty', () => {
  const replies = ['回答一', '回答二', '回答三']
  // 三轮线性对话：每轮的 conversation 都在上一轮末尾追加「助手回复 + 新提问」
  const conversations = [
    [{ role: 'user', content: '问题一' }],
    [{ role: 'user', content: '问题一' }, { role: 'assistant', content: replies[0] }, { role: 'user', content: '问题二' }],
    [
      { role: 'user', content: '问题一' }, { role: 'assistant', content: replies[0] }, { role: 'user', content: '问题二' },
      { role: 'assistant', content: replies[1] }, { role: 'user', content: '问题三' },
    ],
  ].map((messages) => prepareRequest({ model: 'x', messages }).conversation)

  // 首轮：查到的键是 empty，put 对 empty 直接 return（不落盘）
  assert.equal(conversationKey(conversations[0], selected).key, 'empty', '首轮没有历史，查 empty')
  assert.notEqual(nextRoundKey(conversations[0], selected, replies[0]).key, 'empty', '下一轮的键不能是 empty')

  // 第 N 轮存的 next 键 == 第 N+1 轮查的键
  for (let i = 0; i < 2; i++) {
    const stored = nextRoundKey(conversations[i], selected, replies[i]).key
    const queriedNext = conversationKey(conversations[i + 1], selected).key
    assert.equal(stored, queriedNext, `第 ${i + 1} 轮存的 next 键应等于第 ${i + 2} 轮查的键`)
  }

  // 反面：直接用 [...conversation, {assistant}] 会把助手回复也切掉，等于本轮自己的键——对不上下轮
  const wrong = conversationKey([...conversations[0], { role: 'assistant', content: replies[0] }], selected).key
  assert.notEqual(wrong, conversationKey(conversations[1], selected).key, '只追加助手回复不算 next 键')
})

test('nextRoundKey 依赖助手回复内容：回复不同，下一轮键就不同', () => {
  const conv = prepareRequest({ model: 'x', messages: [{ role: 'user', content: '问题一' }] }).conversation
  assert.notEqual(
    nextRoundKey(conv, selected, '回答甲').key,
    nextRoundKey(conv, selected, '回答乙').key,
  )
})

// --------------------------------------------------------------- AC3.2 双写集成

/** 造一个够 chat() 跑完一轮的 session；每轮用不同的 conversation_id 区分。 */
function fakeSession({ conversationId }) {
  const requests = []
  return {
    requests,
    uid: fakeAccount.uid,
    profile: fakeAccount.profile,
    bot: '999',
    challengeLeft: () => 0,
    async ready() {},
    async models() { return new Map([[MODEL.key, MODEL]]) },
    async exclusive(task) { return task() },
    async request(path, body) {
      if (path.includes('chat/completion')) {
        const localId = body.client_meta.local_conversation_id
        const ack = { ack_client_meta: { local_conversation_id: localId, conversation_id: conversationId } }
        const block = {
          event: 'STREAM_CHUNK',
          data: {
            message_id: `m-${conversationId}`,
            patch_op: [{ patch_object: 1, patch_type: 2, patch_value: { content_block: [
              { block_id: 'b1', block_type: 10000, content: { text_block: { text: REPLY } } },
            ] } }],
          },
        }
        const sse = [
          `event: SSE_ACK\ndata: ${JSON.stringify(ack)}\n\n`,
          `event: ${block.event}\ndata: ${JSON.stringify(block.data)}\n\n`,
          `event: SSE_REPLY_END\ndata: ${JSON.stringify({ end_type: 3 })}\n\n`,
        ].join('')
        requests.push({ path, body })
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (path.includes('batch_del_user_conv')) {
        const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
        return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
      }
      return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: fakeAccount.uid, cells: [], has_more: false } } })
    },
  }
}

/** 把整条 SSE 响应读完，确保生成器被推进到底（persist 才会执行）。 */
async function drain(response) {
  if (response.body) await response.text()
  else await response.json()
}

test('双写集成：第二轮同一对话命中复用（同 conversationId、不新建、只发增量）', async () => {
  await withCache(async (dir) => {
    const { chat } = await import('../lib/chat.mjs')

    // 第一轮：全新对话
    const s1 = fakeSession({ conversationId: '11111' })
    const r1 = await chat(s1, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '问题一' }], stream: true }),
    })
    assert.equal(r1.status, 200)
    await drain(r1)
    assert.equal(s1.requests[0].body.option.need_create_conversation, true, '第一轮必须新建会话')

    // 等下一轮键落盘（put 是 fire-and-forget）
    await waitForAnyRecord(dir, (names) => names.length > 0)

    // 第二轮：同一对话继续，历史里带上第一轮的助手回复
    const s2 = fakeSession({ conversationId: '22222' })
    const r2 = await chat(s2, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'k',
        messages: [
          { role: 'user', content: '问题一' },
          { role: 'assistant', content: REPLY },
          { role: 'user', content: '问题二' },
        ],
        stream: true,
      }),
    })
    assert.equal(r2.status, 200)
    await drain(r2)

    const body2 = s2.requests[0].body
    assert.equal(body2.client_meta.conversation_id, '11111', '第二轮应复用第一轮的 conversation_id')
    assert.equal(body2.option.need_create_conversation, false, '命中复用就不该新建会话')
    const text2 = body2.messages[0].content_block
      .filter((b) => b.block_type === 10000)
      .map((b) => b.content.text_block.text)
      .join('')
    assert.match(text2, /问题二/, '增量里要有本轮新问题')
    assert.doesNotMatch(text2, /问题一/, '历史问题不该再重发（服务端已保存）')
  })
})

test('双写集成：中途断开（completed=false）不写下一轮键，第二轮只能新建', async () => {
  await withCache(async (dir) => {
    const { chat } = await import('../lib/chat.mjs')

    // 第一轮：SSE_ACK 之后断流（没有 SSE_REPLY_END），completed 为 false
    const broken = {
      uid: fakeAccount.uid, profile: fakeAccount.profile, bot: '999',
      challengeLeft: () => 0,
      async ready() {},
      async models() { return new Map([[MODEL.key, MODEL]]) },
      async exclusive(task) { return task() },
      async request(path, body) {
        if (path.includes('chat/completion')) {
          const localId = body.client_meta.local_conversation_id
          const ack = { ack_client_meta: { local_conversation_id: localId, conversation_id: '33333' } }
          return new Response(`event: SSE_ACK\ndata: ${JSON.stringify(ack)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        }
        if (path.includes('batch_del_user_conv')) {
          const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
          return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
        }
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: fakeAccount.uid, cells: [], has_more: false } } })
      },
    }
    const r1 = await chat(broken, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '问题一' }], stream: true }),
    })
    await drain(r1)
    await new Promise((r) => setTimeout(r, 60))

    // 断流不写 next 键：注册表里不该有任何非 empty 的记录
    await assert.rejects(waitForAnyRecord(dir, (names) => names.length > 0, 200), /超时/)

    // 第二轮本应能命中，但因没有 next 键，只能新建
    const s2 = fakeSession({ conversationId: '44444' })
    const r2 = await chat(s2, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'k',
        messages: [
          { role: 'user', content: '问题一' },
          { role: 'assistant', content: REPLY },
          { role: 'user', content: '问题二' },
        ],
        stream: true,
      }),
    })
    await drain(r2)
    assert.equal(s2.requests[0].body.option.need_create_conversation, true, '断流后没有 next 键，第二轮只能新建')
    assert.equal(s2.requests[0].body.client_meta.conversation_id, '', '没有可复用的会话 id')
  })
})

// ------------------------------------------------------------------ AC3.3 prune

test('prune：清掉过期与超量记录，合法文件保留', async () => {
  await withCache(async () => {
    const registry = new ConversationRegistry(fakeAccount)
    await mkdir(registry.dir, { recursive: true })
    const hexKey = () => randomBytes(16).toString('hex')

    // 一条过期的（mtime 推到 TTL 之外）
    const stale = hexKey()
    await writeFile(registry.file(stale), JSON.stringify({ conversationId: '1', updatedAt: Date.now() }))
    const old = new Date(Date.now() - 3 * 60 * 60_000)
    await utimes(registry.file(stale), old, old)

    // 40 条新的、合法的（超过 MAX_ENTRIES=32）
    const fresh = []
    for (let i = 0; i < 40; i++) {
      const key = hexKey()
      await writeFile(registry.file(key), JSON.stringify({ conversationId: String(i), updatedAt: Date.now() }))
      fresh.push(key)
    }

    await registry.prune()

    const names = (await readdir(registry.dir)).filter((n) => /^[a-f0-9]{32}\.json$/.test(n))
    assert.ok(!names.includes(`${stale}.json`), '过期记录应被删掉')
    assert.ok(names.length <= 32, `数量上限 32 生效（实际 ${names.length}）`)
    assert.ok(names.some((n) => fresh.includes(n.replace(/\.json$/, ''))), '合法记录应保留')
  })
})

test('每次成功 put 后都会触发 prune（流正常结束时，fire-and-forget）', async () => {
  await withCache(async (dir) => {
    const { chat } = await import('../lib/chat.mjs')
    // 先造一批过期与超量记录（与 chat 用同一账号目录）
    const registry = new ConversationRegistry(fakeAccount)
    await mkdir(registry.dir, { recursive: true })
    const stale = randomBytes(16).toString('hex')
    await writeFile(registry.file(stale), JSON.stringify({ conversationId: '1', updatedAt: Date.now() }))
    const old = new Date(Date.now() - 3 * 60 * 60_000)
    await utimes(registry.file(stale), old, old)
    for (let i = 0; i < 40; i++) {
      await writeFile(registry.file(randomBytes(16).toString('hex')), JSON.stringify({ conversationId: String(i), updatedAt: Date.now() }))
    }

    // 跑一轮正常对话：SSE_ACK 的 put 会带上 prune
    const s = fakeSession({ conversationId: '12321' })
    const r = await chat(s, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '问题一' }], stream: true }),
    })
    await drain(r)

    const started = Date.now()
    let names = []
    while (Date.now() - started < 2000) {
      names = (await readdir(registry.dir)).filter((n) => /^[a-f0-9]{32}\.json$/.test(n))
      if (!names.includes(`${stale}.json`) && names.length <= 32) break
      await new Promise((res) => setTimeout(res, 10))
    }
    assert.ok(!names.includes(`${stale}.json`), 'put 之后 prune 应删掉过期记录')
    assert.ok(names.length <= 32, `put 之后 prune 应收口到 32 条以内（实际 ${names.length}）`)
  })
})

test('prune 抛错不影响 put 成功与响应（chat 收尾不因清理失败报错）', async () => {
  await withCache(async (dir) => {
    const { chat } = await import('../lib/chat.mjs')
    // chat 内部 new 的是同一个 ConversationRegistry 类，改 prototype 即可让它用会抛错的 prune
    const original = ConversationRegistry.prototype.prune
    ConversationRegistry.prototype.prune = async () => { throw new Error('boom') }
    try {
      const s = fakeSession({ conversationId: '77777' })
      const r = await chat(s, 'https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '问题一' }], stream: true }),
      })
      assert.equal(r.status, 200, 'prune 抛错不能把正常回复变成错误')
      await drain(r) // 读流不 reject
      // put 依旧落盘：下一轮键在（prune 失败不回滚 put）
      await waitForAnyRecord(dir, (names) => names.length > 0)
    } finally {
      ConversationRegistry.prototype.prune = original
    }
  })
})
