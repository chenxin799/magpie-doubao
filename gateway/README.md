# Doubao gateway (Node)

Zero-dependency local gateway for the `magpie-doubao` plugin.
It serves the plugin as an OpenAI-compatible API on `http://127.0.0.1:8080`,
so any OpenAI-compatible client can use the Doubao Work subscription
without Magpie installed.

## Run

```sh
# 1. Log in once (creates the plugin vault under ~/.config/magpie-doubao/)
magpie plugin add /path/to/magpie-doubao
magpie plugin login doubao

# 2. Start the gateway
node server.mjs
# listening on http://127.0.0.1:8080
```

`PORT=8081 node server.mjs` changes the port.
`DOUBAO_UID=<uid> node server.mjs` picks a vault account (default: first).

## Endpoints

- `GET /health` — `{ ok: true, account, uid, queue_depth, running, running_ids, results, log_bytes }`
- `GET /v1/models` — OpenAI model list (`doubao-<id>`, with name / rate / context)
- `POST /v1/chat/completions` — OpenAI chat completions, stream and non-stream
- `POST /v1/tasks` — submit an asynchronous office task; returns `202` and `{ id, status }`
- `GET /v1/tasks?status=&limit=&cursor=` — task list, newest first (see below)
- `GET /v1/tasks/:id` — query status/result
- `DELETE /v1/tasks/:id` — cancel if queued, or best-effort abort the local request if running
- `GET /v1/tasks/:id/stream` — server-sent events for one task; closes on terminal state

### Task list

`GET /v1/tasks` returns `{ object: 'list', data, next_cursor, limit }`. Each item has
`id`, `status`, `created_at`, `updated_at`, `model` and a scrubbed `summary`
(the last user message, first 200 chars); it never carries the full request body.
`limit` defaults to 20 and is capped at 100. `status` filters by task status.
`cursor` is the `id` of the last item on the previous page; `next_cursor` is
`null` when there is no next page. An unknown cursor answers `400`
`invalid_cursor` rather than silently restarting from the beginning.

### Errors

A failed request passes the upstream status and error body through: a plugin
`400 incompatible_task_mode` reaches the caller as `400` with
`error.code = 'incompatible_task_mode'`, not as a generic `502 gateway request
failed`. `POST /v1/tasks` validates `model` and `messages` up front and answers
`400` with `error.field` naming the missing one.

A task request uses the regular chat body (`model`, `messages`, optional
`doubao_enable_sandbox` / `doubao_task_input`). Task mode is enabled by the
endpoint. Results are accumulated and persisted locally. The gateway uses the
same plugin loader and `chat()` SSE path as regular calls, so per-account
serialization still applies. Task responses persist the decoded assistant
body, progress updates, and 10020 artifact metadata. A 10082 clarification is
stored as `clarification_required` with its `clarify_id` and questions; the task
is not automatically resumed.

Task requests run in a separate queue (lane) from normal conversations on the
same account, so a long task no longer blocks a chat request that arrives after
it. Within a lane requests stay strictly serial. The task lane keeps its own
minimum gap between upstream requests, default 3 s, set by
`DOUBAO_TASK_MIN_GAP_MS` (0 disables it). Upstream parallel task execution is
still not implemented: `TaskStore` runs one task at a time.

`GET /v1/models` reuses the plugin session's model catalog, which is cached for
300 s on the session (`DesktopSession.models`). Chat and model listing therefore
share one cache instead of hitting upstream separately. If a refresh fails the
gateway serves the last good list; if there has never been one, it returns an
error as before.

