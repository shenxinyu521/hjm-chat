import { useState, type FormEvent } from "react";
import { Eye, EyeOff, LogOut, RefreshCw, ShieldCheck } from "lucide-react";
import { useAdminAuthStore } from "../stores/adminAuthStore";
import { BrandMark, ErrorBanner, Spinner, ThemeSwitch } from "./primitives";

export function LoginView() {
  const { phase, error, login, restore, logout } = useAdminAuthStore();
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const identifier = String(fields.get("identifier") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    if (!identifier || !password) return;
    setBusy(true);
    try {
      await login({
        identifier,
        password,
        device_name: "HJM·CHAT 管理后台",
      });
    } catch {
      // Error text is populated by adminAuthStore.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-shell">
      <header className="auth-topbar">
        <div className="brand">
          <BrandMark />
          <span>HJM·CHAT</span>
          <span className="brand-tag">ADMIN</span>
        </div>
        <ThemeSwitch compact />
      </header>

      <main className="auth-center">
        <section className="auth-card" aria-label="管理员登录">
          <div className="auth-head">
            <BrandMark large />
            <h1>HJM·CHAT 管理后台</h1>
            <p>
              {phase === "restoring"
                ? "正在验证管理员会话…"
                : phase === "unavailable"
                  ? "当前无法连接到服务端，请稍后重试。"
                  : "使用所有者或管理员账号登录治理控制台"}
            </p>
          </div>

          {phase === "restoring" && (
            <div className="flex justify-center py-4" role="status">
              <Spinner label="正在验证登录状态…" />
            </div>
          )}

          {phase === "guest" && (
            <form className="auth-form" onSubmit={(e) => void handleSubmit(e)}>
              <label className="field">
                账号
                <input
                  className="input"
                  name="identifier"
                  autoComplete="username"
                  placeholder="HJM 号或邮箱"
                  required
                  disabled={busy}
                />
              </label>
              <label className="field">
                密码
                <div className="input-group">
                  <input
                    type={showPassword ? "text" : "password"}
                    name="password"
                    autoComplete="current-password"
                    placeholder="输入管理员密码"
                    required
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              </label>
              <ErrorBanner message={error} />
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? "登录中…" : "登录"}
              </button>
            </form>
          )}

          {phase === "unavailable" && (
            <div className="auth-form">
              <ErrorBanner message={error} />
              <div className="flex gap-2">
                <button type="button" className="btn primary flex-1" onClick={() => void restore()}>
                  <RefreshCw size={14} aria-hidden="true" />
                  重试
                </button>
                <button type="button" className="btn" onClick={() => void logout()}>
                  <LogOut size={14} aria-hidden="true" />
                  退出登录
                </button>
              </div>
            </div>
          )}

          <p className="auth-footnote inline-flex items-center justify-center gap-1.5">
            <ShieldCheck size={13} aria-hidden="true" />
            仅限 owner / admin 角色访问 · 全程写入审计日志
          </p>
        </section>
      </main>
    </div>
  );
}
