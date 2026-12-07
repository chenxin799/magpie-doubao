import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDoubao } from '../lib/stream.mjs'
import { prepareRequest, upstreamBody } from '../lib/protocol.mjs'
import { userAgentFor } from '../lib/session.mjs'

/**
 * 补扫的确定性。
 *
 * lib/lease.mjs 的补扫是模块级单飞（sweepInFlight，见 lease.mjs:179-183）：
 * 已有补扫在飞时，后到 begin() 的 this.sweep 指向的是**别人**的 promise，
 * 那一个扫的是别的 lease 的目录（跨用例时甚至是别的临时目录）。
 * 于是 `await lease.sweep` 既可能等错对象，又可能和另一次补扫在同一文件上交错。
 *
 * 这里在测试侧把它收成确定性：
 *   - beginTracked() 记下每个 begin() 挂的补扫；
 *   - drain() 等这些补扫全部落地，之后 sweepInFlight 必为 null，
 *     下一次 begin() 才会真的对本实例目录起一轮新补扫。
 * 全程只读公开行为，不改 lib/lease.mjs（那边的守卫另见 fix/plugin-small-items）。
 */
const inFlight = new Set()

/** begin() 并登记它挂的补扫，方便之后 drain() */
async function beginTracked(lease) {
  await lease.begin()
  if (lease.sweep) {
    inFlight.add(lease.sweep)
    lease.sweep.finally(() => inFlight.delete(lease.sweep)).catch(() => {})
  }
  return lease
}

/** 等所有已知补扫落地。返回后下一次 begin() 一定会起新的补扫。 */
async function drain() {
  while (inFlight.size) await Promise.allSettled([...inFlight])
}

/**
 * 豆包「工作任务」（office task）模式。
 *
 * 上游不是普通对话：它在服务端沙箱里执行工具，事件流里混着
 *   - 10019 file_operation_block：进度（is_finish=false）与最终结果（display_content）
 *   - 10010 gen_image_block：图片生成进度与最终 images[]
 *   - 10082 interaction_ask_block：需要人工澄清（status=1 待答 / status=2 已答）
 *   - 10084 rich_media_layout_block：原图（与 10010 重复，需要去重）
 *
 * 形状取自 2026-12-03 抓包（HAR entry 427/476）。
 */

function sse(events) {
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function collect(response, extraOptions = {}) {
  const out = []
  for await (const delta of readDoubao(response, undefined, () => {}, undefined, { taskMode: true, ...extraOptions })) out.push(delta)
  return out
}

const IMG_10 = 'https://p6-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/aaa.jpeg~tplv-a9rns2rl98-downsize_watermark_1_5_b.png?x-signature=1'
const IMG_10_RICH = 'https://p26-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/aaa.jpeg~tplv-a9rns2rl98-cgen_lwm3.png?x-signature=2'
const IMG_10_B = 'https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/bbb.jpeg~tplv-a9rns2rl98-downsize_watermark_1_5_b.png?x-signature=3'

function chunk(blocks, patchType = 2) {
  return { event: 'STREAM_CHUNK', data: { message_id: 'm', patch_op: [{ patch_object: 1, patch_type: patchType, patch_value: { content_block: blocks } }] } }
}

// ---------------------------------------------------------------- payload 形状

test('工作任务请求体与抓包 HAR 逐字段对齐', () => {
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '列出文件' }], doubao_office_task: true })
  const selected = { itemId: 11, key: 'person-deepseek-v4-1-flash-261017', modeId: '3', agentMode: 1, extraParams: {}, level: 5 }
  const body = upstreamBody({ bot: '123' }, prepared, selected, [], { conversationId: 'stale', messageIndex: 12 })

  // 全新会话，不复用
  assert.equal(body.option.need_create_conversation, true)
  assert.equal(body.client_meta.conversation_id, '')
  // 任务抓包（2026-12-03，两份）发的是 null，不是 0：全新任务没有可继承的序号
  assert.equal(body.client_meta.last_message_index, null)
  assert.deepEqual(body.option.conversation_init_option, { project_id: '', need_ack_conversation: true })
  assert.equal(body.option.conversation_mode, 2)

  const localMessage = body.messages[0].local_message_id
  const task = body.option.general_task_param
  assert.equal(task.action, 0)
  assert.deepEqual(task.thread_local_message_id, [localMessage], '线程 id 必须等于 local_message_id')
  assert.deepEqual(task.client_option, { enable_sandbox: false, os: 'Windows', shared_folder_path: [] })
  assert.equal(task.runtime_type, 1)
  assert.deepEqual(task.agent_task_param, { runtime_type: 1 })
  assert.equal(task.server_do_compare, true)
  assert.equal(task.task_input_json, '{"project_context":{}}')

  // option / ext 上的双份 JSON 字符串
  assert.deepEqual(JSON.parse(body.option.conversation_init_ext.agent_task_param), { runtime_type: 1 })
  assert.deepEqual(body.option.queue_client_state, { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 })
  assert.deepEqual(JSON.parse(body.ext.general_task_param), task)
  assert.deepEqual(JSON.parse(body.ext.conversation_init_option), { project_id: '', need_ack_conversation: true })
  assert.equal(body.ext.resourcemention, '1')
  assert.equal(body.option.is_old_user, true)

  // 有权限数组（HAR 里带着三项定位权限）
  assert.equal(body.client_meta.local_permissions.length, 3)
  assert.equal(body.client_meta.local_permissions[0].permission_name, 'ACCESS_COARSE_LOCATION')
})

test('默认普通对话不出现任何任务字段', () => {
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(prepared.taskMode, false)
  const selected = { itemId: 11, key: 'k', modeId: '3', agentMode: 1, extraParams: {}, level: 5 }
  const body = upstreamBody({ bot: '1' }, prepared, selected)
  assert.equal(body.option.general_task_param, undefined)
  assert.equal(body.option.queue_client_state, undefined)
  assert.equal(body.ext.general_task_param, undefined)
  assert.equal(body.ext.resourcemention, undefined)
  assert.deepEqual(body.client_meta.local_permissions, [])
  // 普通模式保持原字段集：不新增 is_old_user
  assert.equal(body.option.is_old_user, undefined)
})

test('extra_body 通道生效，非布尔值报 400', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'x' }] }
  assert.equal(prepareRequest({ ...base, extra_body: { doubao_office_task: true } }).taskMode, true)
  assert.throws(
    () => prepareRequest({ ...base, doubao_office_task: 'yes' }),
    (error) => error.status === 400 && error.code === 'invalid_request',
  )
})

test('tools 与 response_format 都拒绝，即使 tools 为空也不当普通模式', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'x' }], doubao_office_task: true }
  assert.throws(
    () => prepareRequest({ ...base, tools: [{ type: 'function', function: { name: 'x' } }] }),
    (error) => error.code === 'incompatible_task_mode',
  )
  assert.throws(
    () => prepareRequest({ ...base, tools: [{ type: 'function', function: { name: 'x' } }], tool_choice: 'none' }),
    (error) => error.code === 'incompatible_task_mode',
    'tool_choice=none 也不该悄悄丢掉工具定义',
  )
  assert.throws(
    () => prepareRequest({ ...base, response_format: { type: 'json_schema', json_schema: { schema: {} } } }),
    (error) => error.code === 'incompatible_task_mode',
  )
  // 空 tools 数组不算声明工具
  assert.equal(prepareRequest({ ...base, tools: [] }).taskMode, true)
})