On restart, persisted `queued` and `running` tasks become `interrupted` and are
never automatically re-dispatched. Cancelling a running request only aborts the
local request; the upstream may continue, so its stopped state is not claimed.
Terminal records are pruned after `DOUBAO_TASK_RETENTION_DAYS` days (default 7,
clamped to 1-365). Pruning runs once at startup and then on a timer
(`DOUBAO_GATEWAY_PRUNE_INTERVAL_MS`, default 5 min, `0` disables the timer; it
is unref'd so it never keeps the process alive), never on a request path: a
`GET` poll stays O(1) instead of walking the data directory.

The queue is bounded on both depth and bytes. A submit that would exceed
`DOUBAO_GATEWAY_QUEUE_DEPTH` (default 50) queued tasks or
`DOUBAO_GATEWAY_QUEUE_BYTES` (default 256 MiB) of queued request bodies is
rejected with `429` (`error.type: queue_full`) instead of being held in memory;
`0` disables either limit. Queued bodies count against the byte limit only
until the task starts.

`POST /v1/tasks` honours an `Idempotency-Key` header: the same key with the same
body returns the existing task instead of starting a second one, and the same
key with a different body gets `409` (`error.type: idempotency_conflict`). Keys
are capped at 256 characters (`400` beyond that), survive restarts with the task
record, and expire together with it in the retention prune.

Data is stored in `DOUBAO_GATEWAY_DATA` or
`$XDG_STATE_HOME/magpie-doubao-gateway` (default `~/.local/state/...`) with
owner-only directory/file permissions. The request body limit is configurable
with `DOUBAO_GATEWAY_MAX_BODY_BYTES` (default 2 MiB, max 20 MiB).

### Task event stream

`GET /v1/tasks/:id/stream` opens one SSE connection and pushes every event for
that task, then ends the response by itself once the task reaches a terminal
state (`succeeded`, `failed`, `cancelled`, `interrupted`,
`clarification_required`). A client that connects late still gets everything
that already happened: the handler replays the event log before forwarding live
events, ordered by `seq`.

Each frame is `event: task` with one JSON `data` line. Every event carries
`seq`, `at` (ISO timestamp), `task_id` and `type`:

```
event: task
data: {"seq":3,"at":"2026-12-06T06:05:34.131Z","task_id":"...","type":"progress","progress":["步骤 1"]}
```

`type` is one of `status` (`{ status, started_at? }`), `progress`
(`{ progress }`), `artifacts` (`{ artifacts }`), `clarification`
(`{ clarification }`), `cancellation` (`{ cancellation }`), or `terminal`
(`{ status, result? | error? | clarification? | cancellation? }`). `progress`
and `artifacts` are full snapshots, so the last one you receive is always the
current value. The server sends `: keepalive` every 15 s.

Each connection has its own output buffer. When the socket cannot take more
(the response stream returns `false`), further frames — keepalives included —
wait for `drain` instead of piling up in the gateway. A client that stops
reading altogether is disconnected once its backlog passes
`DOUBAO_GATEWAY_STREAM_BUFFER_BYTES` (default 8 MiB); only the connection and
its subscription go, the task keeps running.

**Disconnecting the stream does not cancel the task.** The task keeps running in
the store's queue; use `DELETE /v1/tasks/:id` to stop it.

### Event log

Every task event is also appended to a JSONL file under
`$DOUBAO_GATEWAY_DATA/events/<task-id>.jsonl`, one event per line, scrubbed with
the same rules as task results (tokens, signatures, cookies). That log is what
makes progress survive a restart: on startup the gateway folds the log back into
each task record, so `GET /v1/tasks/:id` and the stream endpoint both show
progress recorded before the process died. A running task still becomes
`interrupted` and is never re-dispatched.

Each log rotates once at `DOUBAO_GATEWAY_EVENT_LOG_BYTES` (default 1 MiB, max
256 MiB): the current file is renamed to `<task-id>.jsonl.1` and a fresh one is
started, so a task keeps at most two generations. Logs are deleted together with
their task record by the retention prune. Permissions are `0600` for files and
`0700` for the directory, matching the task files.

If the log cannot be written, the task itself still completes and its record is
still persisted; only replay and `GET` recovery lose progress for that run.

The optional MCP stdio server exposes `doubao_submit_task`, `doubao_get_task`,
`doubao_cancel_task`, `doubao_list_tasks`, and `doubao_wait_task`. Run it beside
the HTTP gateway with `node mcp-stdio.mjs`; `DOUBAO_GATEWAY_URL` selects a
non-default gateway URL. `doubao_wait_task` polls until the task reaches a
terminal state or `timeout_ms` (default 60 s, max 10 min) expires. Gateway
errors are passed through to the tool result instead of a fixed string, and
`ping` / `resources/list` are answered. It communicates with the running
gateway rather than loading another plugin session, so it shares the gateway's
account/session serialization.

## Examples

```sh
curl http://127.0.0.1:8080/v1/models

curl http://127.0.0.1:8080/v1/chat/completions -H 'content-type: application/json' -d '{
  "model": "doubao-auto",
  "stream": false,
  "messages": [{ "role": "user", "content": "请只回一个字：好" }]
}'

# Cloud-sandbox office task
curl http://127.0.0.1:8080/v1/chat/completions -H 'content-type: application/json' -d '{
  "model": "doubao-auto",
  "stream": false,
  "doubao_office_task": true,
  "doubao_enable_sandbox": true,
  "messages": [{ "role": "user", "content": "请列出当前目录下的文件，只列文件名。" }]
}'
```

Extra request fields (top level or in `extra_body`): `doubao_office_task`,
`doubao_enable_sandbox`, `doubao_task_input`.

## Environment variables

Every knob, with the value used when the variable is unset.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `8080` | Listen port (`127.0.0.1` always). |
| `DOUBAO_UID` | first vault account | Which vault account to serve. |
| `DOUBAO_WORK_VAULT` | plugin's own default | Vault directory the plugin reads credentials from. |
| `DOUBAO_WORK_CACHE` | plugin's own default | Where conversation-lease records live (cleanup bookkeeping). |
| `DOUBAO_GATEWAY_DATA` | `$XDG_STATE_HOME/magpie-doubao-gateway` (≈ `~/.local/state/…`) | Task records and the event log. |
| `DOUBAO_GATEWAY_MAX_BODY_BYTES` | 2 MiB (max 20 MiB) | Request body limit; larger bodies get `413`. |
| `DOUBAO_GATEWAY_TOKEN` | unset (no auth) | When set, every `/v1/*` request needs `Authorization: Bearer <token>`, else `401`. `/health` never needs it. |
| `DOUBAO_GATEWAY_EVENT_LOG_BYTES` | 1 MiB (max 256 MiB) | Per-task event log size before it rotates once. |
| `DOUBAO_GATEWAY_QUEUE_DEPTH` | 50 | Queued tasks allowed before `429`; `0` disables. |
| `DOUBAO_GATEWAY_QUEUE_BYTES` | 256 MiB | Queued request bodies allowed in total before `429`; `0` disables. |
| `DOUBAO_GATEWAY_STREAM_BUFFER_BYTES` | 8 MiB | Per-SSE-connection backlog before the slow client is disconnected. |
| `DOUBAO_GATEWAY_PRUNE_INTERVAL_MS` | 300000 | Retention prune interval; `0` disables the timer (startup prune still runs). |
| `DOUBAO_TASK_RETENTION_DAYS` | 7 (1–365) | How long finished task records and logs are kept. |
| `DOUBAO_TASK_MIN_GAP_MS` | 3000 | Minimum gap between task-lane upstream requests; `0` disables it. |
| `DOUBAO_MIN_GAP_MS` | 0 | Same, for the normal-chat lane. |
| `DOUBAO_GATEWAY_URL` | `http://127.0.0.1:$PORT` | Gateway address the MCP stdio server talks to. |

## Notes

- No credentials live in this folder; the plugin reads its own vault.
- The gateway binds only to `127.0.0.1` — do not expose it publicly.
- Task mode is incompatible with OpenAI `tools` / non-`text` `response_format`.

## Origin and request guards

Every request that carries an `Origin` header must come from a loopback page:
`http://127.0.0.1`, `http://localhost`, or `http://[::1]`, on any port. Any
other Origin gets `403` and the request never reaches the plugin or the
upstream. Requests without an `Origin` header (curl, Node clients, the MCP
stdio server) pass through as before. This stops a random page in your browser
from spending your Doubao quota through the local gateway.

`POST /v1/tasks` and `POST /v1/chat/completions` only accept
`content-type: application/json`; anything else gets `415` before the body is
read. `application/json; charset=utf-8` is fine.

Set `DOUBAO_GATEWAY_TOKEN` to also require a bearer token on `/v1/*`:

```sh
DOUBAO_GATEWAY_TOKEN=secret node server.mjs
curl -H 'Authorization: Bearer secret' http://127.0.0.1:8080/v1/models
```

Missing or wrong token gets `401`; `/health` is exempt. With the variable
unset nothing is checked, so the zero-config `curl` examples above still work.
The MCP stdio server reads the same variable and sends the header itself.
