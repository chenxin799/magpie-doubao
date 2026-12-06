import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopSession, TASK_LANE } from '../../magpie-doubao/lib/session.mjs'

/**
 * AC1：异步任务与普通对话分成两个排队域。
 *
 * 用真身 DesktopSession（不铺假 exclusive），否则测的只是测试自己的排队逻辑。
 * 会话不 ready：exclusive() 是同步取队尾再排队，不碰凭据。
 */

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('任务域与默认域互不阻塞，域内仍然串行', async () => {
  const previous = process.env.DOUBAO_TASK_MIN_GAP_MS
  process.env.DOUBAO_TASK_MIN_GAP_MS = '0'
  try {
    const session = new DesktopSession({})
    const order = []
    const taskGate = deferred()
    const taskStarted = deferred()

    // 一个跑得久的任务：开始之后就一直挂住，模拟 20 秒~几分钟的上游执行。
    const task = session.exclusive(async () => {
      order.push('task-start')
      taskStarted.resolve()
      await taskGate.promise
      order.push('task-end')
      return 'task'
    }, TASK_LANE)

    await taskStarted.promise

    // 任务还挂着时，普通对话必须能立刻跑完（AC1 的要点）。
    const chat = await session.exclusive(async () => {
      order.push('chat')
      return 'chat'
    })
    assert.equal(chat, 'chat', '普通对话不该被未结束的任务挡住')

    // 给任务域足够时间显出「有没有被误跑完」，再断言普通对话确实先结束了。
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(order, ['task-start', 'chat'], '任务仍在跑，普通对话已经完成')

    taskGate.resolve()
    assert.equal(await task, 'task')

    // 域内串行没变：同一域两个任务仍然一前一后。
    const serial = []
    const running = [1, 2].map((n) => session.exclusive(async () => {
      serial.push(`start-${n}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
      serial.push(`end-${n}`)
    }, TASK_LANE))
    await Promise.all(running)
    assert.deepEqual(serial, ['start-1', 'end-1', 'start-2', 'end-2'])
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_TASK_MIN_GAP_MS
    else process.env.DOUBAO_TASK_MIN_GAP_MS = previous
  }
})

test('任务域保留最小请求间隔，默认域不受它影响', async () => {
  const previous = process.env.DOUBAO_TASK_MIN_GAP_MS
  process.env.DOUBAO_TASK_MIN_GAP_MS = '60'
  try {
    const session = new DesktopSession({})
    const stamps = []
    await session.exclusive(async () => { stamps.push(Date.now()) }, TASK_LANE)
    await session.exclusive(async () => { stamps.push(Date.now()) }, TASK_LANE)
    assert.ok(stamps[1] - stamps[0] >= 55, `任务域两次请求至少隔 60ms，实测 ${stamps[1] - stamps[0]}ms`)

    // 同一个账号紧接着跑普通对话：默认域间隔默认是 0，不该再等一次。
    const started = Date.now()
    await session.exclusive(async () => {})
    assert.ok(Date.now() - started < 40, '默认域不该跟着任务域的间隔等')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_TASK_MIN_GAP_MS
    else process.env.DOUBAO_TASK_MIN_GAP_MS = previous
  }
})

test('域内抛错不会堵死该域', async () => {
  const session = new DesktopSession({})
  const failed = session.exclusive(async () => { throw new Error('boom') }, TASK_LANE)
  const next = session.exclusive(async () => 'ok', TASK_LANE)
  await assert.rejects(failed, /boom/)
  assert.equal(await next, 'ok')
})