import { ConversationSchema, MessageSchema, type Conversation, type Message } from "@hjm/protocol";

const stores = ["conversations", "messages"];
const messageLimit = 200;

function openCache() {
  return new Promise<IDBDatabase | undefined>((resolve, reject) => {
    const request = globalThis.indexedDB?.open("hjm-chat-cache", 1);
    if (!request) return resolve(undefined);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      resolve(undefined);
    };
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      try {
        for (const name of stores) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: "key" });
        }
      } catch (error) {
        request.transaction?.abort();
        reject(error);
      }
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// A successful put can still be rolled back (e.g. quota at commit).
// Wait for the transaction and release the connection on every exit path.
async function transact<T>(
  userId: string, scope: string | string[], mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => IDBRequest<T>,
): Promise<T | undefined> {
  if (!userId || userId.includes(":")) return;
  try {
    const db = await openCache();
    if (!db) return;
    try {
      const transaction = db.transaction(scope, mode);
      const request = run(transaction);
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = transaction.onerror = () => reject(transaction.error);
      });
      return request.result;
    } finally {
      db.close();
    }
  } catch {
    // Storage is optional. A denied, corrupt or full database is a cache miss.
    return undefined;
  }
}

function readRecord(userId: string, store: string, key: string) {
  return transact<Record<string, unknown>>(userId, store, "readonly", (tx) => tx.objectStore(store).get(key));
}

export async function readCachedConversations(userId: string): Promise<Conversation[]> {
  const record = await readRecord(userId, "conversations", userId);
  if (record?.key !== userId || !Array.isArray(record.conversations)) return [];
  return record.conversations.flatMap((value: unknown) => {
    const parsed = ConversationSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

export async function writeCachedConversations(userId: string, conversations: Conversation[]): Promise<void> {
  await transact(userId, "conversations", "readwrite", (tx) =>
    tx.objectStore("conversations").put({ key: userId, conversations, updatedAt: Date.now() }));
}

function recentMessages(messages: Message[], conversationId: string) {
  return messages.filter((row) => row.conversation_id === conversationId && row.seq > 0 && !("delivery" in row))
    .sort((a, b) => a.seq - b.seq).slice(-messageLimit);
}

export async function readCachedMessages(userId: string, conversationId: string): Promise<Message[]> {
  const key = `${userId}:${conversationId}`;
  const record = await readRecord(userId, "messages", key);
  if (record?.key !== key || record.userId !== userId || record.conversationId !== conversationId ||
    !Array.isArray(record.messages)) return [];
  return recentMessages(record.messages.flatMap((value: unknown) => {
    const parsed = MessageSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  }), conversationId);
}

export async function writeCachedMessages(userId: string, conversationId: string, messages: Message[]): Promise<void> {
  await transact(userId, "messages", "readwrite", (tx) => tx.objectStore("messages").put({
    key: `${userId}:${conversationId}`, userId, conversationId,
    messages: recentMessages(messages, conversationId), updatedAt: Date.now(),
  }));
}

export async function clearUserCache(userId: string): Promise<void> {
  await transact(userId, stores, "readwrite", (tx) => {
    // Delete this account's entire key range without reading other users' messages.
    const prefix = userId + ":";
    const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
    tx.objectStore("conversations").delete(userId);
    return tx.objectStore("messages").delete(range);
  });
}
