import { useEffect, useState } from "react";
import { Check, CornerDownLeft, Cpu, Search, Settings2, ShieldCheck, UsersRound, UserRoundPlus, type LucideIcon } from "lucide-react";
import type { User } from "@hjm/protocol";
import { useAppearanceStore } from "../../lib/appearance";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { modes } from "../AppearancePicker";
import { Avatar, Icon } from "../common";
import { canAdmin, useDirectory, type Profile } from "../directory";
import { Modal } from "./Modal";

interface Command {
  id: string;
  title: string;
  section: string;
  keywords?: string;
  person?: Profile;
  icon?: LucideIcon;
  checked?: boolean;
  run(): void;
}

export function CommandPalette({ user }: { user: User }) {
  const [search, setSearch] = useState("");
  const [index, setIndex] = useState(0);
  const directory = useDirectory();
  const conversations = useChatStore((s) => s.conversations);
  const select = useChatStore((s) => s.select);
  const open = useUIStore((s) => s.open);
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);
  const theme = useAppearanceStore();
  const commands: Command[] = conversations
    .filter((room) => agentsEnabled || room.kind !== "agent_dm")
    .map((room) => {
      const person = directory.room(room);
      return {
        id: room.id, title: person.name, section: "会话", person,
        keywords: [person.handle, person.chatNo, person.groupNo, person.realName].filter(Boolean).join(" "),
        run() { select(room.id); useUIStore.getState().focusChat(); open(null); },
      };
    });
  commands.push(
    { id: "friends", title: "好友", icon: UserRoundPlus, section: "快捷操作", run: () => open("friends") },
    { id: "group", title: "创建群聊", icon: UsersRound, section: "快捷操作", run: () => open("group") },
  );
  if (agentsEnabled) commands.push(
    { id: "agents", title: "Agent 中心", icon: Cpu, section: "快捷操作", run: () => open("agents") },
  );
  commands.push(
    { id: "settings", title: "设置", icon: Settings2, section: "快捷操作", run: () => open("settings") },
  );
  if (canAdmin(user.role)) commands.push({
    id: "admin", title: "治理后台", section: "快捷操作", icon: ShieldCheck, run: () => open("admin"),
  });
  for (const { name, icon, label, value } of modes) commands.push({
    id: value, title: label + " · " + name, icon, section: "切换主题", checked: theme.preference === value,
    run() { theme.select(value); open(null); },
  });
  const results = commands.filter((item) =>
    [item.title, item.section, item.keywords].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const active = index < results.length ? index : 0;
  useEffect(() => {
    document.getElementById("command-" + active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, search]);

  return (
    <Modal title="命令面板" variant="palette">
      <div className="command-search">
        <Icon icon={Search} size={19} />
        <input data-initial-focus role="combobox" aria-expanded="true" aria-controls="command-results"
          aria-activedescendant={results.length ? "command-" + active : undefined}
          aria-label="搜索会话与命令" placeholder="搜索会话、HJM 号、群号与命令…" value={search}
          onChange={(event) => { setSearch(event.target.value); setIndex(0); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !results.length) return;
            if (event.key === "Enter") {
              event.preventDefault();
              results[active]?.run();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((active + (event.key === "ArrowUp" ? -1 : 1) + results.length) % results.length);
            }
          }} />
        <button onClick={() => open(null)} aria-label="关闭"><kbd>Esc</kbd></button>
      </div>
      <div role="listbox" id="command-results" className="modal-scroll">
        {!results.length && <div className="quiet-state">没有匹配的会话或命令</div>}
        {results.map((item, i) => (
          <div key={item.id} role="presentation">
            {item.section !== results[i - 1]?.section && <h3 className="section-label">{item.section}</h3>}
            <button role="option" tabIndex={-1} id={"command-" + i} aria-selected={active === i}
              onMouseMove={() => setIndex(i)} onClick={item.run}>
              {item.person && <Avatar person={item.person} size="small" />}
              {item.icon && <Icon icon={item.icon} />}
              <span className="truncate">{item.title}</span>
              {item.checked && <Icon icon={Check} size={14} />}
              {active === i && <Icon icon={CornerDownLeft} size={14} />}
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}
