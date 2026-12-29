# @hjm/agent-sdk

使用 Node.js 22+、Bun 或提供标准全局 `WebSocket` 的运行时连接 [HAP v1](../../contracts/ws-agent.schema.json)。SDK 只依赖工作区的 `@hjm/protocol`。可运行的运维审批和模型适配器见[示例](../../examples/demo-agents/README.md)。

```ts
import { createAgentClient } from "@hjm/agent-sdk";

const client = createAgentClient({
  url: process.env.HJM_WS_URL!,
  token: process.env.HJM_AGENT_TOKEN!,
  handlers: {
    onWelcome({ agent_id }) { console.info("已上线", agent_id); },
    async onMessage({ message }, ctx) {
      await ctx.sendMessage({
        conversation_id: message.conversation_id,
        reply_to_message_id: message.id,
        client_msg_id: "reply-" + message.id,
        blocks: [{ type: "markdown", id: "text", text: "已收到。" }],
      });
    },
    onError({ code }) { console.error("HAP 错误", code); },
  },
});
await client.connect();
```

- 创建客户端不会联网。传入服务地址或完整的 `/ws/agent` 地址，Token 只放在 `agent.auth` 首帧中。收到 `agent.welcome` 后 SDK 发送可选的能力声明，再通知 `onWelcome` 并完成 `connect()`。
- 每 25 秒发送 `ping`。意外断连按 1、2、4、8、16、30 秒退避，直到重新握手。踢下线、无效凭证和主动关闭都会停止自动重连。调用 `close()` 会用 `client_closed` 通知 `onKicked`。需要时可主动重新调用 `connect()`。
- 每个 `AgentContext` 只在对应连接有效。发送前检查帧方向和内容。发送成功表示数据已交给当前 WebSocket，HAP v1 不提供逐条发送确认。断线期间不缓存命令，业务重试应复用原始 `client_msg_id`。流的幂等键是会话内的 `stream_id`。
- 流式消息依次调用 `startStream`、`sendDelta`、`endStream`。最后一帧需给出完整的 `blocks` 和 `plain_text`。通过 `requestApproval` 生成审批卡，`onApprovalDecided` 收到的私有 `payload` 不应直接回显到聊天中。
