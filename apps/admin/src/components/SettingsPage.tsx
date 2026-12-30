import { useState } from "react";
import { Check, CheckCircle2, Globe, Lock } from "lucide-react";
import type { RegistrationMode } from "@hjm/protocol";
import { useAdminStore } from "../stores/adminStore";
import { ErrorBanner, Spinner } from "./primitives";

export function SettingsPage() {
  const { settings, overviewLoading, overviewError, loadOverview, updateRegistrationMode } = useAdminStore();
  const [saving, setSaving] = useState(false);
  const mode = settings?.registration_mode.mode;

  async function selectMode(next: RegistrationMode) {
    if (!mode || mode === next || saving) return;
    setSaving(true);
    try {
      await updateRegistrationMode(next);
    } catch {
      // Surfaced via overviewError.
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <ErrorBanner message={overviewError} onRetry={() => void loadOverview()} />

      <section className="card">
        <div className="card-head">
          <div>
            <h2>注册准入策略</h2>
            <p>控制新成员加入 HJM·CHAT 的门槛，切换后立即对所有客户端生效。</p>
          </div>
          {(overviewLoading || saving) && <Spinner label={saving ? "正在保存…" : ""} />}
        </div>
        <div className="card-body">
          <div className="policy-grid" role="radiogroup" aria-label="注册模式">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "open"}
              disabled={!mode || saving}
              className="policy-card"
              onClick={() => void selectMode("open")}
            >
              <div className="policy-card-head">
                <strong><Globe size={15} aria-hidden="true" />开放注册</strong>
                {mode === "open" && <span className="badge success"><Check size={12} />当前生效</span>}
              </div>
              <p>任意访客均可直接注册账号，系统自动发放可用 HJM 号（跳过保留靓号段）。适合内网团队或公测期。</p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={mode === "invite_only"}
              disabled={!mode || saving}
              className="policy-card"
              onClick={() => void selectMode("invite_only")}
            >
              <div className="policy-card-head">
                <strong><Lock size={15} aria-hidden="true" />仅限邀请</strong>
                {mode === "invite_only" && <span className="badge success"><Check size={12} />当前生效</span>}
              </div>
              <p>新用户注册时必须提供管理员签发的有效邀请码，严格控制成员准入。适合私密生产部署。</p>
            </button>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>治理与安全基线</h2>
            <p>HJM·CHAT v1.0 服务端与独立管理后台内建的核心安全保障。</p>
          </div>
        </div>
        <div className="card-body">
          <div className="posture-list">
            <div className="posture-item">
              <CheckCircle2 size={15} aria-hidden="true" />
              <div>
                <strong>严格 RBAC 门禁</strong>
                <span>全部 /api/v1/admin/* 接口在服务端强制校验 owner 或 admin 角色，普通成员登录后台自动拒绝并吊销会话。</span>
              </div>
            </div>
            <div className="posture-item">
              <CheckCircle2 size={15} aria-hidden="true" />
              <div>
                <strong>全量操作审计落库</strong>
                <span>账号封禁、靓号分配、邀请码签发、Agent 凭证吊销与注册策略变更均原子写入 audit_logs。</span>
              </div>
            </div>
            <div className="posture-item">
              <CheckCircle2 size={15} aria-hidden="true" />
              <div>
                <strong>独立会话与单飞刷新</strong>
                <span>管理后台使用独立 hjm-admin.session 存储，401 自动单飞轮换 Refresh Token，与聊天客户端完全隔离。</span>
              </div>
            </div>
            <div className="posture-item">
              <CheckCircle2 size={15} aria-hidden="true" />
              <div>
                <strong>限流与可信代理边界</strong>
                <span>公开认证写接口受按 IP 令牌桶限流保护，仅在显式配置 TRUSTED_PROXIES 时信任转发头，防 IP 伪造。</span>
              </div>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
