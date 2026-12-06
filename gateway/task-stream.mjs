/**
 * 任务事件的 SSE 推送（GET /v1/tasks/:id/stream）。
 *
 * 客户端建一次连接，就能拿到这个任务已经发生的事件和之后的新事件，
 * 到达终态（succeeded / failed / cancelled / interrupted /
 * clarification_required）时网关主动结束响应。
 *
 * 事件形状：一条 `event: task` + `data: <json>`。data 里总有
 * `seq` / `at` / `task_id` / `type`：
 *   status         { status, started_at? }      任务状态变化
 *   progress       { progress }                 进度增量的全量快照
 *   artifacts      { artifacts }                产物变化
 *   clarification  { clarification }            澄清问题
 *   cancellation   { cancellation }             请求取消
 *   terminal       { status, result? | error? | clarification? | cancellation? }
 *
 * 注意：**断开连接不等于取消任务。** 这里只退订、关响应；要停任务得走
 * DELETE /v1/tasks/:id。任务本身在 TaskStore 的队列里独立跑。
 *
 * 建连时先订阅、再回放日志，中间漏不掉事件：订阅之后到达的直接推，回放出来
 * 的按 seq 去重（已推过的 seq 记在 seen 里）。
 *
 * 响应头特意加了 `X-Accel-Buffering: no`——反代（nginx 等）默认会缓冲 SSE，
 * 不加这个客户端要等连接结束才看到内容。
 */
import { isTerminal } from './tasks.mjs'

const KEEPALIVE_MS = 15_000

export function streamTask({ store, id, res, keepaliveMs = KEEPALIVE_MS }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  let closed = false
  let unsubscribe = () => {}
  let keepalive

  const finish = () => {
    if (closed) return
    closed = true
    clearInterval(keepalive)
    unsubscribe()
    // 客户端可能已经先断了，end() 报错无所谓。
    try { res.end() } catch { /* 已关闭 */ }
  }

  const write = (event) => {
    if (closed) return
    try {
      res.write(`event: task\ndata: ${JSON.stringify(event)}\n\n`)
    } catch {
      // 写失败通常是客户端断开。收尾即可——任务不受影响。
      finish()
    }
  }

  // seq 去重：订阅和回放之间有重叠窗口，同一条事件可能两边都来。
  const seen = new Set()
  // 回放期间先攒住实时事件：回放要读磁盘，读的时候任务还在往前跑，
  // 直接推就会让新事件抢在旧事件前面（客户端看到 seq 2 之后又看到 1）。
  // 攒到回放走完再按 seq 一起排出去，顺序就恒定了。
  let replaying = true
  const pending = []

  const send = (event) => {
    const seq = Number(event?.seq)
    if (Number.isFinite(seq)) {
      if (seen.has(seq)) return
      seen.add(seq)
    }
    write(event)
    if (event?.type === 'terminal' && isTerminal(event.status)) finish()
  }

  const deliver = (event) => {
    if (replaying) { pending.push(event); return }
    send(event)
  }
  const flush = () => {
    replaying = false
    const ordered = pending.sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0))
    pending.length = 0
    for (const event of ordered) {
      if (closed) return
      send(event)
    }
  }

  // 客户端断开：只摘订阅、关响应，不碰任务。
  res.on('close', () => {
    if (!closed) {
      closed = true
      clearInterval(keepalive)
      unsubscribe()
    }
  })

  unsubscribe = store.subscribe(id, deliver)

  // 先回放已经发生过的事件（含重启前写在日志里的那些），再放行攒下的实时事件。
  ;(async () => {
    let events
    try { events = await store.replay(id) } catch { events = [] }
    if (closed) return
    for (const event of events) {
      if (closed) return
      send(event)
      if (closed) return
    }
    flush()
    // 已经结束的任务：回放里若没有终态事件（老数据 / 日志被轮转掉），
    // 补一条当前状态的终态，免得客户端一直挂着等。
    if (!closed) {
      const task = await store.get(id).catch(() => undefined)
      if (!closed && task && isTerminal(task.status)) {
        send({ seq: Number.MAX_SAFE_INTEGER, at: task.updated_at, task_id: id, type: 'terminal', status: task.status, ...(task.result !== undefined && { result: task.result }), ...(task.error && { error: task.error }), ...(task.clarification && { clarification: task.clarification }), ...(task.cancellation && { cancellation: task.cancellation }) })
      }
    }
  })()

  // 心跳：防止中间的代理/客户端把长时间没数据的连接当死连接掐掉。
  // unref 让定时器不拖住进程退出。
  keepalive = setInterval(() => {
    if (closed) return
    try { res.write(': keepalive\n\n') } catch { finish() }
  }, keepaliveMs)
  keepalive.unref?.()

  return { close: finish }
}