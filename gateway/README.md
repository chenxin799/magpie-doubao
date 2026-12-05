# Doubao gateway (Node)

Zero-dependency local gateway for the `magpie-doubao-task-auth` plugin.
It serves the plugin as an OpenAI-compatible API on `http://127.0.0.1:8080`,
so any OpenAI-compatible client can use the Doubao Work subscription
without Magpie installed.

## Run

```sh
# 1. Log in once (creates the plugin vault under ~/.config/magpie-doubao-work-auth/)
magpie plugin add /path/to/magpie-doubao-task-auth
magpie plugin login doubao

# 2. Start the gateway
node server.mjs
# listening on http://127.0.0.1:8080
```

`PORT=8081 node server.mjs` changes the port.
`DOUBAO_UID=<uid> node server.mjs` picks a vault account (default: first).

## Endpoints

- `GET /health` — `{ ok: true, account, uid }`
- `GET /v1/models` — OpenAI model list (`doubao-<id>`, with name / rate / context)
- `POST /v1/chat/completions` — OpenAI chat completions, stream and non-stream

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

## Notes

- No credentials live in this folder; the plugin reads its own vault.
- The gateway binds only to `127.0.0.1` — do not expose it publicly.
- Task mode is incompatible with OpenAI `tools` / non-`text` `response_format`.
