import { memo, useState } from "react";
import type { ActionCardBlock, FileBlock, ImageBlock, RichBlock, ThinkingBlock, ToolCallBlock } from "@hjm/protocol";
import {
  Check, ChevronRight, Clock3, Download, FileArchive, FileCode, FileText, ImageOff,
  LoaderCircle, Terminal, X,
} from "lucide-react";
import { resolveMediaUrl } from "../../api/httpClient";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { ErrorLine, Icon, Spinner } from "../common";
import { formatBytes, timeLabel, useDirectory } from "../directory";
import { Markdown } from "./Markdown";

function Thinking({ block }: { block: ThinkingBlock }) {
  const [expanded, setExpanded] = useState(block.collapsed === false);
  return (
    <div className="trace">
      <button className="disclosure" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon icon={ChevronRight} size={13} />
        <span>{block.summary || "思考过程"}</span>
      </button>
      {expanded && <ol className="trace-steps">
        {block.steps?.length ? block.steps.map((step, i) => <li key={i}>{step}</li>) : <li>暂无步骤</li>}
      </ol>}
    </div>
  );
}

const toolStates = {
  pending: { label: "等待中", tone: "muted" },
  running: { label: "运行中", tone: "running" },
  succeeded: { label: "已完成", tone: "success" },
  failed: { label: "调用失败", tone: "danger" },
};

function ToolCall({ block }: { block: ToolCallBlock }) {
  const [expanded, setExpanded] = useState(false);
  const state = toolStates[block.status];
  const hasPreview = !!(block.input_preview || block.output_preview);
  return (
    <div className="tool-call" data-expanded={expanded}>
      <button className="disclosure" aria-expanded={expanded} disabled={!hasPreview} onClick={() => setExpanded(!expanded)}>
        <Icon icon={hasPreview ? ChevronRight : Terminal} size={13} />
        <code>{block.name}</code>
        <span className={"tool-status " + state.tone}>
          {block.status === "running"
            ? <Icon icon={LoaderCircle} size={12} className="spin" />
            : <i className="status-dot" data-tone={state.tone} />}
          {state.label}
        </span>
      </button>
      {expanded && <dl className="tool-preview">
        {block.input_preview && <><dt>输入</dt><dd>{block.input_preview}</dd></>}
        {block.output_preview && <><dt>输出</dt><dd>{block.output_preview}</dd></>}
      </dl>}
    </div>
  );
}

const riskLevels = {
  low: { label: "低风险", tone: "success" },
  medium: { label: "中风险", tone: "warning" },
  high: { label: "高风险", tone: "danger" },
};

const statuses = { pending: "待审批", approved: "已批准", rejected: "已拒绝", expired: "已过期" };

function ActionCard({ block }: { block: ActionCardBlock }) {
  const id = block.approval_id;
  const approval = useChatStore((s) => s.approvals[id]);
  const decision = useChatStore((s) => s.decisions[id]);
  const decide = useChatStore((s) => s.decide);
  const directory = useDirectory();
  const risk = riskLevels[block.risk_level];
  const status = approval && approval.status !== "pending" ? approval.status : block.status;
  const approver = approval?.decided_by && directory.profile("human", approval.decided_by);
  return (
    <section className="action-card" aria-label="操作审批" data-risk={block.risk_level} data-status={status}>
      <div className="action-top">
        <span className="action-eyebrow">需要确认</span>
        <span className={"risk-tag " + risk.tone}>
          <i className="status-dot" data-tone={risk.tone} />
          {risk.label}
        </span>
      </div>
      <h3>{block.title}</h3>
      {block.description && <p>{block.description}</p>}
      {block.target && <div className="action-target"><code>{block.target}</code></div>}
      {block.diff_preview && (
        <pre className="diff">{block.diff_preview.split(/\r?\n/).map((line, i) =>
          <span key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""}>{line || " "}</span>,
        )}</pre>
      )}
      {status === "pending" ? <>
        <ErrorLine>{decision?.error}</ErrorLine>
        <div className="actions" aria-busy={!!decision?.pending}>
          <button className="button primary" disabled={decision?.pending} onClick={() => decide(id, "approved")}>
            {decision?.pending ? <Spinner label="提交中…" /> : "批准并执行"}
          </button>
          <button className="button" disabled={decision?.pending} onClick={() => decide(id, "rejected")}>
            拒绝
          </button>
        </div>
      </> : (
        <div className="decision" data-status={status} role="status">
          <span className={status === "approved" ? "success" : "secondary"}>
            <Icon icon={status === "approved" ? Check : status === "expired" ? Clock3 : X} size={13} />
            {statuses[status]}
          </span>
          {approver && <span className="decision-actor" title={approver.id}>{approver.name}</span>}
          {approval?.decided_at && <time dateTime={approval.decided_at}>{timeLabel(approval.decided_at, true)}</time>}
        </div>
      )}
    </section>
  );
}

