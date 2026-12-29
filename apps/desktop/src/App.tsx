import { useEffect } from "react";
import { useAppearance } from "./lib/appearance";
import { isTauri, setWindowTitle } from "./lib/platform";
import { AuthScreen } from "./components/auth/AuthScreen";
import { AppShell } from "./components/layout/AppShell";
import { useAuthStore } from "./stores/authStore";
import { useChatStore } from "./stores/chatStore";
import { useSocialStore } from "./stores/socialStore";
import { useUIStore } from "./stores/uiStore";

export default function App() {
  useAppearance();
  const user = useAuthStore((s) => s.phase === "authenticated" ? s.session?.user : undefined);
  const userId = user?.id;
  useEffect(() => {
    void setWindowTitle("HJM·CHAT");
    void useAuthStore.getState().restore();
  }, []);

  useEffect(() => {
    if (!userId) return;
    useChatStore.getState().start(userId);
    // Client WS has no membership or friend-request event. Keep these lists
    // fresh while the window is visible without polling message history.
    function refresh() {
      if (document.hidden || !navigator.onLine) return;
      const chat = useChatStore.getState();
      const social = useSocialStore.getState();
      if (!chat.loading) void chat.loadConversations();
      if (!social.loadingFriends) void social.loadFriends();
      if (!social.loadingAgents) void social.loadAgents();
    }
    const timer = window.setInterval(refresh, 45_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      useChatStore.getState().reset();
      useSocialStore.getState().reset();
      useUIStore.getState().reset();
    };
  }, [userId]);

  return (
    <div className="window" data-runtime={isTauri() ? "tauri" : "web"}>
      {user ? <AppShell user={user} /> : <AuthScreen />}
    </div>
  );
}
