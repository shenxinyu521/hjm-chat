import { pathToFileURL } from "node:url";
import { createAgentClient, type AgentEventHandlers } from "@hjm/agent-sdk";
import type { AgentCapabilities, Message } from "@hjm/protocol";

export function isEntry(url: string) {
  return !!process.argv[1] && pathToFileURL(process.argv[1]).href === url;
}

export function messageText(message: Message): string {
  return message.plain_text || message.blocks.map((b) => b.type === "markdown" ? b.text : "").join("");
}

export async function runAgent(capabilities: AgentCapabilities, handlers: AgentEventHandlers) {
  const url = process.env.HJM_WS_URL?.trim();
  const token = process.env.HJM_AGENT_TOKEN?.trim();
  if (!url || !token) throw new Error("请设置 HJM_WS_URL 和 HJM_AGENT_TOKEN");

  let closing = false;
  const client = createAgentClient({
    url, token, capabilities,
    handlers: {
      ...handlers,
      onWelcome: ({ agent_id }) => console.info("Agent 已上线", agent_id),
      onKicked: () => console.info("Agent 已断开，停止重连"),
      onError: ({ code }) => console.error("HAP 错误", code),
    },
  });
  const shutdown = () => {
    closing = true;
    void client.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await client.connect();
  } catch {
    if (!closing) throw new Error("Agent 鉴权或连接失败");
  }
}

export function startupError() {
  // Never print URL credentials, API error bodies, Agent tokens or stack traces.
  console.error("启动失败，请检查 HJM_WS_URL、HJM_AGENT_TOKEN 和模型配置。");
  process.exitCode = 1;
}
