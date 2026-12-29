import type { ConversationResponse } from "@hjm/protocol";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";

// Keep the dialog alive while the server creates a conversation or issues a one-time credential.
export async function inDialog<T>(operation: () => Promise<T>) {
  useUIStore.setState({ busy: true });
  try {
    return await operation();
  } finally {
    useUIStore.setState({ busy: false });
  }
}

export async function enterRoom(request: () => Promise<ConversationResponse>) {
  const { conversation } = await inDialog(request);
  useChatStore.getState().enter(conversation);
  useUIStore.getState().focusChat();
  useUIStore.getState().open(null);
}
