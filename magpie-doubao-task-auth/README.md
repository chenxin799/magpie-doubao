# magpie-doubao-task-auth

**无需安装豆包客户端，让底层 Agent 通过 magpie 网关调用豆包对话与云端沙箱任务模式。**

基于 MIT 开源项目 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth) 构建，针对「底层 Agent 派发云端沙箱工作任务」补全了长连接传输、非图片附件上传、澄清回填与产物下载闭环。

## 核心能力

- **对话与工具调用**：OpenAI `/v1/chat/completions` 与 Codex `/v1/responses`，支持流式、推理档位与 `tool_calls`。
- **图片与文件附件**：
  - 图片（png / jpeg / webp / gif，≤ 20MB）：通过 `image_url`（`data:` / `http(s):` / 本地路径）上传。
  - 非图片文件（PDF / Word / TXT / ZIP 等，≤ 200MB，> 5MB 自动走三阶段分片上传）：Chat Completions 支持 `type: "file"` / `type: "file_url"`，Responses 支持 `input_file`。
- **云端沙箱工作任务（`doubao_office_task: true`）**：
  - 底层 Agent 在请求顶层或 `extra_body` 传入 `doubao_office_task: true`，由豆包云端沙箱执行命令、读取上传附件、读写文件并生成图片。
  - `doubao_enable_sandbox: true`（顶层或 `extra_body`，默认 `false`）把 `client_option.enable_sandbox` 置为 `true`；`doubao_task_input`（对象或 JSON 字符串，默认 `{"project_context":{}}`）透传 `task_input_json`，用于续跑已有沙箱工作区时带上 `agents_md` / `home_dir` 等环境信息。注意：只开沙箱开关、不带服务端分配的 `sandbox_id` 是否被接受，尚未线上验证。
  - `/chat/completion` 走自建 `node:https` 流式传输，规避 Node 内置 fetch 的 300 秒静默断流，对齐上游 6 小时任务上限。
  - 正文与进度/结果分离，末尾通过 `## 任务执行记录` 交付 `### 进度`、`### 工具结果`（兼容 `display_content` 与 `content` 两种格式）以及 `### 产物文件`（`10020` 下载链接与 `uri`）；意外截断时保留已收到的正文/图片并附 `stream_truncated` 标记。
- **澄清回填（`10082`）**：支持流中途 `onAskHuman` 回调旁路回填，或返回 `409 task_interaction_required`（含 `clarify_id` 与 `questions`）后调用 `POST /v1/doubao/ask_human` 按选项回填（自由文本答案因抓包未出现字段名，传入会明确报 `400 free_text_unverified`）。
- **沙箱产物拉取**：支持直接下载 `10020` 返回的签名 HTTPS 链接，或调用 `POST /v1/doubao/fetch_file`（过期时自动通过 `/alice/message/get_file_url` 刷新下载链接）及 `POST /v1/doubao/sandbox_files`。
- **多账号、额度与风控**：DPAPI / AES-256-GCM 加密保管库、多账号冷却隔离、临时会话租约与延迟清理、只读签到状态展示（与现有 `%LOCALAPPDATA%\magpie-doubao-work-auth` 保管库目录兼容，已导入账号可直接复用）。

## 边界说明

- **执行位置**：任务跑在豆包云端托管沙箱内，看不到本机文件，也不驱动「云电脑」设备；需要分析资料请随消息或文件附件传入。`client_option.enable_sandbox` 默认 `false`，可用 `doubao_enable_sandbox: true` 打开（线上是否接受「只开开关不带沙箱 id」待验证，见审计 `../AUDIT.md`）。
- **一次性会话**：工作任务每次都会新建会话，不复用上下文；禁止与 OpenAI `tools` 或非 `text` 的 `response_format` 同用（返回 `400 incompatible_task_mode`）。
- **未覆盖真网的场景**：> 5MB 三阶段分片上传仅完成模拟单测覆盖；`10082` 澄清自由文本答案字段名尚未捕获，暂不支持自由文本作答。

## 测试与目录

零外部依赖（Node.js ≥ 20）：

```sh
node --test "test/*.test.mjs"
```

| 路径 | 说明 |
| --- | --- |
| `index.mjs` | magpie 插件入口（`config` / `auth` / `provider`） |
| `lib/chat.mjs` | `/chat/completions`、`/responses` 及 `/ask_human`、`/fetch_file`、`/sandbox_files` 端点 |
| `lib/protocol.mjs` | OpenAI ↔ 豆包请求体组装（含工作任务字段与附件收集） |
| `lib/stream.mjs` | SSE 事件流解码（`10019`、`10020`、`10010`/`10084`/`10085`、`10082` 与截断恢复） |
| `lib/session.mjs` | 账号会话、Cookie jar、串行锁与 `node:https` 长流传输 |
| `lib/image.mjs` / `lib/image-source.mjs` | 图片（20MB）与通用文件（200MB / 5MB 分片）上传 |
| `lib/ask-human.mjs` | `10082` 澄清问题抽取与选项回填构造 |
| `lib/sandbox-files.mjs` | `10020` 产物解析、`/alice/message/get_file_url` 刷新与下载、`/alice/office/file_sync/get_files` 查询 |
| `lib/lease.mjs` | 临时会话租约、崩溃兜底与任务延迟清理 |

## 许可与致谢

MIT License。核心认证、模型解析、额度/签到、会话管理与基础流协议源自 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)，详见 [CREDITS.md](CREDITS.md) 与 [LICENSE](LICENSE)。
