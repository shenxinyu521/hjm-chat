import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionCardBlock, Approval } from "@hjm/protocol";
import { RichBlockRenderer } from "../components/chat/RichBlockRenderer";
import { useAuthStore } from "../stores/authStore";
import { socket, useChatStore } from "../stores/chatStore";
import { useUIStore } from "../stores/uiStore";

const card: ActionCardBlock = {
  type: "action_card", id: "card", approval_id: crypto.randomUUID(), risk_level: "high", title: "配置变更",
  target: "/etc/nginx.conf", diff_preview: "- timeout 60\n+ timeout 300", status: "pending",
};
const ts = "2026-12-29T14:50:00Z";
const approval: Approval = {
  id: card.approval_id, conversation_id: crypto.randomUUID(), message_id: crypto.randomUUID(), agent_id: crypto.randomUUID(),
  title: card.title, risk_level: card.risk_level, target: card.target!, diff_preview: card.diff_preview!, description: "",
  status: "approved", decided_by: crypto.randomUUID(), decided_at: ts, expires_at: null, created_at: ts,
};

afterEach(() => {
  useChatStore.getState().reset();
  useUIStore.getState().reset();
  useAuthStore.setState({ session: null });
});

describe("rich message blocks", () => {
  it("constructs safe markdown, escapes HTML and never activates unsafe links", async () => {
    const text = [
      '<img src=x onerror=alert(1)><script>hello()</script>',
      "**重点** 和 `inline`，请 @ops-agent 看看。",
      "[文档](https://example.com/a) [HTTP](http://example.com) [恶意](javascript:alert(1))",
      "[伪装](data:text/html,test) [相对](//example.org)",
      "- 有序投递", "- 消息确认", "1. 第一步", "2. 第二步", "> 引用原文",
      "```ts", "const x = '<script>';","```",
    ].join("\n");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { container } = render(<RichBlockRenderer block={{ type: "markdown", id: "text", text }} />);
    expect(container.querySelector("img,script,iframe")).toBeNull();
    expect(container).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(screen.getByText("重点").tagName).toBe("STRONG");
    expect(screen.getByText("inline").tagName).toBe("CODE");
    expect(screen.getByText("@ops-agent")).toHaveClass("mention");
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "文档" })).toHaveAttribute("href", "https://example.com/a");
    expect(screen.getByRole("link", { name: "文档" })).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByText("引用原文").tagName).toBe("BLOCKQUOTE");
    expect(screen.getByText("ts")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    expect(writeText).toHaveBeenCalledWith("const x = '<script>';");
    await screen.findByText("已复制");
  });

  it("defaults thinking to collapsed, respects an explicit preference, and preserves expansion across updates", async () => {
    const user = userEvent.setup();
    const block = { type: "thinking" as const, id: "a", summary: "思考轨迹", steps: ["读取配置"] };
    const view = render(<RichBlockRenderer block={block} />);
    expect(screen.queryByText("读取配置")).toBeNull();
    await user.click(screen.getByRole("button", { name: "思考轨迹" }));
    expect(screen.getByText("读取配置")).toBeVisible();
    view.rerender(<RichBlockRenderer block={{ ...block, steps: ["读取配置", "验证配置"] }} />);
    expect(screen.getByText("验证配置")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "思考轨迹" }));
    expect(screen.queryByText("验证配置")).toBeNull();
    view.rerender(<RichBlockRenderer key="b" block={{ ...block, id: "b", collapsed: false }} />);
    expect(screen.getByText("读取配置")).toBeVisible();
  });

  it.each([
    ["pending", "等待中"], ["running", "运行中"], ["succeeded", "已完成"], ["failed", "调用失败"],
  ] as const)("renders %s tool status and toggles input and output", (status, text) => {
    render(<RichBlockRenderer block={{
      type: "tool_call", id: "b", name: "tool.check", status, input_preview: "node-a", output_preview: "result",
    }} />);
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByText("node-a")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /tool.check/ }));
    expect(screen.getByText("node-a")).toBeVisible();
    expect(screen.getByText("result")).toBeVisible();
  });

  it("submits a decision over WS once and shows the recorded outcome", () => {
    const send = vi.spyOn(socket, "send").mockReturnValue(true);
    render(<RichBlockRenderer block={card} />);
    expect(screen.getByText("高风险")).toBeVisible();
    expect(screen.getByText("/etc/nginx.conf")).toBeVisible();
    expect(screen.getByText("- timeout 60")).toHaveClass("removed");
    expect(screen.getByText("+ timeout 300")).toHaveClass("added");
    const approve = screen.getByRole("button", { name: "批准并执行" });
    const reject = screen.getByRole("button", { name: "拒绝" });
    fireEvent.click(approve);
    expect(approve).toBeDisabled();
    expect(reject).toBeDisabled();
    fireEvent.click(approve);
    fireEvent.click(reject);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "approval.decide", payload: { approval_id: card.approval_id, decision: "approved" },
    }));
    act(() => useChatStore.getState().receive({ type: "approval.updated", ts, payload: { approval } }));
    expect(screen.getByText("已批准")).toBeVisible();
    expect(screen.getByTitle(approval.decided_by!)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("falls back to REST while offline and never exposes the agent-only payload", async () => {
    useAuthStore.setState({ session: {
      user: { id: crypto.randomUUID(), chat_no: "100002", username: "member", display_name: "Member", email: "m@example.com",
        created_at: ts, updated_at: ts, role: "member", status: "active", avatar_url: "" },
      access_token: "test-access", refresh_token: "test-refresh", expires_at: ts,
    } });
    const fetch = vi.fn().mockResolvedValue(Response.json({ approval: { ...approval, status: "rejected" } }));
    vi.stubGlobal("fetch", fetch);
    render(<RichBlockRenderer block={card} />);
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await screen.findByText("已拒绝");
    expect(fetch).toHaveBeenCalledWith("/api/v1/approvals/" + card.approval_id + "/decide",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ decision: "rejected" }) }));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("displays the embed title, subtitle and badge as text", () => {
    render(<RichBlockRenderer block={{
      type: "embed_card", id: "e", title: "备忘.md", subtitle: "今天更新", badge: "本地 MCP",
    }} />);
    for (const text of ["备忘.md", "今天更新", "本地 MCP"]) expect(screen.getByText(text)).toBeVisible();
  });

  it("renders image thumbnails that open the lightbox and file cards with download links", () => {
    const { rerender } = render(<RichBlockRenderer block={{
      type: "image", id: "img1", attachment_id: crypto.randomUUID(),
      url: "/api/v1/attachments/demo?exp=999&sig=abc", filename: "shot.png",
      mime_type: "image/png", size_bytes: 2048, width: 640, height: 360,
    }} />);
    fireEvent.click(screen.getByRole("button", { name: "查看大图 shot.png" }));
    expect(useUIStore.getState().lightboxUrl).toEqual({
      url: "/api/v1/attachments/demo?exp=999&sig=abc",
      filename: "shot.png",
    });
    rerender(<RichBlockRenderer block={{
      type: "file", id: "file1", attachment_id: crypto.randomUUID(),
      url: "/api/v1/attachments/doc?exp=999&sig=abc", filename: "spec.pdf",
      mime_type: "application/pdf", size_bytes: 4096,
    }} />);
    expect(screen.getByText("spec.pdf")).toBeVisible();
    expect(screen.getByText("4 KB · PDF")).toBeVisible();
    expect(screen.getByRole("link", { name: "下载 spec.pdf" }))
      .toHaveAttribute("href", "/api/v1/attachments/doc?exp=999&sig=abc&download=true");
  });
});
