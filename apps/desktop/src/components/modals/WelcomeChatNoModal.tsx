import { useEffect } from "react";
import { Sparkles } from "lucide-react";
import { useAuthStore } from "../../stores/authStore";
import { CopyButton, Icon } from "../common";

export function WelcomeChatNoModal() {
  const chatNo = useAuthStore((s) => s.newlyIssuedChatNo);
  const clear = useAuthStore((s) => s.clearNewlyIssuedChatNo);

  useEffect(() => {
    if (!chatNo) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") clear();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatNo, clear]);

  if (!chatNo) return null;
  return (
    <div className="backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) clear(); }}>
      <section className="modal chatno-modal" role="dialog" aria-modal="true" aria-label="你的专属 HJM 号">
        <div className="chatno-card">
          <span className="chatno-eyebrow"><Icon icon={Sparkles} size={13} />专属账号已签发</span>
          <h2>欢迎加入 HJM·CHAT</h2>
          <p className="chatno-desc">这是你的永久数字身份，可用于登录或让好友精准搜索添加你。</p>
          <div className="chatno-plate" aria-label={"你的 HJM 号 " + chatNo}>
            <span className="chatno-plate-label">HJM 号</span>
            <strong className="chatno-digits">{chatNo}</strong>
          </div>
          <div className="chatno-actions">
            <CopyButton text={chatNo} label="复制 HJM 号" />
            <button type="button" className="button primary" onClick={clear}>开始聊天</button>
          </div>
        </div>
      </section>
    </div>
  );
}
