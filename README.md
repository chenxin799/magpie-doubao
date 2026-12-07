<div align="center">

<img src="magpie-doubao/icon.png" width="132" height="132" alt="magpie-doubao">

# 🐟 magpie-doubao

### Let an agent on the Magpie gateway call Doubao Work's cloud.

**A Doubao Work cloud-calling provider for the Magpie gateway.**<br>
An agent sends one OpenAI request; Doubao Work runs it in its own cloud sandbox — up to 6 hours, files attached, clarification answered back, artifacts retrieved — with no desktop app and no macOS/Windows requirement.

[![npm](https://img.shields.io/npm/v/magpie-doubao?color=111111&logo=npm&logoColor=white)](https://www.npmjs.com/package/magpie-doubao)
[![downloads](https://img.shields.io/npm/dm/magpie-doubao?color=111111)](https://www.npmjs.com/package/magpie-doubao)
[![magpie](https://img.shields.io/badge/magpie-community%20plugin-blueviolet)](https://usemagpie.ai/docs/plugins)
[![license](https://img.shields.io/badge/license-MIT-111111)](magpie-doubao/LICENSE)
[![platform](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-x64-4F46E5)](#)

**[Core](#-core-calling-doubao-works-cloud-from-an-agent)** &nbsp;·&nbsp; **[Quick start](#-quick-start)** &nbsp;·&nbsp; **[Layout](#-layout)** &nbsp;·&nbsp; **[Async tasks](#-async-tasks-long-work-without-holding-the-agent)** &nbsp;·&nbsp; **[Limits](#-limits)** &nbsp;·&nbsp; **[Publishing](#-publishing)**

> **⚠️ Read this before installing.** This is an unofficial bridge to Doubao Work's **private client protocol**; an upstream change can break it without notice. **Task mode really hits Doubao's servers**: with `doubao_office_task: true` the command runs in Doubao's managed cloud sandbox, the files you attach are uploaded there, and it is charged to your subscription — this is not a local simulation. **Your account can be challenged**: Doubao sometimes asks for manual verification, and until you clear it in a browser the plugin refuses to keep hitting upstream; retrying does not help. **The gateway writes to local disk**: task records and an append-only event log live under `~/.local/state/magpie-doubao-gateway` (or `$DOUBAO_GATEWAY_DATA`) until they age out. Credentials stay in the plugin's own vault and are never written to the gateway folder.

</div>

<br>

## 🎯 Core: calling Doubao Work's cloud from an agent

One line: **the agent sends a normal OpenAI request; the work happens in Doubao's cloud sandbox.** The plugin is a protocol translator — it executes nothing on Doubao's behalf.

```
   agent (Claude / Codex / any OpenAI client)
        │  POST /v1/chat/completions   (interactive chat)
        │  POST /v1/tasks             (async cloud task)
        ▼
   Magpie gateway ──► plugin magpie-doubao ──► Doubao Work private HTTPS
        ▲                                          │
        │                                          ▼
        │                              Doubao's managed cloud sandbox
        │                              · runs commands
        │                              · reads the files you attached
        │                              · up to 6 hours
        │                              · produces images and artifacts
        │                                          │
        └────── SSE progress / 10020 artifacts ◄───┘
```

What happens to a request, in order:

1. **Translate** — `messages`, images, files and `tool_calls` are assembled into Doubao Work's own request body; credentials come from the plugin's vault, never from the client.
2. **Execute** — Doubao's cloud sandbox runs commands, reads attachments, writes files. That step is **on their machines**, billed to your subscription.
3. **Return** — the body streams back, while progress and artifacts take a second path: a synchronous request compacts them into a `## 任务执行记录` section, an async task streams them as SSE and through `GET /v1/tasks/:id`.

Two things live in this repository:

- **The plugin** `magpie-doubao/` (what npm publishes) — the translate and return halves above.
- **The local gateway** `gateway/` — zero-dependency Node on `127.0.0.1:8080`, the OpenAI-compatible surface, plus the **async task API** an agent needs to hand off long work. Async is the point: the agent submits and leaves instead of holding a connection for six hours.

Difference from the listed `doubao-work` package: that one drives the desktop app the way a person does, macOS/Windows only. This one calls Doubao Work's private HTTPS endpoints directly, on any platform, and adds an async task gateway on top.

## 🚀 Quick start

```sh
# 1) install the plugin
magpie plugin add magpie-doubao

# 2) sign in (browser, pasted cookies, or the client's existing vault — pick one)
magpie plugin login doubao

# 3) run the local gateway (optional, but async tasks need it)
cd gateway && node server.mjs        # 127.0.0.1:8080
```

From source:

```sh
git clone https://github.com/chenxin799/magpie-doubao.git
cd magpie-doubao
magpie plugin add ./magpie-doubao
```

Full steps in [INSTALL.md](INSTALL.md); every endpoint in [gateway/README.md](gateway/README.md).

## 🔄 Upgrading from 0.2.4

**How to upgrade** — update the plugin as usual (`magpie plugin add magpie-doubao`). Your vault and cookies carry over; 0.2.4 → 0.2.5 needs no re-login and no directory migration.

**Conversation reuse (plugin)** — follow-up turns in the same conversation now reuse one Doubao session. Nothing to configure; it takes effect on its own. Two known limits: the plugin deletes the session it reused at the end of each turn, and reuse relies on upstream still holding the context briefly afterwards; an occasional upstream `replaced_stream` rollback drops the current turn, and the next turn opens a fresh session automatically.

**When you need to configure something** — `provider.models` now reads a 300-second cache and no longer forces a refresh every time; set `DOUBAO_MODELS_REFRESH=1` or call `catalog({ refresh: true })` to force one. Stashed clarification (the 409 `ask_human` `clarify_id`) now expires after 30 minutes and answers 410 `clarify_expired` past that — callers that sit on a clarification for a long time should handle it.

**Only if you run your own gateway** (from source) — pull the new code and restart. New optional knobs: `DOUBAO_GATEWAY_TOKEN` (once set, `/v1/*` needs a Bearer token; `/health` stays open), queue caps `DOUBAO_GATEWAY_QUEUE_DEPTH` / `DOUBAO_GATEWAY_QUEUE_BYTES`, slow-client disconnect threshold `DOUBAO_GATEWAY_STREAM_BUFFER_BYTES`, and prune interval `DOUBAO_GATEWAY_PRUNE_INTERVAL_MS`. Two new behaviours to watch: any non-loopback `Origin` gets 403, and POST bodies must be `application/json` (otherwise 415) — scripts posting with `text/plain` need updating.

**MCP and error codes** — MCP tools grew from 3 to 5 (`doubao_list_tasks` and `doubao_wait_task` added); purely additive, nothing breaks. The gateway now passes through upstream's real status code and error body (older versions returned 502 for everything), so clients that keyed failure off 502 should judge by the actual status instead. Submissions missing `model` / `messages` get a straight 400 naming the field.

**Nothing to do** — no session data migration, no vault format change, no gateway port or data-directory change. Old call patterns (no token, no `Origin` header, JSON content-type) keep working when no token is set.

## 📁 Layout

| Path | What it is |
| --- | --- |
| `magpie-doubao/` | The plugin package (what npm publishes): `index.mjs` + `lib/` |
| `magpie-doubao/lib/chat.mjs` | `/chat/completions`, `/responses`, `/ask_human`, `/fetch_file`, `/sandbox_files` |
| `magpie-doubao/lib/stream.mjs` | SSE decoding (`10019` / `10020` / `10010` / `10085` / `10082`, truncation recovery) |
| `magpie-doubao/lib/session.mjs` | Account session, cookie jar, per-lane serialization (chat lane / task lane), `node:https` long stream |
| `magpie-doubao/lib/lease.mjs` | Ephemeral conversation leases, crash fallback, deferred task cleanup |
| `gateway/` | Local OpenAI-compatible gateway + async task API + SSE progress + event log |
| `gateway/tasks.mjs` | Task records, in-memory serial queue, state machine, scrubbing, retention |
| `gateway/events.mjs` | Append-only JSONL event log, rotation and replay |
| `gateway/task-stream.mjs` | Task SSE: subscribe before replay, dedupe by seq, close on terminal |
| `scripts/publish.mjs` | Publish gate: asks npm for the `package.json` version, skips if published |
| `DELIVERY.md` / `INSTALL.md` | Delivery checklist / install guide |

## 🧵 Async tasks: long work without holding the agent

A synchronous call suits question-and-answer. What this is built for is **handing off work that takes tens of minutes to hours, and letting the agent move on**:

```
agent                     gateway                      Doubao cloud sandbox
  │  POST /v1/tasks          │                            │
  ├─────────────────────────►│  202 {id, queued}          │
  │  ◄───────────────────────┤  returns at once           │
  │                          │  ── dispatch ─────────────►│  running (up to 6h)
  │  GET /v1/tasks/[id]/stream│                            │
  ├─────────────────────────►│  ◄──── SSE progress ───────┤
  │  ◄── event: task ────────┤                            │
  │      (disconnect keeps it running)                    │
  │  ◄── terminal ───────────┤  terminal; server closes   │
```

Semantics worth not confusing:

- **Submit and return** — `202`. The task runs on the gateway's in-memory serial queue and is never dispatched twice.
- **Disconnect ≠ cancel** — dropping the SSE stream only unsubscribes. Stopping a task takes `DELETE`; cancelling a running task aborts the local request only, and **whether upstream stopped is unknown**, so it is recorded as `interrupted` rather than claimed as success.
- **Restart keeps the record** — task records and the event log are on disk. After a restart, `queued` / `running` become `interrupted` and are **never re-dispatched** (re-running a half-hour task is worse than a failure).
- **Chat is never blocked** — tasks and normal chat sit in separate queues, so a 20-minute task does not hold up the next conversation on the same account.

Usage:

```sh
curl -X POST http://127.0.0.1:8080/v1/tasks \
  -H 'content-type: application/json' \
  -d '{"model":"doubao-...","messages":[{"role":"user","content":"summarize this CSV"}]}'
# 202 → {"id":"...","status":"queued"}

curl http://127.0.0.1:8080/v1/tasks/<id>            # state and result
curl -N http://127.0.0.1:8080/v1/tasks/<id>/stream  # live progress (SSE)
curl -X DELETE http://127.0.0.1:8080/v1/tasks/<id>  # cancel
```

- **MCP** — `gateway/mcp-stdio.mjs` exposes `doubao_submit_task` / `doubao_get_task` / `doubao_cancel_task` / `doubao_list_tasks` / `doubao_wait_task`, so an agent can use them as tools directly.

Endpoints, event shapes and every environment variable are in [gateway/README.md](gateway/README.md).

## 🧭 Limits

- **Where it runs** — tasks execute in **Doubao's managed cloud sandbox**: it cannot see your machine's files and does not drive a "cloud computer". To analyse material, send it as an attachment.
- **One-shot conversations** — an office task opens a new conversation each time and does not reuse context; it cannot be combined with OpenAI `tools` or a non-`text` `response_format` (`400 incompatible_task_mode`).
- **Not verified against the real service** — the >5MB three-stage upload is verified against the real service (a 6MB file uploaded successfully, see `DELIVERY.md`); the field name for a `10082` free-text answer was never captured, so free-text answers are refused rather than guessed.
- **Platform** — the plugin itself is cross-platform; browser sign-in and reading the client vault depend on Windows/macOS browser and client paths, so Linux keeps only "paste cookies".

## 📊 Quality

Two suites, both run in CI:

```sh
node --test "magpie-doubao/test/"*.test.mjs   # plugin, 378
node --test "gateway/test/"*.test.mjs         # gateway, 59
```

## 🚢 Publishing

Pushing to `main` publishes automatically (`.github/workflows/publish.yml`). A release is a version bump **and** a changelog entry; the pipeline refuses to publish a bump that forgets either.

**The gate** (`scripts/publish.mjs`) runs before any network call is spent, so a bad bump fails in seconds instead of shipping:

- **Metadata** — `description`, `magpie.name`, `magpie.summary.en` must be present and free of CJK characters, and `zh` must be present too. (A half-translated `description` shipped in 0.2.0 — this is the guard for it.)
- **Changelog** — the newest `##` heading in `CHANGELOG.md` must name the `package.json` version.
- **Files** — every relative link in the package README must be covered by `files`, or the tarball would ship a link to a file it does not contain.
- **Registry** — only `200` (already published → skip everything) and `404` (publish) are answers. A `5xx`, a rate-limit or a network error exits non-zero: "unknown" is never treated as "not published", because that turns a blip into a duplicate publish.

**The pipeline**, once the gate says publish:

1. both suites — plugin (378) and gateway (59); any failure aborts before anything is published;
2. `npm pack --dry-run --json` and a check that the tarball matches `files` exactly — nothing missing, nothing from `test/` or `assets/` sneaking in;
3. `npm publish` to npmjs;
4. repack as `@<owner>/magpie-doubao` for the repo's Packages tab.

Run the gate locally any time; it never publishes:

```sh
node scripts/publish.mjs
```

Releasing:

```sh
# 1) bump the version
node -e 'const f="magpie-doubao/package.json",fs=require("fs"),p=JSON.parse(fs.readFileSync(f));p.version="0.2.5";fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n")'

# 2) add the changelog heading — the gate compares it to the version
#    ## 0.2.5 - YYYY-MM-DD

# 3) verify, then push
node scripts/publish.mjs && git commit -am "0.2.5: <one-line change>" && git push
```

Commit messages use `version: one-line change`; pipeline-only changes use `ci:` and skip the publish path entirely because the version does not move.

## 📄 License

MIT. Sign-in, model parsing, quota/check-in, session management and the base stream protocol derive from [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth); see [CREDITS.md](magpie-doubao/CREDITS.md) and [LICENSE](magpie-doubao/LICENSE).