test('任务请求使用桌面客户端 UA，普通对话保持浏览器 UA', () => {
  const task = { option: { general_task_param: { action: 0 } } }
  assert.match(userAgentFor('/chat/completion', task), /SamanthaDoubao\//)
  assert.doesNotMatch(userAgentFor('/chat/completion', { option: {} }), /SamanthaDoubao/)
  assert.doesNotMatch(userAgentFor('/alice/user/launch', task), /SamanthaDoubao/, '其它接口不切 UA')
})

// ---------------------------------------------------------------- 流解码

test('任务模式把 6 小时超时传给 session.request，普通对话保持 180000', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-timeout-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const okStream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '77' } } },
      chunk([{ block_type: 10000, block_id: 't', content: { text_block: { text: '完成' } }, patch_type: 1 }]),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ].map((e) => `event: ${e.event}
data: ${JSON.stringify(e.data)}

`).join('')

    const task = fakeChatSession(okStream)
    const taskResponse = await chat(task, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做任务' }], doubao_office_task: true }),
    })
    assert.equal(taskResponse.status, 200)
    assert.deepEqual(task.timeouts, [6 * 60 * 60_000], '工作任务必须用 6 小时超时')

    const plain = fakeChatSession(okStream)
    const plainResponse = await chat(plain, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '你好' }] }),
    })
    assert.equal(plainResponse.status, 200)
    assert.deepEqual(plain.timeouts, [180_000], '普通对话超时保持 180 秒')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('10019 进度只当状态行，最终补丁才输出 display_content', async () => {
  // 进度补丁故意带上完整的 display_content：上游真实抓包里进度块可能已经带了
  // 半截结果，代码只按 is_finish 决定是否输出。若哪天改成「有 display 就输出」，
  // 下面的否定断言必须能失败。
  const progress = {
    block_type: 10019, block_id: 'f1', is_finish: false,
    content: {
      file_operation_block: {
        operation_type: 1, header: { summary: '正在列出文件' }, scene: 1,
        display_content: { operation: 'ls /tmp', result: '进度里的半截结果', exit_code: 1 },
      },
    },
  }
  const final = {
    block_type: 10019, block_id: 'f1',
    content: {
      file_operation_block: {
        operation_type: 1, file_type: 'shell', file_content_type: 'shell',
        header: { summary: '已列出文件' }, scene: 1,
        display_content: { operation: 'ls /tmp', result: 'a.txt\nb.txt', exit_code: 0 },
      },
    },
    is_finish: true, patch_type: 1,
  }
  // 进度块里先到、最终块后到：中间必须有一段时间能观察到「进度状态行已出、
  // 结果还没出」。只喂进度块（没有 SSE_REPLY_END、也没有任何真实内容），
  // 读到的第一个增量就是进度状态行，绝不能带 display_content。
  const progressOnly = []
  try {
    for await (const delta of readDoubao(sse([chunk([progress])]), undefined, () => {}, undefined, { taskMode: true })) {
      progressOnly.push(delta.content ?? '')
    }
  } catch (error) {
    // 只有进度、且流被截断（没有 SSE_REPLY_END）时按 incomplete_stream 报错是预期行为；
    // 前面发出的增量仍然算数。空流 + 正常收尾才是 empty_stream（见 S14 的用例）。
    assert.equal(error.code, 'incomplete_stream')
    assert.equal(error.partialContent, '', '没有真实内容时 partialContent 为空')
  }
  const seen = progressOnly.join('')

  const deltas = await collect(sse([chunk([progress]), chunk([final]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /正在列出文件/)
  assert.match(text, /已列出文件/)
  assert.match(text, /\$ ls \/tmp/)
  assert.match(text, /a\.txt\nb\.txt/)
  assert.match(text, /\(exit 0\)/)
  // 进度补丁不能漏出 display_content 字段（只跑进度块时更不能出现）
  assert.ok(seen.includes('正在列出文件'), '进度状态行应先输出')
  assert.ok(!seen.includes('进度里的半截结果'), '进度补丁的 display_content 不得输出')
  assert.doesNotMatch(text, /结果：/)
  assert.ok(!text.includes('进度里的半截结果'), '合并流里进度补丁的 display_content 也不得输出')
  // 最终结果只出现一次（进度那次不算）
  assert.equal((text.match(/a\.txt\nb\.txt/g) ?? []).length, 1)
})

test('10019 md 文件结果取 file_name + result，重复 final 补丁只输出一次', async () => {
  const block = {
    block_type: 10019, block_id: 'f2',
    content: { file_operation_block: { file_type: 'md', file_name: 'report.md', display_content: { file_name: 'report.md', result: '正文内容' } } },
    is_finish: true, patch_type: 1,
  }
  const deltas = await collect(sse([chunk([block]), chunk([block]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  // 工具结果现在收在结尾的「工具结果」小节里（S4），出处用小节里的 `# 文件名` 行
  assert.match(text, /# report\.md/)
  assert.match(text, /正文内容/)
  // 同一 block_id 的 final 结果只出现一次
  assert.equal((text.match(/正文内容/g) ?? []).length, 1)
})

test('10010 图片与 10084 原图去重，只保留 https 的 rich 版本', async () => {
  const inProgress = { block_type: 10010, block_id: 'i1', content: { gen_image_block: { summary: '正在生成图片' } }, is_finish: false }
  const done = {
    block_type: 10010, block_id: 'i1', is_finish: true,
    content: { gen_image_block: { summary: '已完成图片生成', images: [{ uri: IMG_10, thumb_url: IMG_10, full_size_url: [IMG_10] }] } },
  }
  const done2 = {
    block_type: 10010, block_id: 'i2', is_finish: true,
    content: { gen_image_block: { summary: '已完成图片生成', images: [{ uri: IMG_10_B, full_size_url: [IMG_10_B] }] } },
  }
  const rich = {
    block_type: 10084, block_id: 'r1', is_finish: true,
    content: { rich_media_layout_block: { media: [
      { type: 6, creation: { image: { image_ori: { url: IMG_10_RICH }, image_thumb: { url: IMG_10 } } } },
      { type: 6, creation: { image: { image_ori: { url: 'http://insecure.example/x.jpeg' } } } },
    ] } },
  }
  const deltas = await collect(sse([chunk([inProgress]), chunk([done]), chunk([done2]), chunk([rich]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /正在生成图片/)
  // 9 张里的 aaa 出现两次（10010 缩略 + 10084 原图）→ 去重后 1 次；bbb 1 次
  const images = text.match(/!\[[^\]]*\]\(<([^>]+)>\)/g) ?? []
  assert.equal(images.length, 2, `应输出 2 张去重后的图，实际：${images.join(' | ')}`)
  assert.ok(text.includes(IMG_10_RICH), '同一张图应优先输出 10084 的 rich 原图')
  assert.ok(!text.includes('insecure.example'), 'http 图片必须丢弃')
})

test('人机澄清 status=1 且无后续答案时报 409 task_interaction_required', async () => {
  const ask = {
    block_type: 10082, block_id: 'a1',
    content: { interaction_ask_block: { clarify_id: 'c1', questions: [
      { question_id: 'q1', title: '内容主题？', options: [{ label: 'A', option_id: 'option_1' }, { label: 'B', option_id: 'option_2' }], answer: { status: 1 } },
    ] } },
    is_finish: false,
  }
  const response = sse([chunk([ask]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }])
  await assert.rejects(
    collect(response),
    (error) => {
      assert.equal(error.status, 409)
      assert.equal(error.code, 'task_interaction_required')
      assert.match(error.message, /内容主题？/)
      assert.equal(error.questions.length, 1)
      assert.deepEqual(error.questions[0].options.map((o) => o.label), ['A', 'B'])
      return true
    },
  )
})

test('澄清先 status=1 后 status=2 时不算未答', async () => {
  const pending = {
    block_type: 10082, block_id: 'a1',
    content: { interaction_ask_block: { clarify_id: 'c1', questions: [
      { question_id: 'q1', title: '风格？', options: [{ label: '简约', option_id: 'option_1' }], answer: { status: 1 } },
    ] } },
  }
  const answered = {
    block_type: 10082, block_id: 'a1',
    content: { interaction_ask_block: { clarify_id: 'c1', questions: [
      { question_id: 'q1', title: '风格？', options: [{ label: '简约', option_id: 'option_1' }], answer: { status: 2, selected_option_ids: ['option_1'] } },
    ] } },
  }
  const deltas = await collect(sse([
    chunk([pending]), chunk([answered]),
    // 有正文才不触发 empty_stream
    chunk([{ block_type: 10000, block_id: 't', content: { text_block: { text: '好的' } }, patch_type: 1 }]),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /好的/)
  // 不编造答案
  assert.doesNotMatch(text, /option_1/)
})

test('纯图片/纯结果的任务流也算正常完成，不报 empty_stream', async () => {
  const image = {
    block_type: 10010, block_id: 'i9', is_finish: true,
    content: { gen_image_block: { summary: '已完成图片生成', images: [{ uri: IMG_10_B }] } },
  }
  const deltas = await collect(sse([chunk([image]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.ok(text.includes(IMG_10_B), '应输出图片链接')
  assert.match(text, /已完成图片生成/)
})

test('端到端：任务流经 sseResponse 输出正文、状态、结果、图片并正常收尾', async () => {
  const { sseResponse } = await import('../lib/chat.mjs')
  const events = [
    chunk([{
      block_type: 10000, block_id: 't1', parent_id: '', patch_type: 1,
      content: { text_block: { text: '分析完成。' } },
    }]),
    chunk([{
      block_type: 10019, block_id: 'f1', is_finish: true, patch_type: 1,
      content: { file_operation_block: { file_type: 'shell', display_content: { operation: 'ls', result: 'x.txt', exit_code: 0 } } },
    }]),
    chunk([{
      block_type: 10010, block_id: 'i1', is_finish: true,
      content: { gen_image_block: { summary: '已完成图片生成', images: [{ uri: IMG_10_B }] } },
    }]),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]
  const upstream = sse(events)
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '任务' }], doubao_office_task: true })
  // 真实 AbortSignal：sseResponse 的 cancel/错误路径都会调 abort.abort()，
  // 传 AbortController 对象本身会在 .aborted 读取处直接崩，等于没测到接线。
  const abort = new AbortController()
  const source = readDoubao(upstream, abort.signal, () => {}, undefined, { taskMode: true })
  const res = sseResponse(source, { id: 'x', created: 1, model: 'm' }, prepared, abort)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const chunks = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const parts = buf.split('\n\n')
    buf = parts.pop() ?? ''
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') continue
      chunks.push(JSON.parse(payload))
    }
  }
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('')
  assert.match(content, /分析完成。/)
  assert.match(content, /\$ ls/)
  assert.match(content, /x\.txt/)
  assert.ok(content.includes(IMG_10_B))
  // 任务流里的正文以 "{"/"```" 开头时会被 looksLikeToolJson 判成工具缓冲，
  // decodeReply 在没有 tools 时会按正文交回——绝不能产出 tool_calls
  // （服务端已经执行完了，伪造调用会让客户端再执行一遍）。
  assert.ok(!chunks.some((c) => Object.hasOwn(c.choices?.[0]?.delta ?? {}, 'tool_calls')), '服务端执行的任务不能伪造 tool_calls')
  const done = chunks.at(-1)
  assert.equal(done?.choices?.[0]?.finish_reason, 'stop', '必须以 finish_reason=stop 收尾')
  assert.equal(abort.signal.aborted, false, '正常读完不该触发 abort')
})

test('普通对话模式完全不受任务解码影响', async () => {
  const image = {
    block_type: 10010, block_id: 'i9', is_finish: true,
    content: { gen_image_block: { summary: '已完成图片生成', images: [{ uri: IMG_10_B }] } },
  }
  const body = sse([
    chunk([image]),
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm' }, content: { content_block: [{ block_id: 'b', block_type: 10000, parent_id: '', content: { text_block: { text: '普通回答' } } }] } } },
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ])
  const out = []
  for await (const delta of readDoubao(body, undefined)) out.push(delta)
  const text = out.map((d) => d.content ?? '').join('')
  assert.equal(text, '普通回答', '普通模式不该输出任务块 / 图片标记')
})

// ---------------------------------------------------------------- chat 入口接线

/**
 * 读出缓存目录下的会话清理记录（跳过 .part / .claim）。
 * 目录按账号哈希隔离，同一目录里还有别的会话记录，所以按 conversationId 过滤；
 * 不传 conversationId 时只返回带 cleanupAfter 的（即被延迟清理的）记录。
 */
async function readRecords(dir, conversationId = undefined) {
  const root = join(dir, 'conversations')
  let subdirs = []
  try { subdirs = await readdir(root) } catch { return [] }
  const out = []
  for (const sub of subdirs) {
    for (const name of await readdir(join(root, sub))) {
      if (!/^local_[a-f0-9]{32}\.json$/.test(name)) continue
      const record = JSON.parse(await readFile(join(root, sub, name), 'utf8'))
      if (conversationId === undefined ? record?.cleanupAfter !== undefined : record?.conversationId === conversationId) out.push(record)
    }
  }
  return out
}

/**
 * 造一个够 chat() 跑完的 session，流由 streamText 决定。
 * timeouts 记下 /chat/completion 收到的 timeoutMs 实参（第 6 个参数），
 * broken 时把流换成「发完 SSE_ACK 就报 500」的形状。
 */
function fakeChatSession(streamText, { onDelete, broken = false, stalled = false } = {}) {
  const deleted = []
  const timeouts = []
  return {
    uid: 'u1', profile: 'p', bot: '999', readyAt: Date.now(),
    deleted,
    timeouts,
    challengeLeft: () => 0,
    async ready() {},
    async models() {
      return new Map([['k', { key: 'k', name: 'K', itemId: 11, agentMode: 1, modeId: '3', extraParams: {}, levels: { high: 5 }, defaultEffort: 'high' }]])
    },
    async exclusive(task) { return task() },
    async request(path, body, signal, params, headers, timeoutMs) {
      if (path.includes('chat/completion')) {
        timeouts.push(timeoutMs)
        const localId = body.client_meta.local_conversation_id
        if (broken) {
          // ACK 之后流直接断掉（没有 SSE_REPLY_END）：任务可能已在服务端开始跑
          const parts = streamText.split('\n\n').filter(Boolean).map((raw) => {
            const lines = raw.split('\n')
            const name = lines.find((l) => l.startsWith('event:'))?.slice(6).trim()
            if (name === 'SSE_ACK') {
              const data = JSON.parse(lines.find((l) => l.startsWith('data:'))?.slice(5).trim() ?? '{}')
              data.ack_client_meta = { ...data.ack_client_meta, local_conversation_id: localId, conversation_id: '55' }
              return `event: SSE_ACK\ndata: ${JSON.stringify(data)}\n\n`
            }
            return `${raw}\n\n`
          })
          return new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } })
        }
        // 回一个和本次请求配对的 SSE_ACK，否则 lease.observe 会判归属失败
        const parts = streamText.split('\n\n').filter(Boolean).map((raw) => {
          const lines = raw.split('\n')
          const name = lines.find((l) => l.startsWith('event:'))?.slice(6).trim()
          if (name === 'SSE_ACK') {
            const payload = lines.find((l) => l.startsWith('data:'))?.slice(5).trim() ?? '{}'
            try {
              const data = JSON.parse(payload)
              data.ack_client_meta = { ...data.ack_client_meta, local_conversation_id: localId, conversation_id: '901' }
              return `event: SSE_ACK\ndata: ${JSON.stringify(data)}\n\n`
            } catch { return raw + '\n\n' }
          }
          return raw + '\n\n'
        })
        if (stalled) {
          // 把 ACK + 首个正文块吐完，然后永远挂住：模拟任务还在服务端跑
          const stream = new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode(parts.join(''))) },
            cancel() { /* 客户端断开时 readDoubao 会调 reader.cancel */ },
          })
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
        }
        // 没用到的 body 必须放掉：响应体被锁定的 Response 连同未读完的流会把
// finish 里 await response.json() 挂住（Node 的 undici 行为），测试永远跑不完。
        return new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } })
      }
      if (path.includes('batch_del_user_conv')) {
        const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
        deleted.push(id)
        onDelete?.()
        return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
      }
      return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
    },
  }
}

