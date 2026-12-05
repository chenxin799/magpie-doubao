import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sseResponse } from '../lib/chat.mjs'

/**
 * 流式输出的两条路径。
 *
 * 带工具的请求有两种输出形态（见 protocol.mjs 的工具传输协议）：
 *  - 要调工具 → 只输出一个 JSON
 *  - 不调工具 → 直接输出正文
 *
 * 前者必须整段收完才能解析 tool_calls；后者应该边收边发，否则用户要干等整段生成完
 * （issue #9「首字 15-25 秒」、#14「看不到工作过程」都是这个原因）。
 */

/** 造一个够真实的 prepared：decodeReply 要看 tools / toolChoice */
const META = { id: "chatcmpl-test", created: 1, model: "test" }
const PREPARED = {
  tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
  prompt: 'p',
  structured: false,
  toolChoice: 'auto',
  parallel: true,
}

/** 把 sseResponse 的输出读完，记下每个数据块到达的顺序 */
async function drain(response) {
  const reader = response.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const parts = buf.split('\n\n')
    buf = parts.pop() ?? ''
    for (const p of parts) {
      const line = p.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') { events.push('[DONE]'); continue }
      try { events.push(JSON.parse(payload)) } catch { /* 忽略 */ }
    }
  }
  return events
}

/** 造一个可控的 delta 源：每 next() 一次产出一块 */
async function* deltas(pieces) {
  for (const p of pieces) yield p
}

test('短回复也应该逐块转发（issue #17）', async () => {
  // 之前攒 200 字符串才判定，短回复永远攒不够 → 一直等到整段生成完才吐字，
  // 实测那段时间 6-12 秒。现在只看首字符决定形态，短回复立刻走流式。
  const prepared = PREPARED
  const source = deltas([
    { content: '1、' },
    { content: '2、3、4、5' },
  ])
  const stream = sseResponse(source, META, prepared, new AbortController())
  const events = await drain(stream)

  const contents = events.filter((e) => e?.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content)
  assert.deepEqual(contents, ['1、', '2、3、4、5'], '短回复也要分块转发，不能攒到最后')
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'stop'), '结尾要有 stop')
  assert.equal(events.at(-1), '[DONE]')
})

test('首块就是工具 JSON 时直接走缓冲', async () => {
  const prepared = PREPARED
  const json = '{"content":"","tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}'
  const stream = sseResponse(deltas([{ content: json }]), META, prepared, new AbortController())
  const events = await drain(stream)
  assert.ok(events.some((e) => e?.choices?.[0]?.delta?.tool_calls), '应产出 tool_calls')
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'tool_calls'))
})

test('超过判断窗口的回复会分多次转发', async () => {
  // 每块 100 字符，累计超过 200 的窗口后开始流式转发
  const prepared = PREPARED
  const chunk = 'x'.repeat(100)
  const source = deltas([
    { content: chunk }, { content: chunk }, { content: chunk },
    { content: chunk }, { content: chunk },
  ])
  const stream = sseResponse(source, META, prepared, new AbortController())
  const events = await drain(stream)
  const contents = events.filter((e) => e?.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content)
  assert.ok(contents.length > 1, `应分多次转发，实际 ${contents.length} 次`)
  assert.equal(contents.join(''), chunk.repeat(5), '内容不能丢')
})

test('工具调用走缓冲：收到 JSON 后产出 tool_calls 和 finish_reason=tool_calls', async () => {
  const prepared = PREPARED
  const json = '{"content":"","tool_calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}'
  const stream = sseResponse(deltas([{ content: json }]), META, prepared, new AbortController())
  const events = await drain(stream)

  const withCalls = events.find((e) => e?.choices?.[0]?.delta?.tool_calls)
  assert.ok(withCalls, '应产出 tool_calls')
  assert.equal(withCalls.choices[0].delta.tool_calls[0].function.name, 'read_file')
  // finish_reason 在随后的空 delta 里（OpenAI 协议就是这样）
  const finisher = events.find((e) => e?.choices?.[0]?.finish_reason === 'tool_calls')
  assert.ok(finisher, '结尾要有一块标 finish_reason=tool_calls')
  assert.equal(events.at(-1), '[DONE]')
})

test('形状判断只看开头：正文中间出现大括号仍按流式处理', async () => {
  const prepared = PREPARED
  const source = deltas([
    { content: '这是一段说明。' },
    { content: '例如 {"a":1} 这样的结构。' },
  ])
  const stream = sseResponse(source, META, prepared, new AbortController())
  const events = await drain(stream)
  const contents = events.filter((e) => e?.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content)
  // 两段都在判断窗口内，会合并成一条发出；关键是内容完整、且没有被误判成工具调用
  assert.equal(contents.join(''), '这是一段说明。例如 {"a":1} 这样的结构。')
  assert.ok(!events.some((e) => e?.choices?.[0]?.delta?.tool_calls), '不该产出 tool_calls')
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'stop'), '应以 stop 结束')
})

