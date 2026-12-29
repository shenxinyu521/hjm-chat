# HJM·CHAT v0.1 共享契约

Stage 0 的服务端只挂载 `GET /api/v1/healthz`。其余操作、帧和 SDK 接口供 Stage 1 各轨实现。领域模型见[系统架构蓝图](../docs/ARCHITECTURE.md)。

| 契约 | 使用入口 |
| --- | --- |
| [REST](openapi.yaml) | 37 个操作，按 `operationId` 在 `restOperations` 取方法、路径、状态码和参数、请求体、响应体的 Zod Schema。 |
| [公共实体](entities.schema.json) | REST、客户端和 HAP 共用 DTO。公开资料用 `PublicUser`，当前用户和管理接口用 `User`。 |
| [消息块](blocks.schema.json) | 根节点为有序数组，单个块引用 `#/$defs/RichBlock`。发送消息至少需要一个块，流式消息可以从空数组开始。 |
| [客户端](ws-client.schema.json) | `ClientToServerFrame` 和 `ServerToClientFrame`，共 20 种帧。 |
| [HAP v1](ws-agent.schema.json) | `AgentToServerFrame` 和 `ServerToAgentFrame`，共 14 种帧。 |
| [共用报文](examples/wire.json) | 供 TypeScript、JSON Schema 和 Go 往返测试使用，覆盖两种增量操作。 |

## 接入约定

- 所有引用都能在本目录离线解析。向校验器注册 `blocks.schema.json` 和 `entities.schema.json` 后再编译 WS Schema。`$id` 只作为标识和相对引用基址。
- 消息时间和帧时间戳用带时区的 RFC 3339 字符串。UUID 使用带短横线的表示。序号从 1 开始，未读游标和同步起点允许 0。传输整数不超过 JavaScript 安全整数上限。分页 `limit` 取 1 到 100。
- REST 错误响应使用 `APIError`，其 `error` 与 WS 的 `error.payload` 都是 `ErrorDetail`。请求关联使用可选的 `req_id`。`auth.ok.online_agents` 为 Agent UUID 数组。
- HAP 用 `stream_id` 作为会话内该 Agent 的流式幂等键。客户端收到的流式事件以持久化 `message_id` 标识。`append_markdown` 只带 `delta`，`upsert_block` 只带完整 `block`。
- `approval.updated` 和 REST 返回公开的 `Approval`。私有 `payload` 只用于审批请求、服务端持久化与对应 Agent 的 `event.approval.decided`。明文 Agent Token 只在创建和轮换时返回。
- `@hjm/protocol` 的 `parseMessageBlocks`、`parseClientWsFrame`、`parseAgentWsFrame` 接收已解码的 JSON 值。网关收包时使用对应方向的 Schema 进一步限定。Go 先解码 `protocol.Envelope`，再调用对应方向的 `DecodeClientToServer` 等方法。Go DTO 负责 JSON 映射，业务权限、状态迁移和语义校验由后续服务层负责。
- `@hjm/agent-sdk` 当前只冻结选项、事件、上下文与客户端签名。`createAgentClient` 会明确报告传输层尚未实现。

## 修改与校验

先修改本目录的契约和样例，再在仓库根目录运行以下命令。生成器读取本地文件，用 `gofmt` 格式化 Go 声明。

```sh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm --filter @hjm/protocol generate
pnpm --filter @hjm/protocol test
(cd apps/server && go test -race ./internal/protocol)
```

生成文件为 [TypeScript Schema 和类型](../packages/protocol/src/generated.ts) 与 [Go DTO 和方向解码器](../apps/server/internal/protocol/contract_gen.go)。`pnpm test` 会检查生成文件是否与契约一致。统一 JSON 写入辅助和 Envelope 在 [types.go](../apps/server/internal/protocol/types.go)。
