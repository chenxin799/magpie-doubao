import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createEventLog } from './events.mjs'

const MAX_RESULT_CHARS = 2_000_000
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100
const MAX_IDEMPOTENCY_KEY_CHARS = 256
const DEFAULT_QUEUE_DEPTH = 50
const DEFAULT_QUEUE_BYTES = 256 * 1024 * 1024
const DEFAULT_PRUNE_INTERVAL_MS = 300_000

/** 终态：到达这些状态之后 SSE 连接就可以关了，任务也不会再动。 */
export const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'clarification_required'])
export const isTerminal = (status) => TERMINAL_STATUSES.has(status)

function dataDir() {
  return process.env.DOUBAO_GATEWAY_DATA || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'magpie-doubao-gateway')
}

function retentionMs() {
  const days = Number(process.env.DOUBAO_TASK_RETENTION_DAYS || 7)
  return Math.max(1, Math.min(365, Number.isFinite(days) ? days : 7)) * 86_400_000
}

/** 单个任务事件日志的上限，默认 1 MiB（DOUBAO_GATEWAY_EVENT_LOG_BYTES 可改）。 */
function eventLogBytes() {
  const bytes = Number(process.env.DOUBAO_GATEWAY_EVENT_LOG_BYTES || 1024 * 1024)
  return Number.isFinite(bytes) && bytes > 0 ? Math.min(bytes, 256 * 1024 * 1024) : 1024 * 1024
}

/** 事件日志目录的占用字节数（含轮转出去的那一代）；目录不在时算 0。 */
async function logBytes(dir) {
  let total = 0
  for (const name of await readdir(dir).catch(() => [])) {
    total += await stat(join(dir, name)).then((info) => info.size).catch(() => 0)
  }
  return total
}

/** 列表里的一条任务只回摘要：最后一条用户消息的首段文字，脱敏后截断。 */
function summaryOf(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const last = [...messages].reverse().find((message) => message?.role === 'user') ?? messages.at(-1)
  const content = last?.content
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join(' ') : ''
  return scrub(String(text)).replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** 队列深度上限，默认 50（DOUBAO_GATEWAY_QUEUE_DEPTH 可改，0 表示不限）。 */
function queueDepthLimit() {
  const value = Number(process.env.DOUBAO_GATEWAY_QUEUE_DEPTH ?? DEFAULT_QUEUE_DEPTH)
  return Number.isFinite(value) && value >= 0 ? Math.floor(Math.min(value, 1_000_000)) : DEFAULT_QUEUE_DEPTH
}

/** 排队请求体的总字节上限，默认 256 MiB（DOUBAO_GATEWAY_QUEUE_BYTES 可改，0 表示不限）。 */
function queueBytesLimit() {
  const value = Number(process.env.DOUBAO_GATEWAY_QUEUE_BYTES ?? DEFAULT_QUEUE_BYTES)
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 16 * 1024 * 1024 * 1024) : DEFAULT_QUEUE_BYTES
}

/** 定时 prune 的间隔，默认 5 分钟（DOUBAO_GATEWAY_PRUNE_INTERVAL_MS 可改，0 关掉定时器）。 */
function pruneIntervalMs() {
  const value = Number(process.env.DOUBAO_GATEWAY_PRUNE_INTERVAL_MS ?? DEFAULT_PRUNE_INTERVAL_MS)
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 24 * 3600_000) : DEFAULT_PRUNE_INTERVAL_MS
}

