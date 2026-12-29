# HAP v1 接线说明

本包只依赖已有的 PostgreSQL 表、`protocol` DTO 和 `bus.EventBus`。服务进程共享一份 `agent.Service` 和同一个 EventBus。以下代码给出 Stage 2 的接线位置，入口和 IM 路由仍由主控维护。

```go
agents := agent.NewService(pool, events)
gateway := agent.NewGateway(agents)
defer gateway.Close() // 在关闭 EventBus 和数据库连接池之前执行

im := service.New(store.New(pool), cfg, events, service.Hooks{
    MessageCreated:  gateway.DispatchMessage,
    AgentRevoked:    gateway.AgentRevoked,
    OnlineAgents:    gateway,
    ApprovalDecider: gateway,
})
clients := ws.NewClient(im, cfg.CORSAllowedOrigins)
defer clients.Close()

router := httpapi.NewRouter(httpapi.RouterOptions{
    DB: pool, AllowedOrigins: cfg.CORSAllowedOrigins,
    Services: im, ClientWS: clients,
    MountAgentRoutes: agent.NewHTTPHandler(agents).MountRoutes,
    AgentWSHandler: gateway,
})
```

- `MountRoutes` 接收根路径空间，在六条 REST 路由上使用传入的鉴权中间件和用户 ID 提取器。独立使用 chi 时用 `r.Get("/ws/agent", gateway.ServeWS)` 挂载长连接。
- 仅在新的人类消息提交后调用一次 `DispatchMessage`。群聊里未获 `full_channel` 授权的 Agent 需要完整的 `@handle`。上下文限于触发消息之前的同一会话，最多 12 条已完成消息，按序号升序排列。
- 管理员先在数据库中吊销凭证，再调用 `gateway.AgentRevoked(ctx, id, reason)`。直接调用 `KickAgent(id, reason)` 只断开连接。在线快照由 `OnlineAgentIDs()` 和 `OnlineAgentCount()` 提供。
- REST 和客户端 WS 共用 `DecideApproval`。它负责更新审批、卡片、审计和提交后通知，调用方不重复广播。客户端 WS 的错误映射可用 `errors.As(err, &domainErr)` 提取 `var domainErr *agent.Error`，再发送 `domainErr.ErrorDetail`。不要将数据库错误原文发给客户端。
- HAP 事件只投递给在线 Agent。断线时，网关将该连接未结束的流标为 `failed`。审批决定和消息以 PostgreSQL 为准，未连接时的私有回调不做离线重投。
- v1 没有公开性字段。活跃 Agent 对登录用户可见，停用和吊销记录仅创建者可见。删除时保留历史消息和审计，未决卡片标记为过期，删除私有审批行与成员关系以满足现有外键。

## 验证

在仓库根目录运行以下命令。每个测试使用单独的临时 schema，结束后清理。真实 Node 进程联测需先按[示例说明](../../../../examples/demo-agents/README.md)构建 TypeScript 包。

```sh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
export TEST_DATABASE_URL="postgres://shenxinyu@localhost:5432/hjm_chat_test?sslmode=disable"
(cd apps/server && go vet ./internal/agent/... && go test -count=1 -race -v ./internal/agent/...)
(cd apps/server && go test -count=1 -race -tags=hap_e2e -v ./internal/agent/... -run '^TestDemoAgentsWithNode$')
```

Track A 的路由和 IM 服务就绪后，还可以在同一个临时服务器上跑两条 WebSocket 链路。该测试使用注册接口获取真人会话，校验单聊分发、客户端审批与管理员吊销，不需要改动正式入口。

```sh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
export TEST_DATABASE_URL="postgres://shenxinyu@localhost:5432/hjm_chat_test?sslmode=disable"
(cd apps/server && go test -count=1 -race -tags=hap_stage2 -v ./internal/agent/... -run '^TestStage2Binding$')
```
