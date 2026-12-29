import { LogOut } from "lucide-react";
import type { User } from "@hjm/protocol";
import { useAuthStore } from "../../stores/authStore";
import { HealthBar } from "../../HealthBar";
import { AppearancePicker } from "../AppearancePicker";
import { Avatar, Icon } from "../common";
import { useDirectory } from "../directory";
import { Modal } from "./Modal";

export function SettingsModal({ user }: { user: User }) {
  const logout = useAuthStore((s) => s.logout);
  const directory = useDirectory();
  return (
    <Modal title="设置">
      <div className="modal-scroll settings">
        <section className="person-row">
          <Avatar person={directory.profile("human", user.id)} size="large" />
          <div className="person-label">
            <strong>{user.display_name} · @{user.username}</strong>
            <span>{user.email} · {{ owner: "所有者", admin: "管理员", member: "成员" }[user.role]}</span>
          </div>
          <button className="button danger" onClick={logout}><Icon icon={LogOut} size={15} />退出登录</button>
        </section>
        <AppearancePicker />
        <HealthBar />
      </div>
    </Modal>
  );
}
