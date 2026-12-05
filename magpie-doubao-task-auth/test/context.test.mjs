import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conversationKey } from '../lib/context.mjs'
import { prepareRequest, upstreamBody } from '../lib/protocol.mjs'

const selected = { key: 'doubao-qwen4-max', modeId: 3, agentMode: 2, level: 4, extraParams: {} }

function history(turns = 3) {
  const msgs = [{ role: 'system', content: '你是助手。' }]
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: 'user', content: `问题 ${i}` })
    msgs.push({ role: 'assistant', content: `回答 ${i}` })
  }
  msgs.push({ role: 'user', content: '最后一个问题' })
  return msgs
}

test('同一段历史得到同一个会话键', () => {
  const a = prepareRequest({ model: 'x', messages: history() })
  const b = prepareRequest({ model: 'x', messages: history() })
  assert.equal(
    conversationKey(a.conversation, selected).key,
    conversationKey(b.conversation, selected).key,
  )
})

test('只改最后一条不影响会话键——那是这一轮要问的，不是历史', () => {
  const base = history()
  const a = prepareRequest({ model: 'x', messages: base })
  const b = prepareRequest({
    model: 'x',
    messages: [...base.slice(0, -1), { role: 'user', content: '换一个问题' }],
  })
  assert.equal(
    conversationKey(a.conversation, selected).key,
    conversationKey(b.conversation, selected).key,
    '前缀没变就该复用同一个会话',
  )
})

test('改历史中段会换会话键', () => {
  const base = history()
  const edited = [...base]
  edited[2] = { role: 'user', content: '被编辑过的问题' }
  const a = prepareRequest({ model: 'x', messages: base })
  const b = prepareRequest({ model: 'x', messages: edited })
  assert.notEqual(
    conversationKey(a.conversation, selected).key,
    conversationKey(b.conversation, selected).key,
    '历史被改了就不能复用旧会话，否则模型看到的是错乱的上下文',
  )
})

test('换模型会换会话键——不同模型的上下文不通用', () => {
  const p = prepareRequest({ model: 'x', messages: history() })
  const a = conversationKey(p.conversation, selected).key
  const b = conversationKey(p.conversation, { ...selected, key: 'glm-5-4' }).key
  assert.notEqual(a, b)
})

test('首轮（没有历史）的键固定为 empty', () => {
  const p = prepareRequest({ model: 'x', messages: [{ role: 'user', content: '你好' }] })
  assert.equal(conversationKey(p.conversation, selected).key, 'empty')
})

test('复用会话时只发这一轮的新内容', () => {
  const p = prepareRequest({ model: 'x', messages: history(10) })

  // 完整 prompt 有全部历史
  const full = upstreamBody({ bot: '1' }, p, selected, [], undefined)
  const fullText = full.messages[0].content_block[0].content.text_block.text

  // 复用模式只发 delta
  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '123', messageIndex: 40 })
  const reuseText = reuse.messages[0].content_block[0].content.text_block.text

  assert.ok(
    reuseText.length < fullText.length / 3,
    `复用文本应显著小于完整文本（实际 ${reuseText.length} vs ${fullText.length}）`,
  )
  assert.match(reuseText, /最后一个问题/, '这一轮的新内容要在')
  assert.doesNotMatch(reuseText, /回答 8/, '早期历史不该再发')
})

test('复用会话带上 conversation_id 且不新建会话', () => {
  const p = prepareRequest({ model: 'x', messages: history() })

  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '98765', messageIndex: 12 })
  assert.equal(reuse.client_meta.conversation_id, '98765')
  assert.equal(reuse.option.need_create_conversation, false)
  assert.equal(reuse.client_meta.last_message_index, 12, '序号要接着上次')

  const fresh = upstreamBody({ bot: '1' }, p, selected, [], undefined)
  assert.equal(fresh.client_meta.conversation_id, '')
  assert.equal(fresh.option.need_create_conversation, true)
  assert.equal(fresh.client_meta.last_message_index, 0)
})

test('复用时分段文本仍带指令头', () => {
  const p = prepareRequest({
    model: 'x',
    messages: history(),
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  })
  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '1', messageIndex: 2 })
  const text = reuse.messages[0].content_block[0].content.text_block.text
  // 工具约定必须在每次调用时都给，服务端不替我们记这些
  assert.match(text, /工具/, '复用模式也要带工具说明')
})