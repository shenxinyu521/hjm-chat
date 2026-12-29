# HJM·CHAT v0.2 共享契约

v0.2 Stage 0 在 v0.1 的 37 个 REST 操作上新增 21 个 IM/治理操作（含 HJM 号与 8 位群号体系、后台靓号分配），供 Stage 1 实现。`User`/`PublicUser` 新增永久必填数字标识 `chat_no`（5-12 位数字）；`Conversation` 群聊新增可选 `group_no`（6-12 位数字，群聊必填、私聊为 `null`）；`RegisterRequest.username` 改为可选（缺省时由服务端自动签发 `u_<chat_no>`）。v0.1 领域模型见[系统架构蓝图](../docs/ARCHITECTURE.md)。

| 契约 | 使用入口 |
| --- | --- |
| [REST](openapi.yaml) | 58 个操作，按 `operationId` 在 `restOperations` 取方法、路径、状态码、参数及 JSON 请求体和响应体的 Zod Schema。 |
| [公共实体](entities.schema.json) | REST、客户端和 HAP 共用 DTO。公开资料用 `PublicUser`，当前用户和管理接口用 `User`。 |
| [消息块](blocks.schema.json) | 根节点为有序数组，单个块引用 `#/$defs/RichBlock`，共 7 种，含 `image` 和 `file`。发送消息至少需要一个块，流式消息可以从空数组开始。 |
| [客户端](ws-client.schema.json) | `ClientToServerFrame` 和 `ServerToClientFrame`，共 22 种帧。新增的 `message.updated` 与 `conversation.updated` 只由服务端下发。 |
| [HAP v1](ws-agent.schema.json) | `AgentToServerFrame` 和 `ServerToAgentFrame`，共 14 种帧。 |
| [共用报文](examples/wire.json) | 供 TypeScript、JSON Schema 和 Go 往返测试使用，覆盖两种增量操作。 |

## 接入约定

- 所有引用都能在本目录离线解析。向校验器注册 `blocks.schema.json` 和 `entities.schema.json` 后再编译 WS Schema。`$id` 只作为标识和相对引用基址。
- 消息时间和帧时间戳用带时区的 RFC 3339 字符串。UUID 使用带短横线的表示。序号从 1 开始，未读游标和同步起点允许 0。传输整数不超过 JavaScript 安全整数上限。分页 `limit` 取 1 到 100。
- REST 错误响应使用 `APIError`，其 `error` 与 WS 的 `error.payload` 都是 `ErrorDetail`。请求关联使用可选的 `req_id`。`auth.ok.online_agents` 为 Agent UUID 数组。
- `uploadAttachment` 标记为 `contentType: "multipart/form-data"`，表单须含 `file` 和 `kind`，可选 `conversation_id`。成功后以 JSON 返回 `AttachmentResponse`。`downloadAttachment` 使用 Bearer 或签名参数 `exp` 与 `sig`，标记为 `binary: true`，成功响应按字节读取。
- `Message.reply_preview` 可省略、置为 `null` 或提供完整的 `ReplyPreview`。为兼容 Agent 历史查询的严格列映射，Go 的 `Message` 可选字段带有 `db:"-"`。后续读取编辑时间、撤回时间、回应和引用预览时，可通过 JSON 解码或单独的查询结构体填充。
- HAP 用 `stream_id` 作为会话内该 Agent 的流式幂等键。客户端收到的流式事件以持久化 `message_id` 标识。`append_markdown` 只带 `delta`，`upsert_block` 只带完整 `block`。
- `approval.updated` 和 REST 返回公开的 `Approval`。私有 `payload` 只用于审批请求、服务端持久化与对应 Agent 的 `event.approval.decided`。明文 Agent Token 只在创建和轮换时返回。
- `@hjm/protocol` 的 `parseMessageBlocks`、`parseClientWsFrame`、`parseAgentWsFrame` 接收已解码的 JSON 值。网关收包时使用对应方向的 Schema 进一步限定。Go 先解码 `protocol.Envelope`，再调用对应方向的 `DecodeClientToServer` 等方法。Go DTO 负责 JSON 映射，业务权限、状态迁移和语义校验由后续服务层负责。

## 修改与校验

先修改本目录的契约和样例，再在仓库根目录运行以下命令。生成器读取本地文件，用 `gofmt` 格式化 Go 声明。

```sh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"
pnpm --filter @hjm/protocol generate
pnpm --filter @hjm/protocol test
(cd apps/server && go test -race ./internal/protocol)
```

生成文件为 [TypeScript Schema 和类型](../packages/protocol/src/generated.ts) 与 [Go DTO 和方向解码器](../apps/server/internal/protocol/contract_gen.go)。`pnpm test` 会检查生成文件是否与契约一致。统一 JSON 写入辅助和 Envelope 在 [types.go](../apps/server/internal/protocol/types.go)。
