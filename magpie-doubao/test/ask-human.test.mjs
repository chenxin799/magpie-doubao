/**
 * 人工澄清回填客户端测试。
 *
 * 无网络：用假 session 记录参数并返回 Response。回填请求体逐字对照真实抓包
 * （probe/captured-request.json 的 request.postText），不手工重构。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  buildAskHumanBody,
  askHuman,
  extractQuestions,
  ASK_HUMAN_PATH,
  DEFAULT_TIMEOUT_MS,
} from '../lib/ask-human.mjs'
import { ProviderError } from '../lib/errors.mjs'

const FIXTURE = fileURLToPath(new URL('../../work/probe/captured-request.json', import.meta.url))
const captured = JSON.parse(readFileSync(FIXTURE, 'utf8'))

// 从抓包的请求体里拆出原始 block 和它的答案——两者都来自真实抓包，不手搓。
const capturedBody = JSON.parse(captured.postText)
const capturedBlock = JSON.parse(capturedBody.ask_human_result.InteractionAsk.interaction_ask_block_json)

/** 抓包里三个问题分别是 option_1 / option_2 / option_1。 */
const capturedAnswers = capturedBlock.questions.map((q) => ({
  questionId: q.question_id,
  optionIds: [...q.answer.selected_option_ids],
}))

/** 每个测试都拿一份干净的原始 block，避免跨用例污染。 */
function freshBlock() {
  return JSON.parse(capturedBody.ask_human_result.InteractionAsk.interaction_ask_block_json)
}

/** 把每道题的 answer 清空，模拟「真实下发、尚未作答」的 block。 */
function unansweredBlock() {
  const block = freshBlock()
  for (const q of block.questions) delete q.answer
  return block
}

