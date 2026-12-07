import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 临时会话的建立与清理。
 *
 * 这块之前一个测试都没有，但它管的是「用完就删」——出问题的后果是
 * 用户在豆包客户端侧边栏看到一堆垃圾会话，或者会话泄漏占额度。
 */

const dir = await mkdtemp(join(tmpdir(), 'lease-test-'))
process.env.DOUBAO_WORK_CACHE = dir
const { ConversationLease, sweepState } = await import('../lib/lease.mjs')

/** 造一个只回固定应答的 session */
function fakeSession({ ackId = '123456', deleteResult = true, brokenDelete = false, onDelete } = {}) {
  const calls = []
  return {
    uid: 'u1',
    profile: 'p',
    bot: '999',
    calls,
    session: null,
    async request(path, body) {
      calls.push({ path, body })
      if (path.includes('batch_del_user_conv')) {
        onDelete?.()
        if (brokenDelete) {
          // 模拟豆包没给确认结果
          return Response.json({ status_code: 0, downlink_body: {} })
        }
        const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
        return Response.json({
          status_code: 0,
          downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: deleteResult } } },
        })
      }
      if (path.includes('recent_conv')) {
        return Response.json({
          status_code: 0,
          downlink_body: {
            pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false },
          },
        })
      }
      return Response.json({ status_code: 0, downlink_body: {} })
    },
  }
}

function makeBody(localId) {
  return { client_meta: { local_conversation_id: localId } }
}

test('begin 会把清理记录写到磁盘', async () => {
  const session = fakeSession()
  const localId = `local_${'a'.repeat(32)}`
  const lease = new ConversationLease(session, makeBody(localId))
  await lease.begin()
  const files = await readdir(lease.dir)
  assert.ok(files.includes(`${localId}.json`), '应有对应的清理记录文件')
  await lease.finish()
})

test('observe 从 SSE_ACK 记下会话 id', async () => {
  const session = fakeSession({ ackId: '555' })
  const localId = `local_${'b'.repeat(32)}`
  const lease = new ConversationLease(session, makeBody(localId))
  await lease.begin()
  await lease.observe('SSE_ACK', { ack_client_meta: { local_conversation_id: localId, conversation_id: '555' } })
  assert.equal(lease.record.conversationId, '555')
  await lease.finish()
})

test('会话 id 与本次请求不匹配时报错，避免误删别人的对话', async () => {
  const session = fakeSession()
  const localId = `local_${'c'.repeat(32)}`
  const lease = new ConversationLease(session, makeBody(localId))
  await lease.begin()
  await assert.rejects(
    () => lease.observe('SSE_ACK', { ack_client_meta: { local_conversation_id: 'local_别人', conversation_id: '1' } }),
    (e) => e.code === 'conversation_ownership_error',
  )
  await lease.finish()
})

test('finish 会删掉会话和清理记录', async () => {
  let deleted = false
  const session = fakeSession({ onDelete: () => { deleted = true } })
  const localId = `local_${'d'.repeat(32)}`
  const lease = new ConversationLease(session, makeBody(localId))
  await lease.begin()
  await lease.observe('SSE_ACK', { ack_client_meta: { local_conversation_id: localId, conversation_id: '777' } })
  await lease.finish()
  assert.equal(deleted, true, '应该发出删除请求')
  const files = await readdir(lease.dir)
  assert.ok(!files.includes(`${localId}.json`), '清理记录文件应被删除')
})

test('清理失败时保留重试标记，不把已拿到的回复变成错误', async () => {
  // removeOwned 在豆包没确认删除结果时会抛。finish 吞掉这个错误（用户只关心内容），
  // 但要把 retry 标记写回记录，下次 begin 时补清理。
  const session = fakeSession({ brokenDelete: true })
  const localId = `local_${'e'.repeat(32)}`
  const lease = new ConversationLease(session, makeBody(localId))
  await lease.begin()
  await lease.observe('SSE_ACK', { ack_client_meta: { local_conversation_id: localId, conversation_id: '888' } })
  // 传了 originalError（上游本身有错）时不该再抛清理错误，避免掩盖真实原因
  await lease.finish(new Error('上游失败'))
  assert.equal(lease.record.retry, true, '应留下重试标记')
})

/**
 * 回归：补扫单飞守卫的重置不能依赖实例字段 this.sweep。
 *
 * 旧实现是 `sweepInFlight = sweepStale(...)` 之后注册 `.finally()`，回调里用
 * `sweepInFlight === this.sweep` 判断要不要清空。`this.sweep` 是每个 begin() 末尾
 * 都会重写的可写字段，而这个判据要等到补扫结束（可能几秒后、跨很多个 await）
 * 才跑。只要中间有人再调一次 begin()——同一个实例被复用、或者有人在启动与赋值
 * 之间插了一步——判据比较的对象就换成了别人的字段值，落空之后 sweepInFlight
 * 永久非空。
 *
 * 后果是静默的：之后每次 begin() 都直接「加入」一个早就结束的补扫，不再起新的，
 * 孤儿会话再也清不掉。
 *
 * 新实现比对的是这次起的那个 promise（局部 const p），跟实例字段完全无关。
 * 这个测试直接把 this.sweep 换掉（旧实现会因此 latch），要求守卫照样能清空。
 */
test('补扫单飞：守卫的重置与 this.sweep 无关，并发 begin 之后仍能重新起补扫', async () => {
  const session = fakeSession({ brokenDelete: true })
  const dirA = `local_${'8'.repeat(32)}`
  const dirB = `local_${'9'.repeat(32)}`

  // 让补扫停在测试手里：起的时候挂起，直到下面 release
  const realSweep = ConversationLease.prototype.sweepStale
  let releaseSweep
  ConversationLease.prototype.sweepStale = function () {
    return new Promise((resolve) => { releaseSweep = () => resolve(realSweep.call(this, [])) })
  }

  try {
    // 等前面几条测试的补扫收尾，别让它们占着模块级守卫
    if (sweepState()) await sweepState().catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(sweepState(), null, '进入本测试时守卫应为空')

    const first = new ConversationLease(session, makeBody(dirA))
    const second = new ConversationLease(session, makeBody(dirB))

    await first.begin()
    const owned = first.sweep
    assert.equal(owned, sweepState(), '第一个 begin 起的补扫应占据守卫')

    // 补扫还在跑，第二个 begin 加入它（走的是 if (!sweepInFlight) 的 else 分支）
    await second.begin()
    assert.equal(second.sweep, owned, '加入者应拿到同一个补扫')

    // 旧实现的判据读的是 this.sweep；这里把起补扫那个实例的字段换成另一个
    // promise，等价于「判据运行前字段被重写过」。新实现不看这个字段。
    first.sweep = Promise.resolve()

    releaseSweep()
    await owned.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal(sweepState(), null, '补扫结束后守卫必须清空，否则孤儿清理永久失效')

    // 守卫确实可用了：下一次 begin 必须起新的补扫
    let started = 0
    ConversationLease.prototype.sweepStale = function () {
      started++
      return Promise.resolve()
    }
    const third = new ConversationLease(session, makeBody(`local_${'7'.repeat(32)}`))
    await third.begin()
    assert.equal(started, 1, '守卫清空后下一次 begin 必须重新起补扫')
  } finally {
    ConversationLease.prototype.sweepStale = realSweep
  }
})

test('清理', async () => {
  await rm(dir, { recursive: true, force: true })
})
