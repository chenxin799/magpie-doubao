# Changelog

## 0.2.5 - 2026-12-07

**修复**

- `provider.models` 不再每次强制刷新目录：默认读会话上的 300 秒缓存（失败后 10 分钟退避）。显式刷新入口：环境变量 `DOUBAO_MODELS_REFRESH=1`，或 `auth.loader()` 返回的 `catalog({ refresh: true })`。
- 409 澄清暂存的 rawBlock 加了 30 分钟有效期：过期的 `clarify_id` 回 `410 clarify_expired`，不再拿旧 block 回填一个已经没有任务接续的请求；调用方自带 `raw_block` 时不受此限。
- `session.ready()` 重读保管库的间隔从 60 秒收到 15 秒（`READY_TTL_MS`）：重新登录后新 Cookie 最多等十几秒就生效。
- 临时会话补扫的单飞守卫改为比对这次起的 promise，不再依赖会被重写的实例字段 `this.sweep`；补扫中途又有人 `begin()` 时守卫能被正确重置。
- 删掉几处没人用的代码：`index.mjs` 里未使用的 `importDesktop`、`prepared.ignored`、没人调的 `closeVerifyWindow` / `hasVerifyWindow` 及只给它们用的 `userClosed`。`baseURL` / `apiKey` 字面量收进 `lib/models.mjs` 的 `API_BASE`。

**新增：会话复用（插件侧）**

- 同一段对话的后续轮次现在复用同一个豆包会话：第二轮起不再每轮新建会话，而是带上已拿到的 `conversation_id`（`need_create_conversation=false`），`last_message_index` 接着上一轮。对你来说，连问同一件事时首字响应更快，也更省建会话的开销。
- 实现上只有一句话：上一轮结束时就把「下一轮要查的键」存进注册表，写入后接一次过期清理。
- 已知限制：插件每轮结束会删掉它正在复用的那个会话，复用依赖上游短时间内仍保留上下文这一行为；上游偶发的 `replaced_stream` 撤回会让当轮断链，下一轮会自动新建会话继续。

**网关新增（网关只在仓库里，不随 npm 包安装）**

- 异步任务接口新增 `GET /v1/tasks` 任务列表（按状态过滤、分页）；`GET /health` 新增队列深度、运行中任务数与日志字节；MCP 工具从 3 个增加到 5 个（新增 `doubao_list_tasks`、`doubao_wait_task`，丢了任务 id 也能找回来、等出终态）。
- 提交任务支持 `Idempotency-Key`：网络重试带同一个键重复提交，返回同一个任务 id，不会跑两遍；同一个键配了不一样的 body 则回 `409`。
- 队列新增深度与字节上限（默认 50 个 / 256 MiB，`DOUBAO_GATEWAY_QUEUE_DEPTH` / `DOUBAO_GATEWAY_QUEUE_BYTES` 可调），超了回 `429`；慢客户端 SSE 积压超 8 MiB 会被断开（`DOUBAO_GATEWAY_STREAM_BUFFER_BYTES` 可调）；过期清理改为进程启动加定时器（`DOUBAO_GATEWAY_PRUNE_INTERVAL_MS` 可调，设 0 关掉定时器）。

**网关安全**

- 非 loopback 的 `Origin` 一律 `403`：浏览器里别的网页不能再借你的网关花额度。
- `POST` 的 content-type 必须是 JSON，否则 `415`。
- 设置 `DOUBAO_GATEWAY_TOKEN` 后，所有 `/v1/*` 需要 Bearer token（`/health` 不需要）；不设则零配置照常使用。

**网关错误**

- 上游的真实状态码与错误体原样透传（原来一律压成 `502`）：排错时能看到豆包真正说什么，而不是一个笼统的网关错误。
- 提交时缺 `model` 或 `messages` 直接回 `400` 并指出缺哪个字段，不用再猜。

**测试与 CI**

- 插件测试 311 → 379 条、网关 33 → 59 条；CI 每次 push / PR 都跑两套测试（Node 20/22/24），发布前也跑；actions 钉到具体 SHA；GitHub Packages 镜像拆成独立 job。

## 0.2.4 - 2026-12-07

**修复（相对 0.2.3）**

- 撤掉 0.2.3 的保管库自动迁移：`magpie-doubao-work-auth` 同时也是上游 miaocell 包的目录名，自动复制等于把上游的账号搬到本包名下。现在只用自己的 `magpie-doubao` 目录，不做自动迁移；0.2.2 及更早版本升级后重新登录一次即可。
- 发布工作流修复：`permissions` 只能写在 job/workflow 级，0.2.3 里的 step 级写法让整份工作流失效、0 秒失败；已改回 job 级。
- perf 回归测试的墙钟阈值改成同一负载下的串行基线（CI 高负载下原来会误报，拦住发布）；发布门禁在测试失败时打印具体失败用例，不再只留尾部 25 行。

**0.2.3 起的安全与元数据（沿用）**

**安全（破坏性变更）**

