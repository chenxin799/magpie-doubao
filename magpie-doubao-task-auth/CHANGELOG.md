# Changelog

## Unreleased - 2026-12-05

- **性能优化（只改并行/缓存/调度，不改行为与上游请求形状）**：
  - 登录校验：身份（`/passport/account/info/v2/`）与 launch（`/alice/user/launch`）由串行改并行（`lib/session.mjs`）。
  - 模型菜单：`brief_list` 与 `/chat` SSR 由串行改并行，缓存由 60 秒延长到 300 秒（`lib/session.mjs`）。
  - 会话创建：旧会话补扫（`findOwned` 翻历史列表，线上约 6 秒）改后台跑，不再阻塞发请求；同进程单飞去重，`findOwned` 翻页上限由 100 页收紧到 10 页（`lib/lease.mjs`）。
  - 大文件分片上传：由串行改 3 路并行，`finish` 的 `part:crc` 顺序与串行时一致（`lib/image.mjs`）。
  - 新增 `test/perf.test.mjs`（4 个回归测试，假 fetcher 验证并行度与顺序）；`test/office-task.test.mjs` 补扫断言改为等后台补扫跑完。测试 288 → **292，全部通过**。线上实测（见 `../AUDIT.md` §12.3）：对话 12.7 秒 → 约 9 秒、任务 23.6 秒 → 19.8 秒、6MB 上传 157 秒 → 48.9 秒（上传段 125.8 秒 → 17.7 秒）。

- **任务沙箱开关与任务输入透传**：新增 `doubao_enable_sandbox`（顶层或 `extra_body`，默认 `false`）与 `doubao_task_input`（对象或 JSON 字符串，默认 `{"project_context":{}}`），解决此前 `client_option.enable_sandbox` 写死 `false`、无法开云端沙箱的问题；`sandbox_id` 仍由服务端分配，无法凭空编造，「只开开关不带沙箱 id」是否被接受需线上验证（见 `../AUDIT.md`）。测试 287 → 288，全部通过。

## 0.1.0 - 2026-12-04

基于 `miaocell/magpie-doubao-work-auth` v0.5.3 建立独立项目 `magpie-doubao-task-auth`，面向底层 Agent 云端沙箱任务派发场景新增并完善以下能力：

- **长任务传输**：`/chat/completion` 切至自建 `node:https` 流式传输，消除 Node 内置 fetch 的 300 秒静默断流问题，匹配服务端 6 小时任务上限。
- **任务流解码与恢复**：兼容 `10019` 的 `display_content` 与 `content` 双格式；按 `10085` 字节偏移锚点就近插入图片；将进度、工具结果与 `10020` 产物文件归并到 `## 任务执行记录`；支持截断流保底输出（`stream_truncated`）。
- **通用文件上传**：打通 `resource_type: 1` 非图片文件上传通道（支持 `type: "file"` / `file_url` / `input_file`，最高 200MB，> 5MB 自动三阶段分片）。
- **澄清回填**：新增 `lib/ask-human.mjs`，支持流中途 `onAskHuman` 回调及 `POST /v1/doubao/ask_human` 选项回填（自由文本显式报 `free_text_unverified`）。
- **沙箱产物拉取**：新增 `lib/sandbox-files.mjs`，支持 `10020` 产物提取、直链下载、`/alice/message/get_file_url` 过期刷新以及 `POST /v1/doubao/fetch_file`、`POST /v1/doubao/sandbox_files` 路由。
- **租约与生命周期**：完善任务模式延迟清理、`.claim` 恢复与失败判定（仅在确定归属/澄清态带 `X-Magpie-Refused`）。