function ImageAttachment({ block }: { block: ImageBlock }) {
  const [failed, setFailed] = useState(false);
  const openLightbox = useUIStore((s) => s.openLightbox);
  const src = resolveMediaUrl(block.url);
  if (!src || failed) {
    return (
      <div className="image-fallback">
        <Icon icon={ImageOff} size={18} />
        <span className="truncate">{block.alt || block.filename}</span>
      </div>
    );
  }
  const style = block.width && block.height ? { aspectRatio: `${block.width} / ${block.height}` } : undefined;
  return (
    <button type="button" className="image-block" aria-label={"查看大图 " + (block.alt || block.filename)}
      onClick={() => openLightbox(src, block.filename)}>
      <img src={src} alt={block.alt || block.filename} style={style} loading="lazy"
        onError={() => setFailed(true)} />
    </button>
  );
}

function fileGlyph(filename: string) {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (["zip", "tar", "gz", "7z", "rar", "dmg"].includes(ext)) return FileArchive;
  if (["ts", "tsx", "js", "go", "rs", "py", "json", "yaml", "yml", "md", "sql", "sh"].includes(ext)) return FileCode;
  return FileText;
}

function FileAttachment({ block }: { block: FileBlock }) {
  const href = resolveMediaUrl(block.url);
  const downloadUrl = href ? href + (href.includes("?") ? "&download=true" : "?download=true") : "";
  const ext = block.filename.includes(".") ? block.filename.split(".").pop()?.toUpperCase() : "";
  return (
    <div className="file-card">
      <span className="file-icon"><Icon icon={fileGlyph(block.filename)} size={18} /></span>
      <div className="file-copy">
        <strong className="truncate" title={block.filename}>{block.filename}</strong>
        <span className="file-meta">
          {formatBytes(block.size_bytes)}
          {ext && ext.length <= 6 && <> · {ext}</>}
        </span>
      </div>
      {downloadUrl && (
        <a className="icon-button file-download" href={downloadUrl} download={block.filename}
          target="_blank" rel="noreferrer" aria-label={"下载 " + block.filename} title={"下载 " + block.filename}>
          <Icon icon={Download} size={15} />
        </a>
      )}
    </div>
  );
}

export const RichBlockRenderer = memo(function RichBlockRenderer({ block }: { block: RichBlock }) {
  switch (block.type) {
    case "markdown": return <Markdown text={block.text} />;
    case "thinking": return <Thinking block={block} />;
    case "tool_call": return <ToolCall block={block} />;
    case "action_card": return <ActionCard block={block} />;
    case "image": return <ImageAttachment block={block} />;
    case "file": return <FileAttachment block={block} />;
    case "embed_card": return (
      <div className="embed">
        <Icon icon={FileText} size={18} />
        <div className="embed-copy">
          <strong>{block.title}</strong>
          {block.subtitle && <p>{block.subtitle}</p>}
        </div>
        {block.badge && <span className="embed-badge">{block.badge}</span>}
      </div>
    );
  }
});
