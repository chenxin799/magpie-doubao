# 安装指南 — magpie-doubao-task-auth + Node 网关

两个用法二选一：**A. Magpie 网关**（推荐，官方用法）或 **B. Node 网关**
（本机直连插件，不用装 Magpie）。

## 前置

- Node.js ≥ 20（`node --version`）
- 一个已登录豆包工作的账号（订阅或免费体验均可）
- 插件代码：`magpie-doubao-task-auth/`（本包内）

## A. Magpie 网关

```sh
# 1. 安装 Magpie（macOS / Linux）
curl -fsSL https://usemagpie.ai/install.sh | sh
magpie --version

# 2. 添加插件（本地目录版；或用 GitHub 版 github:miaocell/magpie-doubao-work-auth）
magpie plugin add ./magpie-doubao-task-auth

# 3. 登录（任选其一；Linux 只能用粘贴 Cookie）
magpie plugin login doubao
# 粘贴 Cookie：在浏览器登录 doubao.com 后，从开发者工具复制
# sessionid=...; ttwid=...

# 4. 验证
magpie plugin ls        # 应显示 doubao 已登录
magpie provider test doubao   # 对话应通过
magpie models           # 应列出 doubao/* 模型（不止 auto 一个）
magpie quota            # 订阅额度 / 活动赠送 / 签到状态
```

发一次工作任务（OpenAI 兼容）：

```sh
curl http://127.0.0.1:3425/v1/chat/completions -H 'content-type: application/json' -d '{
  "model": "doubao-auto",
  "stream": false,
  "doubao_office_task": true,
  "doubao_enable_sandbox": true,
  "messages": [{ "role": "user", "content": "请列出当前目录下的文件，只列文件名。" }]
}'
```

先不传 `doubao_enable_sandbox` 跑通一次，再试 `true`，以便区分
「任务派发」与「沙箱开关」两层问题。

## B. Node 网关（不用 Magpie）

```sh
# 1. 先用 Magpie 登录一次，生成保管库（只需要这一次）
magpie plugin add ./magpie-doubao-task-auth
magpie plugin login doubao

# 2. 启动网关
cd gateway
node server.mjs
# listening on http://127.0.0.1:8080

# 3. 验证
curl http://127.0.0.1:8080/health
curl http://127.0.0.1:8080/v1/models
curl http://127.0.0.1:8080/v1/chat/completions -H 'content-type: application/json' -d '{
  "model": "doubao-auto",
  "stream": false,
  "messages": [{ "role": "user", "content": "请只回一个字：好" }]
}'
```

`PORT=8081 node server.mjs` 改端口；`DOUBAO_UID=<uid> node server.mjs`
选保管库里的账号。网关只绑 `127.0.0.1`，不要对外暴露。

## 插件测试

```sh
cd magpie-doubao-task-auth
node --test "test/*.test.mjs"
# 期望：292 通过，0 失败
```

## 常见问题

- **模型列表只有 auto**：那是 Magpie 未登录时的占位模型。登录后
  `magpie models` 应列出全部模型；本机验证时账号实际有 18 个模型。
  若登录后仍只有 auto，重新跑 `magpie provider test doubao` 刷新。
- **任务模式不能和 OpenAI tools / 非 text response_format 同用**：返回
  `400 incompatible_task_mode`，是设计如此。
- **澄清问题自由文本**：暂不支持，传自由文本会报
  `400 free_text_unverified`；按选项回答可用 `POST /v1/doubao/ask_human`。
- **签到**：只能去豆包电脑版领，插件只读状态。
