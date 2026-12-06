/**
 * 任务事件日志：append-only 的 JSONL，一条事件一行。
 *
 * 放在 TaskStore 数据目录下的 events/，一个任务一个文件。任务当前状态仍然
 * 以 `<id>.json` 为准，这份日志是它的账本：进程被 kill 掉之后，已经发生的
 * 进度还能从这里读回来，SSE 客户端连上来也能补上它没看到的那些事件。
 *
 * 事件由 TaskStore.emit 写好再交进来（已经脱敏），这里只负责落盘与轮转。
 *
 * 上限：单个任务日志超过 maxBytes 就轮转一次，旧内容改名为 `<id>.jsonl.1`，
 * 新事件从空文件重新写。只保留一代，所以单个任务最多占 2×maxBytes；任务
 * 记录本身也有保留期（见 tasks.mjs 的 prune），轮转和清理都不留无主文件。
 *
 * 权限与任务文件一致：events/ 是 0o700，日志文件 0o600。
 */
import { appendFile, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const ROTATED_SUFFIX = '.1'

export function createEventLog({ dir, maxBytes }) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('event log requires a directory')
  if (!(Number.isFinite(maxBytes) && maxBytes > 0)) throw new TypeError('event log requires a positive maxBytes')

  // 每个文件当前的大小。第一次写先 stat 一次，之后按写入量累加，省掉每次都查磁盘。
  const sizes = new Map()
  // 上一次被杀时可能留下没有换行的半行。补一个换行再写，否则下一条会和
  // 那半行粘成一行，连新事件一起坏掉。
  const torn = new Map()
  let ready

  const fileOf = (id, rotated = false) => join(dir, `${id}.jsonl${rotated ? ROTATED_SUFFIX : ''}`)

  async function ensureDir() {
    // 失败的 mkdir 不能记在 ready 里永久复用：目录后来出现了（比如数据目录被
    // 重建），这个 memo 会让之后每次写都失败到进程结束。
    if (!ready) {
      const pending = mkdirIfParentExists()
      ready = pending
      pending.catch(() => { if (ready === pending) ready = undefined })
    }
    await ready
  }

  /**
   * 目录是否还在。
   *
   * 写完发现目录没了，说明有人（通常是测试收尾、或用户清数据目录）在整个
   * 目录树上做了递归删除，而这次写入恰好和它交叉。此时**绝不能**再 mkdir
   * 把它建回来：那会让并发的 rm 报 ENOTEMPTY，也把本该删掉的数据复活。
   * 这里只是放弃这次写入，让 append 正常失败。
   */
  async function dirExists() {
    try { return (await stat(dir)).isDirectory() } catch { return false }
  }

  /**
   * 建目录，但只在「父目录（数据目录）还在」时才建。
   *
   * 关键在 mkdir 之前重新看一眼：如果整个数据目录已经被删掉，这次 mkdir 会
   * 把 events/ 连父目录一起重新造出来，正好砸在并发 rm 的中间，rm 就会报
   * ENOTEMPTY（实测 152/600 次）。先查一次存在性，就让这个窗口落在外层目录
   * 已经消失之后——那时我们直接放弃，而不是重建。
   */
  async function mkdirIfParentExists() {
    const parent = dirname(dir)
    if (!(await stat(parent).then((s) => s.isDirectory()).catch(() => false))) {
      throw Object.assign(new Error(`数据目录已被删除：${parent}`), { code: 'ENOENT' })
    }
    return mkdir(dir, { recursive: true, mode: 0o700 })
  }

  /** 文件尾是不是换行。只读最后一个字节，不整份读回来。 */
  async function endsWithNewline(id, size) {
    if (!size) return true
    const handle = await open(fileOf(id), 'r')
    try {
      const byte = Buffer.alloc(1)
      await handle.read(byte, 0, 1, size - 1)
      return byte[0] === 0x0a
    } finally {
      await handle.close()
    }
  }

  async function stateOf(id) {
    if (!sizes.has(id)) {
      const size = await stat(fileOf(id)).then((info) => info.size).catch(() => 0)
      sizes.set(id, size)
      torn.set(id, !(await endsWithNewline(id, size).catch(() => true)))
    }
    return { size: sizes.get(id), torn: torn.get(id) }
  }

  // 每个任务的写操作排成一条链。append 既要读大小、又要决定轮转、还要写，
  // 这几步之间一旦并发（update() 的 progress 和 artifacts 会同时进来），
  // 两路都会按同一个「当前大小」去写，后写的那行会盖掉前一行。
  // 链在任务维度上，互不相干的任务不受影响。
  const chains = new Map()

  const serialize = (id, task) => {
    const previous = chains.get(id) ?? Promise.resolve()
    const run = previous.then(task, task)
    chains.set(id, run.then(() => undefined, () => undefined))
    return run
  }

  return {
    dir,

    /**
     * 追加一条事件。轮转发生在写入之前：这一行放不下就先把旧内容挪走，
     * 保证单个文件不会被一条超长事件撑破，也不会留下半行。
     *
     * 同一任务的写入串行执行，见上面 chains 的说明。
     */
    async append(id, event) {
      if (typeof id !== 'string' || !/^[0-9a-f-]+$/.test(id)) throw new TypeError('event log id must be a task id')
      await ensureDir()
      return serialize(id, async () => {
        let line = `${JSON.stringify(event)}\n`
        let { size: current, torn: glued } = await stateOf(id)
        // 上次留下了半行：先补换行把它封口，坏的那行就只是坏那一行。
        if (glued) { line = `\n${line}`; }
        const bytes = Buffer.byteLength(line)
        if (current > 0 && current + bytes > maxBytes) {
          // 先删旧的 .1 再改名：rename 在 Windows 上不能覆盖已有文件。
          await rm(fileOf(id, true), { force: true }).catch(() => {})
          await rename(fileOf(id), fileOf(id, true)).catch(() => {})
          current = 0
          torn.set(id, false)
          line = `${JSON.stringify(event)}\n`
        }
        await appendFile(fileOf(id), line, { mode: 0o600 })
        sizes.set(id, current + Buffer.byteLength(line))
        torn.set(id, false)
        // 这次写入可能和一个递归删除交叉：目录已经没了。不要留着这个目录
        // （下面不会有人再建它），只要把这次写入算作失败，别让调用方以为写成了。
        if (!(await dirExists())) {
          sizes.delete(id)
          throw Object.assign(new Error(`事件日志目录已被删除：${dir}`), { code: 'ENOENT' })
        }
      })
    },

    /** 按发生顺序回放：先轮转出去的那一代，再当前文件。坏行跳过，不抛错。 */
    async replay(id) {
      if (typeof id !== 'string' || !/^[0-9a-f-]+$/.test(id)) return []
      // 等这个任务已经排上的写入落完，回放才看得到它们。
      await (chains.get(id) ?? Promise.resolve())
      const events = []
      for (const file of [fileOf(id, true), fileOf(id)]) {
        let text
        try { text = await readFile(file, 'utf8') } catch { continue }
        for (const line of text.split('\n')) {
          if (!line) continue
          try { events.push(JSON.parse(line)) } catch { /* 进程被杀时可能留下半行 */ }
        }
      }
      // 轮转边界上 seq 可能重号（新文件的计数从内存接着走，不会重号，
      // 但手工改过文件就不好说），按 seq 稳定排序让回放顺序确定。
      return events.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    },

    /** 任务记录被清理时一起删掉它的日志，不留孤儿文件。 */
    async remove(id) {
      // 先等排着的写入落完，否则删完目录它们又会把文件建回来。
      await (chains.get(id) ?? Promise.resolve())
      chains.delete(id)
      sizes.delete(id)
      torn.delete(id)
      await rm(fileOf(id), { force: true }).catch(() => {})
      await rm(fileOf(id, true), { force: true }).catch(() => {})
    },
  }
}