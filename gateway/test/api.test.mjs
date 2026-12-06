import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { TaskStore } from '../tasks.mjs'

const MAX_BODY_BYTES = 128
async function readBody(req) {
  const declared = Number(req.headers['content-length'])
  if (declared > MAX_BODY_BYTES) throw Object.assign(new Error(), { status: 413 })
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error(), { status: 413 })
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error(), { status: 400 }) }
}

test('task API behavior and bounded JSON requests', async () => {
  const store = new TaskStore({ dir: await import('node:fs/promises').then((fs) => fs.mkdtemp('/tmp/doubao-api-test-')), run: async () => 'ok' })
  await store.ready
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/v1/tasks') {
        const task = await store.submit(await readBody(req))
        res.writeHead(202, { 'content-type': 'application/json' }); res.end(JSON.stringify(task)); return
      }
      const id = req.url.split('/').pop()
      const task = req.method === 'DELETE' ? await store.cancel(id) : await store.get(id)
      res.writeHead(task ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(task || {}));
    } catch (error) { res.writeHead(error.status || 500); res.end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const submitted = await fetch(`${base}/v1/tasks`, { method: 'POST', body: JSON.stringify({ model: 'x', messages: [] }) })
    assert.equal(submitted.status, 202)
    const task = await submitted.json()
    assert.equal((await fetch(`${base}/v1/tasks/${task.id}`)).status, 200)
    assert.equal((await fetch(`${base}/v1/tasks/${task.id}`, { method: 'DELETE' })).status, 200)
    assert.equal((await fetch(`${base}/v1/tasks`, { method: 'POST', body: JSON.stringify({ x: 'a'.repeat(200) }) })).status, 413)
  } finally {
    server.close()
    const fs = await import('node:fs/promises')
    await fs.rm(store.dir, { recursive: true, force: true })
  }
})
