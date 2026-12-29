import type { ReactNode } from "react";
import { CopyButton } from "../common";

function safeLink(value: string) {
  if (!/^https?:\/\//i.test(value)) return;
  try {
    const link = new URL(value);
    if (link.protocol === "http:" || link.protocol === "https:") return link.href;
  } catch {
    // Malformed links remain ordinary, selectable text.
  }
}

// Only construct React text and explicitly supported elements. No HTML parser,
// remote image loading, or conversion of untrusted text into DOM attributes.
function inline(line: string, nested = false) {
  const tokens = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\][\n]+)\]\(([^)\s]+)\)|(?<![\w@])@([a-z0-9_-]+)/gi;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of line.matchAll(tokens)) {
    const [raw, code, bold, label, href, handle] = match;
    const key = match.index;
    if (key > offset) parts.push(line.slice(offset, key));
    if (code) parts.push(<code key={key}>{code}</code>);
    else if (bold) parts.push(<strong key={key}>{nested ? bold : inline(bold, true)}</strong>);
    else if (label && href) {
      const url = safeLink(href);
      parts.push(url ? <a key={key} href={url} target="_blank" rel="noopener noreferrer">{label}</a> : raw);
    } else if (handle) parts.push(<span key={key} className="mention">{raw}</span>);
    offset = key + raw.length;
  }
  if (offset < line.length) parts.push(line.slice(offset));
  return parts;
}

const listItem = /^\s*(?:(\d+)\.|[-+*])\s+(.+)$/;

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const content: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const start = index;
    const line = lines[index++] ?? "";
    const fence = /^\s*```\s*([^\s`]*)/.exec(line);
    if (fence) {
      const code: string[] = [];
      while (index < lines.length) {
        const next = lines[index++] ?? "";
        if (/^\s*```\s*$/.test(next)) break;
        code.push(next);
      }
      const value = code.join("\n");
      content.push(
        <div key={start} className="code-block">
          <div className="code-bar"><span>{fence[1] || "text"}</span><CopyButton text={value} label="复制代码" /></div>
          <pre><code>{value}</code></pre>
        </div>,
      );
      continue;
    }
    const list = listItem.exec(line);
    if (list) {
      const ordered = !!list[1];
      const items = [<li key={start}>{inline(list[2] ?? "")}</li>];
      while (index < lines.length) {
        const next = listItem.exec(lines[index] ?? "");
        if (!next || !!next[1] !== ordered) break;
        items.push(<li key={index++}>{inline(next[2] ?? "")}</li>);
      }
      content.push(ordered ? <ol key={start} start={Number(list[1])}>{items}</ol> : <ul key={start}>{items}</ul>);
      continue;
    }
    if (/^>\s?/.test(line)) {
      content.push(<blockquote key={start}>{inline(line.replace(/^>\s?/, ""))}</blockquote>);
    } else if (line) {
      content.push(<p key={start}>{inline(line)}</p>);
    } else if (index < lines.length) content.push(<br key={start} />);
  }
  return <div className="markdown">{content}</div>;
}
