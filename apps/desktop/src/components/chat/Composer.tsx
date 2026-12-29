import {
  useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent,
} from "react";
import { ArrowUp, AtSign, Slash, Terminal } from "lucide-react";
import type { Conversation } from "@hjm/protocol";
import { useChatStore } from "../../stores/chatStore";
import { Avatar, Icon, IconButton } from "../common";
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
  const setDraft = useChatStore((s) => s.setDraft);
  const setTyping = useChatStore((s) => s.setTyping);
  const send = useChatStore((s) => s.send);
  const input = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const cooldown = useRef<number | undefined>(undefined);
  const [cursor, setCursor] = useState(value.length);
  const [dismissed, setDismissed] = useState(false);
  const [selected, setSelected] = useState(0);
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
    if (expanded) document.getElementById(listId + active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, expanded, listId]);

  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(cooldown.current);
    if (timer.current !== undefined) setTyping(id, false);
  }, [id, setTyping]);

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
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  }

  function selection(event: SyntheticEvent<HTMLTextAreaElement>) {
    setCursor(event.currentTarget.selectionStart);
  }

  return (
    <div className="composer-area">
      <div className="composer">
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
        {(conversation.kind === "group" || hasCommands) && (
          <div className="composer-leading">
            {conversation.kind === "group" && <IconButton icon={AtSign} size={15} label="提及成员" onClick={() => suggest("@")} />}
            {hasCommands && <IconButton icon={Slash} size={15} label="选择指令" onClick={() => suggest("/")} />}
          </div>
        )}
        <textarea ref={input} value={value} aria-label="消息" placeholder={"发消息给 " + room.name}
          rows={1} onChange={(e) => edit(e.target.value, e.target.selectionStart)} onKeyDown={keyDown}
          onSelect={selection} onBlur={() => { setDismissed(true); stopTyping(); }}
          onFocus={() => setDismissed(false)} aria-autocomplete="list" aria-controls={expanded ? listId : undefined}
          aria-activedescendant={expanded ? listId + active : undefined} />
        <IconButton className="send" label="发送" icon={ArrowUp} size={16} disabled={!value.trim()} onClick={submit} />
      </div>
    </div>
  );
}