function scrub(value, key = '') {
  if (/^(?:sessionid(?:_ss)?|ttwid|access[_-]?token|refresh[_-]?token|security[_-]?token|authorization|cookie|credential|signature|secret)$/i.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map((item) => scrub(item, key))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrub(item, name)]))
  }
  if (typeof value !== 'string') return value
  const text = value
    .replace(/(["']?(?:sessionid(?:_ss)?|ttwid|access[_-]?token|refresh[_-]?token|security[_-]?token|authorization|cookie|credential|signature|secret)["']?\s*[:=]\s*["'])[^"']*(["'])/gi, '$1[REDACTED]$2')
    .replace(/(sessionid(?:_ss)?|ttwid|access[_-]?token|refresh[_-]?token|security[_-]?token|authorization|cookie|credential|signature|secret)\s*[:=]\s*[^\s,;"']+/gi, '$1=[REDACTED]')
    .replace(/([?&](?:[^=&#]*(?:token|signature|credential|secret|authorization|cookie)[^=&#]*)=)[^&#\s"']*/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}[TRUNCATED]` : text
}

export class TaskStore {
  constructor({ dir = dataDir(), run, eventLogBytes: bytes = eventLogBytes(), queueDepthLimit: depth = queueDepthLimit(), queueBytesLimit: queueBytes = queueBytesLimit(), pruneIntervalMs: pruneEvery = pruneIntervalMs() } = {}) {
    this.dir = dir
    this.run = run
    this.tasks = new Map()
    this.controllers = new Map()
    this.queue = []
    this.running = false
    this.inputs = new Map()
    this.queueDepthLimit = depth
    this.queueBytesLimit = queueBytes
    this.pruneIntervalMs = pruneEvery
    // 排队请求体占的字节数，submit() 时加、任务开始 / 取消 / 失败时减。
    this.queuedBytes = 0
    // 已通过深度检查、但还没推进队列的提交数。submit() 的检查与 push 之间隔着
    // 两次 await，并发提交会同时看到还没变长的 queue；这个计数让深度检查与准入
    // 原子，push 进队列时再还回去。
    this.queueReserved = 0
    // Idempotency-Key → { taskId, hash }。任务被 prune 时一起删掉。
    this.idempotency = new Map()
    this.pruneTimer = undefined
    // 事件日志与任务文件同根，放在 events/ 下（见 events.mjs 的轮转说明）。
    this.events = createEventLog({ dir: join(dir, 'events'), maxBytes: bytes })
    // 每条事件的 seq，按任务计。SSE 用它排顺序，重启后从日志末尾接着走。
    this.seqs = new Map()
    // 任务 id → Set<listener>。SSE 建连时挂上，断开时摘掉；不影响任务本身。
    this.listeners = new Map()
    // 任务 id → 尚未落完的那次 persist。见 persist() 的说明。
    this.persists = new Map()
    this.ready = this.initialize().then(() => this.startPruneTimer())
  }

  /**
   * 写一条事件：先落日志，再通知订阅者。
   *
   * 先落盘是故意的——进程要是在这两步之间被杀，日志里已经有这条，重启时
   * 还能重放出来；反过来就会丢。装载时从日志补回到任务对象上。
   */
  async emit(task, type, payload = {}) {
    const seq = (this.seqs.get(task.id) ?? 0) + 1
    this.seqs.set(task.id, seq)
    const event = scrub({ seq, at: new Date().toISOString(), task_id: task.id, type, ...payload })
    // 日志写失败不能把任务变成 failed：它只是「进度不再可回放」，
    // 任务本身的状态与结果都还在 <id>.json 里。记一条告警就够了。
    try {
      await this.events.append(task.id, event)
    } catch (error) {
      console.warn(`[gateway] 任务事件写日志失败（id=${task.id}）：${error?.message ?? error}`)
    }
    for (const listener of this.listeners.get(task.id) ?? []) {
      try { listener(event) } catch { /* 一个订阅者出错不能连累任务 */ }
    }
    return event
  }

  /** 订阅一个任务的后续事件。返回退订函数；连接断开时调用它，任务继续跑。 */
  subscribe(id, listener) {
    let set = this.listeners.get(id)
    if (!set) { set = new Set(); this.listeners.set(id, set) }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (!set.size && this.listeners.get(id) === set) this.listeners.delete(id)
    }
  }

  /** 已经发生过的事件，按 seq 升序。重启之后也拿得到（读的是日志）。 */
  async replay(id) {
    await this.ready
    return this.events.replay(id)
  }

  async initialize() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    for (const name of await readdir(this.dir)) {
      if (!/^[0-9a-f-]+\.json$/.test(name)) continue
      try {
        const task = JSON.parse(await readFile(join(this.dir, name), 'utf8'))
        await this.recover(task)
        if (task.status === 'queued' || task.status === 'running') {
          task.status = 'interrupted'
          task.updated_at = new Date().toISOString()
          task.error = '网关重启中断任务；不会自动重新派发。'
          await this.persist(task)
          await this.emit(task, 'terminal', { status: task.status, error: task.error })
        }
        this.tasks.set(task.id, task)
        // 幂等键随任务记录一起恢复，重启后重试同一个提交仍拿到同一个任务。
        if (task.idempotencyKey && task.idempotencyHash) {
          this.idempotency.set(task.idempotencyKey, { taskId: task.id, hash: task.idempotencyHash })
        }
      } catch { /* ignore invalid task records */ }
    }
    await this.prune()
  }

  /**
   * 定时 prune。
   *
   * prune 一次要看全部任务、还要逐个 unlink，挂在每次 GET /v1/tasks/:id 上
   * 会让轮询变成 O(n) 的磁盘操作，所以只留启动时一次 + 这个定时器。unref 是
   * 必须的：网关不该因为这个定时器而退不掉（测试、脚本里尤其明显）。
   */
  startPruneTimer() {
    if (!(this.pruneIntervalMs > 0) || this.pruneTimer) return this.pruneTimer
    this.pruneTimer = setInterval(() => {
      this.prune().catch((error) => console.warn(`[gateway] 清理过期任务失败：${error?.message ?? error}`))
    }, this.pruneIntervalMs)
    this.pruneTimer.unref?.()
    return this.pruneTimer
  }

  stopPruneTimer() {
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.pruneTimer = undefined
  }

  /**
   * 从事件日志把进度补回任务记录。
   *
   * 事件是先落日志再通知的，所以日志可能比 `<id>.json` 新一步（update() 写完
   * 日志、还没 persist 就被杀）。这里以日志为准补 progress / artifacts / seq，
   * 让重启后的 GET 和 SSE 都能接上已经发生过的进度。
   */
  async recover(task) {
    const events = await this.events.replay(task.id).catch(() => [])
    if (!events.length) return
    for (const event of events) {
      this.seqs.set(task.id, Math.max(this.seqs.get(task.id) ?? 0, Number(event.seq) || 0))
      if (event.type === 'progress' && Array.isArray(event.progress)) task.progress = event.progress
      if (event.type === 'artifacts' && Array.isArray(event.artifacts)) task.artifacts = event.artifacts
    }
    // 补完再落一次盘，下次启动就不必重复这一步；失败也无妨，日志还在。
    await this.persist(task).catch(() => {})
  }

  async prune() {
    const cutoff = Date.now() - retentionMs()
    for (const [id, task] of this.tasks) {
      if (Date.parse(task.updated_at) < cutoff && !['queued', 'running'].includes(task.status)) {
        this.tasks.delete(id)
        await unlink(join(this.dir, `${id}.json`)).catch(() => {})
        await this.events.remove(id).catch(() => {})
        // 幂等键跟着任务一起过期，否则重试一个很久以前的请求会拿到 404 的 id。
        // 只删指向这个任务的映射：同键可能在旧任务过期后已经建了新任务。
        if (task.idempotencyKey && this.idempotency.get(task.idempotencyKey)?.taskId === id) {
          this.idempotency.delete(task.idempotencyKey)
        }
      }
    }
  }

  /**
   * 记下这次提交的幂等键，并判断是不是重复。
   *
   * 返回 { taskId } 表示同键同 body 已经提交过，调用方该回同一个任务；
   * 返回 { conflict: true } 表示同键不同 body；返回 { ready: true } 表示这是
   * 第一次见这个键，调用方该继续提交。
   */
  idempotencyState(key, body) {
    if (!key) return { ready: true }
    if (typeof key !== 'string' || key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
      return { invalid: true }
    }
    const hash = createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex')
    const prior = this.idempotency.get(key)
    if (!prior) return { ready: true, hash }
    if (prior.hash !== hash) return { conflict: true }
    return { taskId: prior.taskId }
  }

  /**
   * 提交一个任务。
   *
   * 排队有两条上限：深度（多少个还没开始的请求）与排队请求体的总字节数。
   * 超了直接拒，而不是先把请求体收下来再等——this.inputs 留的是完整请求体，
   * 不拒的话排队本身就是一段无界内存。拒的时候抛 429，由路由层转成响应。
   *
   * options.idempotencyKey 存在时，同键同 body 返回已存在的任务 id；同键不同
   * body 抛 409。键只保留到对应任务被 prune 为止（见 prune()）。
   */
  async submit(body, { idempotencyKey } = {}) {
    await this.ready
    const idempotency = this.idempotencyState(idempotencyKey, body)
    if (idempotency.invalid) throw Object.assign(new Error('idempotency key too long'), { status: 400 })
    if (idempotency.conflict) throw Object.assign(new Error('idempotency key reused with a different body'), { status: 409 })
    if (idempotency.taskId) {
      const existing = this.tasks.get(idempotency.taskId)
      if (existing) return this.view(existing)
    }

    const bytes = Buffer.byteLength(JSON.stringify(body ?? null))
    const depthLimit = this.queueDepthLimit
    const bytesLimit = this.queueBytesLimit
    if ((depthLimit > 0 && this.queue.length + this.queueReserved >= depthLimit) || (bytesLimit > 0 && this.queuedBytes + bytes > bytesLimit)) {
      throw Object.assign(new Error('task queue is full'), { status: 429 })
    }
    this.queueReserved++

    const id = randomUUID()
    const now = new Date().toISOString()
    const task = { id, status: 'queued', created_at: now, updated_at: now, progress: [], artifacts: [] }
    // 模型与摘要是列表要用的元数据，落进任务记录：丢了 id 的调用方还能按它找回任务。
    if (typeof body?.model === 'string' && body.model) task.model = body.model
    const summary = summaryOf(body)
    if (summary) task.summary = summary
    if (idempotencyKey) {
      task.idempotencyKey = idempotencyKey
      task.idempotencyHash = idempotency.hash
    }
    this.tasks.set(id, task)
    this.inputs.set(id, body)
    this.queuedBytes += bytes
    if (idempotencyKey) this.idempotency.set(idempotencyKey, { taskId: id, hash: idempotency.hash })
    try {
      await this.persist(task)
      await this.emit(task, 'status', { status: 'queued' })
    } catch (error) {
      // 落盘或写事件任一步抛错：这次提交当没发生过，预留、字节、请求体、
      // 任务记录、幂等键全部还回去，不给后面的提交留幽灵额度。
      this.queueReserved--
      this.queuedBytes = Math.max(0, this.queuedBytes - bytes)
      this.inputs.delete(id)
      this.tasks.delete(id)
      if (idempotencyKey && this.idempotency.get(idempotencyKey)?.taskId === id) this.idempotency.delete(idempotencyKey)
      throw error
    }
    this.queue.push(id)
    this.queueReserved--
    this.pump()
    return this.view(task)
  }

  /** 取出排队请求体时要同步记账，否则字节上限只增不减。 */
  takeInput(id) {
    const body = this.inputs.get(id)
    if (body !== undefined) {
      this.inputs.delete(id)
      this.queuedBytes = Math.max(0, this.queuedBytes - Buffer.byteLength(JSON.stringify(body ?? null)))
    }
    return body
  }

  view(task) {
    const { id, status, created_at, updated_at, started_at, completed_at, model, summary, result, error, cancellation, progress, artifacts, clarification } = task
    return { id, status, created_at, updated_at, ...(model && { model }), ...(summary && { summary }), ...(started_at && { started_at }), ...(completed_at && { completed_at }), ...(result !== undefined && { result }), ...(error && { error }), ...(cancellation && { cancellation }), ...(progress?.length && { progress }), ...(artifacts?.length && { artifacts }), ...(clarification && { clarification }) }
  }

  /**
   * 任务列表：按 createdAt 倒序（同一毫秒按 id 定序，翻页才稳定）。
   *
   * cursor 是上一页最后一条的 id；它必须是一条真实存在、且符合 status 过滤的
   * 任务，否则分不清「从头开始」和「游标写错了」，一律回 400 让调用方重来。
   * 返回的 next_cursor 为 null 表示没有下一页。
   */
  async list({ status, limit = DEFAULT_LIST_LIMIT, cursor } = {}) {
    await this.ready
    await this.prune()
    let items = [...this.tasks.values()]
    if (status) items = items.filter((task) => task.status === status)
    items.sort((a, b) => {
      const byTime = Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0)
      return byTime || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    })
    let start = 0
    if (cursor) {
      const at = items.findIndex((task) => task.id === cursor)
      if (at < 0) throw Object.assign(new Error(`任务列表游标无效：${cursor}`), { status: 400, code: 'invalid_cursor', field: 'cursor' })
      start = at + 1
    }
    const size = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(limit) || DEFAULT_LIST_LIMIT))
    const page = items.slice(start, start + size).map((task) => ({
      id: task.id,
      status: task.status,
      created_at: task.created_at,
      updated_at: task.updated_at,
      ...(task.model && { model: task.model }),
      ...(task.summary && { summary: task.summary }),
      ...(task.completed_at && { completed_at: task.completed_at }),
      ...(task.error && { error: task.error }),
    }))
    const more = start + page.length < items.length
    return { object: 'list', data: page, next_cursor: more ? page.at(-1).id : null, limit: size }
  }

  /** /health 用的运行态：排队数、在跑的任务、事件日志占用。不含任何凭据。 */
  async overview() {
    await this.ready
    const scanning = [...this.tasks.values()].filter((task) => task.status === 'running').map((task) => task.id)
    return {
      queue_depth: this.queue.length,
      running: scanning.length,
      running_ids: scanning,
      results: [...this.tasks.values()].filter((task) => isTerminal(task.status)).length,
      log_bytes: await logBytes(this.events.dir),
    }
  }

  /**
   * 落任务文件。同一任务的写入排成一条链：
   * update() 与收尾的 persist 可能挨得很近，两次 writeFile+rename 并发时，
   * 先起笔的那次可能后落盘，把新状态盖回旧状态。
   * 链同时让 get() 能等到「最近的落盘」结束再读，避免读到还在写的那一代。
   */
  persist(task) {
    const previous = this.persists.get(task.id) ?? Promise.resolve()
    const run = previous.then(async () => {
      const file = join(this.dir, `${task.id}.json`)
      const temp = `${file}.${randomUUID()}.tmp`
      await writeFile(temp, JSON.stringify(task), { mode: 0o600, flag: 'wx' })
      await rename(temp, file)
    })
    // 落盘失败不算业务失败：内存里的任务与结果还在，GET 读得到，只是重启后
    // 这条记录会退回磁盘上的旧版本。真实场景是磁盘满 / 数据目录被删。
    // 这里把拒绝吞掉并告警，免得 pump() 的收尾变成未处理的 rejection。
    const settled = run.then(() => true, (error) => {
      console.warn(`[gateway] 任务落盘失败（id=${task.id}）：${error?.message ?? error}`)
      return false
    })
    this.persists.set(task.id, settled)
    settled.then(() => { if (this.persists.get(task.id) === settled) this.persists.delete(task.id) })
    return settled
  }

  async update(id, update) {
    const task = this.tasks.get(id)
    if (!task || task.status !== 'running') return
    // 进度、产物各自成一条事件：SSE 只需要把增量的那一段推出去，
    // 回放时也能看出是哪一步在动。
    if (update.progress) {
      task.progress = update.progress
      await this.emit(task, 'progress', { progress: update.progress })
    }
    if (update.artifacts) {
      task.artifacts = update.artifacts
      await this.emit(task, 'artifacts', { artifacts: update.artifacts })
    }
    if (update.clarification) {
      task.clarification = update.clarification
      await this.emit(task, 'clarification', { clarification: update.clarification })
    }
    task.updated_at = new Date().toISOString()
    await this.persist(task)
  }

  async get(id) {
    await this.ready
    // prune 不在这里：轮询 GET 不该是 O(n) 的磁盘操作，清理走启动时和定时器。
    // 等这个任务最近的落盘结束：状态在内存里先变、文件后写，
    // 中间的读者会拿到「内存是新状态、文件还是旧的」这种不一致的一瞬。
    await (this.persists.get(id) ?? Promise.resolve())
    const task = this.tasks.get(id)
    return task ? this.view(task) : undefined
  }

  async cancel(id) {
    await this.ready
    const task = this.tasks.get(id)
    if (!task) return undefined
    if (task.status === 'queued') {
      task.status = 'cancelled'
      task.completed_at = new Date().toISOString()
      task.updated_at = task.completed_at
      this.takeInput(id)
      await this.persist(task)
      await this.emit(task, 'terminal', { status: 'cancelled' })
    } else if (task.status === 'running') {
      task.cancellation = 'requested; upstream completion is unknown'
      task.updated_at = new Date().toISOString()
      this.controllers.get(id)?.abort()
      await this.persist(task)
      await this.emit(task, 'cancellation', { cancellation: task.cancellation })
    }
    return this.view(task)
  }

  pump() {
    if (this.running) return
    this.running = true
    void (async () => {
      try {
        while (this.queue.length) {
          const id = this.queue.shift()
          const task = this.tasks.get(id)
          // 排队时被 DELETE 掉的任务：状态已由 cancel() 收尾，不该再跑一遍。
          if (!task || task.status !== 'queued') { this.takeInput(id); continue }
          // 任务一离队就同步还字节：queuedBytes 只算还没开始的。不能等到交给
          // run() 时才还——中间隔着两次 await，高负载下后续 submit 的限流检查会
          // 落在这个窗口里，把已离队的任务也算进去而误拒。
          const input = this.takeInput(id)
          const controller = new AbortController()
          this.controllers.set(id, controller)
          task.status = 'running'
          task.started_at = new Date().toISOString()
          task.updated_at = task.started_at
          await this.persist(task)
          await this.emit(task, 'status', { status: 'running', started_at: task.started_at })
          try {
            const result = await this.run(input, controller.signal, (update) => this.update(id, update))
            if (controller.signal.aborted) {
              task.status = 'interrupted'
              task.error = '已请求取消；上游是否停止未知。'
            } else {
              task.status = 'succeeded'
              task.result = scrub(result)
              task.progress = task.result.progress || task.progress
              task.artifacts = task.result.artifacts || task.artifacts
            }
          } catch (error) {
            task.status = controller.signal.aborted ? 'interrupted' : error?.code === 'task_interaction_required' ? 'clarification_required' : 'failed'
            if (task.status === 'clarification_required') {
              task.clarification = scrub({ clarify_id: error.clarify_id || error.clarifyId, questions: error.questions || [] })
            }
            task.error = controller.signal.aborted ? '已请求取消；上游是否停止未知。' : scrub(error?.code || 'task_failed').slice(0, 200)
          } finally {
            this.takeInput(id)
            this.controllers.delete(id)
            task.updated_at = task.completed_at = new Date().toISOString()
            // 先落任务文件再写终态事件：任务文件是权威状态（GET 与重启都以它为准），
            // 它一写入这次运行就算结束了。终态事件紧随其后，SSE 与回放靠它收尾。
            await this.persist(task)
            // 终态事件带上调用方需要的一切：状态、结果或错误、澄清问题。
            // 订阅者收到它就说明任务结束了，SSE 可以关连接。
            await this.emit(task, 'terminal', {
              status: task.status,
              ...(task.result !== undefined && { result: task.result }),
              ...(task.error !== undefined && { error: task.error }),
              ...(task.cancellation !== undefined && { cancellation: task.cancellation }),
              ...(task.clarification !== undefined && { clarification: task.clarification }),
            })
          }
        }
      } finally { this.running = false }
    })()
  }
}

export function taskRetentionMs() { return retentionMs() }
