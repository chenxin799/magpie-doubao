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

/**
 * 单个 SSE 连接允许积压的字节数，默认 8 MiB
 * （DOUBAO_GATEWAY_STREAM_BUFFER_BYTES 可改）。
 *
 * res.write() 返回 false 表示内核 / 响应流的缓冲已经满了，此时继续写只是把
 * 慢客户端的内存搬到网关进程里。这里为每个连接排一个队列，等到 'drain' 再写；
 * 队列超过这个上限就说明客户端根本不读，直接断开，别让网关替它攒。
 */
function pendingBytesLimit() {
  const value = Number(process.env.DOUBAO_GATEWAY_STREAM_BUFFER_BYTES || 8 * 1024 * 1024)
  return Number.isFinite(value) && value > 0 ? Math.min(value, 1024 * 1024 * 1024) : 8 * 1024 * 1024
}

export function streamTask({ store, id, res, keepaliveMs = KEEPALIVE_MS, maxPendingBytes = pendingBytesLimit() }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  let closed = false
  let unsubscribe = () => {}
  let keepalive
  // 这个连接有没有把终态事件交出去。回放和实时两条路都可能交，交过一次就够了；
  // 下面兜底的合成 terminal 只看这一位，不再靠「回放里有没有 terminal」判断。
  let terminalSent = false

  // 背压：res.write 返回 false 表示响应流的缓冲满了，再写只是把慢客户端该付的
  // 内存搬到网关进程里。所以每个连接排一个字节队列，false 之后的新事件先入队，
  // 等 'drain' 再放；队列积压超过 maxPendingBytes 说明客户端根本不读，断开它。
  // 队列里每一项都已经过了 JSON 序列化，就不必为积压再拷贝一遍事件对象。
  const backlog = []
  let pendingBytes = 0
  let waitingDrain = false
  // 终态已经交出去了，但积压还没放完：放完再 end，别把积压的事件一起丢掉。
  let ending = false

  const flushBacklog = () => {
    while (!closed && backlog.length) {
      const chunk = backlog.shift()
      pendingBytes -= chunk.bytes
      // 这个 chunk 已经写进去了（write 返回 false 只是缓冲满了），别重复写。
      if (!push(chunk.text)) { waitingDrain = true; break }
    }
    if (!closed && !backlog.length) waitingDrain = false
    if (!closed && !backlog.length && ending) finish()
  }

  res.on('drain', flushBacklog)

  /** 真写一次；返回 false 表示要等 drain（写失败也会返回 false 并收尾）。 */
  const push = (text) => {
    if (closed) return true
    try {
      return res.write(text) !== false
    } catch {
      finish()
      return false
    }
  }

  /**
   * 客户端根本不读：断开连接。
   *
   * 用 destroy 而不是 end：end 只是结束可写侧，积压的字节仍然排在 socket 里，
   * 真正不发的时候连接半开着、内存也还没还回去。断开只退订，任务不受影响。
   */
  const abort = () => {
    if (closed) return
    closed = true
    backlog.length = 0
    pendingBytes = 0
    clearInterval(keepalive)
    unsubscribe()
    try { res.destroy() } catch { /* 已经断了 */ }
  }

  /** 入队一段已经序列化好的文本，受同一个背压上限约束。 */
  const writeText = (text) => {
    if (closed) return
    if (waitingDrain || backlog.length) {
      const bytes = Buffer.byteLength(text)
      pendingBytes += bytes
      backlog.push({ text, bytes })
      if (pendingBytes > maxPendingBytes) abort()
      return
    }
    // 这一笔已经交给 socket 了；write 返回 false 只说明缓冲满了，后面的入队。
    if (!push(text)) waitingDrain = true
  }

  const write = (event) => {
    if (closed) return
    writeText(`event: task\ndata: ${JSON.stringify(event)}\n\n`)
  }

  const finish = () => {
    if (closed) return
    closed = true
    backlog.length = 0
    pendingBytes = 0
    clearInterval(keepalive)
    unsubscribe()
    // 客户端可能已经先断了，end() 报错无所谓。
    try { res.end() } catch { /* 已关闭 */ }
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
    if (event?.type === 'terminal' && isTerminal(event.status)) {
      // 显式记账：兜底的合成 terminal 只看这一位。旧代码靠「回放里没有 terminal」
      // 判断，日志轮转后排队取消任务的终态正好被转掉，就会永远等下去。
      terminalSent = true
      // 积压没放完就排队等 drain 再收尾；否则立即结束。
      if (backlog.length || waitingDrain) ending = true
      else finish()
    }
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
      backlog.length = 0
      pendingBytes = 0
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
    // 已经结束的任务：本次连接还没交过终态（老数据 / 日志被轮转掉 / 排队取消后
    // 才连上来），补一条当前状态的终态，免得客户端一直挂着等。
    if (!closed && !terminalSent) {
      const task = await store.get(id).catch(() => undefined)
      if (!closed && !terminalSent && task && isTerminal(task.status)) {
        send({ seq: Number.MAX_SAFE_INTEGER, at: task.updated_at, task_id: id, type: 'terminal', status: task.status, ...(task.result !== undefined && { result: task.result }), ...(task.error && { error: task.error }), ...(task.clarification && { clarification: task.clarification }), ...(task.cancellation && { cancellation: task.cancellation }) })
      }
    }
  })()

  // 心跳：防止中间的代理/客户端把长时间没数据的连接当死连接掐掉。
  // unref 让定时器不拖住进程退出。
  keepalive = setInterval(() => {
    if (closed) return
    // 心跳也走同一个队列：它同样是往响应里写字节，绕过队列就成了背压的漏口。
    writeText(': keepalive\n\n')
  }, keepaliveMs)
  keepalive.unref?.()

  return { close: finish }
}