test('chat 入口：澄清 409 返回 409 + questions，且不立即删任务会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-chat-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const ask = {
      block_type: 10082, block_id: 'a1',
      content: { interaction_ask_block: { clarify_id: 'c1', questions: [
        { question_id: 'q1', title: '主题？', options: [{ label: '考研', option_id: 'option_1' }], answer: { status: 1 } },
      ] } },
    }
    const localId = `local_${'e'.repeat(32)}`
    const stream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '77' } } },
      chunk([ask]),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ].map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')

    let deleted = false
    const session = fakeChatSession(stream, { onDelete: () => { deleted = true } })
    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做任务' }], doubao_office_task: true }),
    })
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.error.code, 'task_interaction_required')
    assert.equal(body.error.questions.length, 1)
    assert.equal(body.error.questions[0].title, '主题？')
    // 任务有状态：不能让 magpie 换账号把同一任务从头再跑一遍
    assert.ok(response.headers.get('x-magpie-refused'), '澄清 409 必须带 X-Magpie-Refused')
    // 等待 finally 里的 deferCleanup 完成
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(deleted, false, '澄清时不得立即删除任务会话（延迟清理）')
    // 「既没延后也没清理」也会让 deleted=false：必须看落盘记录是否真的带上了未来截止时间
    const [record] = await readRecords(dir)
    assert.ok(record, '延迟清理的任务会话必须在磁盘上留下记录')
    assert.equal(record.conversationId, '901', '落盘的必须正是这次请求的会话')
    assert.equal(record.taskMode, true, '任务记录必须带 taskMode 标记')
    assert.ok(record.cleanupAfter > Date.now(), '记录必须带未来的 cleanupAfter')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('chat 入口：任务正常完成会立即清理会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-chat2-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const localId = `local_${'f'.repeat(32)}`
    const stream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '88' } } },
      chunk([{ block_type: 10000, block_id: 't', content: { text_block: { text: '完成' } }, patch_type: 1 }]),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ].map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
    const session = fakeChatSession(stream)
    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做任务' }], doubao_office_task: true }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.match(body.choices[0].message.content, /完成/)
    assert.equal(body.choices[0].message.tool_calls, undefined, '任务模式不得产 tool_calls')
    assert.deepEqual(session.deleted, ['901'], '正常完成应立刻删除临时会话')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 延迟清理