test('空块不产出内容，但流能正常结束', async () => {
  const prepared = PREPARED
  const stream = sseResponse(deltas([{ content: '' }, { content: '有内容' }, {}]), META, prepared, new AbortController())
  const events = await drain(stream)
  const contents = events.filter((e) => e?.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content)
  assert.deepEqual(contents, ['有内容'])
  assert.equal(events.at(-1), '[DONE]')
})

test('客户端取消时主动放掉上游迭代器', async () => {
  let released = 0
  async function* infinite() {
    try {
      for (let i = 0; i < 1000; i++) yield { content: `块${i}` }
    } finally { released++ }
  }
  const prepared = PREPARED
  const abort = new AbortController()
  const response = sseResponse(infinite(), META, prepared, abort)
  const reader = response.body.getReader()
  await reader.read()
  await reader.cancel()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(released, 1, '取消后上游迭代器的 finally 应执行')
  assert.equal(abort.signal.aborted, true, '应同时中止上游请求')
})

test('开推理档时先到 reasoning 后到工具 JSON，不能把 JSON 当正文（issue #18）', async () => {
  // 豆包开推理档会先流一大段 reasoning_content，正文（工具 JSON）要等推理结束才来。
  // 0.4.7 把「只有 reasoning 没有正文」当成可以判定，于是判成 text，
  // 后面的工具 JSON 就被当正文转发，这一轮调用直接丢了。
  const prepared = PREPARED
  const json = '{"content":"先看磁盘","tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}'
  const stream = sseResponse(
    deltas([
      { reasoning_content: '我需要先查看磁盘容量。' },
      { reasoning_content: '先看 D 盘根目录。' },
      { content: json },
    ]),
    META,
    prepared,
    new AbortController(),
  )
  const events = await drain(stream)

  const withCalls = events.find((e) => e?.choices?.[0]?.delta?.tool_calls)
  assert.ok(withCalls, '应产出 tool_calls，而不是把 JSON 当正文')
  assert.equal(withCalls.choices[0].delta.tool_calls[0].function.name, 'read_file')

  const contents = events.filter((e) => e?.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join('')
  assert.ok(!contents.includes('"tool_calls"'), '正文里不该出现工具 JSON 原文')

  const reasoning = events.filter((e) => e?.choices?.[0]?.delta?.reasoning_content)
  assert.ok(reasoning.length >= 1, 'reasoning 仍要即时转发')
})

test('只有 reasoning 的回复按缓冲处理，不误判成正文（工具模式）', async () => {
  // 正文一直没来时判错的代价不对称：判成 text 会丢工具调用，判成 tool 只是慢。
  const prepared = PREPARED
  const stream = sseResponse(
    deltas([{ reasoning_content: '思考中……' }, { reasoning_content: '还在想' }]),
    META,
    prepared,
    new AbortController(),
  )
  const events = await drain(stream)
  // 没有正文可发，最后应是 stop 收尾，且 rationale 全部即时转发
  assert.ok(events.filter((e) => e?.choices?.[0]?.delta?.reasoning_content).length >= 1)
  assert.equal(events.at(-1), '[DONE]')
})

test('端到端：真实 SSE 格式下，reasoning 先到、工具 JSON 后到，仍要解析成 tool_calls（issue #18）', async () => {
  // 前一条测的是 sseResponse 对本地产出的 delta 的反应；
  // 这条走完整链路：豆包 SSE 事件 → readDoubao 解析 → sseResponse 输出。
  const { readDoubao } = await import('../lib/stream.mjs')
  const { sseResponse: make } = await import('../lib/chat.mjs')

  const events = [
    { event: 'SSE_ACK', data: { ack_client_meta: { local_conversation_id: `local_${'a'.repeat(32)}`, conversation_id: '123' } } },
    // 思考块
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm1' }, content: { content_block: [{ block_id: 't1', block_type: 10040, parent_id: '', content: { text_block: { text: '先想一下' } } }] } } },
    // 正文：工具 JSON
    { event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm1' }, content: { content_block: [{ block_id: 'b1', block_type: 10000, parent_id: '', content: { text_block: { text: '{"content":"查磁盘","tool_calls":[{"name":"read_file","arguments":{}}]}' } } }] } } },
    { event: 'SSE_REPLY_END', data: { end_type: 3 } },
  ]
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
  const upstream = new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  const res = make(readDoubao(upstream, undefined, () => {}), META, PREPARED, new AbortController())
  const events2 = await drain(res)

  const withCalls = events2.find((e) => e?.choices?.[0]?.delta?.tool_calls)
  assert.ok(withCalls, '应产出 tool_calls')
  assert.equal(withCalls.choices[0].delta.tool_calls[0].function.name, 'read_file')
  assert.ok(events2.some((e) => e?.choices?.[0]?.delta?.reasoning_content), 'reasoning 要即时转发')
  assert.ok(events2.some((e) => e?.choices?.[0]?.finish_reason === 'tool_calls'))
})

test('慢请求会打出分段耗时，快请求不会', async () => {
  // 分段计时的意义：40 秒首字这种反馈，光知道总耗时定位不了任何东西。
  // 得能看出是卡在上传、建会话，还是等模型吐第一个字。
  const calls = []
  const original = console.warn
  console.warn = (...args) => calls.push(args.join(' '))
  try {
    // 快请求：不该有噪音
    const fast = { started: Date.now(), sessionReady: 10, upstreamFirstDelta: 50, streamEnd: 60 }
    const { _internal } = await import('../lib/chat.mjs')
    _internal.logTimeline(fast, { prompt: 'x' }, '完成')
    assert.equal(calls.filter((c) => c.includes('总耗时')).length, 0, '不到 10 秒不该打日志')

    // 慢请求：要打，且各段都在
    const slow = {
      started: Date.now() - 42_000,
      sessionReady: 800, models: 1100, imagesUploaded: 1600,
      leaseBegin: 1640, upstreamHeaders: 2100, upstreamFirstDelta: 38_000, streamEnd: 42_000,
    }
    _internal.logTimeline(slow, { prompt: 'y'.repeat(1200), images: ['a'] }, '完成')
    const line = calls.find((c) => c.includes('总耗时'))
    assert.ok(line, '慢请求要打日志')
    assert.match(line, /upstreamFirstDelta=38000ms/, '要能看出慢在哪一段')
    assert.match(line, /图片 1 张/)
    assert.match(line, /prompt 1200 字符/)
  } finally {
    console.warn = original
  }
})

test('usage 优先用上游报的真实值', async () => {
  const { buildUsage } = await import('../lib/chat.mjs')

  // 上游报的：system_prompt 是豆包自己的系统提示词，messages 是它实际处理的对话。
  // 两者都远超我们发的 232 字符——这就是豆包比第三方中转慢的物理原因。
  const reported = { system_prompt: 4790, messages: 7315, skills: 0, tools: 0, total_window_size: 300000 }
  const usage = buildUsage({ prompt: 'x'.repeat(232) }, '好', reported)

  assert.equal(usage.prompt_tokens, 12105, '要和上游报的一致（4790+7315）')
  assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens)
  assert.ok(usage.prompt_tokens > 12000, '不能退化成估算的几十 token')
})

test('拿不到上游 usage 时退回估算', async () => {
  const { buildUsage } = await import('../lib/chat.mjs')
  const usage = buildUsage({ prompt: '你好'.repeat(100) }, '好', undefined)
  assert.ok(usage.prompt_tokens > 0)
  assert.ok(usage.prompt_tokens < 1000, '估算是小数值')
})

test('上游 usage 字段异常时不崩，退估算', async () => {
  const { buildUsage } = await import('../lib/chat.mjs')
  for (const bad of [{}, { system_prompt: 'x' }, { messages: null }, null]) {
    const usage = buildUsage({ prompt: 'abc' }, '好', bad)
    assert.ok(Number.isFinite(usage.prompt_tokens))
  }
})

test('复用会话时报告真实的缓存命中 token', async () => {
  const { buildUsage } = await import('../lib/chat.mjs')

  // 场景：完整 prompt 4000 字符，复用会话后只发了 400 字符。
  // 剩下的 3600 字符服务端已持有，不用重算——那就是命中部分。
  const prepared = { prompt: 'x'.repeat(4000) }
  const reported = { system_prompt: 4790, messages: 7315, skills: 0, tools: 0 }
  const usage = buildUsage(prepared, '好', reported, 400)

  assert.ok(usage.prompt_tokens_details, '要带 prompt_tokens_details')
  const cached = usage.prompt_tokens_details.cached_tokens
  assert.ok(cached > 0, '复用会话必须有命中，否则客户端一直显示 0.00%')
  assert.ok(cached < usage.prompt_tokens, '命中不能超过总数')

  // 命中比例应接近 90%（只发了 10%）
  const ratio = cached / usage.prompt_tokens
  assert.ok(ratio > 0.8 && ratio < 0.95, `命中率应接近 90%，实际 ${(ratio * 100).toFixed(1)}%`)
})

test('新建会话时缓存命中为 0，如实报告', async () => {
  const { buildUsage } = await import('../lib/chat.mjs')
  const prepared = { prompt: 'x'.repeat(1000) }
  // sentChars 等于完整长度 = 全新会话
  const usage = buildUsage(prepared, '好', { system_prompt: 4790, messages: 7315 }, 1000)
  assert.equal(usage.prompt_tokens_details.cached_tokens, 0)
})

test('没有上游 usage 时也带缓存字段', async () => {
  const { buildUsage } = await import('../lib/chat.mjs')
  const usage = buildUsage({ prompt: 'abc' }, '好', undefined, 3)
  assert.ok(usage.prompt_tokens_details)
  assert.equal(usage.prompt_tokens_details.cached_tokens, 0)
})
