# @hjm/demo-agents

两个命令行示例通过 [@hjm/agent-sdk](../../packages/agent-sdk) 连接 [HAP v1](../../contracts/ws-agent.schema.json)。运维示例使用真实审批卡片，执行结果为模拟数据。模型示例支持本地流式回显和兼容 Chat Completions 的 SSE 接口。

## 安装与构建

在仓库根目录使用 Node.js 22.12+ 和 pnpm。下面的过滤器会按依赖顺序构建协议、SDK 和两个示例。

```zsh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm install --frozen-lockfile
pnpm --filter '@hjm/demo-agents...' build
```

## 本机接入

手动启动需要 Go 服务端已[挂载 Agent 路由和调度钩子](../../apps/server/internal/agent/README.md)。通过客户端或已登录的 `POST /api/v1/agents` 创建 Agent，保存这次返回的 Token。两个示例同时运行时要分别创建 Agent，同一身份的新连接会替换旧连接。

在每个终端用下列 zsh 命令读取对应的 Token。输入时不回显，避免把密钥写入命令历史、URL 或仓库。在远程环境使用 `wss://`。

```zsh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
export HJM_WS_URL="ws://127.0.0.1:8080/ws/agent"
read -rs 'HJM_AGENT_TOKEN?Agent Token > ' && export HJM_AGENT_TOKEN
echo
```

### 运维审批

```zsh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm --filter @hjm/demo-agents start:ops
```

向 Agent 单聊发送「节点状态」，或在已添加该 Agent 的群里发送「@ops 节点状态」。将 `ops` 换成实际 handle。回复依次展示检查摘要、工具结果和分片 Markdown。

发送「@ops 重载 nginx」会额外生成一张五分钟内有效的审批卡片。关键词包括「重启」「重载」「审批」和 `approve`，英文匹配忽略大小写。真人会话成员批准或拒绝后，在线示例会收到私有回调并回复原消息。示例不会连接或更改真实服务器。

### 模型适配

无需模型服务即可运行离线回显。下面的空值只覆盖本次进程，防止误用终端中已有的 API Key。

```zsh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
OPENAI_API_KEY="" pnpm --filter @hjm/demo-agents start:llm
```

使用外部模型时，指定 API 根路径（例如本地服务的 `/v1`）与模型名称。适配器追加 `/chat/completions`，只发送当前消息的文本，不发送群历史、审批参数或 Agent Token。请仅选择有权接收这些文本的服务。远端模型应使用 HTTPS。

```zsh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
export OPENAI_API_BASE="http://127.0.0.1:8000/v1"
read 'OPENAI_MODEL?模型名称 > ' && export OPENAI_MODEL
read -rs 'OPENAI_API_KEY?模型密钥 > ' && export OPENAI_API_KEY
echo
pnpm --filter @hjm/demo-agents start:llm
```

按 `Ctrl+C` 关闭连接。Token 轮换或管理员踢下线后进程停止自动重连，更新环境变量后重新启动。使用完毕可在当前终端执行 `unset HJM_AGENT_TOKEN OPENAI_API_KEY`。

## 自动验收

单元测试在本地模拟模型响应。构建完成后，还可以用临时 Go 网关和真实 Node 进程验证批准、拒绝、离线回显、本地 HTTP 模型分片响应与踢下线。该项联测使用独立测试 schema，无需手动接线、外部模型或正式凭证。

```zsh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
export TEST_DATABASE_URL="postgres://shenxinyu@localhost:5432/hjm_chat_test?sslmode=disable"
pnpm --filter @hjm/demo-agents test
(cd apps/server && go test -count=1 -race -tags=hap_e2e -v ./internal/agent/...)
```