/** 假 session：记录 request 调用的全部参数，按注入的响应/错误返回。 */
function makeSession({ response, error } = {}) {
  const calls = []
  return {
    calls,
    async request(...args) {
      calls.push(args)
      if (error) throw error
      return response
    },
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('构造出的请求体与真实抓包逐字一致', () => {
  const body = buildAskHumanBody(freshBlock(), capturedAnswers)
  // 逐字对照抓包里 request.postText
  assert.equal(JSON.stringify(body), captured.postText)
})

test('interaction_ask_block_json 是字符串，解析回来等于套用答案后的 block', () => {
  const block = freshBlock()
  const body = buildAskHumanBody(block, capturedAnswers)
  const embedded = body.ask_human_result.InteractionAsk.interaction_ask_block_json

  assert.equal(typeof embedded, 'string', '必须以字符串内嵌，不是对象')
  const parsed = JSON.parse(embedded)
  assert.deepEqual(parsed, capturedBlock, '解析回来应与抓包里的 block 一致（含答案）')
})

test('tool_call_id 等于 clarify_id', () => {
  const block = freshBlock()
  const body = buildAskHumanBody(block, capturedAnswers)
  assert.equal(body.ask_human_result.tool_call_id, block.clarify_id)
})

test('未作答的问题保留原 answer 原样（反编造不变量）', () => {
  const block = freshBlock()
  // 只回答 question_1，question_2/3 不答
  const body = buildAskHumanBody(block, [{ questionId: 'question_1', optionIds: ['option_3'] }])
  const parsed = JSON.parse(body.ask_human_result.InteractionAsk.interaction_ask_block_json)

  const q1 = parsed.questions.find((q) => q.question_id === 'question_1')
  assert.deepEqual(q1.answer.selected_option_ids, ['option_3'], '作答的题被改写')

  // 这两题原始 answer 本来就来自抓包（status:2 / option_2 / option_1），必须原封不动
  const q2 = parsed.questions.find((q) => q.question_id === 'question_2')
  const q3 = parsed.questions.find((q) => q.question_id === 'question_3')
  const origQ2 = capturedBlock.questions.find((q) => q.question_id === 'question_2')
  const origQ3 = capturedBlock.questions.find((q) => q.question_id === 'question_3')
  assert.deepEqual(q2.answer, origQ2.answer, '未作答的 question_2 不能被动')
  assert.deepEqual(q3.answer, origQ3.answer, '未作答的 question_3 不能被动')
})

test('必答题未作答抛 400 required_question_unanswered', () => {
  // 用「真实下发、尚未作答」的 block：三题皆必答且无 answer
  const block = unansweredBlock()
  // 只答 1、2，漏掉必答的 3
  assert.throws(
    () => buildAskHumanBody(block, [
      { questionId: 'question_1', optionIds: ['option_1'] },
      { questionId: 'question_2', optionIds: ['option_2'] },
    ]),
    (err) => err instanceof ProviderError && err.status === 400 && err.code === 'required_question_unanswered',
  )
})

test('未知 option_id 抛 400 invalid_answer', () => {
  assert.throws(
    () => buildAskHumanBody(freshBlock(), [{ questionId: 'question_1', optionIds: ['option_99'] }]),
    (err) => err instanceof ProviderError && err.status === 400 && err.code === 'invalid_answer',
  )
})

test('未知 question_id 抛 400 unknown_question', () => {
  assert.throws(
    () => buildAskHumanBody(freshBlock(), [{ questionId: 'question_99', optionIds: ['option_1'] }]),
    (err) => err instanceof ProviderError && err.status === 400 && err.code === 'unknown_question',
  )
})

test('重复作答同一题抛 400 duplicate_answer', () => {
  assert.throws(
    () => buildAskHumanBody(freshBlock(), [
      { questionId: 'question_1', optionIds: ['option_1'] },
      { questionId: 'question_1', optionIds: ['option_2'] },
    ]),
    (err) => err instanceof ProviderError && err.status === 400 && err.code === 'duplicate_answer',
  )
})

test('不修改传入的 rawBlock 与 answers', () => {
  const block = freshBlock()
  const answers = capturedAnswers
  const blockSnapshot = JSON.stringify(block)
  const answersSnapshot = JSON.stringify(answers)

  buildAskHumanBody(block, answers)

  assert.equal(JSON.stringify(block), blockSnapshot, 'rawBlock 不能被改')
  assert.equal(JSON.stringify(answers), answersSnapshot, 'answers 不能被改')
})

test('自由文本作答明确报「线上格式未验证」', () => {
  assert.throws(
    () => buildAskHumanBody(freshBlock(), [{ questionId: 'question_1', text: '自定义' }]),
    (err) => err instanceof ProviderError && err.status === 400 && err.code === 'free_text_unverified',
  )
})

test('askHuman 命中抓包响应返回 {ok:true, code:0}，并带上正确调用参数', async () => {
  const session = makeSession({ response: jsonResponse({ data: null, code: 0, msg: '', message: '' }) })
  const signal = new AbortController().signal

  const result = await askHuman(session, freshBlock(), capturedAnswers, signal)

  assert.deepEqual(result, { ok: true, status: 200, code: 0, message: '' })
  assert.equal(session.calls.length, 1)
  const [path, body, passedSignal, params, extraHeaders, timeoutMs] = session.calls[0]
  assert.equal(path, ASK_HUMAN_PATH)
  assert.deepEqual(params, {})
  assert.deepEqual(extraHeaders, {})
  assert.equal(timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(passedSignal, signal)
  // 发出去的 body 也应是抓包逐字体
  assert.equal(JSON.stringify(body), captured.postText)
})

test('非零业务码不抛，原样返回给调用方', async () => {
  const session = makeSession({ response: jsonResponse({ data: null, code: 710010202, msg: 'bad', message: 'bad' }) })
  const result = await askHuman(session, freshBlock(), capturedAnswers, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.code, 710010202)
  assert.equal(result.message, 'bad')
})

test('401 / 403 传输层失败要抛', async () => {
  for (const status of [401, 403]) {
    const error = new ProviderError(`HTTP ${status}`, status, 'sign_in_expired')
    const session = makeSession({ error })
    await assert.rejects(
      () => askHuman(session, freshBlock(), capturedAnswers, undefined),
      (err) => err instanceof ProviderError && err.status === status,
    )
  }
})

test('extractQuestions 返回调用方形状，含 allowText / textPlaceholder', () => {
  const extracted = extractQuestions(freshBlock())
  assert.equal(extracted.clarifyId, capturedBlock.clarify_id)
  assert.equal(extracted.questions.length, 3)

  const q1 = extracted.questions[0]
  assert.deepEqual(q1, {
    questionId: 'question_1',
    title: '这 9 张封面围绕什么内容主题？',
    required: true,
    allowText: true,
    textPlaceholder: '自定义描述...',
    options: [
      { optionId: 'option_1', label: '2026考研备考干货', description: '408/数学/英语的复习方法、时间表、真题复盘等备考向内容' },
      { optionId: 'option_2', label: 'AI工具与大模型实操', description: 'Agent、RAG、本地部署、提示词等技术与工具向内容' },
      { optionId: 'option_3', label: '大学生成长与自律', description: '学习方法、时间管理、心态与日常效率类泛成长内容' },
    ],
  })
})