- 附件不再接受本地路径和 `file://`：图片与文件只接受 `data:` URL、带 `filename` 的裸 base64 和公网 `http(s):` 地址。
- 下载回来的图片必须嗅探为 png / jpeg / webp / gif，类型不符即拒绝，不再只信响应头声明的类型。
- 私网、回环、链路本地地址和 `localhost` 一律拒绝；重定向要重新校验且禁止 `https`→`http` 降级；`/fetch_file` 的下载地址同样走这条公网守卫。

**元数据**

- `description` / `magpie.summary.en` / `magpie.summary.zh` 与 registry 条目不再声称随包附带本地网关，改为说明网关在仓库里、`magpie plugin add magpie-doubao` 不会安装它。
- summary 补上「非官方，风险自负」，以及登录（桌面版 cookie 库 + Local Storage / 临时 profile 经 CDP）、存储（插件自己的加密保管库）、主机（只与 doubao.com 及豆包返回的上传主机通信）三句说明。

**修复**

- `gateway/routes.mjs` 的流式转发改用 `pipeline`，上游流中途报错不再以未处理的 `error` 事件打崩网关进程——同一账号正在跑的长时间任务不再跟着丢。新增 `gateway/test/stream-error.test.mjs` 回归测试（进程不崩、客户端拿到不完整响应、其他路由照常响应）。
- README 去掉过时的「> 5MB 分片上传未验证」说法与失效的 `../AUDIT.md` 引用。

**杂项**

- 保管库与缓存目录改名为 `magpie-doubao`，与上游 `magpie-doubao-work-auth` 分开；**不做自动迁移**（那个目录名也是上游包的目录，复制等于搬走上游账号），0.2.2 升上来的用户重新登录一次即可。环境变量 `DOUBAO_WORK_VAULT` / `DOUBAO_WORK_CACHE` 仍然生效。
- CDP 不再默认扫描 9222–9225，只连接自己启动的浏览器。

## 0.2.2 - 2026-12-06

- **元数据全部改英文**：`description` 用英文一句话说明「agent 通过 magpie 调用豆包工作的云」；`magpie.name` 与 registry 的 `name` 改为 `Doubao Work (Task)`；`magpie.summary.en` 与 registry `summary.en` 以此为唯一口径，`zh` 保留中文。README 保持全英文。功能代码未改动。

## 0.2.1 - 2026-12-06

- **文档与元数据：把「调用豆包工作的云」讲清楚**。仓库根补上 README（之前 GitHub 首页是空的），主线改成「agent 发 OpenAI 请求 → 豆包云沙箱执行 → 结果回流」，配两条流程图（同步对话 / 异步长任务）；`description` 与 `magpie.summary` 同步重写为中英双语。功能代码未改动。

## 0.2.0 - 2026-12-06

- **包名改为 `magpie-doubao`**（原 `magpie-doubao-task-auth`）：npm 包名、registry 条目、README / INSTALL / DELIVERY、网关的 import 路径与说明、发布脚本与 workflow 全部同步；本地插件目录同步改为 `magpie-doubao/`。仓库 `chenxin799/magpie-doubao`。

- **异步任务网关（`gateway/`，零依赖 Node 网关）**：
  - 任务与普通对话分域排队（`DesktopSession.exclusive(task, lane)`）：任务跑几十秒到几分钟，不再把同账号后到的普通对话堵在后面；域内仍然严格串行，`lastRequestAt` 保持全账号视角，任务域默认最小间隔 3 秒（`DOUBAO_TASK_MIN_GAP_MS`）。
  - `/v1/tasks`（提交，202 立即返回）、`GET /v1/tasks/:id`、`DELETE /v1/tasks/:id`，以及任务事件 SSE `GET /v1/tasks/:id/stream`：建连先订阅再回放日志、按 seq 去重，终态后服务端主动断开，**客户端断开不等于取消任务**（取消走 DELETE）。
  - 任务记录与 append-only 事件日志（JSONL）落在 `DOUBAO_GATEWAY_DATA` 或 `$XDG_STATE_HOME/magpie-doubao-gateway`，权限 0600/0700，敏感字段脱敏，超限轮转、按保留期清理；重启后进度可从日志回放，运行中的任务标记 `interrupted` 且不自动重派。
  - `/v1/models` 复用插件会话的 300 秒模型目录缓存，刷新失败退回上一次成功的结果。
  - `mcp-stdio.mjs`：MCP stdio 服务器，暴露 `doubao_submit_task` / `doubao_get_task` / `doubao_cancel_task`。
  - 请求体上限 `DOUBAO_GATEWAY_MAX_BODY_BYTES`（默认 2 MiB，上限 20 MiB），`400` / `413` 分类错误。
  - 并发追加丢事件、半行日志吞掉下一个事件、`persist` 旧快照后落盘、数据目录消失时的 unhandled rejection —— 四个真问题一并修复；网关测试 16 → **31**。

