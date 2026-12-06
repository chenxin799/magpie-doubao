<div align="center">

<img src="magpie-doubao/icon.png" width="132" height="132" alt="magpie-doubao">

# 🐟 magpie-doubao

### 豆包工作（Doubao Work）的对话与云端沙箱任务，变成 magpie 里的普通模型

**A provider plugin for the Magpie gateway, plus a zero-dependency local task gateway.**<br>
Doubao Work 的订阅模型与云端沙箱办公任务接进 magpie：OpenAI 兼容 chat / responses、图片与最大 200MB 文件上传、最长 6 小时的云端任务、澄清回填与产物拉取。

[![npm](https://img.shields.io/npm/v/magpie-doubao?color=111111&logo=npm&logoColor=white)](https://www.npmjs.com/package/magpie-doubao)
[![downloads](https://img.shields.io/npm/dm/magpie-doubao?color=111111)](https://www.npmjs.com/package/magpie-doubao)
[![magpie](https://img.shields.io/badge/magpie-community%20plugin-blueviolet)](https://usemagpie.ai/docs/plugins)
[![license](https://img.shields.io/badge/license-MIT-111111)](magpie-doubao/LICENSE)
[![platform](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-x64-4F46E5)](#)

**[快速开始](#-快速开始)** &nbsp;·&nbsp; **[目录结构](#-目录结构)** &nbsp;·&nbsp; **[本地网关](#-本地任务网关)** &nbsp;·&nbsp; **[边界说明](#-边界说明)** &nbsp;·&nbsp; **[发布](#-发布)**

> **⚠️ 先说清楚，再装。** 这是对豆包工作**私有客户端协议的非官方接入**，上游一改就可能失效。**任务模式会真的打到豆包服务器**：`doubao_office_task: true` 时命令跑在豆包云端的托管沙箱里，你附上的文件也上传到那边，扣的是你的账号额度——不是本地模拟。**账号可能被风控**：豆包会要求人工验证，验证没过之前插件不会继续打上游，重试没用，得在浏览器里手动过掉。**网关会写本地磁盘**：任务记录与 append-only 事件日志落在 `~/.local/state/magpie-doubao-gateway`（或 `$DOUBAO_GATEWAY_DATA`），按保留期自动清理；凭据只留在插件自己的保管库，不写进网关目录。

</div>

<br>

## 🎯 这是什么

两个东西在同一个仓库里：

- **插件**（`magpie-doubao/`，发布到 npm 的 `magpie-doubao`）——一个 magpie provider：登录豆包工作，把它的模型与云端办公任务变成 OpenAI 兼容的接口。
- **本地网关**（`gateway/`）——零依赖 Node 服务，把上面的插件包成一个 `127.0.0.1:8080` 的 OpenAI 兼容网关，并额外提供**异步任务 API**（提交后立刻返回、之后查询/取消/订阅进度），给 agent 派发长任务用。

和社区里已列出的 `doubao-work` 插件的区别：那个是**像人一样驱动豆包桌面版**、仅 macOS / Windows；本插件**直接走豆包工作自己的私有 HTTPS 接口**，全平台可用，并多一层异步任务网关。

## 🚀 快速开始

```sh
# 1) 装插件
magpie plugin add magpie-doubao

# 2) 登录（浏览器 / 粘贴 Cookie / 读客户端已有保管库，三选一）
magpie plugin login doubao

# 3) 起本地网关（可选，但异步任务要走它）
cd gateway && node server.mjs        # 127.0.0.1:8080
```

从源码装：

```sh
git clone https://github.com/chenxin799/magpie-doubao.git
cd magpie-doubao
magpie plugin add ./magpie-doubao
```

完整步骤见 [INSTALL.md](INSTALL.md)，接口细节见 [gateway/README.md](gateway/README.md)。

## 📁 目录结构

| 路径 | 说明 |
| --- | --- |
| `magpie-doubao/` | 插件包（发布到 npm 的就是它），`index.mjs` + `lib/` |
| `magpie-doubao/lib/chat.mjs` | `/chat/completions`、`/responses`、`/ask_human`、`/fetch_file`、`/sandbox_files` |
| `magpie-doubao/lib/stream.mjs` | SSE 事件流解码（`10019` / `10020` / `10010` / `10085` / `10082`、截断恢复） |
| `magpie-doubao/lib/session.mjs` | 账号会话、Cookie jar、按域串行（普通对话 / 异步任务两条 lane）、`node:https` 长流 |
| `magpie-doubao/lib/lease.mjs` | 临时会话租约、崩溃兜底、任务延迟清理 |
| `gateway/` | 本地 OpenAI 兼容网关 + 异步任务 API + SSE 进度 + 事件日志 |
| `scripts/publish.mjs` | 发布门禁：按 `package.json` 版本查 npm，已发布就跳过 |
| `DELIVERY.md` / `INSTALL.md` | 交付清单 / 安装指南 |

## 🧵 本地任务网关

异步任务的用法（提交立刻返回，之后轮询或订阅）：

```sh
curl -X POST http://127.0.0.1:8080/v1/tasks \
  -H 'content-type: application/json' \
  -d '{"model":"doubao-...","messages":[{"role":"user","content":"统计这份 CSV"}]}'
# 202 → {"id":"...","status":"queued"}

curl http://127.0.0.1:8080/v1/tasks/<id>          # 查状态与结果
curl -N http://127.0.0.1:8080/v1/tasks/<id>/stream  # 实时进度（SSE）
curl -X DELETE http://127.0.0.1:8080/v1/tasks/<id>  # 取消
```

- **任务不会堵住对话**：任务与普通对话分域排队，任务跑几分钟也不影响同账号的下一次对话。
- **断开连着不等于取消**：SSE 那条断了任务照跑，要停用 `DELETE`。
- **重启不丢进度**：任务记录与事件日志落盘，重启后能回放；运行中的任务标记 `interrupted`，不会自动重派。
- **MCP**：`gateway/mcp-stdio.mjs` 暴露 `doubao_submit_task` / `doubao_get_task` / `doubao_cancel_task`。

端点、事件形状、全部环境变量见 [gateway/README.md](gateway/README.md)。

## 🧭 边界说明

- **执行位置**：任务跑在**豆包云端的托管沙箱**里，看不到你的本机文件，也不驱动「云电脑」设备；要分析资料请随消息或附件传进去。
- **一次性会话**：办公任务每次新建会话、不复用上下文；不能与 OpenAI `tools` 或非 `text` 的 `response_format` 同用（返回 `400 incompatible_task_mode`）。
- **未覆盖真网的部分**：> 5MB 的三阶段分片上传只做了模拟单测；`10082` 澄清的自由文本答案字段名尚未抓到，暂不支持自由文本作答。
- **平台**：插件本身全平台可用；浏览器登录与读客户端保管库依赖 Windows / macOS 上的浏览器与客户端路径，Linux 上只保留「粘贴 Cookie」。

## 📊 质量

两套测试，CI 里都跑：

```sh
node --test "magpie-doubao/test/"*.test.mjs   # 插件 292
node --test "gateway/test/"*.test.mjs         # 网关 31
```

## 🚢 发布

推送到 `main` 自动发布（`.github/workflows/publish.yml`）：`scripts/publish.mjs` 先用 `package.json` 的版本号查 npm——

- **已发布** → 跳过一切，重复推 `main` 是空操作。
- **未发布** → 跑两套测试（任一失败即中止）→ `npm publish` → 同时 repack 成 `@<owner>/magpie-doubao` 发布到 GitHub Packages。
- **查不到 / 网络错误** → 退出非 0，**不**把「不确定」当「未发布」。

发一版就是改 `magpie-doubao/package.json` 的 `version` 再推 `main`。commit message 约定 `版本号: 一句话变更`，CI 变更用 `ci:` 开头。

## 📄 许可

MIT。核心认证、模型解析、额度/签到、会话管理与基础流协议源自 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)，详见 [CREDITS.md](magpie-doubao/CREDITS.md) 与 [LICENSE](magpie-doubao/LICENSE)。