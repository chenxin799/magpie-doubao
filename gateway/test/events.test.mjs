import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore, isTerminal } from '../tasks.mjs'
import { createEventLog } from '../events.mjs'

/**
 * 任务事件日志（任务 4）：append-only、重启可回放、有上限、权限收窄、脱敏。
 *
 * 日志是「进度不丢」的唯一凭据，所以这里逐条钉住它的格式与边界行为。
 */

const temp = () => mkdtemp(join(tmpdir(), 'doubao-events-test-'))

/**
 * 等到 store 真的静下来，再删它的目录。
 *
 * 这是测试侧的纪律，不是产品问题：递归删除正在被写的目录树时，任何在删除
 * 期间新建的目录项都会让 rm 报 ENOTEMPTY（实测四路并发 append 时 41/250）。
 * 产品里没人会一边跑任务一边 rm 数据目录，所以不该为它加锁；测试里就该先等
 * 干净再收尾。
 *
 * 判据三条：任务队列空了、没有在飞的 persist、这个任务的日志写入链也空了。
 */
async function quiesce(store, id, ms = 4000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const busy = store.running || store.queue.length > 0
      || (store.persists.get(id) ?? null) !== null
    if (!busy) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  // 日志写链不在 store 上暴露；给它一个 event loop 的余量让它落完。
  await new Promise((resolve) => setTimeout(resolve, 20))
}

/** 删临时目录。仍然给几次重试兜底，免得收尾本身偶发失败掩盖前一条断言。 */
async function discard(target) {
  for (let i = 0; i < 20; i++) {
    try { await rm(target, { recursive: true, force: true }); return }
    catch { await new Promise((resolve) => setTimeout(resolve, 10)) }
  }
  await rm(target, { recursive: true, force: true })
}

/**
 * 等到任务真的收完尾：状态是终态「并且」终态事件已经写进日志。
 *
 * 只等状态会抢跑：pump() 先落任务文件、再写终态事件，中间这一瞬读到终态但
 * 日志里还没有它。日志相关断言必须等后面那一步。
 */
