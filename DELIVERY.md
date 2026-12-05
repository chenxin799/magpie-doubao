# 交付清单 — magpie-doubao-task-auth（任务增强版，v0.1.0）

交付日期：2026-12-05。交付物：`magpie-doubao-task-auth/`（插件）、
`gateway/`（Node 网关）、`INSTALL.md`、`DELIVERY.md`（本文件）。
完整审计见 `../AUDIT.md`（§1–§12）。

## 线上验证过的内容（2026-12-05，真实账号，Node 直调插件）

| 项目 | 结果 |
|---|---|
| 登录 + 额度 | Magpie 登录成功；订阅 5 / 16,200 积分，活动赠送 369 / 2,400，今日已签到，连续 6 天 |
| 模型目录 | **18 个模型**（自动、豆包 2.1 Lite/Pro、DeepSeek V4.1 Flash/V4 Pro、Kimi K3/K3.1 Pro/高速、GLM 5.3/5.3 Flash/5.4、Qwen 3.8 Flash/Max、Qwen 4 Max、MiniMax M4、Step 5、MiMo V2.6 Pro/Flash），倍率 0.01x–1.48x，上下文 256K–300K |
| 普通对话 | HTTP 200，约 9 秒（“请只回一个字：好” → “好”；优化前 12–14 秒） |
| 工作任务 | HTTP 200，约 20 秒，云端执行 `ls` 并返回 `## 任务执行记录`（优化前 21–24 秒） |
| 沙箱开关 | `doubao_enable_sandbox: true`（不带 `sandbox_id`）HTTP 200，28.8 秒，服务端接受 |
| >5MB 上传 | **通过**：6,074,069 字节文本文件上传成功（上传 17.7 秒，总计 48.9 秒；优化前上传 125.8 秒、总计 157 秒），沙箱内模型读到文件并原样复述了唯一标记 |
| Node 网关 | `GET /v1/models` 返回 18 个模型；`POST /v1/chat/completions` 非流式 200、流式 SSE 200（含 `[DONE]`）；工作任务 200，22.9 秒 |
| 单元测试 | `node --test "test/*.test.mjs"`：**292 通过，0 失败**（含新增的 4 个性能回归测试） |

## 性能优化（2026-12-05 晚，相对上表的基线）

只改并行 / 缓存 / 调度，不改行为与上游请求形状（详见插件 `CHANGELOG.md` 与 `../AUDIT.md` §12）：

| 瓶颈（线上基线） | 改法 | 预期效果 |
|---|---|---|
| 登录校验 1.7 秒 | 身份与 launch 并行发 | `sessionReady` 1.7 秒 → 约 1.1–1.7 秒（单次运行有网络噪声） |
| 模型菜单 3.4 秒 | `brief_list` 与 `/chat` 并行发；缓存 60 秒 → 300 秒 | `models` 3.4 秒 → 约 2.4–3.3 秒；5 分钟内重复调用约 0 秒 |
| 建会话 9.6 秒 | 旧会话补扫改后台跑，不阻塞发请求 | `leaseBegin` 约 11 秒 → **2.4 秒** |
| 6MB 上传 157 秒（上传 125.8 秒） | 分片 3 路并行，`finish` 顺序不变 | 上传段 125.8 秒 → **17.7 秒**，总计 157 秒 → **48.9 秒** |

**以上均为 2026-12-05 晚线上实测**（Node 直调，同一账号；详见
`../AUDIT.md` §12.3）：普通对话 12.7 秒 → 约 9 秒，工作任务
23.6 秒 → 19.8 秒，6MB 上传 157 秒 → 48.9 秒。离线验证同样通过：
新增 `test/perf.test.mjs` 4 个测试全过，全套 `node --test` 292 通过、
0 失败。

## Magpie 只显示 auto 的原因（已查明）

不是账号问题。`doubao-auto` 是插件未登录时的**占位模型**
（`lib/models.mjs` 的 `buildModels()`）；登录后 Magpie 应通过
`provider.models` 钩子刷新为完整目录。线上实测该账号有 18 个模型。
若在自己电脑上登录后仍只看到 auto，跑一次
`magpie provider test doubao` 再看 `magpie models`。

## 仍未验证 / 已知开放项

1. **澄清自由文本**：抓包中从未出现自由文本答案的字段名，插件对
   自由文本明确报 `400 free_text_unverified`，不臆造字段。需一次
   真实任务中对 `allow_text` 问题打字回答并抓包才能补上。
2. **Magpie provider test（用户自己电脑上）**：在本机 VM 上因
   Bun + 出口代理 / TLS 拦截报 SSL 错，未能跑通；Node 直调同一份
   插件代码全部通过。请在自己电脑上跑
   `magpie provider test doubao`、`magpie models`、`magpie quota`
   三步确认。
3. **>5MB 上传已验证通过**（见上表），不再是开放项。

## 已知限制

- 非官方插件，上游是豆包客户端内部协议，随客户端版本变化可能失效。
- 任务跑在豆包云端沙箱，看不到本机文件；附件或贴进消息才能分析资料。
- 任务模式每次新建会话，不复用上下文；不能和 OpenAI `tools` 或
  非 `text` 的 `response_format` 同用。
- 签到只能在豆包电脑版完成，插件只读。
- 插件不含任何账号凭据；保管库在用户自己机器的
  `~/.config/magpie-doubao-work-auth/`，不要外传、不要提交到仓库。
- `work/probe/captured-request.json` 是经脱敏的测试夹具（只保留
  `postText`，已去掉原始抓包里的 Cookie、请求头与设备标识），
  供 `test/ask-human.test.mjs` 对照真实澄清请求体用；原始抓包文件
  不在交付包内。
