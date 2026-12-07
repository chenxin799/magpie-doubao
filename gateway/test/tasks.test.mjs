import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore } from '../tasks.mjs'

async function temp() { return mkdtemp(join(tmpdir(), 'doubao-task-test-')) }

/** 按截止时间轮询同一条件：机器一忙固定 50×5ms 不够，后面的断言才是真正的检查。 */
async function waitFor(predicate, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

 test('runs task and persists a scrubbed result', async () => {
  const dir = await temp()
  try {
    const store = new TaskStore({ dir, run: async () => ({ sessionid: 'secret', url: 'https://example.test/file?X-Tos-Signature=abc123', content: 'Bearer abc.def' }) })
    await store.ready
    const submitted = await store.submit({ model: 'test', messages: [{ role: 'user', content: 'go' }] })
    await waitFor(async () => (await store.get(submitted.id)).status !== 'queued')
    await waitFor(async () => (await store.get(submitted.id)).status !== 'running')
    const task = await store.get(submitted.id)
    assert.equal(task.status, 'succeeded')
    assert.equal(task.result.sessionid, '[REDACTED]')
    assert.match(task.result.url, /REDACTED/)
    assert.doesNotMatch(await readFile(join(dir, `${submitted.id}.json`), 'utf8'), /secret|abc\.def/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('persists clarification-required status and queryable questions', async () => {
  const dir = await temp()
  try {
    const store = new TaskStore({ dir, run: async () => { throw Object.assign(new Error('needs clarification'), { code: 'task_interaction_required', clarify_id: 'c1', questions: [{ question_id: 'q1', title: 'Which?' }] }) } })
    await store.ready
    const submitted = await store.submit({})
    await waitFor(async () => Boolean((await store.get(submitted.id)).completed_at))
    const task = await store.get(submitted.id)
    assert.equal(task.status, 'clarification_required')
    assert.equal(task.clarification.clarify_id, 'c1')
    assert.equal(task.clarification.questions[0].title, 'Which?')
    const stored = JSON.parse(await readFile(join(dir, `${submitted.id}.json`), 'utf8'))
    assert.equal(stored.status, 'clarification_required')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('marks queued and running records interrupted on startup', async () => {
  const dir = await temp()
  try {
    const now = new Date().toISOString()
    await writeFile(join(dir, '11111111-1111-4111-8111-111111111111.json'), JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', status: 'queued', created_at: now, updated_at: now }))
    const store = new TaskStore({ dir, run: async () => 'should not run' })
    await store.ready
    assert.equal((await store.get('11111111-1111-4111-8111-111111111111')).status, 'interrupted')
    assert.equal(store.queue.length, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('running cancellation requests abort without claiming upstream stopped', async () => {
  const dir = await temp()
  let started
  const began = new Promise((resolve) => { started = resolve })
  try {
    const store = new TaskStore({ dir, run: (_body, signal) => new Promise((resolve) => { started(signal); signal.addEventListener('abort', () => resolve('late result')) }) })
    await store.ready
    const task = await store.submit({})
    await began
    const cancelled = await store.cancel(task.id)
    assert.ok(['running', 'interrupted'].includes(cancelled.status))
    assert.match(cancelled.cancellation, /unknown/)
    await waitFor(async () => (await store.get(task.id)).status !== 'running')
    assert.equal((await store.get(task.id)).status, 'interrupted')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