async function settle(store, id, ms = 4000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const task = await store.get(id)
    if (task && isTerminal(task.status)) {
      const events = await store.replay(id)
      if (events.some((event) => event.type === 'terminal')) return task
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('task did not settle')
}

test('事件日志是 JSONL：时间戳、任务 id、类型、载荷齐全，且追加不覆盖', async () => {
  const dir = await temp()
  try {
    const store = new TaskStore({
      dir,
      run: async (_body, _signal, onUpdate) => {
        await onUpdate({ progress: ['a'] })
        await onUpdate({ progress: ['a', 'b'] })
        return { content: 'ok', progress: ['a', 'b'] }
      },
    })
    await store.ready
    const task = await store.submit({})
    const final = await settle(store, task.id)
    assert.equal(final.status, 'succeeded')

    const raw = await readFile(join(dir, 'events', `${task.id}.jsonl`), 'utf8')
    const lines = raw.split('\n').filter(Boolean)
    const events = lines.map((line) => JSON.parse(line))
    for (const event of events) {
      assert.ok(event.at && !Number.isNaN(Date.parse(event.at)), '每条都要有时间戳')
      assert.equal(event.task_id, task.id)
      assert.ok(event.type)
      assert.ok(Number.isFinite(event.seq))
    }
    // 状态、进度、产物、终态都进过日志。
    const types = new Set(events.map((event) => event.type))
    assert.ok(types.has('status'))
    assert.ok(types.has('progress'))
    assert.ok(types.has('terminal'))
    // 终态事件带结果，客户端靠它收尾。
    const terminal = events.find((event) => event.type === 'terminal')
    assert.equal(terminal.status, 'succeeded')
    assert.equal(terminal.result.content, 'ok')
    // seq 严格递增，回放顺序有据可依。
    const seqs = events.map((event) => event.seq)
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
    assert.equal(new Set(seqs).size, seqs.length)

    // 权限：日志 0o600，events/ 目录 0o700。
    assert.equal((await stat(join(dir, 'events', `${task.id}.jsonl`))).mode & 0o777, 0o600)
    assert.equal((await stat(join(dir, 'events'))).mode & 0o777, 0o700)
  } finally {
    await discard(dir)
  }
})

test('重启后从日志恢复进度：GET 与回放都能看到重启前的步骤', async () => {
  const dir = await temp()
  try {
    // 第一次进程：任务跑到一半就被「杀」掉（这里直接不收尾，另起一个 store 模拟重启）。
    const before = new TaskStore({
      dir,
      run: async (_body, _signal, onUpdate) => {
        await onUpdate({ progress: ['步骤 1'] })
        await onUpdate({ progress: ['步骤 1', '步骤 2'] })
        // 挂住，下游由测试手动丢弃这个 store（相当于进程被杀）。
        await new Promise(() => {})
        return { content: 'never' }
      },
    })
    await before.ready
    const task = await before.submit({})
    // 等两步进度都写进日志和任务文件。
    const until = Date.now() + 2000
    while (Date.now() < until) {
      const t = await before.get(task.id)
      if (t?.progress?.length === 2) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    // 第二次进程：同一个数据目录重新装载。
    const after = new TaskStore({ dir, run: async () => 'x' })
    await after.ready
    const recovered = await after.get(task.id)
    assert.ok(recovered, '任务记录应还在')
    assert.equal(recovered.status, 'interrupted', '运行中任务重启后标 interrupted，不自动重派')
    assert.deepEqual(recovered.progress, ['步骤 1', '步骤 2'], '重启后进度要从日志恢复出来')

    // SSE 回放同样拿得到：之前发生过的进度能补发给新连上的客户端。
    const events = await after.replay(task.id)
    const steps = events.filter((event) => event.type === 'progress').map((event) => event.progress.at(-1))
    assert.deepEqual(steps, ['步骤 1', '步骤 2'])
    assert.ok(events.some((event) => event.type === 'terminal' && event.status === 'interrupted'), '重启把运行中任务标终态，也要有终态事件')
  } finally {
    await discard(dir)
  }
})

test('日志超限就轮转，只留一代，单个任务不会无限涨', async () => {
  const dir = await temp()
  try {
    const log = createEventLog({ dir: join(dir, 'events'), maxBytes: 200 })
    for (let i = 1; i <= 40; i++) {
      await log.append('33333333-3333-4333-8333-333333333333', { seq: i, at: new Date().toISOString(), task_id: '33333333-3333-4333-8333-333333333333', type: 'progress', progress: [`步骤 ${i}`] })
    }
    const files = (await readdir(join(dir, 'events'))).sort()
    assert.deepEqual(files, ['33333333-3333-4333-8333-333333333333.jsonl', '33333333-3333-4333-8333-333333333333.jsonl.1'], '只保留当前与被轮转的一代')
    for (const file of files) {
      const size = (await stat(join(dir, 'events', file))).size
      assert.ok(size <= 400, `${file} 不该超过上限太多，实测 ${size}`)
    }
    // 轮转之后回放仍然能按 seq 读出连续的一段（旧一代 + 当前）。
    const events = await log.replay('33333333-3333-4333-8333-333333333333')
    const seqs = events.map((event) => event.seq)
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
    assert.equal(seqs.at(-1), 40, '最新的一条必须在')
    assert.ok(seqs.length > 0)
  } finally {
    await discard(dir)
  }
})

test('任务被清理时事件日志一起删掉，不留孤儿文件', async () => {
  const dir = await temp()
  try {
    const log = createEventLog({ dir: join(dir, 'events'), maxBytes: 10_000 })
    const id = '44444444-4444-4444-8444-444444444444'
    await log.append(id, { seq: 1, at: new Date().toISOString(), task_id: id, type: 'status', status: 'queued' })
    assert.deepEqual(await readdir(join(dir, 'events')), [`${id}.jsonl`])
    await log.remove(id)
    assert.deepEqual(await readdir(join(dir, 'events')), [])
  } finally {
    await discard(dir)
  }
})

test('脱敏确实生效：凭据与签名进不了任务文件，也进不了事件日志', async () => {
  const dir = await temp()
  try {
    const store = new TaskStore({
      dir,
      run: async (_body, _signal, onUpdate) => {
        await onUpdate({
          progress: ['拿到文件'],
          artifacts: [{
            name: 'report.csv',
            url: 'https://files.example/report.csv?X-Tos-Signature=SECRET-SIG&X-Amz-Credential=SECRET-CRED',
            headers: { Authorization: 'Bearer SECRET-TOKEN', Cookie: 'sessionid=SECRET-SESSION' },
          }],
          clarification: { verify_token: 'SECRET-VERIFY', question: '继续吗' },
        })
        return {
          content: 'done',
          artifacts: [{
            name: 'report.csv',
            url: 'https://files.example/report.csv?X-Tos-Signature=SECRET-SIG',
            access_token: 'SECRET-ACCESS',
          }],
        }
      },
    })
    await store.ready
    const task = await store.submit({})
    await settle(store, task.id)

    const raw = await readFile(join(dir, 'events', `${task.id}.jsonl`), 'utf8')
    const taskFile = await readFile(join(dir, `${task.id}.json`), 'utf8')
    for (const secret of ['SECRET-SIG', 'SECRET-CRED', 'SECRET-TOKEN', 'SECRET-SESSION', 'SECRET-ACCESS']) {
      assert.ok(!raw.includes(secret), `事件日志里不该出现 ${secret}`)
      assert.ok(!taskFile.includes(secret), `任务文件里不该出现 ${secret}`)
    }
    // 该留下的还得留着：文件名与肉眼可见的基础地址。
    assert.ok(raw.includes('report.csv'))
    assert.ok(raw.includes('files.example/report.csv'))
    assert.ok(raw.includes('[REDACTED]') || raw.includes('REDACTED'))
  } finally {
    await discard(dir)
  }
})

test('坏日志行被跳过，不影响回放其余事件；进程留下的半行会被封口', async () => {
  const dir = await temp()
  try {
    const id = '55555555-5555-4555-8555-555555555555'
    const file = join(dir, 'events', `${id}.jsonl`)
    const first = createEventLog({ dir: join(dir, 'events'), maxBytes: 10_000 })
    await first.append(id, { seq: 1, at: new Date().toISOString(), task_id: id, type: 'status', status: 'queued' })
    // 模拟进程被 kill 时留下的半行（没有结尾换行）。
    const { appendFile } = await import('node:fs/promises')
    await appendFile(file, '{"seq":2,"type":"prog')

    // 新进程：全新的日志实例，装载时才会看到那个半行——这正是崩溃重启的路径。
    const second = createEventLog({ dir: join(dir, 'events'), maxBytes: 10_000 })
    await second.append(id, { seq: 3, at: new Date().toISOString(), task_id: id, type: 'terminal', status: 'succeeded' })

    // 半行自己坏掉，但下一条没有被粘进去。
    const events = await second.replay(id)
    assert.deepEqual(events.map((event) => event.seq), [1, 3])
  } finally {
    await discard(dir)
  }
})

test('任务文件缺失但日志还在时，回放照样能给出历史', async () => {
  const dir = await temp()
  try {
    const store = new TaskStore({ dir, run: async () => 'x' })
    await store.ready
    const task = await store.submit({})
    await settle(store, task.id)
    // 假装任务文件被外部删掉（日志还在）。
    await rm(join(dir, `${task.id}.json`))
    const events = await store.replay(task.id)
    assert.ok(events.length > 0, '日志独立于任务文件存在')
    assert.ok(events.some((event) => event.type === 'terminal'))
  } finally {
    await discard(dir)
  }
})

test('同一任务并发追加（progress 与 artifacts 同时来）不会丢掉任何一条', async () => {
  const dir = await temp()
  try {
    const log = createEventLog({ dir: join(dir, 'events'), maxBytes: 10_000_000 })
    const id = '77777777-7777-4777-8777-777777777777'
    // 每条 append 都要先读大小再写，并发时两路会按同一个大小落笔、互相覆盖。
    // 12 路同时发，全部都要留在文件里。
    await Promise.all(Array.from({ length: 12 }, (_, i) => log.append(id, {
      seq: i + 1, at: new Date().toISOString(), task_id: id, type: 'progress', progress: ['x'],
    })))
    const events = await log.replay(id)
    assert.deepEqual(events.map((event) => event.seq), Array.from({ length: 12 }, (_, i) => i + 1))
  } finally {
    await discard(dir)
  }
})

test('日志写不进去时任务照常完成，只丢可回放性', async () => {
  const dir = await temp()
  try {
    const store = new TaskStore({ dir, run: async () => ({ content: 'done' }) })
    await store.ready
    const task = await store.submit({})
    // 先等这次提交自己的写入落完，再换掉 events/——否则换目录这一步会和
    // 在途的 append 抢同一个目录项（就是本文件顶部 quiesce() 说的那个窗口）。
    await quiesce(store, task.id)
    // 把 events/ 换成一个同名文件：之后每条 append 都会失败。
    await rm(join(dir, 'events'), { recursive: true, force: true })
    await writeFile(join(dir, 'events'), 'not a directory')
    // 这里不能等 settle()——它要求日志里有终态事件，而这个场景正是没有日志。
    const until = Date.now() + 4000
    let final
    while (Date.now() < until) {
      final = await store.get(task.id)
      if (final && isTerminal(final.status)) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(final.status, 'succeeded', '日志坏了不该把任务变成 failed')
    assert.equal(final.result.content, 'done')
    // 收尾的写入也要落完再删目录。
    await quiesce(store, task.id)
  } finally {
    await discard(dir)
  }
})