test('任务被取消时延迟清理（真实取消路径）：立即 begin 不会删，截止后才会删', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-lease-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { DEFERRED_CLEANUP_MS } = await import('../lib/lease.mjs')
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    // 常量本身要钉住：改成 5 分钟、1 小时都会让上面的记录提前被删
    assert.equal(DEFERRED_CLEANUP_MS, 6 * 60 * 60_000, '延迟清理窗口应与服务端任务上限同量级（6 小时）')

    const localId = `local_${'a'.repeat(32)}`
    const stream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '42' } } },
      chunk([{ block_type: 10000, block_id: 't', content: { text_block: { text: '正在处理' } }, patch_type: 1 }]),
    ].map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
    // fakeChatSession 会把 ACK 的 conversation_id 统一成 901；记录里应是它
    const ackId = '901'
    const session = fakeChatSession(stream, { stalled: true })
    const abort = new AbortController()
    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做任务' }], doubao_office_task: true, stream: true }),
      signal: abort.signal,
    })
    assert.equal(response.status, 200)
    // 读到 ACK + 首个正文块（会话 id 已通过 observe 落盘），然后客户端取消。
    // sseResponse.cancel() 会拉 abort.abort()，tracked 的 finally 据此走延迟清理。
    const reader = response.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    await reader.cancel().catch(() => {})
    // 等待 tracked 的 finally 走 deferCleanup
    await new Promise((r) => setTimeout(r, 200))

    assert.equal(session.deleted.length, 0, '取消时不得立即删除任务会话')
    const [record] = await readRecords(dir, ackId)
    assert.ok(record, '延迟记录必须保留到截止')
    assert.equal(record.conversationId, ackId, '记录必须带上来这次会话 id')
    // 真实 chat() 会自己生成 local_conversation_id；按会话 id 认记录，
    // 不按测试里编的 localId 认
    assert.match(record.localId, /^local_[a-f0-9]{32}$/)
    assert.equal(record.taskMode, true, '记录必须带 taskMode 标记')
    assert.ok(record.cleanupAfter > Date.now(), '延迟截止应在未来')
    assert.ok(record.cleanupAfter <= Date.now() + DEFERRED_CLEANUP_MS, '延迟截止不应超过常量窗口')
    assert.equal(record.retry, true, '延迟记录应带补删标记')

    // 另一个请求的 begin 看到延迟记录，也必须跳过（未过期）
    const { ConversationLease } = await import('../lib/lease.mjs')
    const other = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'b'.repeat(32)}` } })
    await beginTracked(other)
    await other.sweep // 补扫已是后台：等它跑完再断言（跑完也不该删）
    assert.equal(session.deleted.length, 0, '截止时间前任何进程都不该删')
    await other.finish()

    // 模拟截止时间已过：把任务记录的 cleanupAfter / startedAt 一起改到过去
    // （缺少 cleanupAfter 时 begin() 用 startedAt + 常量推截止时间），
    // 并把 pid 指到已退出的进程上——否则活进程判据会把它当成还在跑。
    const file = join(other.dir, `${record.localId}.json`)
    const saved = JSON.parse(await readFile(file, 'utf8'))
    saved.cleanupAfter = Date.now() - 1000
    saved.startedAt = Date.now() - DEFERRED_CLEANUP_MS - 5000
    saved.pid = 999999
    await writeFile(file, JSON.stringify(saved))

    const third = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'c'.repeat(32)}` } })
    await drain() // 让第三轮补扫真的起在本目录上，而不是加入别人还在飞的那一个
    await beginTracked(third)
    await third.sweep // 补扫已是后台：等它跑完再断言
    assert.ok(session.deleted.length >= 1, '截止后应补删')
    assert.deepEqual(session.deleted, [ackId], '应删除记录里的会话 id')
    const left = await readdir(other.dir)
    assert.ok(!left.includes(`${record.localId}.json`), '删完后记录应消失')
    await third.finish()
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('D4：SSE_ACK 归属不符时 observe 的 rejection 进入流错误路径并延迟清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-observe-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  // 未处理的 rejection 在 Node >=20 默认直接终止进程；这里显式记录，
  // 若 chat 的 observe 回调不是 async/await，它会在下一个 tick 冒出来。
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const foreignId = `local_${'1'.repeat(32)}`
    const stream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: foreignId, conversation_id: '66' } } },
      chunk([{ block_type: 10000, block_id: 't', content: { text_block: { text: 'x' } }, patch_type: 1 }]),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ].map((e) => `event: ${e.event}
data: ${JSON.stringify(e.data)}

`).join('')
    const session = fakeChatSession(stream)
    // 不让假 session 改写 ACK：直接绕过它，人工构造「归属不符」的 ACK
    const original = session.request.bind(session)
    session.request = async (path, body, signal, params, headers, timeoutMs) => {
      if (!path.includes('chat/completion')) return original(path, body, signal, params, headers, timeoutMs)
      const localId = body.client_meta.local_conversation_id
      const body2 = stream.replace(foreignId, localId).replace('local_conversation_id', 'local_conversation_id', 1)
      // 把 ACK 里的 local id 再改回一个不匹配的值（模拟上游串了会话）
      return new Response(body2.replace(/"local_conversation_id":"[^"]+"/, `"local_conversation_id":"${'local_' + '2'.repeat(32)}"`), {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做任务' }], doubao_office_task: true }),
    })
    assert.equal(response.status, 502)
    const body = await response.json()
    assert.equal(body.error.code, 'conversation_ownership_error')
    await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual(rejections, [], 'observe 的 rejection 必须被 await 接住，不能变成未处理 rejection')
    assert.equal(session.deleted.length, 0, '未确认结束的任务不能立即删')
    const [record] = await readRecords(dir)
    assert.ok(record?.cleanupAfter > Date.now(), '应写成延迟清理记录')
  } finally {
    process.off('unhandledRejection', onRejection)
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('任务流中途失败（上游 5xx）不立即删会话，记为延迟清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-broken-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const localId = `local_${'9'.repeat(32)}`
    const stream = [{ event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '55' } } }]
      .map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
    const session = fakeChatSession(stream, { broken: true })
    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做任务' }], doubao_office_task: true }),
    })
    assert.equal(response.status, 502)
    assert.equal(session.deleted.length, 0, '流中途失败时任务可能仍在跑，不能立即删')
    const [record] = await readRecords(dir)
    assert.ok(record, '失败的任务记录必须留在磁盘上')
    assert.ok(record.cleanupAfter > Date.now(), '必须写成延迟清理，而不是普通记录')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('普通对话中途失败仍然立即清理（任务模式不影响普通会话）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-plain-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const localId = `local_${'8'.repeat(32)}`
    const stream = [{ event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '66' } } }]
      .map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
    const session = fakeChatSession(stream, { broken: true })
    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '你好' }] }),
    })
    assert.equal(response.status, 502)
    assert.deepEqual(session.deleted, ['55'], '普通对话失败时照旧立即删除临时会话')
    assert.deepEqual(await readRecords(dir), [], '普通对话不该留下延迟记录')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('客户端在第一次 pull 之前就断开：任务会话也必须延迟清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-nopull-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { sseResponse, taskCleanupDeferred } = await import(`../lib/chat.mjs?${Date.now()}`)
    assert.equal(taskCleanupDeferred({ taskMode: true, completed: false }), true)
    assert.equal(taskCleanupDeferred({ taskMode: true, completed: true }), false)
    assert.equal(taskCleanupDeferred({ taskMode: false, completed: false }), false)
    // 生成器体从未执行：它的 finally 不会跑，只有 sseResponse.cancel 的钩子能兜底
    let bodyRan = false
    async function* neverPulled() { bodyRan = true; yield { content: 'x' } }
    let deferrals = 0
    const abort = new AbortController()
    const res = sseResponse(neverPulled(), { id: 'x', created: 1, model: 'm' }, { prompt: 'p' }, abort,
      () => undefined, undefined, { onCancelBeforeStart: async () => { deferrals++ } })
    const reader = res.body.getReader()
    await reader.cancel()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(bodyRan, false, '测试前提：生成器一次都没被 pull')
    assert.equal(deferrals, 1, '未 pull 就取消时也必须触发延迟清理')
    assert.equal(abort.signal.aborted, true)
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('D3：begin() 自己就写 taskMode 标记（不等 deferCleanup）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-marker-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease } = await import('../lib/lease.mjs')
    const session = { uid: 'u1', profile: 'p', bot: '999', async request() { throw new Error('unused') } }
    const localId = `local_${'b'.repeat(32)}`
    // 只调 begin()：没有 observe、没有 deferCleanup、没有 finish —— 模拟请求刚开始
    const lease = new ConversationLease(session, { client_meta: { local_conversation_id: localId } }, { taskMode: true })
    await lease.begin()
    const record = JSON.parse(await readFile(join(lease.dir, `${localId}.json`), 'utf8'))
    assert.equal(record.taskMode, true, 'begin() 必须自己写任务标记')
    assert.ok(Number.isFinite(record.cleanupAfter), 'begin() 必须写截止时间，崩溃后才不会按普通记录处理')
    assert.ok(record.cleanupAfter > Date.now())
    // 普通对话的记录不能带任务标记
    const plain = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'c'.repeat(32)}` } })
    await plain.begin()
    const plainRecord = JSON.parse(await readFile(join(plain.dir, `local_${'c'.repeat(32)}.json`), 'utf8'))
    assert.equal(plainRecord.taskMode, undefined, '普通对话不该被打上任务标记')
    assert.equal(plainRecord.cleanupAfter, undefined, '普通对话不该带延迟截止时间')
    await lease.finish()
    await plain.finish()
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('taskMode 会把记录标成任务：崩溃后 begin 在截止前不删', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-crash-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease, DEFERRED_CLEANUP_MS } = await import('../lib/lease.mjs')
    let deletes = 0
    const session = {
      uid: 'u1', profile: 'p', bot: '999',
      async request(path, body) {
        if (path.includes('batch_del_user_conv')) {
          deletes++
          const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
          return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
        }
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
      },
    }
    const localId = `local_${'7'.repeat(32)}`
    // 场景一：begin 时就带上 taskMode + 未来截止时间（不需要进程真的崩）
    const beginOnly = new ConversationLease(session, { client_meta: { local_conversation_id: localId } }, { taskMode: true })
    await beginOnly.begin()
    const beginRecord = JSON.parse(await readFile(beginOnly.file, 'utf8'))
    assert.equal(beginRecord.taskMode, true, 'begin 时就必须把任务标记落盘')
    assert.ok(beginRecord.cleanupAfter > Date.now(), 'begin 时就要带上未来的截止时间，崩溃后不会按普通记录处理')
    assert.ok(beginRecord.cleanupAfter <= beginRecord.startedAt + DEFERRED_CLEANUP_MS, '截止时间应由 startedAt + 常量推出')
    // 收掉这个实例，免得同进程的 active 集合把后面的补扫挡掉
    await beginOnly.finish()

    // 场景二：另一个进程在 begin 后被杀（没有 cleanupAfter，也不会再有 deferCleanup）。
    // 记录直接按崩溃现场的磁盘形状写出来：只带 taskMode，截止时间只能由 startedAt 推。
    const crashed = new ConversationLease(session, { client_meta: { local_conversation_id: localId } }, { taskMode: true })
    const file = crashed.file
    // 180_000 留足余量，避免毫秒级抖动跨过「startedAt + 常量」的边界
    const deadAt = Date.now() - DEFERRED_CLEANUP_MS + 180_000
    const record = { localId, bot: '999', startedAt: deadAt, pid: 999999, taskMode: true, conversationId: '404' }
    await writeFile(file, JSON.stringify(record))

    const next = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'6'.repeat(32)}` } })
    await drain()
    await beginTracked(next)
    await next.sweep // 补扫已是后台：等它跑完再断言（跑完也不该删）
    assert.equal(deletes, 0, '任务记录在截止前不能按普通记录删掉')
    assert.ok((await readdir(next.dir)).includes(`${localId}.json`), '记录必须还在')

    // 截止时间过去：按 startedAt + DEFERRED_CLEANUP_MS 推出来的时间已到。
    // 重新读一遍再改，别拿内存里可能已被 next.begin() 写回过的旧快照覆盖。
    const expired = JSON.parse(await readFile(file, 'utf8'))
    expired.startedAt = Date.now() - DEFERRED_CLEANUP_MS - 5000
    await writeFile(file, JSON.stringify(expired))
    const later = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'5'.repeat(32)}` } })
    await drain()
    await beginTracked(later)
    await later.sweep // 补扫已是后台：等它跑完再断言
    assert.ok(deletes >= 1, '截止后崩溃的任务记录应被补删')
    assert.ok(!(await readdir(next.dir)).includes(`${localId}.json`))
    await later.finish()
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('D1：孤儿 .claim 恢复成原名 <local_id>.json，而不是被截成 <local_id>', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-claim-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease } = await import('../lib/lease.mjs')
    let deletes = 0
    const session = {
      uid: 'u1', profile: 'p', bot: '999',
      async request(path, body) {
        if (path.includes('batch_del_user_conv')) {
          deletes++
          const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
          return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
        }
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
      },
    }
    const localId = `local_${'4'.repeat(32)}`
    const host = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'3'.repeat(32)}` } })
    await drain()
    await beginTracked(host)
    // 上次进程领取后崩溃：留在盘上的是 <local_id>.json.<pid>.<uuid>.claim
    const claim = join(host.dir, `${localId}.json.4242.00000000-0000-4000-8000-000000000000.claim`)
    const dead = { localId, bot: '999', startedAt: Date.now() - 20 * 60_000, pid: 999999, claimAt: Date.now() - 11 * 60_000, conversationId: '321' }
    await writeFile(claim, JSON.stringify(dead))

    const next = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'2'.repeat(32)}` } })
    await drain()
    await beginTracked(next)
    await next.sweep // 补扫已是后台：等它跑完再断言
    const names = await readdir(host.dir)
    // 恢复出的名字必须严格等于 <local_id>.json（旧实现给出的是 <local_id>，两个循环都认不出）
    assert.ok(names.includes(`${localId}.json`), `恢复后的文件名必须是 ${localId}.json，实际：${names.join(', ')}`)
    assert.ok(!names.some((n) => n === localId), '不得出现被截断的无扩展名文件')
    assert.ok(!names.includes(`${localId}.json.4242.00000000-0000-4000-8000-000000000000.claim`), 'claim 应被改回原名')
    // 恢复后的记录下一次 begin 必须能被正常补删（否则仍然永久泄漏）
    await next.finish()
    const again = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'1'.repeat(32)}` } })
    await drain()
    await beginTracked(again)
    await again.sweep // 补扫已是后台：等它跑完再断言
    assert.ok(deletes >= 1, '恢复出的记录必须能被后续 begin 认领删除')
    assert.ok(!(await readdir(host.dir)).includes(`${localId}.json`))
    await again.finish()
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('D6：刚 rename、还没写 claimAt 的 claim 不会被孤儿回收抢走', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-claim2-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease } = await import('../lib/lease.mjs')
    const session = {
      uid: 'u1', profile: 'p', bot: '999',
      async request() {
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
      },
    }
    const localId = `local_${'0'.repeat(32)}`
    const host = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'9'.repeat(32)}` } })
    await host.begin()
    const claim = join(host.dir, `${localId}.json.777.00000000-0000-4000-8000-000000000001.claim`)
    // 正在被另一进程中途领取：没有 claimAt，mtime 是刚刚
    await writeFile(claim, JSON.stringify({ localId, bot: '999', startedAt: Date.now(), pid: 777 }))
    const next = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'8'.repeat(32)}` } })
    await next.begin()
    assert.ok((await readdir(host.dir)).includes(`${localId}.json.777.00000000-0000-4000-8000-000000000001.claim`), '无 claimAt 的新 claim 不能被回收')
    assert.ok(!(await readdir(host.dir)).includes(`${localId}.json`), '也不能被抢先改回原名')
    await next.finish()
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('清理失败（成功路径）不当成错误：回复保留，记录标记补删', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-cleanupfail-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease } = await import('../lib/lease.mjs')
    const session = {
      uid: 'u1', profile: 'p', bot: '999',
      async request(path) {
        if (path.includes('batch_del_user_conv')) {
          // 豆包没给删除确认：removeOwned 抛 conversation_cleanup_failed
          return Response.json({ status_code: 0, downlink_body: {} })
        }
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
      },
    }
    const localId = `local_${'c'.repeat(32)}`
    const lease = new ConversationLease(session, { client_meta: { local_conversation_id: localId } })
    await lease.begin()
    await lease.observe('SSE_ACK', { ack_client_meta: { local_conversation_id: localId, conversation_id: '123' } })
    // 成功路径（originalError 为空）：清理失败不能把已经拿到的内容变成 502
    await assert.doesNotReject(() => lease.finish())
    const record = JSON.parse(await readFile(join(lease.dir, `${localId}.json`), 'utf8'))
    assert.equal(record.retry, true, '失败要留下补删标记')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('D5：并发 persist 按调用顺序落盘，后写的截止时间不会被先写的快照覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-persist-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease, DEFERRED_CLEANUP_MS } = await import('../lib/lease.mjs')
    const session = { uid: 'u1', profile: 'p', bot: '999', async request() { throw new Error('unused') } }
    const localId = `local_${'d'.repeat(32)}`
    const lease = new ConversationLease(session, { client_meta: { local_conversation_id: localId } })
    await lease.begin()
    // 让第一次写变慢，模拟「observe 的 persist 还在路上，deferCleanup 的 persist 已经发起」
    const realWrite = lease.write.bind(lease)
    let writes = 0
    lease.write = async (file, record) => {
      if (writes++ === 0) await new Promise((r) => setTimeout(r, 30))
      return realWrite(file, record)
    }
    const first = lease.persist()
    lease.record.cleanupAfter = Date.now() + DEFERRED_CLEANUP_MS
    lease.record.retry = true
    const second = lease.persist()
    await Promise.all([first, second])
    const record = JSON.parse(await readFile(join(lease.dir, `${localId}.json`), 'utf8'))
    assert.ok(record.cleanupAfter > Date.now(), '最后落盘的一定是带截止时间的新快照')
    assert.equal(record.retry, true)
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('D7：deferCleanup 挂 unref 定时器，到期由 expire 删除且可与 begin 幂等共存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-timer-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease, DEFERRED_CLEANUP_MS } = await import('../lib/lease.mjs')
    let deletes = 0
    const session = {
      uid: 'u1', profile: 'p', bot: '999',
      async request(path, body) {
        if (path.includes('batch_del_user_conv')) {
          deletes++
          const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
          return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
        }
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
      },
    }
    const localId = `local_${'e'.repeat(32)}`
    const lease = new ConversationLease(session, { client_meta: { local_conversation_id: localId } })
    await lease.begin()
    await lease.observe('SSE_ACK', { ack_client_meta: { local_conversation_id: localId, conversation_id: '321' } })
    await lease.deferCleanup()
    assert.ok(lease.timer, '应挂上截止定时器，不能只靠下一次 begin()')
    assert.equal(lease.timer.hasRef(), false, '定时器必须 unref，不能吊住进程')
    // 把截止时间拉到过去（要真正落盘）并直接走到期清理：与 begin() 的补扫共用原子领取
    lease.record.cleanupAfter = Date.now() - 1
    await lease.persist()
    await lease.expire()
    assert.equal(deletes, 1, '到期应删除会话')
    assert.ok(!(await readdir(lease.dir)).includes(`${localId}.json`), '到期后记录应消失')
    // 再跑一次 begin() 不能重复删除（记录已经没了）
    const next = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'f'.repeat(32)}` } })
    await next.begin()
    assert.equal(deletes, 1, 'begin() 不能重复删除同一条记录')
    await next.finish()
    assert.equal(DEFERRED_CLEANUP_MS, 6 * 60 * 60_000)
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('deferCleanup 之后调用 finish 不会立刻删除会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-lease2-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { ConversationLease } = await import(`../lib/lease.mjs?${Date.now()}`)
    let deletes = 0
    const session = {
      uid: 'u1', profile: 'p', bot: '999',
      async request(path, body) {
        if (path.includes('batch_del_user_conv')) {
          deletes++
          const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
          return Response.json({ status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } } })
        }
        return Response.json({ status_code: 0, downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } } })
      },
    }
    const localId = `local_${'d'.repeat(32)}`
    const lease = new ConversationLease(session, { client_meta: { local_conversation_id: localId } })
    await lease.begin()
    await lease.deferCleanup()
    await lease.finish(new Error('cancelled'))
    assert.equal(deletes, 0, '延迟后再 finish 也不能删')
    const files = await readdir(lease.dir)
    assert.ok(files.includes(`${localId}.json`))
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})
// ---------------------------------------------------------------- S1–S14 缺陷修复

// 截断：真实上游的顺序是 end_type:1 → 2 → 3，代理或空闲超时可能卡在中间。
function truncatedSse(events) {
  // 没有 SSE_REPLY_END，流直接结束
  return new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const textChunk = (id, text, patchType = 1) => chunk([{
  block_type: 10000, block_id: id, parent_id: '', patch_type: patchType,
  content: { text_block: { text } },
}])

test('S1：任务流在 end_type:3 前截断时保留正文与图片，并用尾注标记不完整', async () => {
  const image = {
    block_type: 10010, block_id: 'i1', is_finish: true,
    content: { gen_image_block: { summary: '已完成图片生成', images: [{ uri: IMG_10_B }] } },
  }
  const deltas = await collect(truncatedSse([textChunk('t', '已完成大半'), chunk([image])]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /已完成大半/, '截断不能丢掉已经解码出的正文')
  assert.ok(text.includes(IMG_10_B), '截断时已收集到的图片也要输出')
  assert.match(text, /stream_truncated/, '必须以可识别的标记说明回复不完整')
})

test('S1：截断且只有正文时同样正常结束，不抛 incomplete_stream', async () => {
  const deltas = await collect(truncatedSse([textChunk('t', '正文')]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /正文/)
  assert.match(text, /stream_truncated/)
})

test('S1：任务流截断但一条真实内容都没有时仍报 incomplete_stream', async () => {
  const onlyStatus = { block_type: 10019, block_id: 'f0', is_finish: false, content: { file_operation_block: { header: { summary: '正在列出文件' } } } }
  await assert.rejects(
    collect(truncatedSse([chunk([onlyStatus])])),
    (error) => {
      assert.equal(error.code, 'incomplete_stream')
      assert.equal(error.partialContent, '', '没有正文时 partialContent 为空字符串')
      return true
    },
  )
})

test('S1：普通对话截断仍然抛 incomplete_stream（行为未变）', async () => {
  await assert.rejects(async () => {
    for await (const delta of readDoubao(truncatedSse([textChunk('t', '半截')]))) void delta
  }, (error) => error.code === 'incomplete_stream')
})

test('S2：10085 的 pos 让图片落在引用它的那段正文之后', async () => {
  // 父块先用 4 个 ASCII 字符（4 字节）到 pos，图片插在这里，后面的文字再接上。
  const marker = { block_type: 10085, block_id: 'm1', parent_id: 'p1', content: { meta_info_block: { pos: 9 } } }
  const media = {
    block_type: 10084, block_id: 'r1', parent_id: 'm1', is_finish: true,
    content: { rich_media_layout_block: { media: [{ type: 6, creation: { image: { image_ori: { url: IMG_10_RICH } } } }] } },
  }
  const deltas = await collect(sse([
    textChunk('p1', '引言：'), chunk([marker]), chunk([media]),
    textChunk('p1', '后面还有正文'),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  const imageAt = text.indexOf(IMG_10_RICH)
  const afterAt = text.indexOf('后面还有正文')
  assert.ok(imageAt >= 0, '图片必须输出')
  assert.ok(imageAt < afterAt, `图片应插在位置 4 处，实际 ${imageAt}，后文 ${afterAt}`)
})

test('S2：pos 对不上（父块长度不符）时图片退回末尾，不插错位置', async () => {
  const marker = { block_type: 10085, block_id: 'm1', parent_id: 'p1', content: { meta_info_block: { pos: 999 } } }
  const media = {
    block_type: 10084, block_id: 'r1', parent_id: 'm1', is_finish: true,
    content: { rich_media_layout_block: { media: [{ type: 6, creation: { image: { image_ori: { url: IMG_10_RICH } } } }] } },
  }
  const deltas = await collect(sse([
    textChunk('p1', '正文'), chunk([marker]), chunk([media]),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.ok(text.includes(IMG_10_RICH))
  assert.ok(text.indexOf('正文') < text.indexOf(IMG_10_RICH), '对不上时图片应在正文之后')
})

test('S3：不同 block_id 上连续的同一句状态只输出一次', async () => {
  const status = (id, summary) => chunk([{
    block_type: 10019, block_id: id, content: { file_operation_block: { header: { summary } } },
  }])
  const deltas = await collect(sse([
    status('a', '正在读取技能'), status('b', '正在读取技能'), status('c', '正在读取技能'),
    status('d', '已读取技能'),
    textChunk('t', '正文'),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.equal((text.match(/正在读取技能/g) ?? []).length, 1, '连续重复的同一句只留一次')
  assert.match(text, /已读取技能/)
})

test('S3：隔了一个不同状态之后，同一句再出现仍然照常输出', async () => {
  const status = (id, summary) => chunk([{
    block_type: 10019, block_id: id, content: { file_operation_block: { header: { summary } } },
  }])
  const deltas = await collect(sse([
    status('a', '正在读取技能'), status('b', '已读取技能'), status('c', '正在读取技能'),
    textChunk('t', '正文'),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.equal((text.match(/正在读取技能/g) ?? []).length, 2, '中间隔了别的状态时，重复出现是真实进度')
})

test('S4：工具结果与进度不夹在正文中间，而是收进结尾小节', async () => {
  const final = {
    block_type: 10019, block_id: 'f1', is_finish: true, patch_type: 1,
    content: { file_operation_block: { file_type: 'shell', display_content: { operation: 'ls', result: 'a.txt', exit_code: 0 } } },
  }
  const deltas = await collect(sse([
    textChunk('t', '前言。'),
    chunk([final]),
    textChunk('t2', '后记。'),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  const section = text.indexOf('## 任务执行记录')
  assert.ok(section > 0, '应有一个明确的执行记录小节')
  assert.ok(text.indexOf('前言。') < section && text.indexOf('后记。') < section, '正文按原顺序出现在小节之前')
  assert.ok(text.indexOf('a.txt') > section, '工具结果收在小节里，不插进正文')
  assert.match(text, /\$ ls/)
  assert.match(text, /\(exit 0\)/)
})

test('S10：自动消解的澄清会在输出里列出问题与选中的选项', async () => {
  const pending = {
    block_type: 10082, block_id: 'a1',
    content: { interaction_ask_block: { clarify_id: 'c1', questions: [
      { question_id: 'q1', title: '主题？', options: [{ label: '考研', option_id: 'option_1' }, { label: 'AI', option_id: 'option_2' }], answer: { status: 1 } },
    ] } },
  }
  const answered = {
    block_type: 10082, block_id: 'a1',
    content: { interaction_ask_block: { clarify_id: 'c1', questions: [
      { question_id: 'q1', title: '主题？', options: [{ label: '考研', option_id: 'option_1' }, { label: 'AI', option_id: 'option_2' }], answer: { status: 2, selected_option_ids: ['option_2'] } },
    ] } },
  }
  const deltas = await collect(sse([
    chunk([pending]), chunk([answered]), textChunk('t', '好的'),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /已自动确认需求/)
  assert.match(text, /主题？ → AI/, '应写明问题标题与上游选中的选项标签')
  assert.doesNotMatch(text, /考研/, '未被选中的选项不得编造进去')
})

test('S11：多块补丁之后残留的 CHUNK_DELTA 不再续写到旧块上', async () => {
  const out = []
  await assert.rejects(async () => {
    for await (const delta of readDoubao(sse([
      textChunk('t1', '正文'),
      // 一次补丁带两个块：之后 CHUNK_DELTA 的上下文不再有效
      { event: 'STREAM_CHUNK', data: { message_id: 'm', patch_op: [{ patch_object: 1, patch_type: 2, patch_value: { content_block: [
        { block_type: 10040, block_id: 'th', parent_id: '', content: { text_block: { text: '' } } },
        { block_type: 10040, block_id: 'th2', parent_id: '', content: { text_block: { text: '' } } },
      ] } }] } },
      { event: 'CHUNK_DELTA', data: { text: '不应出现' } },
    ]), undefined, () => {}, undefined, { taskMode: true })) out.push(delta)
  }, (error) => error.code === 'invalid_stream', '真正失去上下文的 delta 仍然按 invalid_stream 处理')
  const text = out.map((d) => d.content ?? '').join('')
  assert.match(text, /正文/, '抛错之前已经解码出的正文仍然交给了调用方')
  assert.ok(!text.includes('不应出现'), '失效上下文后的 delta 不得续写到旧块')
})

test('S11：上下文有效时 CHUNK_DELTA 仍然续写（正常路径不变）', async () => {
  const deltas = await collect(sse([
    textChunk('t1', '答'),
    { event: 'CHUNK_DELTA', data: { text: '案' } },
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  assert.equal(deltas.map((d) => d.content ?? '').join(''), '答案')
})

test('S12：纯文本 content 合成带 id 的块，能正常解码', async () => {
  const deltas = await collect(sse([
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm', user_type: 2 }, content: { content: '纯文本正文' } } },
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  assert.equal(deltas.map((d) => d.content ?? '').join(''), '纯文本正文')
})

test('S13：STREAM_MSG_NOTIFY 是用户自己的消息（user_type=1）时不当作助手正文', async () => {
  const deltas = await collect(sse([
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm', user_type: 1 }, content: { content_block: [
      { block_id: 'u', block_type: 10000, parent_id: '', content: { text_block: { text: '用户原话' } } },
    ] } } },
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm', user_type: 2 }, content: { content_block: [
      { block_id: 'b', block_type: 10000, parent_id: '', content: { text_block: { text: '助手回答' } } },
    ] } } },
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.equal(text, '助手回答', '不能把用户回声当助手正文')
})

test('S14：只有进度条、正常收尾的任务流按 empty_stream 报错', async () => {
  const status = { block_type: 10019, block_id: 'f0', is_finish: false, content: { file_operation_block: { header: { summary: '正在处理任务中' } } } }
  await assert.rejects(async () => {
    for await (const delta of readDoubao(sse([chunk([status]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]), undefined, () => {}, undefined, { taskMode: true })) {
      void delta
    }
  }, (error) => error.code === 'empty_stream')
})

// ---------------------------------------------------------------- 10019 的第二种真实形状
// 2026-12-04 实测：最终 result 放在 file_operation_block.content 字符串里，没有 display_content。
// 上面的用例都覆盖 display_content 形状；下面这组覆盖 content 形状，两种都必须能解码。

test('10019 content 形状：shell 结果（file_type=text, operation_type=1）照原文输出', async () => {
  const content = 'ls -la /home/user/Doubao/chats/38458356006848514\n\nExit code 0\n\ntotal 12\ndrwxrwxrwx  3 user user 4096 Dec  4 10:45 .\n'
  const block = {
    block_type: 10019, block_id: 'live-shell', is_finish: true, patch_type: 1,
    content: { file_operation_block: {
      operation_type: 1, content, file_type: 'text', file_content_type: 'text',
      header: { summary: '列出当前目录文件' }, scene: 1,
    } },
  }
  const deltas = await collect(sse([chunk([block]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /### 工具结果/, 'shell 结果必须进入工具结果小节，不能再被丢掉')
  assert.match(text, /ls -la \/home\/user\/Doubao\/chats\/38458356006848514/)
  assert.match(text, /Exit code 0/)
  assert.match(text, /total 12/)
  assert.ok(text.includes(content), 'content 必须逐字保留')
})

test('10019 content 形状：md 文件结果（file_type=md, operation_type=2）带文件名与写入确认', async () => {
  const content = 'File created successfully at: /home/user/Doubao/chats/38458356006848514/活动策划方案.md'
  const block = {
    block_type: 10019, block_id: 'live-md', is_finish: true, patch_type: 1,
    content: { file_operation_block: {
      operation_type: 2, path: '/home/user/Doubao/chats/38458356006848514/活动策划方案.md',
      content, file_type: 'md', file_name: '活动策划方案.md', file_content_type: 'text',
      header: { summary: '已写入文件' }, scene: 1,
    } },
  }
  const deltas = await collect(sse([chunk([block]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /### 工具结果/)
  assert.match(text, /# 活动策划方案\.md/, '文件名必须作为出处行输出')
  assert.match(text, /File created successfully at:/)
})

test('10019 两种形状并存时 display_content 优先，content 不再重复输出', async () => {
  const block = {
    block_type: 10019, block_id: 'both-shapes', is_finish: true, patch_type: 1,
    content: { file_operation_block: {
      operation_type: 1, file_type: 'shell',
      display_content: { operation: 'ls', result: 'display-shape-result', exit_code: 0 },
      content: 'content-shape-marker: 不应出现',
      header: { summary: '已执行' },
    } },
  }
  const deltas = await collect(sse([chunk([block]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /\$ ls/)
  assert.match(text, /display-shape-result/)
  assert.doesNotMatch(text, /content-shape-marker/, 'display_content 存在时不得再取 content')
  assert.equal((text.match(/display-shape-result/g) ?? []).length, 1, '同一 block 的结果只输出一次')
})

test('10019 content 形状：既无 display_content 也无 content 时不输出任何结果', async () => {
  const block = {
    block_type: 10019, block_id: 'nothing', is_finish: true, patch_type: 1,
    content: { file_operation_block: { operation_type: 1, file_type: 'text', header: { summary: '已执行' } } },
  }
  const deltas = await collect(sse([chunk([block]), textChunk('t', '正文'), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /正文/)
  assert.doesNotMatch(text, /### 工具结果/, '没有可用结果时不能凭空造出工具结果小节')
})

test('10019 content 形状：进度补丁（is_finish=false）仍然不输出结果', async () => {
  const progress = {
    block_type: 10019, block_id: 'progress-content', is_finish: false,
    content: { file_operation_block: {
      operation_type: 1, file_type: 'text',
      content: 'progress-only-marker: 半截结果不应输出',
      header: { summary: '正在执行命令' },
    } },
  }
  const deltas = await collect(sse([
    chunk([progress]), textChunk('t', '正文'),
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]))
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /正在执行命令/)
  assert.doesNotMatch(text, /progress-only-marker/, '进度补丁的 content 不是最终结果，不得输出')
})

test('10082 流中途回调 onAskHuman：收到 status=1 后触发一次，status=2 消解后正常完成', async () => {
  const pending = {
    block_type: 10082, block_id: 'a-mid',
    content: { interaction_ask_block: { clarify_id: 'c-mid', questions: [
      { question_id: 'q1', title: '主题？', required: true, options: [{ label: '考研', option_id: 'option_1' }], answer: { status: 1 } },
    ] } },
    is_finish: false,
  }
  const answered = {
    block_type: 10082, block_id: 'a-mid',
    content: { interaction_ask_block: { clarify_id: 'c-mid', questions: [
      { question_id: 'q1', title: '主题？', required: true, options: [{ label: '考研', option_id: 'option_1' }], answer: { status: 2, selected_option_ids: ['option_1'], question_id: 'q1' } },
    ] } },
    is_finish: true,
  }
  const calls = []
  const deltas = await collect(
    sse([
      chunk([pending]),
      chunk([pending]),
      chunk([answered]),
      textChunk('t', '已按考研方向完成'),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ]),
    {
      onAskHuman: async (rawBlock, extracted) => {
        calls.push({ clarifyId: rawBlock.clarify_id, extracted })
      },
    },
  )
  assert.equal(calls.length, 1, '同一 clarify_id 只应触发一次 onAskHuman')
  assert.equal(calls[0].clarifyId, 'c-mid')
  assert.equal(calls[0].extracted.questions[0].options[0].optionId, 'option_1')
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /\[豆包工作任务\] 已确认需求：/)
  assert.doesNotMatch(text, /插件未介入选项/)
  assert.match(text, /主题？ → 考研/)
  assert.match(text, /已按考研方向完成/)
})

test('chat 入口：409 澄清带 clarify_id 并缓存 rawBlock，随后 POST /ask_human 可回填成功', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-ask-http-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const clarifyId = `cid-${randomUUID()}`
    const ask = {
      block_type: 10082, block_id: 'a-http',
      content: { interaction_ask_block: { clarify_id: clarifyId, questions: [
        { question_id: 'q1', title: '风格？', required: true, options: [{ label: '复古', option_id: 'option_2' }], answer: { status: 1 } },
      ] } },
    }
    const localId = `local_${'c'.repeat(32)}`
    const stream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '78' } } },
      chunk([ask]),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ].map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')

    const posted = []
    const session = {
      ...fakeChatSession(stream),
      request: async (path, body) => {
        if (path === '/alice/office/tool_local/upload_ask_human_result') {
          posted.push({ path, body })
          return Response.json({ data: null, code: 0, msg: '', message: '' })
        }
        return fakeChatSession(stream).request(path, body)
      },
    }

    const r409 = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k', messages: [{ role: 'user', content: '做图' }], doubao_office_task: true }),
    })
    assert.equal(r409.status, 409)
    const errBody = await r409.json()
    assert.equal(errBody.error.clarify_id, clarifyId)

    const rOk = await chat(session, 'https://www.doubao.com/v1/doubao/ask_human', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clarify_id: clarifyId,
        answers: [{ questionId: 'q1', optionIds: ['option_2'] }],
      }),
    })
    assert.equal(rOk.status, 200)
    const okBody = await rOk.json()
    assert.deepEqual(okBody, { ok: true, status: 200, code: 0, message: '' })
    assert.equal(posted.length, 1)
    assert.equal(posted[0].body.ask_human_result.tool_call_id, clarifyId)

    const rMiss = await chat(session, 'https://www.doubao.com/v1/doubao/ask_human', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clarify_id: 'unknown-cid', answers: [] }),
    })
    assert.equal(rMiss.status, 400)
    assert.equal((await rMiss.json()).error.code, 'missing_clarify_block')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('chat 入口：带 file 附件时先上传文件，再把 type=3 放入 10052 attachment_block', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'office-file-chat-'))
  const previous = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = dir
  const originalFetch = globalThis.fetch
  let capturedUpstream
  try {
    const { chat } = await import(`../lib/chat.mjs?${Date.now()}`)
    const localId = `local_${'d'.repeat(32)}`
    const stream = [
      { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: localId, conversation_id: '79' } } },
      textChunk('t', '已读完 PDF'),
      { event: 'SSE_REPLY_END', data: { end_type: 3 } },
    ].map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')

    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('Action=ApplyImageUpload')) {
        return Response.json({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: 'tos-cn-i-ik7evvg4ik/spec.pdf', Auth: 'AUTH' }],
              UploadHosts: ['tos-hl-x.snssdk.com'],
              SessionKey: 'SESS',
            },
          },
        })
      }
      if (u.includes('tos-hl-x.snssdk.com')) return Response.json({ code: 2000 })
      return Response.json({ Result: { Results: [{ Uri: 'tos-cn-i-ik7evvg4ik/spec.pdf' }] } })
    }

    const base = fakeChatSession(stream)
    const session = {
      ...base,
      json: async (path, body) => {
        if (path === '/alice/resource/prepare_upload') {
          assert.equal(body.resource_type, 1)
          return {
            upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'ST' },
            upload_host: 'imagex.example.com',
            service_id: 'ik7evvg4ik',
          }
        }
        return base.json(path, body)
      },
      request: async (path, body) => {
        if (path === '/chat/completion') capturedUpstream = body
        return base.request(path, body)
      },
    }

    const response = await chat(session, 'https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'k',
        doubao_office_task: true,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '总结这份 PDF' },
            { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0xLjQ=', filename: 'spec.pdf' } },
          ],
        }],
      }),
    })
    assert.equal(response.status, 200)
    const json = await response.json()
    assert.match(json.choices[0].message.content, /已读完 PDF/)
    const attBlock = capturedUpstream.messages[0].content_block.find((b) => b.block_type === 10052)
    assert.ok(attBlock, '必须带上 10052 attachment_block')
    const [att] = attBlock.content.attachment_block.attachments
    assert.equal(att.type, 3)
    assert.equal(att.file.uri, 'tos-cn-i-ik7evvg4ik/spec.pdf')
    assert.equal(att.file.name, 'spec.pdf')
    assert.equal(att.file.file_type, 0)
  } finally {
    globalThis.fetch = originalFetch
    if (previous === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = previous
    await rm(dir, { recursive: true, force: true })
  }
})