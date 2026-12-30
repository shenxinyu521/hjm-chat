import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Bell, Camera, Check, ChevronRight, Cpu, Database, KeyRound, Laptop, LogOut } from "lucide-react";
import type { User } from "@hjm/protocol";
import { requestNotificationPermission } from "../../lib/platform";
import { api, useAuthStore } from "../../stores/authStore";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { HealthBar } from "../../HealthBar";
import { AppearancePicker } from "../AppearancePicker";
import { Avatar, ErrorLine, Icon, IdPill, Spinner, useAction } from "../common";
import { timeLabel, useDirectory } from "../directory";
import { Modal } from "./Modal";

export function SettingsModal({ user }: { user: User }) {
  const logout = useAuthStore((s) => s.logout);
  const updateProfile = useAuthStore((s) => s.updateProfile);
  const changePassword = useAuthStore((s) => s.changePassword);
  const loadSessions = useAuthStore((s) => s.loadSessions);
  const revokeSession = useAuthStore((s) => s.revokeSession);
  const sessions = useAuthStore((s) => s.sessions);
  const loadingSessions = useAuthStore((s) => s.loadingSessions);
  const sessionsError = useAuthStore((s) => s.sessionsError);
  const agentsEnabled = useUIStore((s) => s.agentsEnabled);
  const setAgentsEnabled = useUIStore((s) => s.setAgentsEnabled);
  const notificationsEnabled = useUIStore((s) => s.notificationsEnabled);
  const setNotificationsEnabled = useUIStore((s) => s.setNotificationsEnabled);
  const clearCache = useChatStore((s) => s.clearCache);
  const directory = useDirectory();

  const [displayName, setDisplayName] = useState(user.display_name);
  const [bio, setBio] = useState(user.bio ?? "");
  const [profileSaved, setProfileSaved] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordSaved, setPasswordSaved] = useState(false);
  const [passwordValidation, setPasswordValidation] = useState("");
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | "unsupported">(() => {
    try {
      if (typeof window === "undefined" || !window.Notification) return "unsupported";
      const current = window.Notification.permission;
      return current === "granted" || current === "denied" || current === "default" ? current : "unsupported";
    } catch {
      return "unsupported";
    }
  });
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheCleared, setCacheCleared] = useState(false);

  const avatarInput = useRef<HTMLInputElement>(null);
  const profileAction = useAction();
  const passwordAction = useAction();
  const sessionAction = useAction();

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (!profileSaved) return;
    const timer = window.setTimeout(() => setProfileSaved(false), 2000);
    return () => window.clearTimeout(timer);
  }, [profileSaved]);

  useEffect(() => {
    if (!cacheCleared) return;
    const timer = window.setTimeout(() => setCacheCleared(false), 2400);
    return () => window.clearTimeout(timer);
  }, [cacheCleared]);

  const notificationsChecked = notificationPermission === "granted" && notificationsEnabled;
  const notificationDescription = notificationPermission === "unsupported"
    ? "当前运行环境不支持系统桌面通知。"
    : notificationPermission === "denied"
      ? "通知权限已被系统或浏览器拒绝，请在系统设置中重新开启。"
      : notificationsChecked
        ? "应用处于后台时，新消息将弹出桌面提醒并支持点击直达会话。"
        : notificationPermission === "granted"
          ? "已暂停桌面消息提醒，可随时重新开启。"
          : "授权后，应用在后台收到新消息时将弹出桌面提醒。";

  async function toggleNotifications() {
    if (requestingPermission || notificationPermission === "unsupported" || notificationPermission === "denied") return;
    if (notificationPermission === "granted") {
      setNotificationsEnabled(!notificationsEnabled);
      return;
    }
    setRequestingPermission(true);
    try {
      const result = await requestNotificationPermission();
      setNotificationPermission(result);
      if (result === "granted") setNotificationsEnabled(true);
    } finally {
      setRequestingPermission(false);
    }
  }

  async function handleClearCache() {
    if (clearingCache) return;
    setClearingCache(true);
    setCacheCleared(false);
    try {
      await clearCache(user.id);
      setCacheCleared(true);
    } finally {
      setClearingCache(false);
    }
  }

  function onAvatarChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void profileAction.run(async () => {
      const uploaded = await api.uploadAttachment({ file, filename: file.name || "avatar.png", kind: "avatar" });
      await updateProfile({ avatar_url: uploaded.url });
      setProfileSaved(true);
    });
  }

  function saveProfile(event: FormEvent) {
    event.preventDefault();
    const trimmed = displayName.trim();
    if (!trimmed) return;
    void profileAction.run(async () => {
      await updateProfile({ display_name: trimmed, bio: bio.trim() });
      setProfileSaved(true);
    });
  }

  function submitPassword(event: FormEvent) {
    event.preventDefault();
    setPasswordValidation("");
    setPasswordSaved(false);
    if (newPassword.length < 8) {
      setPasswordValidation("新密码长度至少为 8 位");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordValidation("两次输入的新密码不一致");
      return;
    }
    void passwordAction.run(async () => {
      await changePassword({ current_password: currentPassword, new_password: newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordSaved(true);
      setShowPassword(false);
    });
  }

  return (
    <Modal title="设置">
      <div className="modal-scroll settings">
        <section className="settings-hero">
          <div className="person-row">
            <div className="avatar-upload-wrap">
              <Avatar person={directory.profile("human", user.id)} size="large" />
              <input ref={avatarInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden
                onChange={onAvatarChange} />
              <button type="button" className="avatar-edit-btn" aria-label="更换头像"
                disabled={profileAction.busy} onClick={() => avatarInput.current?.click()}>
                <Icon icon={Camera} size={13} />
              </button>
            </div>
            <div className="person-label">
              <strong>{user.display_name}</strong>
              <span>{user.email} · {{ owner: "所有者", admin: "管理员", member: "成员" }[user.role]}</span>
              <div className="settings-id-row">
                <IdPill label="HJM 号" value={user.chat_no} />
              </div>
            </div>
            <button className="button danger small" aria-label="退出登录" onClick={logout}>
              <Icon icon={LogOut} size={14} />退出登录
            </button>
          </div>
          <form className="form-stack settings-profile-form" onSubmit={saveProfile}>
            <fieldset disabled={profileAction.busy} className="form-stack">
              <div className="form-row">
                <label>昵称
                  <input value={displayName} maxLength={64} required onChange={(e) => setDisplayName(e.target.value)} />
                </label>
              </div>
              <label>个人简介
                <textarea value={bio} rows={2} maxLength={280} placeholder="一句话介绍你自己"
                  onChange={(e) => setBio(e.target.value)} />
              </label>
              <ErrorLine>{profileAction.error}</ErrorLine>
              <div className="split">
                <span className="meta success" aria-live="polite">
                  {profileSaved && <><Icon icon={Check} size={13} />资料已保存</>}
                </span>
                <button type="submit" className="button small primary" disabled={!displayName.trim()}>
                  {profileAction.busy ? "保存中…" : "保存资料"}
                </button>
              </div>
            </fieldset>
          </form>
        </section>

        <AppearancePicker />

        <section className="settings-section settings-preferences">
          <div className="settings-toggle-row">
            <div className="settings-toggle-copy">
              <strong><Icon icon={Bell} size={14} />桌面消息通知</strong>
              <span>{notificationDescription}</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={notificationsChecked}
              aria-label="桌面消息通知"
              disabled={requestingPermission || notificationPermission === "unsupported" || notificationPermission === "denied"}
              className="settings-switch"
              onClick={() => void toggleNotifications()}
            >
              <span className="switch" />
            </button>
          </div>
          <div className="settings-toggle-row settings-row-divided">
            <div className="settings-toggle-copy">
              <strong><Icon icon={Database} size={14} />本地离线缓存</strong>
              <span>缓存近期会话与消息以加速冷启动（每会话最多 200 条），可随时清除。</span>
            </div>
            <div className="settings-cache-action">
              {cacheCleared && <span className="meta success" aria-live="polite"><Icon icon={Check} size={13} />已清除</span>}
              <button
                type="button"
                className="button small"
                disabled={clearingCache}
                onClick={() => void handleClearCache()}
              >
                {clearingCache ? "清除中…" : "清除缓存"}
              </button>
            </div>
          </div>
          <div className="settings-toggle-row settings-row-divided">
            <div className="settings-toggle-copy">
              <strong><Icon icon={Cpu} size={14} />Agent 扩展（预览）</strong>
              <span>开启后在侧栏与命令面板显示 Agent 中心和机器人协作入口。</span>
            </div>
            <button type="button" role="switch" aria-checked={agentsEnabled} aria-label="启用 Agent 扩展"
              className="settings-switch" onClick={() => setAgentsEnabled(!agentsEnabled)}>
              <span className="switch" />
            </button>
          </div>
        </section>

        <section className="settings-section">
          <div className="split">
            <h3><Icon icon={KeyRound} size={14} />密码与安全</h3>
            <button type="button" className="disclosure" aria-expanded={showPassword}
              onClick={() => { setShowPassword(!showPassword); setPasswordValidation(""); passwordAction.clear(); }}>
              <Icon icon={ChevronRight} size={13} />修改密码
            </button>
          </div>
          {passwordSaved && <p className="meta success">密码已更新，其他设备会话已自动下线。</p>}
          {showPassword && (
            <form className="form-stack password-form" onSubmit={submitPassword}>
              <fieldset disabled={passwordAction.busy} className="form-stack">
                <label>当前密码
                  <input type="password" value={currentPassword} required autoComplete="current-password"
                    onChange={(e) => setCurrentPassword(e.target.value)} />
                </label>
                <div className="form-row">
                  <label>新密码
                    <input type="password" value={newPassword} required minLength={8} autoComplete="new-password"
                      placeholder="至少 8 位" onChange={(e) => setNewPassword(e.target.value)} />
                  </label>
                  <label>确认新密码
                    <input type="password" value={confirmPassword} required minLength={8} autoComplete="new-password"
                      onChange={(e) => setConfirmPassword(e.target.value)} />
                  </label>
                </div>
                <ErrorLine>{passwordValidation || passwordAction.error}</ErrorLine>
                <div className="actions">
                  <button type="submit" className="button small primary">
                    {passwordAction.busy ? "更新中…" : "更新密码"}
                  </button>
                  <button type="button" className="button small" onClick={() => setShowPassword(false)}>取消</button>
                </div>
              </fieldset>
            </form>
          )}
        </section>

        <section className="settings-section">
          <div className="split">
            <h3><Icon icon={Laptop} size={14} />活跃设备 · {sessions.length}</h3>
            {loadingSessions && <Spinner label="" />}
          </div>
          <ErrorLine retry={loadSessions}>{sessionsError}</ErrorLine>
          <ErrorLine>{sessionAction.error}</ErrorLine>
          <div className="session-list">
            {sessions.map((item) => (
              <div key={item.id} className="record-row">
                <div className="person-label">
                  <strong>
                    {item.device_name || "桌面设备"}
                    {item.is_current && <span className="badge success">当前设备</span>}
                  </strong>
                  <span>登录于 {timeLabel(item.created_at, true)}</span>
                </div>
                <button type="button" className="link danger" disabled={sessionAction.busy}
                  onClick={() => sessionAction.run(() => revokeSession(item.id))}>
                  {item.is_current ? "退出此设备" : "下线"}
                </button>
              </div>
            ))}
          </div>
        </section>

        <HealthBar />
      </div>
    </Modal>
  );
}
