import { setTimeout as pause } from "node:timers/promises";
import type { AgentEventHandlers } from "@hjm/agent-sdk";
import { isEntry, messageText, runAgent, startupError } from "./runtime.js";

interface Model {
  url: string;
  key: string;
  name: string;
}

function modelConfig(env: NodeJS.ProcessEnv): Model | undefined {
  const key = env.OPENAI_API_KEY?.trim();
  if (!key) return undefined;
  const base = env.OPENAI_API_BASE?.trim();
  const name = env.OPENAI_MODEL?.trim();
  if (!base || !name) throw new Error("请设置 OPENAI_API_BASE 和 OPENAI_MODEL");
  const endpoint = new URL(base);
  if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("无效的 OPENAI_API_BASE");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/chat/completions";
  return { url: endpoint.href, key, name };
}

// Network chunks may split both UTF-8 characters and SSE lines. Keep all
// data lines of one event together, ignoring comments and other SSE fields.
async function* eventData(response: Response) {
  if (!response.ok || !response.body) throw new Error("模型请求失败");
  const decoder = new TextDecoder();
  let buffer = "";
  let parts: string[] = [];
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "" && parts.length) {
        yield parts.join("\n");
        parts = [];
      } else if (line.startsWith("data:")) {
        parts.push(line.slice(5).trimStart());
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.startsWith("data:")) parts.push(buffer.slice(5).trim());
  if (parts.length) yield parts.join("\n");
}

async function* completion(prompt: string, model?: Model) {
  if (!model) {
    const points = Array.from(prompt);
    yield "本地回显 · ";
    for (let i = 0; i < points.length; i += 12) {
      await pause(50);
      yield points.slice(i, i + 12).join("");
    }
    return;
  }
  const response = await fetch(model.url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
    headers: {
      Authorization: "Bearer " + model.key, "Content-Type": "application/json", Accept: "text/event-stream",
    },
    // Deliberately send only the current text, never the channel's history.
    body: JSON.stringify({ model: model.name, stream: true, messages: [{ role: "user", content: prompt }] }),
  });
  let finished = false;
  for await (const data of eventData(response)) {
    if (!data.trim()) continue;
    if (data.trim() === "[DONE]") return;
    const item = JSON.parse(data);
    if (item.error) throw new Error("模型返回错误");
    const choice = item.choices?.[0];
    const text = choice?.delta?.content;
    if (typeof text === "string" && text) yield text;
    if (choice?.finish_reason) finished = true;
  }
  if (!finished) throw new Error("模型连接意外中断");
}

export function createLLMHandlers(env: NodeJS.ProcessEnv) {
  const model = modelConfig(env);
  return {
    async onMessage({ message }, ctx) {
      const stream = { stream_id: "llm-" + message.id, conversation_id: message.conversation_id };
      await ctx.startStream({ ...stream, reply_to_message_id: message.id });
      let text = "";
      let status: "final" | "failed" = "final";
      try {
        for await (const delta of completion(messageText(message), model)) {
          text += delta;
          await ctx.sendDelta({ ...stream, op: "append_markdown", block_id: "answer", delta });
        }
        if (!text) throw new Error("模型未返回文本");
      } catch {
        status = "failed";
        text = "模型回复中断，请稍后重试或检查模型配置。";
      }
      await ctx.endStream({
        ...stream, status, plain_text: text,
        blocks: [{ type: "markdown", id: "answer", text }],
      });
    },
  } satisfies AgentEventHandlers;
}

async function main() {
  const handlers = createLLMHandlers(process.env);
  if (!process.env.OPENAI_API_KEY?.trim()) console.info("未设置模型密钥，使用本地流式回显");
  await runAgent({ streaming: true }, handlers);
}

if (isEntry(import.meta.url)) void main().catch(startupError);