- **发布样式对齐 `magpie-squeeze`**：
  - 新增 `.github/workflows/publish.yml`：推送到 `main` / 手动触发时先跑幂等门禁，再依次执行两套测试（插件 `magpie-doubao/test/*.test.mjs` 与网关 `gateway/test/*.test.mjs`，任一失败即中止）、`npm publish`、以及 repack 成 `@<owner>/magpie-doubao` 后发布到 GitHub Packages。门禁判定「版本已存在」时后续步骤全部跳过，重复推 `main` 不会失败。
  - 新增 `scripts/publish.mjs`：用 `package.json` 的版本号查 `registry.npmjs.org`；`404` 判为未发布，`200` 判为已发布；**网络错误或非 200/404 一律退出非 0**，不把「查不到」当成「未发布」，避免重复发布。
  - `package.json` 补齐 `repository` / `homepage` / `bugs` / `author`（owner `chenxin799`），`keywords` 补全，`files` 白名单补上原本 README 已链接却没随包发布的 `CHANGELOG.md` 与 `CREDITS.md`。
  - README 增加 npm / downloads / magpie / license / platform 徽章，并在显眼位置写清使用边界（任务模式真机请求豆包、风控需人工验证、网关事件日志落盘）；网关 README 补全端点、SSE 事件形状、环境变量表与事件日志位置/轮转。
  - **图标换成 PNG**：新增包根 `icon.png`（512×512 透明底），替换原来的内联 SVG。`lib/icon.mjs`（`auth.icon`）、`package.json` 的 `magpie.icon`、`registry-entry.json` 的 `icon` 三处统一改成同一张 PNG 的 data URI；`files` 纳入 `icon.png`，README 头部改用 `icon.png`。原 `assets/icon.svg` 删除。
  - 门禁脚本与 workflow 不依赖具体版本号，改号即可发布。

### 2026-12-05 进入本版

- **性能优化（只改并行/缓存/调度，不改行为与上游请求形状）**：
  - 登录校验：身份（`/passport/account/info/v2/`）与 launch（`/alice/user/launch`）由串行改并行（`lib/session.mjs`）。
  - 模型菜单：`brief_list` 与 `/chat` SSR 由串行改并行，缓存由 60 秒延长到 300 秒（`lib/session.mjs`）。
  - 会话创建：旧会话补扫（`findOwned` 翻历史列表，线上约 6 秒）改后台跑，不再阻塞发请求；同进程单飞去重，`findOwned` 翻页上限由 100 页收紧到 10 页（`lib/lease.mjs`）。
  - 大文件分片上传：由串行改 3 路并行，`finish` 的 `part:crc` 顺序与串行时一致（`lib/image.mjs`）。
  - 新增 `test/perf.test.mjs`（4 个回归测试，假 fetcher 验证并行度与顺序）；`test/office-task.test.mjs` 补扫断言改为等后台补扫跑完。测试 288 → **292，全部通过**。线上实测：对话 12.7 秒 → 约 9 秒、任务 23.6 秒 → 19.8 秒、6MB 上传 157 秒 → 48.9 秒（上传段 125.8 秒 → 17.7 秒）。

- **任务沙箱开关与任务输入透传**：新增 `doubao_enable_sandbox`（顶层或 `extra_body`，默认 `false`）与 `doubao_task_input`（对象或 JSON 字符串，默认 `{"project_context":{}}`），解决此前 `client_option.enable_sandbox` 写死 `false`、无法开云端沙箱的问题；`sandbox_id` 仍由服务端分配，无法凭空编造，「只开开关不带沙箱 id」是否被接受需线上验证。测试 287 → 288，全部通过。

## 0.1.0 - 2026-12-04

基于 `miaocell/magpie-doubao-work-auth` v0.5.3 建立独立项目 `magpie-doubao`，面向底层 Agent 云端沙箱任务派发场景新增并完善以下能力：

- **长任务传输**：`/chat/completion` 切至自建 `node:https` 流式传输，消除 Node 内置 fetch 的 300 秒静默断流问题，匹配服务端 6 小时任务上限。
- **任务流解码与恢复**：兼容 `10019` 的 `display_content` 与 `content` 双格式；按 `10085` 字节偏移锚点就近插入图片；将进度、工具结果与 `10020` 产物文件归并到 `## 任务执行记录`；支持截断流保底输出（`stream_truncated`）。
- **通用文件上传**：打通 `resource_type: 1` 非图片文件上传通道（支持 `type: "file"` / `file_url` / `input_file`，最高 200MB，> 5MB 自动三阶段分片）。
- **澄清回填**：新增 `lib/ask-human.mjs`，支持流中途 `onAskHuman` 回调及 `POST /v1/doubao/ask_human` 选项回填（自由文本显式报 `free_text_unverified`）。
- **沙箱产物拉取**：新增 `lib/sandbox-files.mjs`，支持 `10020` 产物提取、直链下载、`/alice/message/get_file_url` 过期刷新以及 `POST /v1/doubao/fetch_file`、`POST /v1/doubao/sandbox_files` 路由。
- **租约与生命周期**：完善任务模式延迟清理、`.claim` 恢复与失败判定（仅在确定归属/澄清态带 `X-Magpie-Refused`）。
