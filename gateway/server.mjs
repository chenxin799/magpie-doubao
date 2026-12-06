/**
 * Doubao gateway (Node, zero external dependencies).
 *
 * Serves the magpie-doubao plugin as a local OpenAI-compatible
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
import plugin from '../magpie-doubao/index.mjs'
import { listAccounts, loadAccount } from '../magpie-doubao/lib/vault.mjs'
import { TaskStore } from './tasks.mjs'
import { createTaskRunner } from './task-runner.mjs'
import { createCatalog } from './catalog.mjs'
import { createGateway } from './routes.mjs'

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

// 模型目录跟着插件的账号会话走，复用它的 300 秒缓存（见 catalog.mjs）。
const catalog = createCatalog(() => loader.catalog())

const runTask = createTaskRunner(loader)

const taskStore = new TaskStore({ run: runTask })
await taskStore.ready

const server = createServer(createGateway({ store: taskStore, load: loader, account: acct, models: catalog }))

server.listen(PORT, HOST, () => {
  console.log(`gateway listening on http://${HOST}:${PORT}`)
})
