import {
  ServerToClientFrameSchema, type Conversation, type ListMessagesResponse, type Message,
  type MessageSearchHit, type SearchMessagesResponse,
} from "@hjm/protocol";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import wire from "../../../../contracts/examples/wire.json";
import * as cache from "../lib/localCache";
import { computeVirtualLayout, useVirtualList } from "../lib/useVirtualList";
import { api, useAuthStore } from "../stores/authStore";
import { socket, useChatStore } from "../stores/chatStore";
import { highlightSegments, useSearchStore } from "../stores/searchStore";
import { useSocialStore } from "../stores/socialStore";
import { emptyTimeline, hasMessageSeq, totalUnread, type ChatMessage } from "../stores/timeline";

const frames = wire.ServerToClient.map((frame) => ServerToClientFrameSchema.parse(frame));
const { conversation: room } = frames.find((frame) => frame.type === "conversation.updated")!.payload;
const { message } = frames.find((frame) => frame.type === "message.created")!.payload;
const { user } = frames.find((frame) => frame.type === "auth.ok")!.payload;
const id = room.id;
const otherId = crypto.randomUUID();
const chat = useChatStore.getState;
const search = useSearchStore.getState;

function row(seq: number, conversationId = id): Message {
  return { ...message, id: crypto.randomUUID(), conversation_id: conversationId, seq, client_msg_id: "c" + seq };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(() => {
  chat().reset();
  useAuthStore.setState({ session: null });
  vi.useRealTimers();
});

type Entry = {
  key: string; userId?: string; conversationId?: string;
  conversations?: unknown[]; messages?: unknown[]; updatedAt: number;
};

// Only the subset used by localCache. Commit is asynchronous and can fail
// independently of open or the individual requests.
function installDatabase() {
  const tables = new Map<string, Map<string, Entry>>();
  const table = (name: string) => tables.get(name)!;
  const fault = { at: "" };
  const createObjectStore = vi.fn((name: string) => tables.set(name, new Map()));
  const close = vi.fn();
  const db = {
    createObjectStore, close, objectStoreNames: { contains: (name: string) => tables.has(name) },
    transaction(scope: string | string[], mode: IDBTransactionMode) {
      if (fault.at === "transaction") throw new Error("Database unavailable");
      const writes: Array<() => void> = [];
      const tx = {
        oncomplete: () => {}, onabort: () => {}, onerror: () => {},
        objectStore(name: string) {
          if (![scope].flat().includes(name) || !tables.has(name)) throw new Error("Missing store");
          const entries = table(name);
          return {
            get: (key: string) => ({ result: structuredClone(entries.get(key)) }),
            put(value: Entry) {
              const copy = structuredClone(value);
              writes.push(() => entries.set(copy.key, copy));
              return { result: copy.key };
            },
            delete(key: string | { lower: string; upper: string }) {
              writes.push(() => {
                for (const k of entries.keys()) {
                  if (typeof key === "string" ? k === key : k >= key.lower && k <= key.upper) entries.delete(k);
                }
              });
              return { result: undefined };
            },
          };
        },
      };
      queueMicrotask(() => {
        if (fault.at === "abort") return tx.onabort();
        if (fault.at === "quota" || (mode === "readonly" && writes.length)) return tx.onerror();
        for (const write of writes) write();
        tx.oncomplete();
      });
      return tx;
    },
  };
  const open = vi.fn(() => {
    if (fault.at === "denied") throw new DOMException("Private mode", "SecurityError");
    const request = {
      result: db, onupgradeneeded: () => {}, onsuccess: () => {}, onerror: () => {}, onblocked: () => {},
    };
    queueMicrotask(() => {
      if (fault.at === "open") return request.onerror();
      if (fault.at === "blocked") request.onblocked();
      if (!tables.size) request.onupgradeneeded();
      request.onsuccess();
    });
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
  return { table, fault, open, createObjectStore, close };
}

describe("account-scoped IndexedDB cache", () => {
  it("opens version 1, stores snapshots and erases only the exact user's keys across rooms", async () => {
    const db = installDatabase();
    const peer = user.id + "0";
    const other = row(1, otherId);
    const shared = row(2);
    await cache.writeCachedConversations(user.id, [room]);
    await cache.writeCachedConversations(peer, [{ ...room, title: "另一账号" }]);
    await cache.writeCachedMessages(user.id, id, [message]);
    await cache.writeCachedMessages(user.id, otherId, [other]);
    await cache.writeCachedMessages(peer, id, [shared]);
    expect(db.open).toHaveBeenCalledWith("hjm-chat-cache", 1);
    expect(db.createObjectStore.mock.calls).toEqual([
      ["conversations", { keyPath: "key" }], ["messages", { keyPath: "key" }],
    ]);
    expect(db.table("conversations").get(user.id)).toEqual({
      key: user.id, conversations: [room], updatedAt: expect.any(Number),
    });
    expect(db.table("messages").get(user.id + ":" + id)).toEqual({
      key: user.id + ":" + id, userId: user.id, conversationId: id, messages: [message], updatedAt: expect.any(Number),
    });
    const copy = await cache.readCachedConversations(user.id);
    expect(copy).toEqual([room]);
    copy[0]!.title = "修改副本";
    expect(await cache.readCachedConversations(user.id)).toEqual([room]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([message]);
    expect(await cache.readCachedMessages(user.id, otherId)).toEqual([other]);
    await cache.clearUserCache(user.id);
    expect(await cache.readCachedConversations(user.id)).toEqual([]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([]);
    expect(await cache.readCachedMessages(user.id, otherId)).toEqual([]);
    expect(await cache.readCachedConversations(peer)).toEqual([{ ...room, title: "另一账号" }]);
    expect(await cache.readCachedMessages(peer, id)).toEqual([shared]);
    expect(db.close).toHaveBeenCalledTimes(db.open.mock.calls.length);
  });

  it("stores the latest 200 confirmed seqs in order without mutating input or retaining drafts", async () => {
    const db = installDatabase();
    const rows: ChatMessage[] = Array.from({ length: 225 }, (_, i) => row(225 - i));
    rows.push({ ...row(0), delivery: "pending" }, { ...row(226), delivery: "failed" }, row(227, otherId));
    await cache.writeCachedMessages(user.id, id, rows);
    const expected = rows.slice(0, 200).reverse();
    expect(db.table("messages").get(user.id + ":" + id)?.messages).toEqual(expected);
    expect(await cache.readCachedMessages(user.id, id)).toEqual(expected);
    expect(rows[0]?.seq).toBe(225);
    expect(rows).toHaveLength(228);
  });

  it("parses entries independently and rejects malformed records and cross-room data", async () => {
    const db = installDatabase();
    await cache.writeCachedConversations(user.id, [room]);
    await cache.writeCachedMessages(user.id, id, [message]);
    const list = db.table("conversations").get(user.id)!;
    const thread = db.table("messages").get(user.id + ":" + id)!;
    list.conversations!.unshift(null, { ...room, last_seq: -1 }, { ...room, members: [null] });
    thread.messages!.push(null, { ...message, blocks: [{ type: "unknown" }] }, row(0), row(2, otherId));
    expect(await cache.readCachedConversations(user.id)).toEqual([room]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([message]);
    list.conversations = undefined;
    thread.userId = otherId;
    expect(await cache.readCachedConversations(user.id)).toEqual([]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([]);
  });

  it.each(["missing", "denied", "open", "blocked", "transaction", "abort", "quota"])(
    "treats %s storage as a miss and permits recovery", async (failure) => {
      const db = installDatabase();
      await cache.writeCachedConversations(user.id, [room]);
      await cache.writeCachedMessages(user.id, id, [message]);
      if (failure === "missing") vi.stubGlobal("indexedDB", undefined);
      db.fault.at = failure;
      await cache.writeCachedConversations(user.id, []);
      await cache.writeCachedMessages(user.id, id, []);
      await cache.clearUserCache(user.id);
      expect(await cache.readCachedConversations(user.id)).toEqual([]);
      expect(await cache.readCachedMessages(user.id, id)).toEqual([]);
      vi.stubGlobal("indexedDB", { open: db.open });
      db.fault.at = "";
      expect(await cache.readCachedConversations(user.id)).toEqual([room]);
      expect(await cache.readCachedMessages(user.id, id)).toEqual([message]);
    },
  );
});

function hit(seq: number): MessageSearchHit {
  const { id: message_id, conversation_id, sender_kind, sender_id, plain_text, created_at } = row(seq);
  return { message_id, conversation_id, sender_kind, sender_id, plain_text, created_at, seq };
}

describe("message search", () => {
  const first = hit(11);
  const second = hit(6);
  const page = { hits: [first], total: 2, has_more: true };
  const empty = { query: "", conversationId: null, hits: [], total: 0, hasMore: false,
    loading: false, loadingMore: false, error: "" };

  it("uses the generated HTTP contract for encoded queries and rejects invalid hits", async () => {
    useAuthStore.setState({ session: {
      user, access_token: "test-access", refresh_token: "test-refresh", expires_at: message.created_at,
    } });
    const fetcher = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json({ ...page, hits: [{ ...first, seq: 0 }] }));
    vi.stubGlobal("fetch", fetcher);
    await search().search("  中文 +?&%  ", id);
    const [url, options] = fetcher.mock.calls[0]!;
    const parsed = new URL(url, "https://chat.example.org");
    expect(options.method).toBe("GET");
    expect(parsed.pathname).toBe("/api/v1/messages/search");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      q: "中文 +?&%", conversation_id: id, limit: "20", offset: "0",
    });
    expect(search().hits).toEqual(page.hits);
    await search().search("全局");
    expect(fetcher.mock.calls[1]?.[0]).not.toContain("conversation_id");
    expect(search()).toMatchObject({ hits: [], error: "服务响应格式异常", loading: false });
  });

  it("aborts a superseded query and ignores its late success even if transport ignores cancellation", async () => {
    const slow = deferred<SearchMessagesResponse>();
    const request = vi.spyOn(api, "request").mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page);
    const old = search().search("old");
    expect(search()).toMatchObject({ query: "old", loading: true, hits: [] });
    await search().loadMore();
    expect(request).toHaveBeenCalledOnce();
    await search().search("  新内容  ", id);
    expect(request).toHaveBeenNthCalledWith(1, "searchMessages", {
      query: { q: "old", limit: 20, offset: 0, conversation_id: undefined },
      signal: expect.objectContaining({ aborted: true }),
    });
    expect(request).toHaveBeenLastCalledWith("searchMessages", {
      query: { q: "新内容", conversation_id: id, limit: 20, offset: 0 },
      signal: expect.objectContaining({ aborted: false }),
    });
    slow.resolve({ hits: [second], total: 1, has_more: false });
    await old;
    expect(search()).toMatchObject({ query: "新内容", conversationId: id, hits: [first], total: 2,
      hasMore: true, loading: false, error: "" });
  });

  it("guards concurrent pagination and deduplicates IDs within and across pages", async () => {
    const next = deferred<SearchMessagesResponse>();
    const request = vi.spyOn(api, "request").mockResolvedValueOnce(page).mockReturnValueOnce(next.promise);
    await search().search("内容", id);
    const loading = search().loadMore();
    await search().loadMore();
    expect(search()).toMatchObject({ loadingMore: true, loading: false, hits: [first] });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("searchMessages", {
      query: { q: "内容", conversation_id: id, limit: 20, offset: 1 }, signal: expect.any(AbortSignal),
    });
    next.resolve({ hits: [first, second, second], total: 2, has_more: false });
    await loading;
    expect(search()).toMatchObject({ hits: [first, second], loadingMore: false, hasMore: false, total: 2 });
    await search().loadMore();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("aborts pagination on a new search and ignores a stale failure while the new query is pending", async () => {
    const next = deferred<SearchMessagesResponse>();
    const latest = deferred<SearchMessagesResponse>();
    const request = vi.spyOn(api, "request").mockResolvedValueOnce(page)
      .mockReturnValueOnce(next.promise).mockReturnValueOnce(latest.promise);
    await search().search("older", id);
    const more = search().loadMore();
    const newest = search().search("newer");
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    next.reject(new Error("old failure"));
    await more;
    expect(search()).toMatchObject({ ...empty, query: "newer", loading: true });
    latest.resolve({ hits: [], total: 0, has_more: false });
    await newest;
    expect(search()).toMatchObject({ ...empty, query: "newer" });
  });

  it.each(["blank", "clear"])("cancels the pending request and resets all state on %s", async (method) => {
    const next = deferred<SearchMessagesResponse>();
    const request = vi.spyOn(api, "request").mockResolvedValueOnce(page).mockReturnValueOnce(next.promise);
    await search().search("first", id);
    const more = search().loadMore();
    if (method === "blank") await search().search("   \n\t ", id);
    else search().clear();
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    next.resolve({ hits: [second], total: 2, has_more: false });
    await more;
    expect(search()).toMatchObject(empty);
  });

  it("surfaces errors, retains earlier hits for retry and stops at a page with no progress", async () => {
    const request = vi.spyOn(api, "request").mockRejectedValueOnce(new Error("不可用"))
      .mockResolvedValueOnce(page).mockRejectedValueOnce(new Error("离线")).mockResolvedValueOnce(page);
    await search().search("key");
    expect(search()).toMatchObject({ ...empty, query: "key", error: "不可用" });
    await search().search("key");
    expect(search().error).toBe("");
    await search().loadMore();
    expect(search()).toMatchObject({ hits: [first], hasMore: true, loadingMore: false, error: "离线" });
    await search().loadMore();
    expect(search()).toMatchObject({ hits: [first], hasMore: false, error: "" });
    await search().loadMore();
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("splits mixed case, CJK, consecutive hits and literal pattern characters without losing source text", () => {
    expect(highlightSegments("聊Chat中文cHAT中文!", " chat中文 ")).toEqual([
      { text: "聊", match: false }, { text: "Chat中文", match: true },
      { text: "cHAT中文", match: true }, { text: "!", match: false },
    ]);
    expect(highlightSegments("🙂İ.*+?()[]尾", ".*+?()[]")).toEqual([
      { text: "🙂İ", match: false }, { text: ".*+?()[]", match: true }, { text: "尾", match: false },
    ]);
    expect(highlightSegments("aaaaa", "AA")).toEqual([
      { text: "aa", match: true }, { text: "aa", match: true }, { text: "a", match: false },
    ]);
    for (const query of ["", "  \t", "absent"]) {
      expect(highlightSegments("消息", query)).toEqual([{ text: "消息", match: false }]);
    }
    expect(highlightSegments("", "a")).toEqual([{ text: "", match: false }]);
  });
});

describe("variable height timeline", () => {
  const keys = Array.from({ length: 5_000 }, (_, i) => "row-" + i);
  const heights = new Map<string, number>();
  const estimateSize = 41.25;
  const rows = keys.map((key, index) => {
    const size = index % 5 ? 12 + (index * 73 % 389) / 4 : estimateSize;
    if (index % 5) heights.set(key, size);
    return { key, index, size, start: 0 };
  });
  let totalSize = 0;
  for (const item of rows) {
    item.start = totalSize;
    totalSize += item.size;
  }
  const input = { count: keys.length, keys, heights, estimateSize, scrollTop: 0, viewportHeight: 100 };

  it("matches a linear reference over 5,000 mixed measured/estimated rows and exact fractional boundaries", () => {
    const layout = computeVirtualLayout(input);
    expect(layout.totalSize).toBe(totalSize);
    expect(rows.map((_, index) => layout.offsetForIndex(index))).toEqual(rows.map(({ start }) => start));
    expect(layout.offsetForIndex(-1)).toBe(0);
    expect(layout.offsetForIndex(keys.length)).toBe(totalSize);
    for (const index of [0, 1, 10, 212, 2048, 3371, 4999]) {
      for (const offset of [-0.25, 0, 0.5]) {
        const scrollTop = Math.max(0, rows[index]!.start + offset);
        const viewportHeight = 573.5;
        const visible = rows.filter((item) =>
          item.start + item.size > scrollTop && item.start <= scrollTop + viewportHeight);
        for (const overscan of [0, undefined, 13]) {
          const actual = computeVirtualLayout({ ...input, scrollTop, viewportHeight, overscan });
          const start = Math.max(0, visible[0]!.index - (overscan ?? 6));
          const end = Math.min(keys.length - 1, visible.at(-1)!.index + (overscan ?? 6));
          expect([actual.startIndex, actual.endIndex]).toEqual([start, end]);
          expect(actual.items).toEqual(rows.slice(start, end + 1));
          expect(actual.totalSize).toBe(totalSize);
        }
      }
    }
  });

  it("clamps empty, short, overscrolled and partially measured windows", () => {
    const empty = computeVirtualLayout({ ...input, count: 0, keys: [] });
    expect(empty).toMatchObject({ items: [], totalSize: 0, startIndex: 0, endIndex: -1 });
    expect(empty.offsetForIndex(99)).toBe(0);
    const small = { ...input, keys: ["a", "b", "c"], count: 3, estimateSize: 20, viewportHeight: 20,
      heights: new Map([["a", 0], ["b", NaN], ["c", 10.5]]) };
    expect(computeVirtualLayout({ ...small, scrollTop: -20 })).toMatchObject({
      startIndex: 0, endIndex: 2, totalSize: 50.5,
    });
    expect(computeVirtualLayout({ ...small, overscan: 0 })).toMatchObject({ startIndex: 0, endIndex: 1 });
    expect(computeVirtualLayout({ ...small, scrollTop: 1000, overscan: 0 }).items)
      .toEqual([{ index: 2, key: "c", start: 40, size: 10.5 }]);
  });

  it("keeps a stable measure function, ignores jitter, and reports only the delta above the viewport", () => {
    const element = document.createElement("div");
    element.scrollTop = 85;
    Object.defineProperty(element, "clientHeight", { value: 39 });
    const { result, rerender } = renderHook((list: string[]) =>
      useVirtualList({ keys: list, estimateSize: 20, overscan: 0, scrollElement: element }),
    { initialProps: keys });
    expect(result.current).toMatchObject({ startIndex: 4, endIndex: 6, totalSize: 100_000 });
    const { measure, offsetForIndex } = result.current;
    act(() => {
      for (const value of [0, -1, Infinity, NaN, 20.49]) expect(measure(keys[1]!, value)).toBe(0);
      expect(measure("removed", 60)).toBe(0);
    });
    expect(result.current.offsetForIndex).toBe(offsetForIndex);
    act(() => {
      expect(measure(keys[1]!, 20.5)).toBe(0.5);
      expect(measure(keys[1]!, 30)).toBe(9.5);
      expect(measure(keys[2]!, 18)).toBe(-2);
      expect(measure(keys[4]!, 25)).toBe(0);
    });
    expect(result.current.totalSize).toBe(100_013);
    expect(result.current.offsetForIndex(4)).toBe(88);
    expect(result.current.items.find((item) => item.index === 4)?.size).toBe(25);
    rerender(["prepended", ...keys]);
    expect(result.current.measure).toBe(measure);
    expect(result.current.offsetForIndex(5)).toBe(108);
    act(() => { expect(measure(keys[1]!, 30.49)).toBe(0); });
    expect(result.current.totalSize).toBe(100_033);
  });

  it("batches a full set of measurements and releases sizes for departed keys", () => {
    const { result, rerender } = renderHook((list: string[]) =>
      useVirtualList({ keys: list, estimateSize: 10, scrollElement: null }), { initialProps: keys });
    const { measure } = result.current;
    act(() => {
      for (const item of rows) measure(item.key, item.size);
    });
    expect(result.current.totalSize).toBe(totalSize);
    expect(result.current.offsetForIndex(4_999)).toBe(rows.at(-1)!.start);
    rerender([keys[1]!]);
    expect(result.current.totalSize).toBe(rows[1]!.size);
    rerender(keys.slice(0, 2));
    expect(result.current.totalSize).toBe(10 + rows[1]!.size);
  });

  it("reuses offsets on scroll, responds to container resizing and releases listeners on replacement/unmount", () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(update: () => void) { resize = update; }
      observe = observe;
      disconnect = disconnect;
    });
    const first = document.createElement("div");
    const second = document.createElement("div");
    const removeFirst = vi.spyOn(first, "removeEventListener");
    const removeSecond = vi.spyOn(second, "removeEventListener");
    let height = 19;
    Object.defineProperty(first, "clientHeight", { get: () => height });
    const { result, rerender, unmount } = renderHook((scrollElement: HTMLElement | null) =>
      useVirtualList({ keys, estimateSize: 20, overscan: 0, scrollElement }),
    { initialProps: first as HTMLElement | null });
    expect(observe).toHaveBeenCalledWith(first);
    const initial = result.current.offsetForIndex;
    act(() => {
      first.scrollTop = 1000;
      first.dispatchEvent(new Event("scroll"));
    });
    expect(result.current).toMatchObject({ startIndex: 50, endIndex: 50 });
    act(() => { height = 99; resize(); });
    expect(result.current).toMatchObject({ startIndex: 50, endIndex: 54 });
    expect(result.current.offsetForIndex).toBe(initial);
    rerender(null);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(removeFirst).toHaveBeenCalledWith("scroll", expect.any(Function));
    rerender(second);
    expect(observe).toHaveBeenLastCalledWith(second);
    expect(result.current.startIndex).toBe(0);
    unmount();
    expect(removeSecond).toHaveBeenCalledWith("scroll", expect.any(Function));
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it("uses window resize when ResizeObserver is unavailable", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const remove = vi.spyOn(window, "removeEventListener");
    const element = document.createElement("div");
    const { result, unmount } = renderHook(() =>
      useVirtualList({ keys, estimateSize: 20, overscan: 0, scrollElement: element }));
    Object.defineProperty(element, "clientHeight", { value: 159 });
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(result.current.endIndex).toBe(7);
    unmount();
    expect(remove).toHaveBeenCalledWith("resize", expect.any(Function));
  });
});

function mockStartup() {
  vi.spyOn(socket, "connect").mockImplementation(() => {});
  vi.spyOn(useSocialStore.getState(), "loadAgents").mockResolvedValue();
  vi.spyOn(useSocialStore.getState(), "loadFriends").mockResolvedValue();
  return vi.spyOn(api, "request");
}

describe("cold start and cache lifecycle", () => {
  it("prefills while HTTP is pending, merges the overlapping page and debounces live writes without drafts", async () => {
    vi.useFakeTimers();
    installDatabase();
    const cached = { ...room, title: "缓存" };
    const second = row(2);
    const fresh = { ...second, plain_text: "来自网络" };
    const third = { ...row(3), created_at: room.last_message_at!, updated_at: room.last_message_at! };
    const fourth = row(4);
    await cache.writeCachedConversations(user.id, [cached]);
    await cache.writeCachedMessages(user.id, id, [message, second]);
    const saveList = vi.spyOn(cache, "writeCachedConversations");
    const saveMessages = vi.spyOn(cache, "writeCachedMessages");
    const list = deferred<{ conversations: Conversation[] }>();
    const history = deferred<ListMessagesResponse>();
    const request = mockStartup().mockReturnValueOnce(list.promise).mockReturnValueOnce(history.promise);
    chat().start(user.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(chat()).toMatchObject({ userId: user.id, loading: true, conversations: [cached], activeId: id });
    expect(chat().timelines[id]).toMatchObject({ messages: [message, second], initialized: false, loading: true });
    list.resolve({ conversations: [room] });
    history.resolve({ messages: [fresh, third], has_more: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(chat().conversations).toEqual([room]);
    expect(chat().timelines[id]).toMatchObject({ messages: [message, fresh, third], initialized: true, loading: false });
    chat().receive({ type: "message.created", ts: message.created_at, payload: { message: fourth } });
    vi.spyOn(socket, "send").mockReturnValue(true);
    chat().send(id, "不能持久化");
    expect(chat().timelines[id]?.messages.at(-1)?.seq).toBe(0);
    expect(saveList).not.toHaveBeenCalled();
    expect(saveMessages).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(saveList).toHaveBeenCalledExactlyOnceWith(user.id, chat().conversations);
    expect(saveMessages).toHaveBeenCalledExactlyOnceWith(user.id, id, [message, fresh, third, fourth]);
    chat().reset();
    expect(await cache.readCachedConversations(user.id)).toMatchObject([{ title: room.title, last_seq: 4 }]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([message, fresh, third, fourth]);
    await chat().clearCache(user.id);
    expect(await cache.readCachedConversations(user.id)).toEqual([]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([]);
  });

  it("keeps a successful empty network list authoritative even if storage answers later", async () => {
    const saved = deferred<Conversation[]>();
    vi.spyOn(cache, "readCachedConversations").mockReturnValue(saved.promise);
    const request = mockStartup().mockResolvedValueOnce({ conversations: [] });
    chat().start(user.id);
    await vi.waitFor(() => expect(chat().loading).toBe(false));
    saved.resolve([room]);
    await saved.promise;
    expect(chat()).toMatchObject({ conversations: [], activeId: null, timelines: {} });
    expect(request).toHaveBeenCalledOnce();
  });

  it("never rolls a live or initialized timeline back to a delayed cached page", async () => {
    const saved = deferred<Message[]>();
    const read = vi.spyOn(cache, "readCachedMessages").mockReturnValue(saved.promise);
    useChatStore.setState({ userId: user.id, conversations: [room] });
    const fresh = row(2);
    vi.spyOn(api, "request").mockResolvedValue({ messages: [fresh], has_more: true });
    await chat().loadMessages(id);
    saved.resolve([message]);
    await saved.promise;
    await chat().loadMessages(id);
    expect(read).toHaveBeenCalledOnce();
    expect(chat().timelines[id]?.messages).toEqual([fresh]);
  });

  it("retains offline snapshots and exposes both transport errors without marking history initialized", async () => {
    installDatabase();
    await cache.writeCachedConversations(user.id, [room]);
    await cache.writeCachedMessages(user.id, id, [message]);
    mockStartup().mockRejectedValue(new Error("离线"));
    chat().start(user.id);
    await vi.waitFor(() => expect(chat().timelines[id]?.messages).toEqual([message]));
    expect(chat()).toMatchObject({ conversations: [room], loading: false, listError: "离线" });
    expect(chat().timelines[id]).toMatchObject({ loading: false, initialized: false, error: "离线" });
  });

  it("drops old hydration and HTTP results on account change and cancels pending search", async () => {
    const saved = deferred<Conversation[]>();
    const list = deferred<{ conversations: Conversation[] }>();
    const history = deferred<ListMessagesResponse>();
    const oldRows = deferred<Message[]>();
    const oldSearch = deferred<SearchMessagesResponse>();
    vi.spyOn(cache, "readCachedConversations").mockReturnValueOnce(saved.promise).mockResolvedValueOnce([]);
    vi.spyOn(cache, "readCachedMessages").mockReturnValue(oldRows.promise);
    mockStartup().mockReturnValueOnce(list.promise).mockReturnValueOnce(history.promise)
      .mockReturnValueOnce(oldSearch.promise).mockResolvedValueOnce({ conversations: [] });
    chat().start(user.id);
    const page = chat().loadMessages(id);
    const looking = search().search("secret");
    chat().start(otherId);
    saved.resolve([room]);
    list.resolve({ conversations: [room] });
    oldRows.resolve([message]);
    history.resolve({ messages: [message], has_more: false });
    oldSearch.resolve({ hits: [hit(1)], total: 1, has_more: false });
    await Promise.all([page, looking]);
    expect(chat()).toMatchObject({ userId: otherId, conversations: [], timelines: {}, activeId: null });
    expect(search()).toMatchObject({ query: "", hits: [], loading: false });
  });

  it("cancels queued cache writes on explicit clear but flushes on an ordinary reset", async () => {
    vi.useFakeTimers();
    installDatabase();
    useChatStore.setState({ userId: user.id, conversations: [room], activeId: id });
    vi.spyOn(api, "request").mockResolvedValue({ messages: [message], has_more: false });
    await chat().loadMessages(id);
    chat().reset();
    await vi.advanceTimersByTimeAsync(0);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([message]);
    useChatStore.setState({ userId: user.id, conversations: [room] });
    await chat().loadMessages(id);
    await chat().clearCache(user.id);
    chat().reset();
    await vi.advanceTimersByTimeAsync(500);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([]);
  });

  it("does not repopulate a cleared account from history still in flight", async () => {
    vi.useFakeTimers();
    installDatabase();
    useChatStore.setState({ userId: user.id, conversations: [room], activeId: id });
    const history = deferred<ListMessagesResponse>();
    vi.spyOn(api, "request").mockReturnValueOnce(history.promise);
    const pending = chat().loadMessages(id);
    await chat().clearCache(user.id);
    history.resolve({ messages: [row(6)], has_more: true });
    await pending;
    await vi.advanceTimersByTimeAsync(500);
    expect(await cache.readCachedConversations(user.id)).toEqual([]);
    expect(await cache.readCachedMessages(user.id, id)).toEqual([]);
    const fresh = row(7);
    vi.mocked(api.request).mockResolvedValueOnce({ messages: [fresh], has_more: true });
    await chat().loadMessages(id);
    await vi.advanceTimersByTimeAsync(500);
    expect(await cache.readCachedMessages(user.id, id)).toEqual(chat().timelines[id]?.messages);
    expect((await cache.readCachedConversations(user.id))[0]?.last_seq).toBe(7);
  });
});

describe("unread counters and search navigation", () => {
  const mine = room.members![0]!;
  const otherRoom = { ...room, id: otherId, members: [{ ...mine, conversation_id: otherId }] };
  const tail = row(1000);
  const state = {
    userId: user.id, activeId: otherId, conversations: [{ ...room, last_seq: tail.seq }, otherRoom],
    timelines: { [id]: { ...emptyTimeline, messages: [tail], initialized: true, hasMore: true } },
  };

  it("respects only this human's mute setting and excludes drafts from sequence checks", () => {
    const muted = { ...room, last_seq: 9, members: [{ ...mine, is_muted: true }] };
    const peer = { ...mine, actor_id: otherId, is_muted: true };
    const unmuted = { ...room, last_seq: 5, members: [peer, { ...mine, actor_kind: "agent" as const, is_muted: true }, mine] };
    const list = [muted, unmuted, { ...room, last_seq: 1 }];
    expect(totalUnread(list, user.id)).toBe(2);
    expect(totalUnread(list, user.id, true)).toBe(8);
    expect(totalUnread([], user.id)).toBe(0);
    expect(hasMessageSeq([message, tail], 1000)).toBe(true);
    expect(hasMessageSeq([message, tail], 850)).toBe(false);
    expect(hasMessageSeq([{ ...row(0), delivery: "pending" }], 0)).toBe(false);
  });

  it("selects and highlights a local match by ID or seq without requesting a fresh tail", async () => {
    useChatStore.setState(state);
    const request = vi.spyOn(api, "request");
    await expect(chat().jumpToMessage(id, tail.id, 1)).resolves.toBe(true);
    expect(chat()).toMatchObject({ activeId: id, highlightedMessageId: tail.id });
    chat().setHighlightedMessage(null);
    expect(chat().highlightedMessageId).toBeNull();
    await expect(chat().jumpToMessage(id, "old-id", tail.seq)).resolves.toBe(true);
    expect(chat().highlightedMessageId).toBe(tail.id);
    expect(request).not.toHaveBeenCalled();
    chat().reset();
    expect(chat().highlightedMessageId).toBeNull();
  });

  it("merges an old window while retaining the live tail, drafts and the earlier-page cursor", async () => {
    useChatStore.setState(state);
    const target = row(77);
    const before = row(76);
    const after = row(78);
    const request = vi.spyOn(api, "request")
      .mockResolvedValueOnce({ messages: [before, target, after], has_more: false })
      .mockResolvedValueOnce({ messages: [row(999)], has_more: true });
    vi.spyOn(socket, "send").mockReturnValue(true);
    chat().send(id, "本地草稿");
    await expect(chat().jumpToMessage(id, target.id, target.seq)).resolves.toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith("listMessages", { path: { id }, query: { after_seq: 57, limit: 50 } });
    expect(chat()).toMatchObject({ activeId: id, highlightedMessageId: target.id });
    expect(chat().timelines[id]?.messages.map((m) => m.seq)).toEqual([76, 77, 78, 1000, 0]);
    expect(chat().timelines[id]?.hasMore).toBe(true);
    await chat().loadMessages(id, true);
    expect(request).toHaveBeenLastCalledWith("listMessages", { path: { id }, query: { before_seq: 1000, limit: 40 } });
    expect(chat().timelines[id]?.messages.map((m) => m.seq)).toEqual([76, 77, 78, 999, 1000, 0]);
  });

  it("refreshes a missing room first and clamps the first window at zero without an unrelated latest-page call", async () => {
    useChatStore.setState({ userId: user.id });
    const request = vi.spyOn(api, "request").mockResolvedValueOnce({ conversations: [room] })
      .mockResolvedValueOnce({ messages: [message], has_more: false });
    await expect(chat().jumpToMessage(id, message.id, message.seq)).resolves.toBe(true);
    expect(request.mock.calls).toEqual([
      ["listConversations"], ["listMessages", { path: { id }, query: { after_seq: 0, limit: 50 } }],
    ]);
    expect(chat()).toMatchObject({ activeId: id, highlightedMessageId: message.id });
  });

  it("returns false for an unavailable room, an absent hit or a failed window", async () => {
    useChatStore.setState({ ...state, highlightedMessageId: tail.id });
    const request = vi.spyOn(api, "request").mockResolvedValueOnce({ conversations: state.conversations })
      .mockResolvedValueOnce({ messages: [row(7, otherId)], has_more: false })
      .mockRejectedValueOnce(new Error("窗口加载失败"));
    await expect(chat().jumpToMessage(crypto.randomUUID(), message.id, 1)).resolves.toBe(false);
    expect(request).toHaveBeenCalledOnce();
    expect(chat()).toMatchObject({ activeId: otherId, highlightedMessageId: null });
    await expect(chat().jumpToMessage(id, message.id, 7)).resolves.toBe(false);
    expect(chat().highlightedMessageId).toBeNull();
    expect(chat().timelines[id]?.messages).toEqual([tail]);
    await expect(chat().jumpToMessage(id, message.id, 7)).resolves.toBe(false);
    expect(chat()).toMatchObject({ notice: "窗口加载失败", highlightedMessageId: null });
  });

  it("surfaces a failed jump in an unopened room and clears the error on retry", async () => {
    useChatStore.setState({ userId: user.id, conversations: [room] });
    vi.spyOn(api, "request").mockRejectedValueOnce(new Error("断线"))
      .mockResolvedValueOnce({ messages: [message], has_more: false });
    await expect(chat().jumpToMessage(id, message.id, 1)).resolves.toBe(false);
    expect(chat().timelines[id]).toMatchObject({ error: "断线", loading: false });
    await expect(chat().jumpToMessage(id, message.id, 1)).resolves.toBe(true);
    expect(chat().timelines[id]).toMatchObject({ error: "", messages: [message] });
    expect(chat().highlightedMessageId).toBe(message.id);
  });

  it("locates a concurrent WS delivery even when the history request fails", async () => {
    useChatStore.setState(state);
    const window = deferred<ListMessagesResponse>();
    vi.spyOn(api, "request").mockReturnValueOnce(window.promise);
    const jump = chat().jumpToMessage(id, message.id, message.seq);
    chat().receive({ type: "message.created", ts: message.created_at, payload: { message } });
    window.reject(new Error("超时"));
    await expect(jump).resolves.toBe(true);
    expect(chat()).toMatchObject({ notice: "", highlightedMessageId: message.id });
  });

  it.each(["newer jump", "selection", "reset"])("ignores an outstanding window after %s", async (action) => {
    useChatStore.setState(state);
    const slow = deferred<ListMessagesResponse>();
    vi.spyOn(api, "request").mockReturnValueOnce(slow.promise).mockResolvedValue({ messages: [], has_more: false });
    const old = chat().jumpToMessage(id, message.id, message.seq);
    if (action === "newer jump") await chat().jumpToMessage(id, tail.id, tail.seq);
    if (action === "selection") chat().select(otherId);
    if (action === "reset") chat().reset();
    slow.resolve({ messages: [message], has_more: false });
    await expect(old).resolves.toBe(false);
    expect(chat().highlightedMessageId).toBe(action === "newer jump" ? tail.id : null);
    expect(chat().activeId).toBe(action === "newer jump" ? id : action === "selection" ? otherId : null);
    expect(chat().timelines[id]?.messages).toEqual(action === "reset" ? undefined : [tail]);
  });
});
