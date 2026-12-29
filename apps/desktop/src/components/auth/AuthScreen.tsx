import { useState, type FormEvent } from "react";
import { ChevronRight, Eye, EyeOff } from "lucide-react";
import { HealthBar } from "../../HealthBar";
import { useAuthStore } from "../../stores/authStore";
import { AppearancePicker } from "../AppearancePicker";
import { BrandMark, ErrorLine, Icon, IconButton, Spinner, useAction } from "../common";

function AuthForm({ register, switchMode }: { register: boolean; switchMode(): void }) {
  const [invited, setInvited] = useState(false);
  const [visible, setVisible] = useState(false);
  const action = useAction();
  const { login, register: create, error } = useAuthStore();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (key: string) => String(form.get(key) ?? "").trim();
    const password = String(form.get("password") ?? "");
    void action.run(() => register
      ? create({
          username: field("username"), email: field("email"), password,
          display_name: field("display_name"), invite_code: field("invite_code") || undefined,
        })
      : login({ identifier: field("identifier"), password }));
  }

  return (
    <form className="auth-card" onSubmit={submit}>
      <div className="auth-head">
        <BrandMark />
        <h1>{register ? "创建账号" : "登录 HJM·CHAT"}</h1>
        <p className="auth-sub">{register ? "极简克制的即时通讯与 Agent 协作空间" : "输入账号以继续"}</p>
      </div>
      <fieldset disabled={action.busy} className="form-stack">
        {register ? <>
          <div className="form-row">
            <label>用户名
              <input name="username" autoComplete="username" placeholder="用于登录" required
                pattern="[a-zA-Z0-9_]{3,32}" title="3–32 位字母、数字或下划线" maxLength={32} />
            </label>
            <label>显示名称<input name="display_name" autoComplete="nickname" placeholder="聊天昵称" required /></label>
          </div>
          <label>邮箱
            <input name="email" autoComplete="email" type="email" placeholder="name@example.com" required />
          </label>
        </> : (
          <label>用户名或邮箱
            <input name="identifier" autoComplete="username" placeholder="用户名或邮箱地址" required />
          </label>
        )}
        <div className="field">
          <label htmlFor="password">密码</label>
          <span className="input-wrap">
            <input name="password" id="password" type={visible ? "text" : "password"} required
              autoComplete={register ? "new-password" : "current-password"}
              placeholder={register ? "设置登录密码" : "输入密码"} />
            <IconButton icon={visible ? EyeOff : Eye} label={visible ? "隐藏密码" : "显示密码"}
              onClick={() => setVisible(!visible)} />
          </span>
        </div>
        {register && <div>
          <button className="disclosure" type="button" aria-expanded={invited} onClick={() => setInvited(!invited)}>
            <Icon icon={ChevronRight} size={14} />使用邀请码<span className="muted">（可选）</span>
          </button>
          {invited && <span className="input-wrap invite-input">
            <input name="invite_code" aria-label="邀请码" placeholder="输入邀请码" autoComplete="off" />
          </span>}
        </div>}
        <ErrorLine>{action.error || error}</ErrorLine>
        <button className="button primary submit-login" type="submit">
          {action.busy ? <Spinner label={register ? "正在创建…" : "正在登录…"} />
            : (register ? "注册并登录" : "继续")}
        </button>
        <div className="auth-switch">
          {register ? "已有账号？" : "还没有账号？"}
          <button type="button" className="link" onClick={switchMode}>{register ? "返回登录" : "注册账号"}</button>
        </div>
      </fieldset>
    </form>
  );
}

export function AuthScreen() {
  const [register, setRegister] = useState(false);
  const { phase, error, restore, logout } = useAuthStore();
  return (
    <div className="auth-shell">
      <header className="titlebar auth-titlebar" data-tauri-drag-region>
        <AppearancePicker compact />
      </header>
      <main className="auth-page">
        {phase === "restoring" ? <Spinner label="正在恢复登录…" />
          : phase === "unavailable" ? (
            <section className="auth-card">
              <div className="auth-head">
                <BrandMark />
                <h1>暂时无法恢复登录</h1>
              </div>
              <ErrorLine>{error}</ErrorLine>
              <button className="button primary" onClick={restore}>重新连接</button>
              <button className="link" onClick={logout}>退出当前账号</button>
            </section>
          ) : (
            <AuthForm key={String(register)} register={register} switchMode={() => {
              useAuthStore.setState({ error: "" });
              setRegister(!register);
            }} />
          )}
      </main>
      <footer className="auth-footer">
        <HealthBar compact />
      </footer>
    </div>
  );
}
