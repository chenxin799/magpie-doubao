/**
 * Doubao gateway (Node, zero external dependencies).
 *
 * Serves the magpie-doubao-task-auth plugin as a local OpenAI-compatible
 * gateway on http://127.0.0.1:8080 :
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions   (stream and non-stream)
 *
 * The plugin reads the logged-in Doubao account from its own vault
 * (~/.config/magpie-doubao-work-auth/vault, or $DOUBAO_WORK_VAULT).
 * No credentials are stored in this folder and none are logged.
 *
 *   node server.mjs            # listens on 127.0.0.1:8080
 *   PORT=8081 node server.mjs  # override port
 *   DOUBAO_UID=... node server.mjs  # pick a vault account (default: first)
 *
 * Request passthroughs (top level or inside extra_body):
 *   doubao_office_task: true   -> cloud-sandbox office task
 *   doubao_enable_sandbox: true
 *   doubao_task_input: {...}   -> task_input_json passthrough
 */
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import plugin from '../magpie-doubao-task-auth/index.mjs'
import { DesktopSession } from '../magpie-doubao-task-auth/lib/session.mjs'
import { listAccounts, loadAccount } from '../magpie-doubao-task-auth/lib/vault.mjs'

const HOST = '127.0.0.1'
const PORT = Number(process.env.PORT || 8080)

const accounts = await listAccounts()
if (!accounts.length) {
  console.error('no Doubao account in vault — run `magpie plugin login doubao` first')
  process.exit(1)
}
const wanted = process.env.DOUBAO_UID
const picked = (wanted ? accounts.find((a) => a.uid === wanted) : accounts[0]) ?? accounts[0]
const acct = await loadAccount(picked.uid)
console.log(`gateway: account ${acct.name} uid ${acct.uid}`)

const doubao = await plugin({})
const binding = { version: 1, uid: acct.uid, source: 'cookie', bot: acct.bot || '' }
const loader = await doubao.auth.loader(async () => ({ type: 'api', key: JSON.stringify(binding) }))

// A second session for the model catalog (same vault account).
const catalogSession = new DesktopSession(
  { uid: acct.uid, name: acct.name, bot: acct.bot || '', profile: 'pasted' },
  { importer: async () => ({ profile: 'pasted', cookies: acct.cookies, clientInfo: acct.clientInfo, clientVersion: acct.clientVersion }) },
)

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`)
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, account: acct.name, uid: acct.uid })
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const catalog = await catalogSession.models(undefined, false)
      const data = [...catalog.entries()].map(([id, m]) => ({
        id: `doubao-${id}`,
        object: 'model',
        created: 0,
        owned_by: 'doubao',
        name: m.name,
        rate: m.rate ?? m.rateText ?? null,
        context: m.context ?? null,
      }))
      return sendJson(res, 200, { object: 'list', data })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = await readBody(req)
      const upstream = await loader.fetch('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const headers = { 'content-type': upstream.headers.get('content-type') || 'application/json' }
      res.writeHead(upstream.status, headers)
      if (upstream.body) {
        // Stream the upstream body through (SSE or JSON alike).
        Readable.fromWeb(upstream.body).pipe(res)
      } else {
        res.end()
      }
      return
    }
    return sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } })
  } catch (error) {
    console.error('[gateway]', error?.message || error)
    if (!res.headersSent) sendJson(res, 502, { error: { message: String(error?.message || error).slice(0, 500), type: 'gateway_error' } })
    else res.end()
  }
})

server.listen(PORT, HOST, () => {
  console.log(`gateway listening on http://${HOST}:${PORT}`)
})
