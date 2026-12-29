import {
  useEffect, useId, useLayoutEffect, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type SyntheticEvent,
} from "react";
import { ArrowUp, AtSign, Ban, Paperclip, Reply, Slash, Terminal, X } from "lucide-react";
import type { Conversation, RichBlock } from "@hjm/protocol";
import { errorText } from "../../api/httpClient";
import { api } from "../../stores/authStore";
import { useChatStore } from "../../stores/chatStore";
import { Avatar, ErrorLine, Icon, IconButton, Spinner } from "../common";
import { useDirectory, type Profile } from "../directory";

interface Suggestion {
  key: string;
  label: string;
  detail: string;
  value: string;
  person?: Profile;
}

export function Composer({ conversation }: { conversation: Conversation }) {
  const id = conversation.id;
  const value = useChatStore((s) => s.drafts[id] ?? "");
  const reply = useChatStore((s) => s.replyTo[id]);
  const setDraft = useChatStore((s) => s.setDraft);
  const setReplyTo = useChatStore((s) => s.setReplyTo);
  const setTyping = useChatStore((s) => s.setTyping);
  const send = useChatStore((s) => s.send);
  const sendBlocks = useChatStore((s) => s.sendBlocks);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const cooldown = useRef<number | undefined>(undefined);
  const [cursor, setCursor] = useState(value.length);
  const [dismissed, setDismissed] = useState(false);
  const [selected, setSelected] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [dragging, setDragging] = useState(false);
  const listId = useId();
  const directory = useDirectory();
  const room = directory.room(conversation);
  const members = (conversation.members ?? []).filter((m) => m.actor_kind !== "human" || m.actor_id !== directory.me);
  const hasAgent = conversation.kind !== "dm" && members.some((m) => m.actor_kind === "agent");
  const hasCommands = hasAgent && members.some((m) => directory.member(m).agent?.capabilities.commands?.length);
  const before = value.slice(0, cursor);
  const trigger = dismissed ? null : /(?:^|[\s，。！？、（：「」]|[\u4e00-\u9fff])([@/])([^\s@/]*)$/.exec(before);
  const query = (trigger?.[2] ?? "").toLowerCase();
  const start = cursor - query.length - 1;
  const options: Suggestion[] = [];
  for (const actor of members) {
    if (!trigger || (conversation.kind === "dm" && actor.actor_kind === "agent")) continue;
    const person = directory.member(actor);
    if (!person.handle) continue;
    const handle = "@" + person.handle;
    if (trigger[1] === "@") {
      if ((person.name + " " + handle).toLowerCase().includes(query)) options.push({
        key: actor.actor_kind + person.id, label: person.name, detail: handle, value: handle, person,
      });
    } else if (person.agent?.status === "active") {
      for (const command of person.agent.capabilities.commands ?? []) {
        const name = "/" + command.name.replace(/^\//, "");
        if (!name.toLowerCase().includes(query) && !command.description.toLowerCase().includes(query)) continue;
        const mention = conversation.kind === "group" && actor.agent_context_policy === "mention_only"
          && !before.slice(0, start).split(/\s+/).includes(handle);
        options.push({
          key: person.id + name, label: name, detail: [command.description, handle].filter(Boolean).join(" · "),
          value: mention ? handle + " " + name : name,
        });
      }
    }
  }
  const active = selected < options.length ? selected : 0;
  const expanded = options.length > 0;

  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = "auto";
    const next = value ? field.scrollHeight : 26;
    field.style.height = Math.min(next, 160) + "px";
    field.style.overflowY = next > 160 ? "auto" : "hidden";
  }, [value]);

  useEffect(() => {
    if (reply) input.current?.focus();
  }, [reply]);

  useEffect(() => {
    if (expanded) document.getElementById(listId + active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, expanded, listId]);

  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(cooldown.current);
    if (timer.current !== undefined) setTyping(id, false);
  }, [id, setTyping]);

  if (conversation.disbanded_at) {
    return (
      <div className="composer-area">
        <div className="composer-readonly" role="status">
          <Icon icon={Ban} size={15} />
          <span>该群聊已解散，无法发送新消息</span>
        </div>
      </div>
    );
  }

  function stopTyping() {
    window.clearTimeout(timer.current);
    window.clearTimeout(cooldown.current);
    if (timer.current !== undefined) setTyping(id, false);
    timer.current = undefined;
    cooldown.current = undefined;
  }

  function edit(text: string, position: number) {
    setDraft(id, text);
    setCursor(position);
    setSelected(0);
    setDismissed(false);
    if (!text.trim()) return stopTyping();
    if (cooldown.current === undefined) {
      cooldown.current = window.setTimeout(() => { cooldown.current = undefined; }, 1500);
      setTyping(id, true);
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(stopTyping, 2500);
  }

  function insert(text: string, from: number, to: number) {
    const end = from + text.length;
    edit(value.slice(0, from) + text + value.slice(to), end);
    input.current?.focus();
    window.requestAnimationFrame(() => input.current?.setSelectionRange(end, end));
  }

  function choose(option: Suggestion) {
    insert(option.value + " ", start, cursor);
  }

  function suggest(symbol: string) {
    const from = input.current?.selectionStart ?? value.length;
    const prefix = from && !/\s/.test(value[from - 1] ?? "") ? " " : "";
    insert(prefix + symbol, from, input.current?.selectionEnd ?? from);
  }

  async function uploadFiles(files: File[]) {
    if (!files.length || uploading) return;
    setUploading(true);
    setUploadError("");
    try {
      const blocks: RichBlock[] = [];
      for (const file of files) {
        const isImage = /^image\/(png|jpeg|gif|webp)$/i.test(file.type);
        const uploaded = await api.uploadAttachment({
          file,
          filename: file.name || (isImage ? "image.png" : "file"),
          kind: isImage ? "image" : "file",
          conversationId: id,
        });
        if (uploaded.kind === "image") {
          blocks.push({
            type: "image",
            id: crypto.randomUUID(),
            attachment_id: uploaded.id,
            url: uploaded.url,
            filename: uploaded.filename,
            mime_type: uploaded.mime_type,
            size_bytes: uploaded.size_bytes,
            ...(uploaded.width ? { width: uploaded.width } : {}),
            ...(uploaded.height ? { height: uploaded.height } : {}),
          });
        } else {
          blocks.push({
            type: "file",
            id: crypto.randomUUID(),
            attachment_id: uploaded.id,
            url: uploaded.url,
            filename: uploaded.filename,
            mime_type: uploaded.mime_type,
            size_bytes: uploaded.size_bytes,
          });
        }
      }
      if (blocks.length) sendBlocks(id, blocks);
    } catch (cause) {
      setUploadError(errorText(cause));
    } finally {
      setUploading(false);
    }
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    void uploadFiles(picked);
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    void uploadFiles(files);
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    setDragging(true);
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length) void uploadFiles(files);
  }

  function submit() {
    if (!value.trim()) return;
    send(id, value);
    stopTyping();
    setCursor(0);
    input.current?.focus();
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (expanded) {
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(true);
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        setSelected((active + (event.key === "ArrowUp" ? -1 : 1) + options.length) % options.length);
        return;
      }
      const option = options[active];
      if (option && event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        choose(option);
        return;
      }
    }
    if (event.key === "Escape" && reply) {
      event.preventDefault();
      setReplyTo(id, null);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  }

  function selection(event: SyntheticEvent<HTMLTextAreaElement>) {
    setCursor(event.currentTarget.selectionStart);
  }

  const replyAuthor = reply ? directory.profile(reply.sender_kind, reply.sender_id ?? "").name : "";

  return (
    <div className="composer-area" data-dragging={dragging}
      onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      {uploadError && <div className="composer-feedback"><ErrorLine>{uploadError}</ErrorLine></div>}
      {uploading && <div className="composer-feedback"><Spinner label="正在上传附件…" /></div>}
      {reply && (
        <div className="reply-strip">
          <Icon icon={Reply} size={13} />
          <div className="reply-strip-copy">
            <strong>回复 {replyAuthor}</strong>
            <span className="truncate">{reply.status === "recalled" ? "消息已撤回" : (reply.plain_text || "富媒体消息")}</span>
          </div>
          <IconButton icon={X} size={14} label="取消回复" onClick={() => setReplyTo(id, null)} />
        </div>
      )}
      <div className="composer">
        {dragging && <div className="drop-overlay">松开发送图片或文件</div>}
        {expanded && (
          <div className="suggestions" id={listId} role="listbox" aria-label={trigger?.[1] === "@" ? "提及成员" : "可用指令"}>
            {options.map((option, index) => (
              <button role="option" key={option.key} id={listId + index} aria-selected={index === active}
                tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(option)}>
                {option.person ? <Avatar person={option.person} size="small" /> : <Icon icon={Terminal} />}
                <strong>{option.label}</strong><span className="truncate">{option.detail}</span>
              </button>
            ))}
          </div>
        )}
        <input ref={fileInput} type="file" multiple hidden onChange={onFileChange} />
        <div className="composer-leading">
          <IconButton icon={Paperclip} size={15} label="发送图片或文件" disabled={uploading}
            onClick={() => fileInput.current?.click()} />
          {conversation.kind === "group" && <IconButton icon={AtSign} size={15} label="提及成员" onClick={() => suggest("@")} />}
          {hasCommands && <IconButton icon={Slash} size={15} label="选择指令" onClick={() => suggest("/")} />}
        </div>
        <textarea ref={input} value={value} aria-label="消息" placeholder={"发消息给 " + room.name}
          rows={1} onChange={(e) => edit(e.target.value, e.target.selectionStart)} onKeyDown={keyDown}
          onPaste={onPaste} onSelect={selection} onBlur={() => { setDismissed(true); stopTyping(); }}
          onFocus={() => setDismissed(false)} aria-autocomplete="list" aria-controls={expanded ? listId : undefined}
          aria-activedescendant={expanded ? listId + active : undefined} />
        <IconButton className="send" label="发送" icon={ArrowUp} size={16} disabled={!value.trim()} onClick={submit} />
      </div>
    </div>
  );
}
