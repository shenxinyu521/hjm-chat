import { setTimeout as pause } from "node:timers/promises";
import type { AgentEventHandlers } from "@hjm/agent-sdk";
import type { ThinkingBlock, ToolCallBlock } from "@hjm/protocol";
import { isEntry, messageText, runAgent, startupError } from "./runtime.js";

const target = "demo-web-01 · nginx";

export const opsHandlers = {
  async onMessage({ message }, ctx) {
    const text = messageText(message);
    const needsApproval = /重启|重载|审批|approve/i.test(text);
    const action = text.includes("重启") ? "重启" : "重载";
    const stream = { conversation_id: message.conversation_id, stream_id: "ops-" + message.id };
    await ctx.startStream({ ...stream, reply_to_message_id: message.id });
    const check: ThinkingBlock = {
      type: "thinking", id: "checks", summary: "已完成两项模拟检查",
      steps: ["读取示例节点状态", "校验示例配置语法"], collapsed: true,
    };
    const tool: ToolCallBlock = {
      type: "tool_call", id: "validate", name: "demo.nginx.validate",
      status: "succeeded", input_preview: target, output_preview: "模拟校验通过",
    };
    for (const block of [check, tool]) {
      await ctx.sendDelta({ ...stream, op: "upsert_block", block_id: block.id, block });
      await pause(60);
    }
    const parts = [
      "示例节点 `demo-web-01` 运行正常。", "配置语法检查通过。",
      needsApproval ? "模拟" + action + "需要人工审批，请确认下方卡片。" : "未请求任何变更。",
    ];
    for (const delta of parts) {
      await ctx.sendDelta({ ...stream, op: "append_markdown", block_id: "result", delta });
      await pause(60);
    }
    const result = parts.join("");
    await ctx.endStream({
      ...stream, status: "final", plain_text: result,
      blocks: [check, tool, { type: "markdown", id: "result", text: result }],
    });
    if (needsApproval) {
      // HAP returns the private object to this Agent on decision. Keeping the
      // conversation ID here also lets a restarted demo route the result.
      await ctx.requestApproval({
        conversation_id: message.conversation_id, client_msg_id: "ops-approval-" + message.id,
        title: "模拟" + action + " nginx", description: "只演示审批流程，不会操作真实服务器。",
        target, risk_level: "high", approve_label: "批准模拟执行", reject_label: "拒绝",
        expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        payload: { conversation_id: message.conversation_id, reply_to_message_id: message.id, action },
      });
    }
  },

  async onApprovalDecided({ approval_id, decision, payload }, ctx) {
    const { conversation_id, reply_to_message_id, action } = payload;
    if (typeof conversation_id !== "string" || typeof reply_to_message_id !== "string" ||
        (action !== "重载" && action !== "重启")) throw new Error("未知审批任务");
    const text = decision === "approved"
      ? "审批已通过，已模拟" + action + " " + target + "。未更改真实服务器。"
      : "审批已拒绝，已取消" + action + "，未执行变更。";
    await ctx.sendMessage({
      conversation_id, reply_to_message_id, client_msg_id: "ops-result-" + approval_id,
      blocks: [{ type: "markdown", id: "result", text }], plain_text: text,
    });
  },
} satisfies AgentEventHandlers;

if (isEntry(import.meta.url)) {
  void runAgent({ streaming: true, approvals: true }, opsHandlers).catch(startupError);
}
